// Offline tests for the weekly article queue: node --test scripts/content-queue.test.mjs (no network, no key).
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, writeFileSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { checkArticle, devto, loadQueue, nextDue, parseArticle, publishNext, readLedger, setField, zennArticle, zennSlug, words } from "./content-queue.mjs";

const QUEUE = join(dirname(fileURLToPath(import.meta.url)), "..", "content", "queue");

// A body that passes the rules: 620 words of prose, a code sample and its link.
const body = (slug) => `${"Plain words about memory that changes. ".repeat(124)}\n\n\`\`\`ts\nconst x = 1;\n\`\`\`\n\nhttps://dev-brain.ai-no-te.io/?ref=devto-${slug}\n`;
const article = (date, slug, extra = "") =>
  `---\ntitle: "Article ${slug}"\ntags: ai, agents\ncanonical_url: ""\npublish_on: ${date}\n${extra}---\n\n${body(slug)}`;

function queue(files) {
  const dir = mkdtempSync(join(tmpdir(), "queue-"));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  return dir;
}

/** A fake Dev.to: `mine` is the account's articles; records every call. */
function fakeDevto({ mine = [], postStatus = 201 } = {}) {
  const calls = [];
  let n = 100;
  const fetch = async (url, init = {}) => {
    calls.push({ url, method: init.method ?? "GET", headers: init.headers, body: init.body });
    if (url.includes("/articles/me/all")) return new Response(JSON.stringify(mine), { status: 200 });
    if (url.endsWith("/articles") && init.method === "POST") {
      if (postStatus >= 400) return new Response("{\"error\":\"nope\"}", { status: postStatus });
      const a = JSON.parse(init.body).article;
      const made = { id: ++n, url: `https://dev.to/ains/${a.title.toLowerCase().replace(/\W+/g, "-")}`, title: a.title, published: true };
      mine.push(made);
      return new Response(JSON.stringify(made), { status: 201 });
    }
    return new Response("not found", { status: 404 });
  };
  return { fetch, calls, mine };
}

test("front matter: parse and set a field", () => {
  const a = parseArticle(article("2026-12-15", "support-agent"), "/q/2026-12-15-support-agent.md");
  assert.equal(a.slug, "support-agent");
  assert.equal(a.meta.publish_on, "2026-12-15");
  assert.equal(a.meta.canonical_url, "");
  const t = setField(setField(article("2026-12-15", "x-y"), "published_url", "https://dev.to/a"), "published_url", "https://dev.to/b");
  assert.equal(parseArticle(t).meta.published_url, "https://dev.to/b");
  assert.equal(t.match(/published_url/g).length, 1);
});

test("next due: the oldest whose publish_on has passed and that has no published_url", () => {
  const dir = queue({
    "2026-12-22-b-two.md": article("2026-12-22", "b-two"),
    "2026-12-15-a-one.md": article("2026-12-15", "a-one", `published_url: "https://dev.to/x"\n`),
    "2026-12-29-c-three.md": article("2026-12-29", "c-three"),
  });
  const q = loadQueue(dir);
  assert.equal(nextDue(q, "2026-12-21"), null);
  assert.equal(nextDue(q, "2026-12-22").slug, "b-two");
  assert.equal(nextDue(q, "2027-01-30").slug, "b-two");
});

test("dry run: no network call and no file change", async () => {
  const dir = queue({ "2026-12-15-a-one.md": article("2026-12-15", "a-one") });
  const before = readFileSync(join(dir, "2026-12-15-a-one.md"), "utf8");
  const dev = fakeDevto();
  const r = await publishNext({ dir, today: "2026-12-15", dryRun: true, apiKey: undefined, fetch: dev.fetch });
  assert.equal(r.action, "dry-run");
  assert.equal(r.payload.article.title, "Article a-one");
  assert.equal(dev.calls.length, 0);
  assert.equal(readFileSync(join(dir, "2026-12-15-a-one.md"), "utf8"), before);
});

test("publish: posts once with the release script's call shape, records the URL, and never posts it again", async () => {
  const dir = queue({ "2026-12-15-a-one.md": article("2026-12-15", "a-one"), "2026-12-22-b-two.md": article("2026-12-22", "b-two") });
  const dev = fakeDevto();
  const r = await publishNext({ dir, today: "2026-12-15", apiKey: "k", fetch: dev.fetch });
  assert.equal(r.action, "published");
  const post = dev.calls.find((c) => c.method === "POST");
  assert.equal(post.url, "https://dev.to/api/articles");
  assert.equal(post.headers["api-key"], "k");
  const sent = JSON.parse(post.body).article;
  assert.deepEqual(sent.tags, ["ai", "agents"]);
  assert.equal(sent.published, true);
  assert.ok(!sent.body_markdown.startsWith("---"), "body without front matter");
  assert.ok(!("canonical_url" in sent), "an empty canonical_url is not sent");
  const rec = parseArticle(readFileSync(join(dir, "2026-12-15-a-one.md"), "utf8"));
  assert.equal(rec.meta.published_url, r.url);
  assert.equal(rec.meta.devto_id, "101");

  // the same day again: nothing due, nothing posted
  const again = await publishNext({ dir, today: "2026-12-15", apiKey: "k", fetch: dev.fetch });
  assert.equal(again.action, "none");
  assert.equal(dev.calls.filter((c) => c.method === "POST").length, 1);
  // a week later: the next one
  assert.equal((await publishNext({ dir, today: "2026-12-22", apiKey: "k", fetch: dev.fetch })).action, "published");
  assert.equal(dev.calls.filter((c) => c.method === "POST").length, 2);
});

