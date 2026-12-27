// Offline tests for the union-mate org-level reusable blog engine & workflow contracts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { pageUrl } from "./config.mjs";
import { loadProductConfig } from "./products.mjs";
import { loadProductBundle } from "./bundle.mjs";
import { checkDay, codeProblems, factProblems } from "./check.mjs";
import { itemText, writeIfChanged } from "./record.mjs";
import { requestFor, writeDay } from "./write.mjs";
import { CostMeter, fakeWriter } from "./writer.mjs";
import { publishDay } from "./publish.mjs";

const ENGINE = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

function makeFixtureRepo(root, productId = "demo-board") {
  const blogDir = join(root, "blog");
  const factsDir = join(blogDir, "facts");
  mkdirSync(factsDir, { recursive: true });
  const cfgPath = join(blogDir, "product.json");
  writeFileSync(cfgPath, JSON.stringify({
    id: productId,
    name: "Demo Board",
    tagline: "a shared task board API for coding agents",
    langs: ["en", "ja"],
    codeMode: "rest-http",
    apiBase: "https://projects.ai-no-te.io",
    site: "https://dev-brain.ai-no-te.io",
    ctaQuery: `?product=${productId}`,
    requireLanguageGate: false,
    forbidAIWord: true,
    allowEnglishInvite: true,
    factsDir: "facts",
    topicsFile: "topics.json",
    tags: { devto: ["agents", "api"], qiita: ["API"] },
  }, null, 2));
  writeFileSync(join(factsDir, "product.json"), JSON.stringify({
    overview: { id: productId, name: "Demo Board", api_base: "https://projects.ai-no-te.io" },
    statuses: ["backlog", "in_progress", "in_review", "done"],
    priorities: ["urgent", "high", "medium", "low"],
    headers: ["Authorization", "Idempotency-Key", "AINS-Workspace"],
    features: { quickstart: { summary: "Create projects and items." } },
  }, null, 2));
  writeFileSync(join(factsDir, "prices.json"), JSON.stringify({ ops: { trk_read: 0.00005, trk_write: 0.001 } }));
  writeFileSync(join(factsDir, "limits.json"), JSON.stringify({
    lease: { default_seconds: 900, max_seconds: 86400 },
    error_codes: ["invalid_request", "forbidden", "conflict"],
  }));
  writeFileSync(join(factsDir, "openapi.custom.json"), JSON.stringify({
    openapi: "3.0.3",
    paths: {
      "/tracker/v1/projects": {
        post: { operationId: "create_project", summary: "Create project", responses: { "201": {} } },
      },
      "/tracker/v1/items": {
        get: { operationId: "list_items", summary: "List items", parameters: [{ name: "status", in: "query" }], responses: { "200": {} } },
      },
    },
    components: {
      schemas: {
        NewProject: { properties: { key: { type: "string" }, name: { type: "string" } } },
        Item: { properties: { id: { type: "string" }, status: { type: "string", enum: ["backlog", "in_progress", "in_review", "done"] } } },
      },
    },
  }));
  writeFileSync(join(blogDir, "topics.json"), JSON.stringify({
    topics: [{
      id: "demo-quickstart",
      use_case: "getting-started",
      label: "Quickstart",
      angle_title: "Create your first shared board",
      angle: "Create a project and list items.",
      endpoints: ["POST /tracker/v1/projects", "GET /tracker/v1/items"],
      facts: ["product#", "product#quickstart", "limits#lease"],
    }],
  }, null, 2));
  return cfgPath;
}

