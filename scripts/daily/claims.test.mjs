// The strict claim check, the review of held articles, and posting only when a page is live: offline.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadProductBundle } from "./bundle.mjs";
import { checkDay, checkItem, shapeProblems } from "./check.mjs";
import { claimProblems, claimsSha, evidenceText, judge, sentencesOf, statementsOf } from "./claims.mjs";
import { loadProductConfig } from "./products.mjs";
import { publishDay } from "./publish.mjs";
import { itemText, loadItems } from "./record.mjs";
import { makeReviewBranch, waiting } from "./review.mjs";
import { requestFor, writeDay } from "./write.mjs";
import { CostMeter, fakeWriter } from "./writer.mjs";

let dir, bundle, product;
const DATE = "2026-12-28";
const TOPIC = { id: "next-item", use_case: "u", label: "Workers", angle_title: "One item per worker", angle: "Take the next item.", endpoints: ["POST /tracker/v1/items/assign-next"], facts: ["product#"], search: "queue for workers" };
const config = (extra = {}) => ({ id: "claims-demo", name: "Project Mate", tagline: "a shared board", langs: ["en", "ja"], codeMode: "rest-http", apiBase: "https://projects.ai-no-te.io", site: "https://projectmate.ai-no-te.io", blogSite: "https://projectmate.ai-no-te.io", requireLanguageGate: false, ...extra });
const load = (extra) => { writeFileSync(join(dir, "blog", "product.json"), JSON.stringify(config(extra))); const p = loadProductConfig(join(dir, "blog", "product.json")); return { product: p, bundle: loadProductBundle(dir, p) }; };

before(() => {
  dir = mkdtempSync(join(tmpdir(), "claims-"));
  mkdirSync(join(dir, "blog", "facts"), { recursive: true });
  const f = (n, x) => writeFileSync(join(dir, "blog", "facts", n), JSON.stringify(x));
  f("product.json", { overview: { name: "Project Mate", guarantee: "Two workers are never given the same item." }, headers: ["AINS-Actor", "AINS-Session"], error_details: ["lease_until", "expected_version", "version_conflict"], loop: ["After the lease, 300 seconds of grace follow for the last holder.", "A hand-off note has up to 2,000 characters.", "A stale write answers 409.", "A retry is safe for 24 hours.", "An invite lasts 7 days.", "Boards ask again every 15 seconds; an unchanged answer is 304 and costs $0."], lease: { summary: "A lease lasts 900 seconds unless the call asks for more." }, mcp: { tools: ["assign_next"], toolInfo: {} } });
  f("prices.json", { ops: {} });
  f("limits.json", { lease: { default_seconds: 900 } });
  const str = { type: "string" }, status = { type: "string", enum: ["backlog", "done"] };
  f("openapi.x.json", {
    paths: {
      "/tracker/v1/projects": { post: { summary: "Create a project", requestBody: { content: { "application/json": { schema: { $ref: "#/components/schemas/NewProject" } } } }, responses: { 201: {} } } },
      "/tracker/v1/items/{id}/assign/renew": { post: { summary: "Start the lease again", responses: { 200: { description: "The lease" } } } },
      "/tracker/v1/items/assign-next": { post: { summary: "Take the next free item", requestBody: { content: { "application/json": { schema: { $ref: "#/components/schemas/AssignNext" } } } }, responses: { 200: { description: "The item", content: { "application/json": { schema: { $ref: "#/components/schemas/Assigned" } } } }, 204: { description: "Nothing free" } } } },
    },
    components: { schemas: {
      NewProject: { required: ["key", "name"], properties: { key: str, name: str } },
      AssignNext: { properties: { filter: { properties: { project_id: str } }, lease_seconds: { type: "integer" } } },
      Assigned: { properties: { item: { $ref: "#/components/schemas/Item" }, assignment: { properties: { assignee: str, session: str, lease_until: str, state: str } } } },
      Item: { properties: { id: str, project_id: str, title: str, status, priority: str, version: { type: "integer", example: 41720913 }, note: { type: "string", description: "For example 41720913." } } },
      Error: { properties: { error: { properties: { code: { type: "string" } } } } },
    } },
  });
  ({ product, bundle } = load({ claimCheck: true, review: "held", postWhenLive: true }));
});
after(() => rmSync(dir, { recursive: true, force: true }));

