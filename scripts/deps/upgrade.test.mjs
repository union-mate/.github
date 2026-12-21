import { test } from "node:test";
import assert from "node:assert/strict";
import { applyPythonFixBound, bumpSemver, pickNpmUpgrade } from "./upgrade.mjs";

const DAY = 86_400_000;
const NOW = Date.parse("2026-12-21T00:00:00Z");

test("bumpSemver supports patch and minor bumps cleanly", () => {
  assert.equal(bumpSemver("0.2.0", "patch"), "0.2.1");
  assert.equal(bumpSemver("0.2.0", "minor"), "0.3.0");
  assert.equal(bumpSemver("1.4.9", "patch"), "1.4.10");
  assert.throws(() => bumpSemver("0.2.0-beta.1", "patch"));
});

test("pickNpmUpgrade enforces 5-day cooldown on normal updates and stays within compatible major", () => {
  const reg = {
    versions: { "1.0.0": {}, "1.2.0": {}, "1.3.0": {}, "1.4.0-rc.1": {}, "2.0.0": {} },
    time: {
      "1.0.0": new Date(NOW - 30 * DAY).toISOString(),
      "1.2.0": new Date(NOW - 6 * DAY).toISOString(),
      "1.3.0": new Date(NOW - 2 * DAY).toISOString(),
      "1.4.0-rc.1": new Date(NOW - 10 * DAY).toISOString(),
      "2.0.0": new Date(NOW - 10 * DAY).toISOString(),
    },
  };
  assert.deepEqual(pickNpmUpgrade("^1.0.0", reg, { nowMs: NOW, cooldownDays: 5 }), {
    from: "^1.0.0",
    to: "^1.2.0",
    version: "1.2.0",
  });
  assert.equal(pickNpmUpgrade("1.0.0", reg, { nowMs: NOW, cooldownDays: 5 }), null);
});

test("pickNpmUpgrade bypasses cooldown immediately for security fixes", () => {
  const reg = {
    versions: { "1.0.0": {}, "1.3.0": {} },
    time: {
      "1.0.0": new Date(NOW - 30 * DAY).toISOString(),
      "1.3.0": new Date(NOW - 1 * DAY).toISOString(),
    },
  };
  assert.deepEqual(pickNpmUpgrade("^1.0.0", reg, { nowMs: NOW, cooldownDays: 5, securityFix: true }), {
    from: "^1.0.0",
    to: "^1.3.0",
    version: "1.3.0",
  });
  assert.deepEqual(pickNpmUpgrade("1.0.0", reg, { nowMs: NOW, cooldownDays: 5, securityFix: true }), {
    from: "1.0.0",
    to: "1.3.0",
    version: "1.3.0",
  });
});

test("pickNpmUpgrade respects 0.x minor compatibility for ^0.17.0", () => {
  const reg = {
    versions: { "0.17.0": {}, "0.17.3": {}, "0.18.0": {} },
    time: {
      "0.17.0": new Date(NOW - 30 * DAY).toISOString(),
      "0.17.3": new Date(NOW - 10 * DAY).toISOString(),
      "0.18.0": new Date(NOW - 10 * DAY).toISOString(),
    },
  };
  assert.deepEqual(pickNpmUpgrade("^0.17.0", reg, { nowMs: NOW, cooldownDays: 5 }), {
    from: "^0.17.0",
    to: "^0.17.3",
    version: "0.17.3",
  });
});

test("applyPythonFixBound raises minimum floor while preserving upper bound", () => {
  assert.equal(applyPythonFixBound("httpx2>=2.13.1,<3", "2.18.2"), "httpx2>=2.18.2,<3");
  assert.equal(applyPythonFixBound("httpx2>=2.18.2,<3", "2.18.1"), null);
  assert.equal(applyPythonFixBound("attrs>=22.2.0", "26.1.1"), "attrs>=26.1.1");
});
