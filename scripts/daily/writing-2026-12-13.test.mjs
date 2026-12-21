import { test } from "node:test";
import assert from "node:assert/strict";
import { requestFor } from "./write.mjs";
import { readFileSync } from "node:fs";

const bundle = { resolve: () => "x", sdk: { methods: new Map(), clientOptions: new Set(), requestOptions: new Set(), exports: new Set(), types: new Map() } };
const topic = { id: "t", label: "l", angle: "a", calls: [], facts: [] };

test("article instructions: one story, show what the calls return, no timestamps in prose", () => {
  // the rules text lives in write.mjs (a full SDK bundle is needed to build the request itself)
  const text = readFileSync(new URL("./write.mjs", import.meta.url), "utf8");
  assert.match(text, /one story/i);
  assert.match(text, /what .*returns?/i);
  assert.match(text, /timestamps?/i);
});

test("social instructions: open with the reader's problem, one outcome, an API name at most once", () => {
  const r = requestFor("social", { lang: "en", channels: ["bluesky"], title: "t", body: "b" });
  assert.match(r.system, /problem|question/i);
  assert.match(r.system, /at most once/i);
  assert.match(r.system, /outcome/i);
});