const topicDay = async (name, writer, b = bundle) => {
  const contentDir = join(dir, name);
  mkdirSync(join(contentDir, "daily"), { recursive: true });
  const logs = [];
  const r = await writeDay({ contentDir, date: DATE, writer, bundle: b, topics: [TOPIC], meter: new CostMeter(), product: b.product, log: (s) => logs.push(s) });
  return { contentDir, r, logs, items: loadItems(join(contentDir, "daily")) };
};

test("the settings are off unless a product turns them on, and a wrong review value is refused", () => {
  const off = load({}).product;
  assert.deepEqual([off.claimCheck, off.review, off.postWhenLive], [false, "none", false]);
  assert.throws(() => load({ review: "yes" }), /review must be/);
  const item = { lang: "en", body: "Text.", meta: { title: "T", description: "D", slug: "s", approved: true } };
  const c = checkItem(item, { bundle: load({}).bundle, languageState: {} });
  assert.deepEqual(Object.keys(c.results).filter((k) => ["shape", "claims", "review"].includes(k)), []);
  assert.equal(c.pass, false, "approved means nothing to a product without review");
  ({ product, bundle } = load({ claimCheck: true, review: "held", postWhenLive: true }));
});

test("an article is cut into every statement it makes", () => {
  assert.deepEqual(sentencesOf("Take an item. It is yours for 1.5 minutes. Done! `x` follows."), ["Take an item.", "It is yours for 1.5 minutes.", "Done!", "`x` follows."]);
  const s = statementsOf({ title: "T one", description: "D one.", body: "## Head\n\nFirst line\nwraps here. Second.\n\n1. Point one.\n2. Point two.\n\n```bash\ncurl x\n```" });
  assert.deepEqual(s.map((x) => `${x.kind}:${x.text}`), ["title:T one", "description:D one.", "sentence:Head", "sentence:First line wraps here.", "sentence:Second.", "sentence:Point one.", "sentence:Point two.", "code:curl x"]);
});

test("only a real quote that has the statement's numbers proves it", () => {
  const evidence = evidenceText(bundle, ["POST /tracker/v1/items/assign-next"]);
  assert.match(evidence, /answer 204: Nothing free/);
  const one = (text, a, kind = "sentence") => claimProblems([{ id: 1, kind, text }], a ? [{ id: 1, ...a }] : [], evidence, product).join();
  const lease = "A lease lasts 900 seconds unless";
  assert.equal(one("Project Mate leases an item for 900 seconds.", { verdict: "proven", quotes: [lease] }), "");
  assert.equal(one("Teams lose time when two people do one job.", { verdict: "general" }), "");
  assert.match(one("Project Mate leases an item for 600 seconds.", { verdict: "proven", quotes: [lease] }), /does not have the number 600/);
  assert.match(one("Project Mate is fast.", { verdict: "proven", quotes: ["Project Mate is very fast indeed"] }), /not in the facts/);
  assert.match(one("Project Mate is fast.", { verdict: "general" }), /without proof/);
  assert.match(one("It saved 40 hours a week.", { verdict: "general" }), /without proof/);
  assert.match(one("Any sentence.", null), /not judged/);
  assert.match(one("Any sentence.", { verdict: "wrong", why: "invented" }), /invented/);
  assert.match(one("curl x", { verdict: "general" }, "code"), /without proof/);
});

test("a statement that is a passage of the facts needs no quote; a misquoted one is asked about once more", async () => {
  const evidence = evidenceText(bundle, []);
  const s = [{ id: 1, kind: "sentence", text: "A lease lasts 900 seconds unless the call asks for more." }, { id: 2, kind: "sentence", text: "Project Mate holds an item for 900 seconds." }, { id: 3, kind: "sentence", text: "Project Mate is quick." }];
  const asked = [];
  const reader = (second) => async (list) => { asked.push(list.map((x) => x.id)); return asked.length === 1
    ? [{ id: 1, verdict: "proven", quotes: ["made up by the reader"] }, { id: 2, verdict: "proven", quotes: ["a lease is 900 seconds long"] }, { id: 3, verdict: "wrong", why: "not said" }]
    : [{ id: 2, verdict: "proven", quotes: [second] }, { id: 3, verdict: "general" }]; };
  assert.deepEqual((await judge(s, evidence, product, reader("A lease lasts 900 seconds"))).length, 1, "only the wrong one is left, and a second answer cannot change that verdict");
  assert.deepEqual(asked, [[1, 2, 3], [2]]);
  asked.length = 0;
  assert.equal((await judge(s, evidence, product, reader("still made up here"))).length, 2);
});

