#!/usr/bin/env node
/**
 * Org-level weekly dependency & security upgrade engine for union-mate production service repos.
 *
 * Supports Go modules (GO_DIRS) and Node/TS service packages (NODE_DIRS), zero hardcoding:
 *   - Enforces a supply-chain cooldown (default COOLDOWN_DAYS=5) on normal updates so newly
 *     published compromised packages/modules are never auto-ingested.
 *   - Active security advisories (govulncheck / npm audit) bypass cooldown immediately.
 *   - Runs full verification gates (`go vet` + `go test -race ./...` + `govulncheck`, and
 *     configured Node scripts `typecheck` / `build` / `test` + `npm audit --omit=dev`).
 *   - Production safety: caller workflow ALWAYS opens/updates a PR (`chore/weekly-deps`) and
 *     NEVER pushes directly to the default branch or auto-deploys production.
 */
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { compareSemver, parseSemver, pickNpmUpgrade } from "./upgrade.mjs";

/**
 * Escapes uppercase letters in a Go module path per the Go module proxy protocol
 * (e.g. "github.com/Azure/go-sdk" -> "github.com/!azure/go-sdk").
 */
export function escapeGoModulePath(modPath) {
  return String(modPath ?? "").replace(/[A-Z]/g, (ch) => `!${ch.toLowerCase()}`);
}

/**
 * Parses a stream of concatenated JSON objects (such as `go list -m -u -json all`
 * or `govulncheck -json ./...`) into an array of parsed JS objects.
 */
export function parseJsonStream(text) {
  const out = [];
  const src = String(text ?? "");
  let depth = 0;
  let inString = false;
  let escaped = false;
  let start = -1;

  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      if (depth === 0) start = i;
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth === 0 && start !== -1) {
        const chunk = src.slice(start, i + 1);
        try {
          out.push(JSON.parse(chunk));
        } catch {
          /* skip malformed fragment */
        }
        start = -1;
      }
    }
  }
  return out;
}

/**
 * Extracts reachable vulnerability findings and affected module names from `govulncheck -json`.
 */
export function parseGovulncheckStream(text) {
  const objs = parseJsonStream(text);
  const osvById = new Map();
  for (const obj of objs) {
    if (obj?.osv?.id) osvById.set(obj.osv.id, obj.osv);
  }
  const seen = new Set();
  const findings = [];
  const vulnModules = new Set();

  for (const obj of objs) {
    const f = obj?.finding;
    if (!f?.osv) continue;
    const mod = f.trace?.[0]?.module || "unknown";
    const key = `${f.osv}::${mod}`;
    if (seen.has(key)) continue;
    seen.add(key);
    vulnModules.add(mod);
    const meta = osvById.get(f.osv);
    findings.push({
      id: f.osv,
      module: mod,
      fixedVersion: f.fixed_version || "",
      summary: meta?.summary || "",
    });
  }
  return { findings, vulnModules };
}

/**
 * Evaluates a `go list -m -u -json all` module object against our cooldown and security rules.
 * Normal updates apply only to direct dependencies with tagged semver releases older than
 * `cooldownDays`. Active `securityFix` advisories bypass cooldown and include indirect modules.
 */
export function pickGoUpgrade(modObj, { nowMs = Date.now(), cooldownDays = 5, securityFix = false, proxyTime = "" } = {}) {
  if (!modObj || modObj.Main || modObj.Replace) return null;
  const upd = modObj.Update;
  if (!upd?.Version || upd.Version === modObj.Version) return null;
  if (modObj.Indirect && !securityFix) return null;

  const curRaw = String(modObj.Version ?? "").replace(/^v/, "");
  const updRaw = String(upd.Version ?? "").replace(/^v/, "");
  const updSemver = parseSemver(updRaw);
  const curSemver = parseSemver(curRaw);

  if (!securityFix) {
    if (!updSemver) return null; // skip prereleases and pseudo-versions on routine weekly runs
    if (curSemver && compareSemver(updSemver, curSemver) <= 0) return null;
    const pubMs = Date.parse(upd.Time || proxyTime || "");
    const cutoffMs = nowMs - cooldownDays * 86_400_000;
    if (!Number.isFinite(pubMs) || pubMs > cutoffMs) return null;
  } else if (curSemver && updSemver && compareSemver(updSemver, curSemver) <= 0) {
    return null;
  }

  return {
    path: modObj.Path,
    from: modObj.Version,
    to: upd.Version,
    indirect: Boolean(modObj.Indirect),
    security: Boolean(securityFix),
  };
}

