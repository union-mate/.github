#!/usr/bin/env node
/**
 * Org-level weekly dependency & security upgrade engine for union-mate SDK repositories.
 *
 * Policy (zero hardcoding; configured entirely via env):
 *   - Enforces a supply-chain cooldown (default COOLDOWN_DAYS=5) on normal updates so newly
 *     published compromised packages are never auto-ingested.
 *   - Security advisories (npm audit / pip-audit) bypass the cooldown so fixes ship immediately.
 *   - Distinguishes runtime dependencies vs devDependencies:
 *       * Runtime dep or security change -> patch (or minor) version bump + publish signal
 *       * Dev-only change                -> PR-only signal (never triggers an empty release)
 *   - Runs full verification gates (typecheck, test, build, pack, runtime audit) before
 *     emitting publish outputs.
 */
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)$/;

/** Parses "X.Y.Z" into [X, Y, Z], or null for prereleases / invalid strings. */
export function parseSemver(v) {
  const m = SEMVER_RE.exec(String(v ?? "").trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

export function compareSemver(a, b) {
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

/** Bumps a semver string by "patch" (default) or "minor". */
export function bumpSemver(version, kind = "patch") {
  const p = parseSemver(version);
  if (!p) throw new Error(`Cannot bump non-semver version: ${JSON.stringify(version)}`);
  if (kind === "minor") return `${p[0]}.${p[1] + 1}.0`;
  if (kind === "patch") return `${p[0]}.${p[1]}.${p[2] + 1}`;
  throw new Error(`Unsupported VERSION_BUMP: ${JSON.stringify(kind)} (use patch or minor)`);
}

/**
 * Selects the newest compatible version within the declared npm range (same major for ^,
 * same major.minor for ~, exact stays exact unless securityFix) whose publish timestamp
 * satisfies cooldownDays (unless securityFix is true).
 */
export function pickNpmUpgrade(spec, registryData, { nowMs = Date.now(), cooldownDays = 5, securityFix = false } = {}) {
  const raw = String(spec ?? "").trim();
  const m = /^(\^|~)?(\d+)\.(\d+)\.(\d+)$/.exec(raw);
  if (!m) return null;
  const prefix = m[1] ?? "";
  if (!prefix && !securityFix) return null; // exact pin stays pinned unless security advisory
  const cur = [Number(m[2]), Number(m[3]), Number(m[4])];
  const cutoffMs = nowMs - cooldownDays * 86_400_000;
  const times = registryData?.time ?? {};
  const versions = Object.keys(registryData?.versions ?? {});

  let best = null;
  let bestTuple = cur;
  for (const v of versions) {
    const t = parseSemver(v);
    if (!t) continue; // skip prereleases
    if (compareSemver(t, cur) <= 0) continue;
    if (prefix === "^") {
      if (cur[0] > 0 && t[0] !== cur[0]) continue;
      if (cur[0] === 0 && t[0] === 0 && t[1] !== cur[1]) continue;
    } else if (prefix === "~") {
      if (t[0] !== cur[0] || t[1] !== cur[1]) continue;
    } else if (securityFix) {
      if (t[0] !== cur[0]) continue;
    }
    if (!securityFix) {
      const pubMs = Date.parse(times[v] ?? "");
      if (!Number.isFinite(pubMs) || pubMs > cutoffMs) continue;
    }
    if (compareSemver(t, bestTuple) > 0) {
      best = v;
      bestTuple = t;
    }
  }
  if (!best) return null;
  return { from: raw, to: `${prefix}${best}`, version: best };
}

/**
 * Selects a security-fixed minimum version for a PEP 508 dependency specifier (e.g. "httpx2>=2.13.1,<3")
 * when pip-audit reports a vulnerability on that package.
 */
export function applyPythonFixBound(depSpec, fixedVersion) {
  const m = /^([A-Za-z0-9._-]+)\s*(.*)$/.exec(String(depSpec).trim());
  if (!m) return null;
  const [, name, constraints] = m;
  const fixed = parseSemver(fixedVersion);
  if (!fixed) return null;
  const parts = constraints.split(",").map((s) => s.trim()).filter(Boolean);
  let replaced = false;
  const updated = parts.map((p) => {
    const ge = /^>=\s*(\d+\.\d+\.\d+)$/.exec(p);
    if (ge) {
      replaced = true;
      const cur = parseSemver(ge[1]);
      return cur && compareSemver(fixed, cur) > 0 ? `>=${fixedVersion}` : p;
    }
    return p;
  });
  if (!replaced) updated.unshift(`>=${fixedVersion}`);
  const out = `${name}${updated.join(",")}`;
  return out === depSpec.trim() ? null : out;
}

function run(cmd, args, cwd, { allowFailure = false } = {}) {
  try {
    return {
      ok: true,
      stdout: execFileSync(cmd, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }),
      stderr: "",
    };
  } catch (e) {
    if (!allowFailure) {
      throw new Error(`Command failed (${cmd} ${args.join(" ")} in ${cwd}): ${e.stderr || e.stdout || e.message}`);
    }
    return { ok: false, stdout: String(e.stdout ?? ""), stderr: String(e.stderr ?? "") };
  }
}

async function fetchJson(url) {
  const res = await fetch(url, { headers: { accept: "application/json" } });
  if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${url}`);
  return res.json();
}

function auditVulnerablePackages(cwd) {
  const r = run("npm", ["audit", "--json"], cwd, { allowFailure: true });
  const vuln = new Set();
  try {
    const data = JSON.parse(r.stdout || "{}");
    for (const [name, info] of Object.entries(data.vulnerabilities ?? {})) {
      const sev = String(info?.severity ?? "").toLowerCase();
      if (["moderate", "high", "critical"].includes(sev)) vuln.add(name);
    }
  } catch { /* ignore unparseable audit output */ }
  return vuln;
}

function runtimeLockSnapshot(cwd) {
  const lockPath = join(cwd, "package-lock.json");
  if (!existsSync(lockPath)) return "";
  const lock = JSON.parse(readFileSync(lockPath, "utf8"));
  const prodEntries = Object.entries(lock.packages ?? {})
    .filter(([k, v]) => k !== "" && !v?.dev)
    .map(([k, v]) => `${k}@${v?.version ?? ""}`)
    .sort();
  return prodEntries.join("\n");
}

function lockSnapshot(cwd) {
  const lockPath = join(cwd, "package-lock.json");
  return existsSync(lockPath) ? readFileSync(lockPath, "utf8") : "";
}

async function processNpmDir(dir, { label, cooldownDays, bump, dryRun, nowMs }) {
  const abs = resolve(dir);
  const pkgPath = join(abs, "package.json");
  if (!existsSync(pkgPath)) throw new Error(`${abs}: missing package.json`);
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
  const changes = [];
  let runtimeChanged = false;
  let devChanged = false;

  run("npm", ["ci", "--no-audit", "--no-fund"], abs);
  const beforeRuntimeLock = runtimeLockSnapshot(abs);
  const beforeFullLock = lockSnapshot(abs);
  const vuln = auditVulnerablePackages(abs);

  for (const section of ["dependencies", "devDependencies"]) {
    const deps = pkg[section] ?? {};
    for (const [name, spec] of Object.entries(deps)) {
      const isSecurity = vuln.has(name);
      let meta;
      try {
        meta = await fetchJson(`https://registry.npmjs.org/${encodeURIComponent(name)}`);
      } catch (e) {
        console.warn(`[${label}] skipping registry lookup for ${name}: ${e.message}`);
        continue;
      }
      const picked = pickNpmUpgrade(spec, meta, { nowMs, cooldownDays, securityFix: isSecurity });
      if (!picked) continue;
      deps[name] = picked.to;
      const scope = section === "dependencies" ? "runtime" : "dev";
      changes.push(`${label}: ${name} ${picked.from} -> ${picked.to} (${scope}${isSecurity ? ", security" : ""})`);
      if (section === "dependencies") runtimeChanged = true;
      else devChanged = true;
    }
  }

  if (!dryRun) {
    if (changes.length) {
      writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + "\n");
      run("npm", ["install", "--no-audit", "--no-fund"], abs);
    }
    if (vuln.size > 0) {
      run("npm", ["audit", "fix", "--no-audit", "--no-fund"], abs, { allowFailure: true });
    }
    const afterRuntimeLock = runtimeLockSnapshot(abs);
    const afterFullLock = lockSnapshot(abs);
    if (afterRuntimeLock !== beforeRuntimeLock) {
      if (!runtimeChanged) changes.push(`${label}: updated transitive runtime dependencies (security/lockfile)`);
      runtimeChanged = true;
    } else if (afterFullLock !== beforeFullLock && !devChanged) {
      changes.push(`${label}: updated dev lockfile dependencies`);
      devChanged = true;
    }

    if (pkg.scripts?.typecheck) run("npm", ["run", "typecheck"], abs);
    if (pkg.scripts?.test) run("npm", ["test"], abs);
    if (pkg.scripts?.build) run("npm", ["run", "build"], abs);
    run("npm", ["pack", "--dry-run"], abs);

    const auditProd = run("npm", ["audit", "--omit=dev", "--audit-level=moderate"], abs, { allowFailure: true });
    if (!auditProd.ok) {
      throw new Error(`${label}: unresolved runtime security vulnerabilities remain:\n${auditProd.stdout}\n${auditProd.stderr}`);
    }

    if (runtimeChanged) {
      const nextVer = bumpSemver(pkg.version, bump);
      pkg.version = nextVer;
      writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + "\n");
      run("npm", ["install", "--package-lock-only", "--no-audit", "--no-fund"], abs);
      changes.push(`${label}: bumped version -> ${nextVer} (${bump})`);
    }
  } else {
    if (pkg.scripts?.typecheck) run("npm", ["run", "typecheck"], abs);
    if (pkg.scripts?.test) run("npm", ["test"], abs);
    if (pkg.scripts?.build) run("npm", ["run", "build"], abs);
    const auditProd = run("npm", ["audit", "--omit=dev", "--audit-level=moderate"], abs, { allowFailure: true });
    if (!auditProd.ok) {
      throw new Error(`${label}: unresolved runtime security vulnerabilities:\n${auditProd.stdout}`);
    }
  }

  return { runtimeChanged, devChanged, changes, version: pkg.version, name: pkg.name };
}