test("the note on samples is for the writer: no sentence repeats it", () => {
  const evidence = "product.name: Project Mate\nproduct.conventions.samples: In code samples: actor worker-1; version 41720913. Every change gives a new version, so an article sends version 41720913 for only one change.\nproduct.lease: A lease lasts 900 seconds";
  const one = (text, quotes, kind = "sentence") => claimProblems([{ id: 1, kind, text }], [{ id: 1, verdict: "proven", quotes }], evidence, product).join();
  assert.match(one("In code samples: actor `worker-1`; version `41720913`.", ["actor worker-1; version 41720913"]), /note to the writer/);
  assert.match(one("Every change gives a new version, so an article sends version `41720913` for only one change.", ["an article sends version 41720913"]), /note to the writer/);
  assert.equal(one("Send the change with version 41720913.", ["actor worker-1; version 41720913"]), "");
  assert.equal(one("curl x -d '{\"expected_version\":41720913}'", ["actor worker-1; version 41720913"], "code"), "");
  assert.equal(one("A lease lasts 900 seconds.", []), "");
});

test("a sample must have the shape of its call", () => {
  const curl = (path, body) => `\`\`\`bash\ncurl -X POST https://projects.ai-no-te.io${path} -H "Authorization: Bearer $${bundle.product.apiKeyEnv ?? "AINS_API_KEY"}" -d '${JSON.stringify(body)}'\n\`\`\``;
  const json = (x) => `\n\n\`\`\`json\n${JSON.stringify(x)}\n\`\`\``;
  const next = "/tracker/v1/items/assign-next";
  assert.deepEqual(shapeProblems(curl(next, { filter: { project_id: "APP" } }) + json({ item: { id: "APP-1", status: "backlog", version: 3 } }), bundle), []);
  assert.match(shapeProblems(curl(next, {}) + json({ id: "APP-1", status: "backlog" }), bundle).join(), /no field id/, "the answer's envelope is missing");
  assert.match(shapeProblems(curl(next, { filter: "APP" }), bundle).join(), /filter is an object/);
  assert.match(shapeProblems(curl(next, {}).replace("Bearer $AINS_API_KEY", "***"), bundle).join(), /without the header/);
  assert.match(shapeProblems(curl("/tracker/v1/projects", { key: "APP" }), bundle).join(), /needs name/);
  assert.match(shapeProblems(curl(next, {}) + json({ item: { version: null } }), bundle).join(), /version is an integer in the API, not null/);
  const rpc = { jsonrpc: "2.0", id: 1 };
  assert.match(shapeProblems(json({ ...rpc, result: { item: { id: "APP-1" } } }), bundle).join(), /MCP answer/, "an invented protocol answer");
  assert.deepEqual(shapeProblems(json({ ...rpc, method: "tools/list" }), bundle), []);
});

test("a proven article is published in both languages; the search phrase reaches the writer", async () => {
  const w = fakeWriter();
  const { items, logs } = await topicDay("proven", w);
  assert.deepEqual(items.map((i) => [i.lang, i.meta.publish, i.meta.checks.reasons.join("; ")]), [["en", true, ""], ["ja", true, ""]], logs.join("\n"));
  assert.equal(items[0].meta.claims.pass, true);
  assert.match(requestFor("source", { topic: TOPIC, bundle, date: DATE, product }).user, /queue for workers/);
  const again = await topicDay("proven", fakeWriter());
  assert.equal(again.items[0].meta.publish, true, "a second run changes nothing");
});

test("an unproven sentence goes back to the writer, then holds both languages, and a changed text is checked again", async () => {
  const w = fakeWriter({ claims: (s) => (s.kind === "description" ? { id: s.id, verdict: "wrong", why: "not in the facts" } : undefined) });
  const { items } = await topicDay("held", w);
  assert.ok(w.calls.filter((c) => c === "repair_source").length >= 2);
  assert.deepEqual(items.map((i) => i.meta.publish), [false, false]);
  assert.match(items[0].meta.checks.reasons.join(), /claims: not proven/);
  assert.match(items[1].meta.checks.reasons.join(), /English source has claims/);
  const ok = (await topicDay("changed", fakeWriter())).items[0];
  const edited = { ...ok, body: `${ok.body}\n\nMore.` };
  assert.match(checkItem(edited, { bundle, languageState: {} }).reasons.join(), /changed after its claims/);
  assert.equal(claimsSha(ok), ok.meta.claims.sha);
});