/**
 * Parses comma- or newline-separated directory specifications.
 * Each entry is either `dir` or `dir:script1+script2` (split on the first colon so
 * npm script names containing colons like `test:unit` are preserved verbatim).
 * `dir:none` upgrades and audits a dir without running its scripts, for checks GitHub's machines can't run.
 */
export function parseDirSpecs(raw) {
  const entries = String(raw ?? "")
    .split(/[\n,]+/)
    .map((s) => s.trim())
    .filter((s) => s && !s.startsWith("#"));
  return entries.map((entry) => {
    const idx = entry.indexOf(":");
    if (idx === -1) return { dir: entry, scripts: null };
    const dir = entry.slice(0, idx).trim();
    const scripts = entry
      .slice(idx + 1)
      .split("+")
      .map((s) => s.trim())
      .filter(Boolean);
    return { dir, scripts: scripts.length ? scripts : null };
  });
}

/**
 * Parses newline-separated `KEY=VALUE` environment variable overrides (ignoring
 * blank lines, `#` comments, and invalid identifier keys).
 */
export function parseExtraEnv(raw) {
  const out = {};
  for (const line of String(raw ?? "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    out[key] = trimmed.slice(eq + 1);
  }
  return out;
}

/** What to show of a failed command: the failing tests with a few lines each, then the end. All of it can be cut off in the log. */
export function failureText(output, { failures = 20, after = 14, tail = 60 } = {}) {
  const lines = String(output ?? "").split("\n");
  if (lines.length <= 200) return lines.join("\n");
  const failed = lines.flatMap((l, i) => (/^\s*(not ok\b|✖|FAIL\b|--- FAIL)/.test(l) ? [i] : [])).slice(0, failures);
  const shown = failed.map((i) => lines.slice(i, i + after).join("\n"));
  return [...shown, `(last ${tail} of ${lines.length} lines)`, ...lines.slice(-tail)].join("\n");
}

function run(cmd, args, cwd, { allowFailure = false, env = {} } = {}) {
  try {
    return {
      ok: true,
      stdout: execFileSync(cmd, args, {
        cwd,
        encoding: "utf8",
        env: { ...process.env, ...env },
        maxBuffer: 64 * 1024 * 1024,
        stdio: ["ignore", "pipe", "pipe"],
      }),
      stderr: "",
    };
  } catch (e) {
    if (!allowFailure) {
      throw new Error(`Command failed (${cmd} ${args.join(" ")} in ${cwd}): ${failureText([e.stdout, e.stderr].filter(Boolean).join("\n") || e.message)}`);
    }
    return { ok: false, stdout: String(e.stdout ?? ""), stderr: String(e.stderr ?? "") };
  }
}

async function fetchJson(url) {
  const res = await fetch(url, { headers: { accept: "application/json" } });
  if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${url}`);
  return res.json();
}

async function fetchGoProxyTime(modPath, version) {
  const escaped = escapeGoModulePath(modPath);
  const url = `https://proxy.golang.org/${escaped}/@v/${encodeURIComponent(version)}.info`;
  try {
    const info = await fetchJson(url);
    return String(info?.Time ?? "");
  } catch {
    return "";
  }
}

async function processGoDir(dir, { cooldownDays, dryRun, nowMs, testArgs, extraEnv }) {
  const abs = resolve(dir);
  const label = dir === "." ? "go" : `go:${dir}`;
  const modFile = join(abs, "go.mod");
  if (!existsSync(modFile)) throw new Error(`${abs}: missing go.mod`);

  const goEnv = { ...extraEnv, GOTOOLCHAIN: "auto" };
  const changes = [];
  let hasSecurityFixes = false;

  // 1. Pre-upgrade vulnerability scan via govulncheck (if available)
  const preVulnRun = run("govulncheck", ["-json", "./..."], abs, { allowFailure: true, env: goEnv });
  const preVuln = parseGovulncheckStream(preVulnRun.stdout);

  // 2. Discover candidate updates via `go list -m -u -json all`
  const listRun = run("go", ["list", "-m", "-u", "-json", "all"], abs, { env: goEnv });
  const mods = parseJsonStream(listRun.stdout);

  const picked = [];
  for (const mod of mods) {
    if (!mod?.Update?.Version || mod.Main || mod.Replace) continue;
    const isSec = preVuln.vulnModules.has(mod.Path);
    if (mod.Indirect && !isSec) continue;
    let proxyTime = mod.Update.Time || "";
    if (!proxyTime && !isSec) {
      proxyTime = await fetchGoProxyTime(mod.Path, mod.Update.Version);
    }
    const upgrade = pickGoUpgrade(mod, { nowMs, cooldownDays, securityFix: isSec, proxyTime });
    if (upgrade) picked.push(upgrade);
  }

  for (const u of picked) {
    const tags = [u.indirect ? "indirect" : "direct", ...(u.security ? ["security"] : [])].join(", ");
    changes.push(`${label}: ${u.path} ${u.from} -> ${u.to} (${tags})`);
    if (u.security) hasSecurityFixes = true;
  }

  if (!dryRun && picked.length > 0) {
    const targets = picked.map((u) => `${u.path}@${u.to}`);
    run("go", ["get", ...targets], abs, { env: goEnv });
    run("go", ["mod", "tidy"], abs, { env: goEnv });
  }

  // 3. Verification gates: go vet + go test + post-upgrade govulncheck
  run("go", ["vet", "./..."], abs, { env: goEnv });
  run("go", ["test", ...testArgs], abs, { env: goEnv });

  const postVulnRun = dryRun && picked.length === 0
    ? preVulnRun
    : run("govulncheck", ["-json", "./..."], abs, { allowFailure: true, env: goEnv });
  const postVuln = parseGovulncheckStream(postVulnRun.stdout);
  const remaining = postVuln.findings.map(
    (f) => `${label}: ${f.id} in ${f.module}${f.fixedVersion ? ` (fix: ${f.fixedVersion})` : ""}${f.summary ? ` — ${f.summary}` : ""}`,
  );

  return { changes, hasSecurityFixes, remaining };
}

function parseNpmAuditVulns(stdout) {
  const vulnNames = new Set();
  const advisories = [];
  try {
    const data = JSON.parse(stdout || "{}");
    for (const [name, info] of Object.entries(data.vulnerabilities ?? {})) {
      const sev = String(info?.severity ?? "").toLowerCase();
      if (!["moderate", "high", "critical"].includes(sev)) continue;
      vulnNames.add(name);
      advisories.push(`${name} (${sev})`);
    }
  } catch {
    /* ignore unparseable audit output */
  }
  return { vulnNames, advisories };
}

function lockSnapshot(cwd) {
  const lockPath = join(cwd, "package-lock.json");
  return existsSync(lockPath) ? readFileSync(lockPath, "utf8") : "";
}

/**
 * Lets go of `names` in a lock file, and of every package tied to exactly their locked version, so npm can move them
 * together. Families such as @tiptap ask for exactly the same version of each other: with the old ones still locked, npm
 * calls the upgrade a conflict (ERESOLVE). Everything else stays locked. Returns how many entries were let go.
 */
export function unlockTogether(lock, names) {
  const packages = lock.packages ?? {};
  const nameOf = (path) => path.split("node_modules/").at(-1);
  const free = new Set(names);
  for (let before = -1; before !== free.size; ) {
    before = free.size;
    for (const [path, entry] of Object.entries(packages)) {
      const tied = Object.entries(entry.peerDependencies ?? {}).some(([peer, range]) => free.has(peer) && parseSemver(range));
      if (path && tied) free.add(nameOf(path));
    }
  }
  const gone = Object.keys(packages).filter((path) => path && free.has(nameOf(path)));
  for (const path of gone) delete packages[path];
  return gone.length;
}

/** `npm install` after package.json changed. A family that has to move together gets one more try; a real conflict still fails. */
export function npmInstall(cwd, names, env = {}, runner = run) {
  const install = () => runner("npm", ["install", "--no-audit", "--no-fund"], cwd, { env });
  try {
    install();
  } catch (e) {
    const lockPath = join(cwd, "package-lock.json");
    if (!/ERESOLVE/.test(e.message) || !existsSync(lockPath)) throw e;
    const lock = JSON.parse(readFileSync(lockPath, "utf8"));
    if (!unlockTogether(lock, names)) throw e;
    writeFileSync(lockPath, JSON.stringify(lock, null, 2) + "\n");
    // the installed copies would hold the old versions in place as well
    rmSync(join(cwd, "node_modules"), { recursive: true, force: true });
    install();
  }
}

/** The package scripts that must pass after an upgrade: the named ones, or the usual three where they exist. */
export function scriptsFor(spec, pkg) {
  if (spec.scripts?.length === 1 && spec.scripts[0] === "none") return [];
  return spec.scripts ?? ["typecheck", "build", "test"].filter((s) => Boolean(pkg.scripts?.[s]));
}

async function processNodeDir(spec, { cooldownDays, dryRun, nowMs, extraEnv }) {
  const abs = resolve(spec.dir);
  const label = spec.dir === "." ? "node" : `node:${spec.dir}`;
  const pkgPath = join(abs, "package.json");
  if (!existsSync(pkgPath)) throw new Error(`${abs}: missing package.json`);
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
  const changes = [];
  let hasSecurityFixes = false;

  run("npm", ["ci", "--no-audit", "--no-fund"], abs, { env: extraEnv });
  const beforeLock = lockSnapshot(abs);
  const preAudit = run("npm", ["audit", "--json"], abs, { allowFailure: true, env: extraEnv });
  const { vulnNames: vuln } = parseNpmAuditVulns(preAudit.stdout);

  const upgraded = [];
  for (const section of ["dependencies", "devDependencies"]) {
    const deps = pkg[section] ?? {};
    for (const [name, verSpec] of Object.entries(deps)) {
      const isSecurity = vuln.has(name);
      let meta;
      try {
        meta = await fetchJson(`https://registry.npmjs.org/${encodeURIComponent(name)}`);
      } catch (e) {
        console.warn(`[${label}] skipping registry lookup for ${name}: ${e.message}`);
        continue;
      }
      const picked = pickNpmUpgrade(verSpec, meta, { nowMs, cooldownDays, securityFix: isSecurity });
      if (!picked) continue;
      deps[name] = picked.to;
      upgraded.push(name);
      const scope = section === "dependencies" ? "runtime" : "dev";
      changes.push(`${label}: ${name} ${picked.from} -> ${picked.to} (${scope}${isSecurity ? ", security" : ""})`);
      if (isSecurity) hasSecurityFixes = true;
    }
  }

  if (!dryRun) {
    if (upgraded.length > 0) {
      writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + "\n");
      npmInstall(abs, upgraded, extraEnv);
    }
    if (vuln.size > 0) {
      run("npm", ["audit", "fix", "--no-audit", "--no-fund"], abs, { allowFailure: true, env: extraEnv });
    }
    const afterLock = lockSnapshot(abs);
    if (afterLock !== beforeLock && upgraded.length === 0) {
      changes.push(`${label}: updated transitive dependencies via npm audit fix`);
      hasSecurityFixes = true;
    }
  }

  const scriptsToRun = scriptsFor(spec, pkg);
  for (const script of scriptsToRun) {
    if (!pkg.scripts?.[script]) {
      throw new Error(`${label}: configured verification script "${script}" not found in package.json`);
    }
    if (script === "test") run("npm", ["test"], abs, { env: extraEnv });
    else run("npm", ["run", script], abs, { env: extraEnv });
  }

  const postAudit = run("npm", ["audit", "--omit=dev", "--audit-level=moderate", "--json"], abs, { allowFailure: true, env: extraEnv });
  const { advisories } = parseNpmAuditVulns(postAudit.stdout);
  const remaining = advisories.map((a) => `${label}: ${a}`);

  const untested = changes.length > 0 && scriptsToRun.length === 0 ? [label] : [];
  return { changes, hasSecurityFixes, remaining, untested };
}

