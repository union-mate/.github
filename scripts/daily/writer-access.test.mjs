import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { geminiWriter, pricesFor, projectOf, writerAccess } from "./writer.mjs";

const ACCOUNT = "articles@some-project.iam.gserviceaccount.com";
const answer = { candidates: [{ content: { parts: [{ text: "hi" }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 }, modelVersion: "gemini-3.8-flash" };
const spy = (status = 200, body = JSON.stringify(answer)) => {
  const seen = [];
  return { seen, fetch: async (url, init) => { seen.push({ url, ...init }); return new Response(body, { status }); } };
};
const ask = (w) => w.generate({ system: "S", user: "U", maxOutputTokens: 10, json: true });

test("with a key, the request is the same as before", async () => {
  const s = spy();
  await ask(geminiWriter({ ...writerAccess({ GEMINI_API_KEY: "k-123" }), fetch: s.fetch }));
  assert.equal(s.seen[0].url, "https://generativelanguage.googleapis.com/v1beta/models/gemini-flash-latest:generateContent");
  assert.deepEqual(s.seen[0].headers, { "content-type": "application/json", "x-goog-api-key": "k-123" });
});

test("signed in to Google, the same body goes to the project's endpoint with the run's token and no key", async () => {
  const key = spy(), google = spy();
  await ask(geminiWriter({ apiKey: "k-123", fetch: key.fetch }));
  // the key is set too: the sign-in wins and the key is never sent
  const access = writerAccess({ GEMINI_API_KEY: "k-123", GOOGLE_WRITER_ACCOUNT: ACCOUNT, GOOGLE_WRITER_TOKEN: "t-456" });
  const r = await ask(geminiWriter({ ...access, model: "gemini-3.8-flash", fetch: google.fetch }));
  assert.equal(google.seen[0].url, "https://aiplatform.googleapis.com/v1/projects/some-project/locations/global/publishers/google/models/gemini-3.8-flash:generateContent");
  assert.deepEqual(google.seen[0].headers, { "content-type": "application/json", authorization: "Bearer t-456" });
  assert.equal(google.seen[0].body, key.seen[0].body);
  assert.equal(r.text, "hi");
  await geminiWriter({ ...access, model: "gemini-3.8-flash", fetch: google.fetch }).generate({ system: "S", user: "U", maxOutputTokens: 10, thinkingLevel: "low" });
  assert.equal(JSON.parse(google.seen[1].body).generationConfig.thinkingConfig.thinkingLevel, "LOW");
});

test("a sign-in that gave no token stops the run and never falls back to the key", () => {
  assert.throws(() => writerAccess({ GEMINI_API_KEY: "k-123", GOOGLE_WRITER_ACCOUNT: ACCOUNT, GOOGLE_WRITER_TOKEN: "" }), /gave no token/);
  assert.throws(() => projectOf("articles@evil.example/x"), /not an address/);
  assert.equal(writerAccess({}), null);
  assert.throws(() => geminiWriter({}), /GEMINI_API_KEY is not set/);
});

test("a refused call does not show the token", async () => {
  const s = spy(403, "denied for t-456789");
  await assert.rejects(ask(geminiWriter({ token: "t-456789", project: "some-project", model: "gemini-3.8-flash", fetch: s.fetch })), (e) => /answered 403/.test(e.message) && !e.message.includes("t-456789") && e.notCharged);
});

test("the workflow: off by default, one way in, and a model with a known price", () => {
  const wf = readFileSync(new URL("../../.github/workflows/publish-articles.yml", import.meta.url), "utf8");
  for (const name of ["google_provider", "google_service_account"]) assert.match(wf, new RegExp(`      ${name}:\\n        description: .*\\n        type: string\\n        default: ""\\n`));
  const model = /google_model:\n.*\n.*\n        default: "([^"]+)"/.exec(wf)[1];
  assert.doesNotMatch(model, /latest/);
  assert.deepEqual(pricesFor(model), { inPerM: 1.5, outPerM: 7.5, explicit: false });
  assert.match(wf, /GEMINI_API_KEY: \$\{\{ inputs\.google_provider == '' && secrets\.GEMINI_API_KEY \|\| '' \}\}/);
  assert.match(wf, /if: inputs\.google_provider != '' && env\.DRY_RUN != '1'/);
  // stated in the reusable job, id-token: write would stop every caller that does not give it
  assert.doesNotMatch(wf, /^\s+id-token:/m);
});
