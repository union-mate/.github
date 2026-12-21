import { test } from "node:test";
import assert from "node:assert/strict";
import { proseOnly, repairProblems } from "./write.mjs";

test("back-translation compares prose only: code blocks (and their comments) are left out", () => {
  const md = "Intro line.\n\n```ts\n// 日本語のコメント\nconst a = 1;\n```\n\nOutro line.";
  const out = proseOnly(md);
  assert.match(out, /Intro line\./);
  assert.match(out, /Outro line\./);
  assert.doesNotMatch(out, /日本語|const a/);
});

test("a too-short article's repair names a word target above the floor", () => {
  const p = repairProblems(["length: too short: 548 words of text (600 at least)", "links: x"]);
  assert.ok(p.some((s) => /700/.test(s) && /words/.test(s)), p.join(" | "));
  assert.ok(p.includes("links: x"));
  assert.deepEqual(repairProblems(["links: x"]), ["links: x"]);
});