test("a run that posted but did not record: the next run records the live article instead of posting again", async () => {
  const dir = queue({ "2026-12-15-a-one.md": article("2026-12-15", "a-one") });
  const dev = fakeDevto({ mine: [{ id: 7, title: "Article a-one", url: "https://dev.to/ains/a-one", published: true }] });
  const r = await publishNext({ dir, today: "2026-12-16", apiKey: "k", fetch: dev.fetch });
  assert.equal(r.action, "recorded-existing");
  assert.equal(dev.calls.filter((c) => c.method === "POST").length, 0);
  assert.equal(parseArticle(readFileSync(join(dir, "2026-12-15-a-one.md"), "utf8")).meta.published_url, "https://dev.to/ains/a-one");
});

test("URLs that could not be committed (push refused) do not stall the queue: recorded, and the next one posted once", async () => {
  const dir = queue({ "2026-12-15-a-one.md": article("2026-12-15", "a-one"), "2026-12-22-b-two.md": article("2026-12-22", "b-two") });
  const dev = fakeDevto({ mine: [{ id: 7, title: "Article a-one", url: "https://dev.to/ains/a-one", published: true }] });
  const r = await publishNext({ dir, today: "2026-12-22", apiKey: "k", fetch: dev.fetch });
  assert.equal(r.action, "published");
  assert.deepEqual(r.recorded, ["https://dev.to/ains/a-one"]);
  const posts = dev.calls.filter((c) => c.method === "POST");
  assert.equal(posts.length, 1);
  assert.equal(JSON.parse(posts[0].body).article.title, "Article b-two");
  assert.equal(dev.calls.filter((c) => c.url.includes("/me/all")).length, 1, "the account's articles are read once");
});

test("a failed post says why (Dev.to's answer), without the key", async () => {
  const dir = queue({ "2026-12-15-a-one.md": article("2026-12-15", "a-one") });
  const dev = fakeDevto({ postStatus: 422 });
  await assert.rejects(publishNext({ dir, today: "2026-12-15", apiKey: "secret-key", fetch: dev.fetch }),
    (e) => /422/.test(e.message) && /nope/.test(e.message) && !e.message.includes("secret-key"));
});

test("an unpublished draft with the same title stops the run (no post, no change)", async () => {
  const dir = queue({ "2026-12-15-a-one.md": article("2026-12-15", "a-one") });
  const dev = fakeDevto({ mine: [{ id: 7, title: "Article a-one", url: "https://dev.to/ains/a-one-draft", published: false }] });
  await assert.rejects(publishNext({ dir, today: "2026-12-15", apiKey: "k", fetch: dev.fetch }), /draft/);
  assert.equal(dev.calls.filter((c) => c.method === "POST").length, 0);
  assert.ok(!parseArticle(readFileSync(join(dir, "2026-12-15-a-one.md"), "utf8")).meta.published_url);
});

test("no key, or a failed post: an error, and the file stays unpublished", async () => {
  const dir = queue({ "2026-12-15-a-one.md": article("2026-12-15", "a-one") });
  const dev = fakeDevto({ postStatus: 422 });
  await assert.rejects(publishNext({ dir, today: "2026-12-15", apiKey: "", fetch: dev.fetch }), /DEVTO_API_KEY/);
  assert.equal(dev.calls.length, 0);
  await assert.rejects(publishNext({ dir, today: "2026-12-15", apiKey: "k", fetch: dev.fetch }), /422/);
  assert.ok(!parseArticle(readFileSync(join(dir, "2026-12-15-a-one.md"), "utf8")).meta.published_url);
});

test("an article that breaks the rules is never posted", async () => {
  const bad = article("2026-12-15", "a-one").replace("Plain words", "Our model and prompt");
  const dir = queue({ "2026-12-15-a-one.md": bad });
  const dev = fakeDevto();
  await assert.rejects(publishNext({ dir, today: "2026-12-15", apiKey: "k", fetch: dev.fetch }), /banned word/);
  assert.equal(dev.calls.length, 0);
});