/** Formats the Markdown PR / workflow summary. */
export function formatServiceSummary({ changes, remaining, untested = [], cooldownDays, dryRun }) {
  const lines = [];
  if (changes.length > 0) {
    lines.push("### Dependency & Security Updates");
    for (const c of changes) lines.push(`- ${c}`);
  } else {
    lines.push(`All dependencies are up to date (cooldown: ${cooldownDays}d).`);
  }
  if (remaining.length > 0) {
    lines.push("", "### Remaining Advisories (Manual Review Required)");
    for (const r of remaining) lines.push(`- ${r}`);
  }
  if (untested.length > 0) {
    lines.push("", "### Not tested by this job (run their own checks before merging)");
    for (const u of untested) lines.push(`- ${u}`);
  }
  if (!dryRun && changes.length > 0) {
    lines.push(
      "",
      "### Deployment Checklist",
      "- [ ] Review dependency diff and CI verification logs",
      "- [ ] Merge PR and deploy to **staging** first",
      "- [ ] Promote to **production** only after staging verification & owner approval",
    );
  }
  return lines.join("\n");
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
  const goSpecs = parseDirSpecs(process.env.GO_DIRS ?? "");
  const nodeSpecs = parseDirSpecs(process.env.NODE_DIRS ?? "");
  const cooldownDays = Number(process.env.COOLDOWN_DAYS ?? "5");
  const dryRun = process.env.DRY_RUN === "1" || process.env.DRY_RUN === "true";
  const extraEnv = parseExtraEnv(process.env.EXTRA_ENV ?? "");
  const testArgs = String(process.env.GO_TEST_ARGS ?? "-race -timeout 25m ./...")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  const nowMs = Date.now();

  if (!Number.isFinite(cooldownDays) || cooldownDays < 0) {
    throw new Error(`Invalid COOLDOWN_DAYS: ${cooldownDays}`);
  }
  if (goSpecs.length === 0 && nodeSpecs.length === 0) {
    throw new Error("At least one of GO_DIRS or NODE_DIRS must be configured.");
  }

  const allChanges = [];
  const allRemaining = [];
  const allUntested = [];
  let hasSecurityFixes = false;

  for (const spec of goSpecs) {
    const r = await processGoDir(spec.dir, { cooldownDays, dryRun, nowMs, testArgs, extraEnv });
    allChanges.push(...r.changes);
    allRemaining.push(...r.remaining);
    if (r.hasSecurityFixes) hasSecurityFixes = true;
  }

  for (const spec of nodeSpecs) {
    const r = await processNodeDir(spec, { cooldownDays, dryRun, nowMs, extraEnv });
    allChanges.push(...r.changes);
    allRemaining.push(...r.remaining);
    allUntested.push(...r.untested);
    if (r.hasSecurityFixes) hasSecurityFixes = true;
  }

  const anyChanged = allChanges.length > 0;
  const summary = formatServiceSummary({
    changes: allChanges,
    remaining: allRemaining,
    untested: allUntested,
    cooldownDays,
    dryRun,
  });

  console.log(`=== Weekly service dependency check (${dryRun ? "DRY RUN" : "LIVE"}, cooldown=${cooldownDays}d) ===`);
  console.log(summary);
  console.log(`any_changed=${anyChanged} has_security_fixes=${hasSecurityFixes} remaining_vulns=${allRemaining.length}`);

  setOutput("any_changed", anyChanged);
  setOutput("has_security_fixes", hasSecurityFixes);
  setOutput("remaining_vulns", allRemaining.length);
  setOutput("summary", summary);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    console.error(e.message);
    process.exitCode = 1; // not exit(): that can drop text still being written
  });
}
