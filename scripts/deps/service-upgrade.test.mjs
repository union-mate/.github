import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  escapeGoModulePath,
  failureText,
  formatServiceSummary,
  npmInstall,
  parseDirSpecs,
  parseExtraEnv,
  parseGovulncheckStream,
  parseJsonStream,
  pickGoUpgrade,
  scriptsFor,
  unlockTogether,
} from "./service-upgrade.mjs";

const DAY = 86_400_000;
const NOW = Date.parse("2026-12-21T00:00:00Z");

test("escapeGoModulePath encodes uppercase letters per Go module proxy spec", () => {
  assert.equal(escapeGoModulePath("github.com/Azure/azure-sdk-for-go"), "github.com/!azure/azure-sdk-for-go");
  assert.equal(escapeGoModulePath("cloud.google.com/go/firestore"), "cloud.google.com/go/firestore");
});

test("parseJsonStream parses multi-line concatenated JSON objects including braces in strings", () => {
  const raw = `
{
  "Path": "example.com/a",
  "Summary": "contains {braces} and \\"quotes\\""
}
{
  "Path": "example.com/b",
  "Version": "v1.2.3"
}
`;
  const parsed = parseJsonStream(raw);
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].Path, "example.com/a");
  assert.equal(parsed[0].Summary, 'contains {braces} and "quotes"');
  assert.equal(parsed[1].Version, "v1.2.3");
});

test("parseGovulncheckStream extracts reachable findings and deduplicates by OSV + module", () => {
  const raw = `
{"osv":{"id":"GO-2026-1234","summary":"HTTP smuggling in x/net"}}
{"finding":{"osv":"GO-2026-1234","fixed_version":"v0.66.0","trace":[{"module":"golang.org/x/net","version":"v0.65.0"}]}}
{"finding":{"osv":"GO-2026-1234","fixed_version":"v0.66.0","trace":[{"module":"golang.org/x/net","version":"v0.65.0"}]}}
{"osv":{"id":"GO-2026-9999","summary":"crypto/tls issue"}}
{"finding":{"osv":"GO-2026-9999","fixed_version":"go1.26.13","trace":[{"module":"stdlib","version":"go1.26.12"}]}}
`;
  const res = parseGovulncheckStream(raw);
  assert.equal(res.findings.length, 2);
  assert.deepEqual([...res.vulnModules].sort(), ["golang.org/x/net", "stdlib"]);
  assert.equal(res.findings[0].fixedVersion, "v0.66.0");
  assert.equal(res.findings[1].module, "stdlib");
});

test("pickGoUpgrade enforces 5-day cooldown, skips indirect/prerelease/replace on routine runs", () => {
  const oldTime = new Date(NOW - 7 * DAY).toISOString();
  const freshTime = new Date(NOW - 1 * DAY).toISOString();

  // Direct, older than 5 days -> upgrade
  assert.deepEqual(
    pickGoUpgrade(
      { Path: "google.golang.org/grpc", Version: "v1.86.0", Update: { Version: "v1.86.2", Time: oldTime } },
      { nowMs: NOW, cooldownDays: 5 },
    ),
    { path: "google.golang.org/grpc", from: "v1.86.0", to: "v1.86.2", indirect: false, security: false },
  );

  // Direct, fresher than 5 days -> blocked by cooldown
  assert.equal(
    pickGoUpgrade(
      { Path: "google.golang.org/grpc", Version: "v1.86.0", Update: { Version: "v1.86.2", Time: freshTime } },
      { nowMs: NOW, cooldownDays: 5 },
    ),
    null,
  );

  // Indirect on routine run -> skipped
  assert.equal(
    pickGoUpgrade(
      { Path: "golang.org/x/net", Version: "v0.65.0", Indirect: true, Update: { Version: "v0.66.0", Time: oldTime } },
      { nowMs: NOW, cooldownDays: 5 },
    ),
    null,
  );

  // Prerelease -> skipped on routine run
  assert.equal(
    pickGoUpgrade(
      { Path: "example.com/lib", Version: "v1.0.0", Update: { Version: "v1.1.0-rc.1", Time: oldTime } },
      { nowMs: NOW, cooldownDays: 5 },
    ),
    null,
  );

  // Replaced module -> never touched
  assert.equal(
    pickGoUpgrade(
      { Path: "example.com/lib", Version: "v1.0.0", Replace: { Path: "../lib" }, Update: { Version: "v1.1.0", Time: oldTime } },
      { nowMs: NOW, cooldownDays: 5 },
    ),
    null,
  );
});

test("pickGoUpgrade bypasses cooldown immediately and includes indirect modules on securityFix", () => {
  const freshTime = new Date(NOW - 1 * DAY).toISOString();
  assert.deepEqual(
    pickGoUpgrade(
      { Path: "golang.org/x/net", Version: "v0.65.0", Indirect: true, Update: { Version: "v0.66.0", Time: freshTime } },
      { nowMs: NOW, cooldownDays: 5, securityFix: true },
    ),
    { path: "golang.org/x/net", from: "v0.65.0", to: "v0.66.0", indirect: true, security: true },
  );
});

test("parseDirSpecs parses multiline/comma specs and preserves colon inside script names like test:unit", () => {
  const raw = `
    # Console packages
    portal:typecheck+test+build
    portal/functions:build+test:unit
    site:build+test
  `;
  assert.deepEqual(parseDirSpecs(raw), [
    { dir: "portal", scripts: ["typecheck", "test", "build"] },
    { dir: "portal/functions", scripts: ["build", "test:unit"] },
    { dir: "site", scripts: ["build", "test"] },
  ]);
  assert.deepEqual(parseDirSpecs("."), [{ dir: ".", scripts: null }]);
});