test("the real queue: six weekly articles from 2026-12-15, each one meeting the rules", { skip: !existsSync(QUEUE) }, () => {
  const q = loadQueue(QUEUE);
  assert.equal(q.length, readdirSync(QUEUE).filter((f) => f.endsWith(".md")).length);
  assert.ok(q.length >= 6);
  const first = q.slice(0, 6);
  assert.deepEqual(first.map((a) => a.meta.publish_on), ["2026-12-15", "2026-12-22", "2026-12-29", "2027-01-05", "2027-01-12", "2027-01-19"]);
  assert.deepEqual(first.map((a) => a.slug), ["support-agent", "ai-tutor", "ai-companion", "sales-call-notes", "game-npc-memory", "booking-assistant"]);
  assert.equal(new Set(q.map((a) => a.slug)).size, q.length, "slugs are unique");
  for (const a of q) assert.deepEqual(checkArticle(a), [], a.name);
  // the published packages, each in at least one article
  const all = q.map((a) => a.body).join("\n");
  for (const pkg of ["ains-brain", "ains-brain-ai-sdk", "crewai-ains-brain"]) assert.ok(all.includes(pkg), pkg);
});

test("Zenn copy: Zenn front matter, a draft, a slug Zenn accepts, its own ref", () => {
  const a = parseArticle(article("2026-12-15", "support-agent"), "/q/2026-12-15-support-agent.md");
  const z = zennArticle(a);
  assert.match(z, /^---\ntitle: "Article support-agent"\nemoji: ".+"\ntype: "tech"\ntopics: \["ai","agents"\]\npublished: false\n---\n/);
  assert.ok(z.includes("?ref=zenn-support-agent") && !z.includes("?ref=devto-"));
  for (const s of ["support-agent", "ai", "a-very-long-slug-that-goes-on-and-on-and-on-and-on-forever"]) assert.match(zennSlug(s), /^[a-z0-9_-]{12,50}$/);
  assert.ok(words("a b ``` c") === 3);
});

test("ledger: what was published is written to the ledger, and an article named there is never posted again", async () => {
  const dir = queue({ "2026-12-15-a-one.md": article("2026-12-15", "a-one"), "2026-12-22-b-two.md": article("2026-12-22", "b-two") });
  const ledger = join(dir, "..", `ledger-${Date.now()}`, "weekly_published.json");
  const dev = fakeDevto();
  const r = await publishNext({ dir, today: "2026-12-15", apiKey: "k", ledger, fetch: dev.fetch });
  assert.equal(r.action, "published");
  assert.equal(readLedger(ledger)["2026-12-15-a-one.md"].url, r.url);

  // main refused the commit: the article file is back as it was, only the ledger remembers
  const again = queue({ "2026-12-15-a-one.md": article("2026-12-15", "a-one"), "2026-12-22-b-two.md": article("2026-12-22", "b-two") });
  const dev2 = fakeDevto();
  assert.equal((await publishNext({ dir: again, today: "2026-12-15", apiKey: "k", ledger, fetch: dev2.fetch })).action, "none");
  assert.equal(dev2.calls.length, 0);
  const next = await publishNext({ dir: again, today: "2026-12-22", apiKey: "k", ledger, fetch: dev2.fetch });
  assert.equal(next.action, "published");
  assert.equal(dev2.calls.filter((c) => c.method === "POST").length, 1);
  assert.deepEqual(Object.keys(readLedger(ledger)).sort(), ["2026-12-15-a-one.md", "2026-12-22-b-two.md"]);
  assert.deepEqual(readLedger(undefined), {});
});

test("Dev.to 429: waits as asked and tries again, twice at most, then says why", async () => {
  const waits = [];
  const sleep = async (ms) => { waits.push(ms); };
  let n = 0;
  const busyOnce = async () => (++n === 1
    ? new Response("Retry later", { status: 429, headers: { "retry-after": "7" } })
    : new Response(JSON.stringify({ url: "https://dev.to/x" }), { status: 201 }));
  assert.equal((await devto(busyOnce, "k", "/articles", { method: "POST" }, { sleep })).url, "https://dev.to/x");
  assert.deepEqual(waits, [7000]);

  waits.length = 0; n = 0;
  const alwaysBusy = async () => { n++; return new Response("Retry later", { status: 429 }); };
  await assert.rejects(devto(alwaysBusy, "secret-key", "/articles", {}, { sleep }), /429/);
  assert.equal(n, 3);
  assert.deepEqual(waits, [30000, 30000]);

  waits.length = 0;
  const long = async () => new Response("x", { status: 429, headers: { "retry-after": "9999" } });
  await assert.rejects(devto(long, "k", "/articles", {}, { sleep, retries: 1 }), /429/);
  assert.deepEqual(waits, [90000]);
});