function updatePyprojectField(text, section, key, newVal) {
  const re = new RegExp(`(^${key}\\s*=\\s*)"[^"]+"`, "m");
  if (!re.test(text)) throw new Error(`pyproject.toml: could not find ${section}.${key}`);
  return text.replace(re, `$1"${newVal}"`);
}

function findPythonVersionFile(abs) {
  for (const entry of readdirSync(abs, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith(".") || entry.name === "tests" || entry.name === "dist" || entry.name === "build") continue;
    const init = join(abs, entry.name, "__init__.py");
    if (existsSync(init) && /^__version__\s*=\s*"[^"]+"/m.test(readFileSync(init, "utf8"))) return init;
  }
  return null;
}

async function processPythonDir(dir, { bump, dryRun }) {
  const abs = resolve(dir);
  const pyprojPath = join(abs, "pyproject.toml");
  if (!existsSync(pyprojPath)) throw new Error(`${abs}: missing pyproject.toml`);
  let pyproj = readFileSync(pyprojPath, "utf8");
  const verMatch = /^version\s*=\s*"([^"]+)"/m.exec(pyproj);
  const nameMatch = /^name\s*=\s*"([^"]+)"/m.exec(pyproj);
  if (!verMatch || !nameMatch) throw new Error(`${pyprojPath}: missing name/version`);
  let version = verMatch[1];
  const pkgName = nameMatch[1];
  const changes = [];
  let runtimeChanged = false;

  run("python", ["-m", "pip", "install", "--quiet", "--upgrade", "pip", "build", "twine", "pip-audit"], abs);
  run("python", ["-m", "pip", "install", "--quiet", "-e", "."], abs);
  const auditRes = run("python", ["-m", "pip_audit", "--format", "json"], abs, { allowFailure: true });
  let vulns = [];
  try {
    const parsed = JSON.parse(auditRes.stdout || "{}");
    vulns = (parsed.dependencies ?? []).filter((d) => Array.isArray(d.vulns) && d.vulns.length > 0);
  } catch { /* ignore */ }

  for (const dep of vulns) {
    const fixes = dep.vulns.flatMap((v) => v.fix_versions ?? []).filter((v) => parseSemver(v));
    if (!fixes.length) continue;
    fixes.sort((a, b) => compareSemver(parseSemver(a), parseSemver(b)));
    const fixVer = fixes.at(-1);
    const depRe = new RegExp(`"(${dep.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[^"]*)"`, "i");
    const m = depRe.exec(pyproj);
    if (m) {
      const updated = applyPythonFixBound(m[1], fixVer);
      if (updated) {
        changes.push(`python: ${m[1]} -> ${updated} (runtime, security)`);
        if (!dryRun) pyproj = pyproj.replace(`"${m[1]}"`, `"${updated}"`);
        runtimeChanged = true;
      }
    }
  }

  if (!dryRun && runtimeChanged) {
    version = bumpSemver(version, bump);
    pyproj = updatePyprojectField(pyproj, "project", "version", version);
    writeFileSync(pyprojPath, pyproj);
    const initFile = findPythonVersionFile(abs);
    if (initFile) {
      const txt = readFileSync(initFile, "utf8").replace(/^(__version__\s*=\s*)"[^"]+"/m, `$1"${version}"`);
      writeFileSync(initFile, txt);
    }
    changes.push(`python: bumped version -> ${version} (${bump})`);
    run("python", ["-m", "pip", "install", "--quiet", "--upgrade", "-e", "."], abs);
  }

  if (existsSync(join(abs, "tests"))) {
    run("python", ["-m", "unittest", "discover", "-s", "tests", "-t", "."], abs);
  }
  run("python", ["-c", "import shutil, glob; [shutil.rmtree(p, ignore_errors=True) for p in ('dist', 'build') + tuple(glob.glob('*.egg-info'))]"], abs);
  run("python", ["-m", "build"], abs);
  const distFiles = readdirSync(join(abs, "dist")).map((f) => join("dist", f));
  run("python", ["-m", "twine", "check", ...distFiles], abs);

  const postAudit = run("python", ["-m", "pip_audit"], abs, { allowFailure: true });
  if (!postAudit.ok && !dryRun) {
    throw new Error(`python: unresolved runtime vulnerabilities:\n${postAudit.stdout}\n${postAudit.stderr}`);
  }

  return { runtimeChanged, devChanged: false, changes, version, name: pkgName };
}