test("scriptsFor runs the named scripts, the usual ones when none are named, and nothing for a dir marked none", () => {
  const pkg = { scripts: { build: "x", test: "y", smoke: "z" } };
  assert.deepEqual(scriptsFor({ dir: "a", scripts: ["smoke"] }, pkg), ["smoke"]);
  assert.deepEqual(scriptsFor({ dir: "a", scripts: null }, pkg), ["build", "test"]);
  assert.deepEqual(scriptsFor(parseDirSpecs("a:none")[0], pkg), []);
});

test("formatServiceSummary names the dirs whose upgrades were not tested", () => {
  const summary = formatServiceSummary({ changes: ["node:a: x 1 -> 2 (runtime)"], remaining: [], untested: ["node:a"], cooldownDays: 5, dryRun: false });
  assert.match(summary, /### Not tested by this job[^#]*- node:a/);
});

test("formatServiceSummary includes staging checklist on live changes and surfaces remaining advisories", () => {
  const live = formatServiceSummary({
    changes: ["go: google.golang.org/grpc v1.86.0 -> v1.86.2 (direct)"],
    remaining: ["go: GO-2026-9999 in stdlib (fix: go1.26.13)"],
    cooldownDays: 5,
    dryRun: false,
  });
  assert.match(live, /### Dependency & Security Updates/);
  assert.match(live, /### Remaining Advisories/);
  assert.match(live, /deploy to \*\*staging\*\* first/);

  const dry = formatServiceSummary({ changes: [], remaining: [], cooldownDays: 5, dryRun: true });
  assert.match(dry, /All dependencies are up to date/);
  assert.doesNotMatch(dry, /Deployment Checklist/);
});

test("parseExtraEnv parses KEY=VALUE lines, preserves = in values, and skips comments/invalid keys", () => {
  const parsed = parseExtraEnv(`
    # timezone for snapshot tests
    TZ=Asia/Tokyo
    NEXT_PUBLIC_APP_ID=1:1:web:1
    EQU=a=b=c
    123BAD=nope
    NO_EQUALS_LINE
  `);
  assert.deepEqual(parsed, {
    TZ: "Asia/Tokyo",
    NEXT_PUBLIC_APP_ID: "1:1:web:1",
    EQU: "a=b=c",
  });
});

test("a long failed output shows the failing tests and the end, not everything", () => {
  const out = [...Array.from({ length: 3000 }, (_, i) => `ok ${i + 1} - fine`), "not ok 3001 - broken", "  error: 'why'", ...Array.from({ length: 500 }, (_, i) => `ok ${i} - later`)].join("\n");
  const text = failureText(out);
  assert.match(text, /^not ok 3001 - broken\n  error: 'why'/);
  assert.match(text, /ok 499 - later$/);
  assert.ok(text.length < 5000);
  assert.equal(failureText("short"), "short");
});

// The lock file of a family that moves in step, as @tiptap does: each package asks for exactly the same version of the others.
const family = () => ({
  packages: {
    "": { dependencies: { "@fam/core": "^1.0.1", "@fam/kit": "^1.0.1", other: "^2.0.0" } },
    "node_modules/@fam/core": { version: "1.0.0", peerDependencies: { "@fam/pm": "1.0.0" } },
    "node_modules/@fam/kit": { version: "1.0.0", dependencies: { "@fam/bold": "1.0.0" } },
    "node_modules/@fam/bold": { version: "1.0.0", peerDependencies: { "@fam/core": "1.0.0" } },
    "node_modules/@fam/deep": { version: "1.0.0", peerDependencies: { "@fam/bold": "1.0.0" } },
    "node_modules/kit/node_modules/@fam/core": { version: "0.9.0" },
    "node_modules/loose": { version: "3.0.0", peerDependencies: { "@fam/core": "^1.0.0" } },
    "node_modules/other": { version: "2.0.0" },
  },
});

test("unlockTogether lets go of the upgraded packages and those tied to exactly their old version, and of nothing else", () => {
  const lock = family();
  assert.equal(unlockTogether(lock, ["@fam/core", "@fam/kit"]), 5);
  assert.deepEqual(Object.keys(lock.packages), ["", "node_modules/loose", "node_modules/other"]);
});

test("npmInstall unlocks a family once when npm cannot resolve it, and reports any other failure as it is", () => {
  const dir = mkdtempSync(join(tmpdir(), "npm-install-"));
  const lockPath = join(dir, "package-lock.json");
  const start = () => writeFileSync(lockPath, JSON.stringify(family()));
  const npm = (...answers) => {
    const calls = [];
    return { calls, run: (cmd, args) => { calls.push([cmd, ...args].join(" ")); const a = answers.shift(); if (a) throw new Error(a); } };
  };

  start();
  const fine = npm(null);
  npmInstall(dir, ["@fam/core"], {}, fine.run);
  assert.equal(fine.calls.length, 1);
  assert.ok(JSON.parse(readFileSync(lockPath, "utf8")).packages["node_modules/@fam/core"], "a lock file that works is left alone");

  const family2 = npm("npm error code ERESOLVE", null);
  npmInstall(dir, ["@fam/core"], {}, family2.run);
  assert.equal(family2.calls.length, 2);
  assert.equal(family2.calls.some((c) => /force|legacy-peer-deps/.test(c)), false, "a real conflict must stay an error");
  assert.equal(JSON.parse(readFileSync(lockPath, "utf8")).packages["node_modules/@fam/bold"], undefined);

  start();
  assert.throws(() => npmInstall(dir, ["@fam/core"], {}, npm("npm error code ERESOLVE", "npm error code ERESOLVE").run), /ERESOLVE/);
  start();
  const other = npm("npm error code E404");
  assert.throws(() => npmInstall(dir, ["@fam/core"], {}, other.run), /E404/);
  assert.equal(other.calls.length, 1);
});