test("loads arbitrary product config dynamically and discovers openapi*.json without hardcoding", () => {
  const dir = mkdtempSync(join(tmpdir(), "org-blog-cfg-"));
  try {
    const cfgPath = makeFixtureRepo(dir, "custom-topic");
    const prod = loadProductConfig(cfgPath);
    assert.equal(prod.id, "custom-topic");
    assert.equal(prod.forbidAIWord, true);
    assert.equal(prod.ctaUrl("first-post"), "https://dev-brain.ai-no-te.io/?product=custom-topic&ref=blog-first-post");
    const bundle = loadProductBundle(dir, prod);
    assert.equal(bundle.endpointOk("POST", "/tracker/v1/projects"), true);
    assert.equal(bundle.endpointOk("GET", "/tracker/v1/items"), true);
    assert.equal(bundle.fields.has("in_review"), true);
    assert.equal(bundle.numberOk("900"), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a product that names blogSite has its articles linked there; the others stay on the shared site", () => {
  const dir = mkdtempSync(join(tmpdir(), "org-blog-site-"));
  try {
    const cfgPath = makeFixtureRepo(dir, "own-site");
    assert.equal(loadProductConfig(cfgPath).blogSite, undefined, "site alone (docs and Start free) moves no article link");
    assert.equal(pageUrl("zh-Hans", "a-post", loadProductConfig(cfgPath).blogSite), "https://dev-brain.ai-no-te.io/blog/zh-hans/a-post");
    const raw = JSON.parse(readFileSync(cfgPath, "utf8"));
    writeFileSync(cfgPath, JSON.stringify({ ...raw, blogSite: "https://own.ai-no-te.io/" }));
    assert.equal(pageUrl("en", "a-post", loadProductConfig(cfgPath).blogSite), "https://own.ai-no-te.io/blog/en/a-post");
    for (const bad of ["http://own.ai-no-te.io", "https://own.ai-no-te.io/x", ""]) {
      writeFileSync(cfgPath, JSON.stringify({ ...raw, blogSite: bad }));
      assert.throws(() => loadProductConfig(cfgPath), /blogSite/, bad);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("multi-repo write.mjs dry-run works with BLOG_CONFIG and cleanly skips days already owned by another product", () => {
  const dir = mkdtempSync(join(tmpdir(), "org-blog-run-"));
  try {
    const repoA = join(dir, "repo-a");
    const contentDir = join(dir, "content");
    mkdirSync(join(contentDir, "daily"), { recursive: true });
    writeFileSync(join(contentDir, "language_state.json"), JSON.stringify({ languages: { en: { state: "passed" }, ja: { state: "passed" } } }));
    const cfgA = makeFixtureRepo(repoA, "product-a");

    // 1. Dry run on an open day picks the caller repo's own topic
    const r1 = spawnSync(process.execPath, [join(ENGINE, "scripts/daily/write.mjs")], {
      env: { PATH: process.env.PATH, DRY_RUN: "1", BLOG_CONFIG: cfgA, BLOG_SOURCE_REPO: repoA, CONTENT_DIR: contentDir, TODAY: "2026-12-28" },
      encoding: "utf8",
    });
    assert.equal(r1.status, 0, r1.stderr);
    assert.match(r1.stdout, /Dry run: 2026-12-28 \[product-a\], topic demo-quickstart/);

    // 2. If another product already wrote that day, write.mjs skips cleanly without overwriting
    const existingFile = join(contentDir, "daily", "2026-12-28", "en.md");
    writeIfChanged(existingFile, itemText({
      title: "Other product post", description: "Already written", slug: "other-post",
      lang: "en", date: "2026-12-28", topic: "other-topic", product: "other-product",
    }, "Existing article body."));
    const r2 = spawnSync(process.execPath, [join(ENGINE, "scripts/daily/write.mjs")], {
      env: { PATH: process.env.PATH, DRY_RUN: "1", BLOG_CONFIG: cfgA, BLOG_SOURCE_REPO: repoA, CONTENT_DIR: contentDir, TODAY: "2026-12-28" },
      encoding: "utf8",
    });
    assert.equal(r2.status, 0, r2.stderr);
    assert.match(r2.stdout, /already written by product "other-product"; skipping "product-a"/);

    // 3. checkDay scoped by productId skips other products cleanly
    const prod = loadProductConfig(cfgA);
    const checked = checkDay({ contentDir, date: "2026-12-28", bundle: loadProductBundle(repoA, prod), productId: "product-a", dryRun: true });
    assert.equal(checked.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a sample response may show example times, but only values the API has", () => {
  const dir = mkdtempSync(join(tmpdir(), "org-blog-values-"));
  try {
    const bundle = loadProductBundle(dir, loadProductConfig(makeFixtureRepo(dir)));
    const sample = (status) => `Text.\n\n\`\`\`json\n{ "id": "APP-12", "status": "${status}" }\n\`\`\``;
    assert.deepEqual(codeProblems(sample("in_review"), bundle), []);
    assert.match(codeProblems(sample("review"), bundle).join(), /value the API does not have for status: review \(use backlog, in_progress, in_review, done\)/);
    const time = '"2026-12-24T00:15:00Z"';
    assert.deepEqual(factProblems(`\`\`\`json\n{ "id": ${time} }\n\`\`\``, bundle), []);
    assert.match(factProblems(`It began at ${time}.`, bundle).join(), /number not in the facts/, "a time in the text is still a claim");
    assert.match(factProblems('```json\n{ "id": 4711 }\n```', bundle).join(), /number not in the facts: 4711/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a product with social: false gets no posts written and no channel called", async () => {
  const dir = mkdtempSync(join(tmpdir(), "org-blog-own-only-"));
  try {
    const cfgPath = makeFixtureRepo(dir, "own-only");
    assert.equal(loadProductConfig(cfgPath).social, true, "posts stay on unless a product turns them off");
    const raw = JSON.parse(readFileSync(cfgPath, "utf8"));
    writeFileSync(cfgPath, JSON.stringify({ ...raw, social: false, scenario: "a story about a small shop", apiKeyExample: "demo_test_..." }));
    const prod = loadProductConfig(cfgPath), bundle = loadProductBundle(dir, prod);
    const contentDir = join(dir, "content"), date = "2026-12-28";
    const writer = fakeWriter();
    const topics = JSON.parse(readFileSync(prod.topicsFile(), "utf8")).topics;
    await writeDay({ contentDir, date, writer, bundle, topics, meter: new CostMeter(), product: prod });
    assert.ok(!writer.calls.includes("social"));
    const { system } = requestFor("source", { product: prod, bundle, date, topic: topics[0] });
    assert.match(system, /a story about a small shop, one ```bash/);
    assert.match(system, /=demo_test_\.\.\./);
    assert.doesNotMatch(system, /task coordination/);
    const never = { id: "devto", kind: "article", enabled: () => true, find: () => assert.fail("channel called"), post: () => assert.fail("channel called") };
    const r = await publishDay({ contentDir, date, bundle, productId: prod.id, channels: [never] });
    assert.deepEqual([r.posted, r.errors], [[], []]);
    for (const cmd of [[], ["intent"], ["pastepack"]]) {
      const run = spawnSync(process.execPath, [join(ENGINE, "scripts/daily/publish.mjs"), ...cmd], {
        env: { PATH: process.env.PATH, BLOG_CONFIG: cfgPath, BLOG_SOURCE_REPO: dir, CONTENT_DIR: contentDir, TODAY: date, DEVTO_API_KEY: "x", RUN_ID: "1" }, encoding: "utf8",
      });
      assert.equal(run.status, 0, run.stderr);
      assert.match(run.stdout, /own site only; no channel is called/);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("reusable workflow files exist, use workflow_call, and contain zero hardcoded secrets", () => {
  const sdkWf = readFileSync(join(ENGINE, ".github/workflows/publish-sdk.yml"), "utf8");
  const artWf = readFileSync(join(ENGINE, ".github/workflows/publish-articles.yml"), "utf8");
  assert.match(sdkWf, /workflow_call:/);
  assert.match(sdkWf, /secrets\.NPM_TOKEN/);
  assert.match(artWf, /workflow_call:/);
  assert.match(artWf, /BLOG_CONFIG:/);
  assert.match(artWf, /union-mate\/ains-blog-content/);
  assert.doesNotMatch(sdkWf + artWf, /ainsb_(live|test)_|npm_[A-Za-z0-9]{10}|AIza[0-9A-Za-z_-]{20}/);
});