function setOutput(key, val) {
  const out = process.env.GITHUB_OUTPUT;
  if (!out) return;
  const s = String(val);
  if (s.includes("\n")) {
    const delim = `EOF_${Date.now()}_${Math.random().toString(36).slice(2)}`;
    appendFileSync(out, `${key}<<${delim}\n${s}\n${delim}\n`);
  } else {
    appendFileSync(out, `${key}=${s}\n`);
  }
}

async function main() {
  const npmDir = String(process.env.NPM_DIR ?? "").trim();
  const embedDir = String(process.env.EMBED_DIR ?? "").trim();
  const pythonDir = String(process.env.PYTHON_DIR ?? "").trim();
  const cooldownDays = Number(process.env.COOLDOWN_DAYS ?? "5");
  const bump = String(process.env.VERSION_BUMP ?? "patch").trim() || "patch";
  const dryRun = process.env.DRY_RUN === "1" || process.env.DRY_RUN === "true";
  const nowMs = Date.now();

  if (!Number.isFinite(cooldownDays) || cooldownDays < 0) throw new Error(`Invalid COOLDOWN_DAYS: ${cooldownDays}`);

  const allChanges = [];
  let publishNpm = false;
  let publishEmbed = false;
  let publishPython = false;
  let devChanged = false;
  const versions = [];

  if (npmDir) {
    const r = await processNpmDir(npmDir, { label: npmDir, cooldownDays, bump, dryRun, nowMs });
    allChanges.push(...r.changes);
    if (r.runtimeChanged) { publishNpm = true; versions.push(`${r.name}@${r.version}`); }
    if (r.devChanged) devChanged = true;
  }
  if (embedDir) {
    const r = await processNpmDir(embedDir, { label: embedDir, cooldownDays, bump, dryRun, nowMs });
    allChanges.push(...r.changes);
    if (r.runtimeChanged) { publishEmbed = true; versions.push(`${r.name}@${r.version}`); }
    if (r.devChanged) devChanged = true;
  }
  if (pythonDir) {
    const r = await processPythonDir(pythonDir, { bump, dryRun });
    allChanges.push(...r.changes);
    if (r.runtimeChanged) { publishPython = true; versions.push(`${r.name}==${r.version}`); }
  }

  const anyRuntime = publishNpm || publishEmbed || publishPython;
  const anyChanged = allChanges.length > 0;
  const devOnly = anyChanged && !anyRuntime;
  const summary = anyChanged
    ? allChanges.map((c) => `- ${c}`).join("\n")
    : "All dependencies are up to date (within cooldown & 0 runtime advisories).";

  console.log(`=== Weekly dependency check (${dryRun ? "DRY RUN" : "LIVE"}, cooldown=${cooldownDays}d, bump=${bump}) ===`);
  console.log(summary);
  console.log(`publish_npm=${publishNpm} publish_embed=${publishEmbed} publish_python=${publishPython} dev_only=${devOnly}`);

  setOutput("any_changed", anyChanged);
  setOutput("publish_npm", publishNpm);
  setOutput("publish_embed", publishEmbed);
  setOutput("publish_python", publishPython);
  setOutput("dev_only_changed", devOnly);
  setOutput("versions", versions.join(", "));
  setOutput("summary", summary);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => { console.error(e.message); process.exit(1); });
}