test("a held article becomes a branch in which it is approved; merging it publishes it", async () => {
  const src = join(dir, "held");
  const root = join(dir, "repo"), bare = join(dir, "bare.git");
  const run = (...a) => execFileSync("git", a, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  run("init", "-q", "--bare", "-b", "main", bare); run("clone", "-q", bare, root);
  const git = (...a) => run("-C", root, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...a);
  git("checkout", "-q", "-B", "main");
  const contentDir = join(root, "content");
  cpSync(src, contentDir, { recursive: true });
  git("add", "-A"); git("commit", "-qm", "day"); git("push", "-q", "origin", "main");
  const branch = makeReviewBranch({ contentDir, date: DATE, product, git });
  assert.equal(branch, `review/claims-demo-${DATE}`);
  assert.equal(loadItems(join(contentDir, "daily"))[0].meta.publish, false, "main is untouched");
  assert.equal(git("rev-parse", "--abbrev-ref", "HEAD").trim(), "main");
  assert.match(git("log", "-1", "--format=%B", `origin/${branch}`), /^Review: [\s\S]*Why en was held[\s\S]*not proven/);
  assert.equal(makeReviewBranch({ contentDir, date: DATE, product, git }), branch, "a rerun makes no second one");
  git("merge", "-q", `origin/${branch}`);
  const merged = loadItems(join(contentDir, "daily"));
  assert.deepEqual(merged.map((i) => [i.meta.approved, i.meta.publish, i.meta.checks.pass]), [[true, true, true], [true, true, true]]);
  const c = checkDay({ contentDir, date: DATE, bundle, productId: product.id });
  assert.ok(c.every((x) => x.pass) && c[0].results.claims === "waived" && c[0].reasons.length > 0);
  assert.deepEqual(waiting(merged, product, DATE), []);
  assert.deepEqual(waiting(loadItems(join(src, "daily")), { ...product, review: "none" }, DATE), []);
});

test("review: all holds a passing article until a person approves it", async () => {
  const all = load({ claimCheck: true, review: "all", postWhenLive: true });
  const { items } = await topicDay("all", fakeWriter(), all.bundle);
  assert.match(items[0].meta.checks.reasons.join(), /^review: waits/);
  assert.equal(waiting(items, all.product, DATE).length, 2);
  ({ product, bundle } = load({ claimCheck: true, review: "held", postWhenLive: true }));
});

test("a post waits until the page is live, then goes out once, on the day it is posted", async () => {
  const { contentDir } = await topicDay("late", fakeWriter());
  let status = 404;
  const posts = [];
  const channel = { id: "devto", kind: "article", enabled: () => true, find: async () => null, post: async (ctx) => { posts.push(ctx.url); return { url: "https://dev.to/x" }; } };
  const go = (on) => publishDay({ contentDir, date: DATE, on, bundle, productId: product.id, env: {}, fetch: async () => ({ status }), channels: [channel] });
  assert.match((await go(DATE)).skipped[0].reason, /not live yet/);
  status = 200;
  assert.equal((await go("2026-12-29")).posted.length, 1);
  assert.equal((await go("2026-12-30")).posted.length, 0);
  assert.match(posts.join(), /^https:\/\/projectmate\.ai-no-te\.io\/blog\/en\/[a-z0-9-]+$/);
  assert.equal(loadItems(join(contentDir, "daily"))[0].meta.published.devto.at, "2026-12-29");
});

test("the front matter keeps the claims and the approval", () => {
  assert.match(itemText({ title: "T", approved: true, claims: { pass: true } }, "B"), /approved: true\nclaims: \{"pass":true\}/);
  assert.ok(readFileSync(new URL("./claims.mjs", import.meta.url), "utf8").includes("character for character"));
});

test("a preview run commits and posts nothing", () => {
  const steps = readFileSync(new URL("../../.github/workflows/publish-articles.yml", import.meta.url), "utf8").split(/\n      - (?=name:|uses:)/);
  const acts = steps.filter((x) => /push\.sh" "|publish\.mjs|review\.mjs/.test(x));
  assert.equal(acts.length, 6);
  for (const x of acts) assert.match(x, /^        if: .*inputs\.task (?:== 'daily'|!= 'preview')/m, x.split("\n")[0]);
});
