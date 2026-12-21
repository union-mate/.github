#!/usr/bin/env node
/**
 * Weekly article queue: publishes the oldest due article in content/queue/ to Dev.to, once.
 *
 *   node scripts/content-queue.mjs publish   # the oldest article whose publish_on has passed and has no published_url
 *   node scripts/content-queue.mjs check     # every queued article meets the rules (front matter, length, words, link)
 *   node scripts/content-queue.mjs zenn <file> [outDir]   # writes a Zenn copy (published: false) to outDir/articles/
 *
 * Env: DEVTO_API_KEY (needed to publish), DRY_RUN=1 (print what would be posted; no network, no file change),
 *      QUEUE_DIR (default content/queue), TODAY (YYYY-MM-DD, default today in UTC).
 *
 * Never twice: an article with a published_url is skipped; before posting, the account's own Dev.to articles are read
 * and an article with the same title is recorded instead of posted again (a run that posted but failed to commit).
 * The Dev.to call is the one scripts/release-content.mjs makes (POST https://dev.to/api/articles, header api-key).
 */
import { readFileSync, readdirSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { join, basename, dirname } from "node:path";
import { pathToFileURL } from "node:url";

export const DEVTO = "https://dev.to/api";
export const CONSOLE_URL = "https://dev-brain.ai-no-te.io/";
const FILE = /^(\d{4}-\d{2}-\d{2})-([a-z0-9][a-z0-9-]*[a-z0-9])\.md$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

// Words a queued article must not contain (rules for public writing: no names of other products, suppliers or
// engines, no test scores, no claim about languages other than English, and never "model" or "prompt").
export const BANNED = [
  /model/i, /prompt/i, /benchmark/i, /\bengine/i, /\bLLMs?\b/i, /large language/i,
  /longmemeval/i, /locomo/i, /openai/i, /\bGPT/i, /gemini/i, /claude/i, /anthropic/i, /google/i, /cloudflare/i,
  /firebase/i, /\bmem0\b/i, /\bzep\b/i, /letta/i, /supermemory/i, /langmem/i, /pinecone/i, /weaviate/i, /chroma/i,
  /multilingual/i, /non-english/i, /any language/i, /every language/i, /japanese/i,
];

/** Front matter: `key: value` lines between the first two `---` lines; a value in double quotes is a JSON string, one
 *  that starts with { or [ is JSON, and true / false are booleans (the daily records use these). */
export function parseArticle(text, file = "") {
  const m = /^---\n([\s\S]*?)\n---\n?/.exec(text);
  if (!m) throw new Error(`${file}: no front matter`);
  const meta = {};
  for (const line of m[1].split("\n")) {
    if (!line.trim()) continue;
    const kv = /^([a-z_]+):\s*(.*)$/.exec(line);
    if (!kv) throw new Error(`${file}: front matter line not understood: ${line}`);
    const raw = kv[2].trim();
    meta[kv[1]] = /^["{[]/.test(raw) ? JSON.parse(raw) : raw === "true" ? true : raw === "false" ? false : raw;
  }
  const name = basename(file);
  const fm = FILE.exec(name);
  return { file, name, slug: fm ? fm[2] : "", meta, body: text.slice(m[0].length).replace(/^\n+/, "") };
}

/** The text with one front matter field set (added before the closing --- when absent). Objects and booleans are
 *  written as JSON; anything else as a JSON string. */
export function setField(text, key, value) {
  const m = /^---\n([\s\S]*?)\n---/.exec(text);
  if (!m) throw new Error("no front matter");
  const line = `${key}: ${JSON.stringify(typeof value === "object" && value !== null || typeof value === "boolean" ? value : String(value))}`;
  const lines = m[1].split("\n");
  const i = lines.findIndex((l) => l.startsWith(`${key}:`));
  if (i >= 0) lines[i] = line; else lines.push(line);
  return `---\n${lines.join("\n")}\n---${text.slice(m[0].length)}`;
}

export function loadQueue(dir) {
  return readdirSync(dir).filter((f) => f.endsWith(".md")).sort()
    .map((f) => parseArticle(readFileSync(join(dir, f), "utf8"), join(dir, f)))
    .sort((a, b) => (a.meta.publish_on < b.meta.publish_on ? -1 : a.meta.publish_on > b.meta.publish_on ? 1 : a.name < b.name ? -1 : 1));
}

/** Articles whose publish_on is today or earlier and that have no published_url, oldest first. */
export const dueArticles = (articles, today) =>
  articles.filter((a) => DATE.test(a.meta.publish_on ?? "") && a.meta.publish_on <= today && !a.meta.published_url);
/** The oldest due article. */
export const nextDue = (articles, today) => dueArticles(articles, today)[0] ?? null;

export const tagsOf = (a) => String(a.meta.tags ?? "").split(",").map((t) => t.trim()).filter(Boolean);
export const stripCode = (s) => s.replace(/```[\s\S]*?```/g, " ");
export const words = (s) => s.split(/\s+/).filter((w) => /[A-Za-z0-9]/.test(w)).length;

/** What is wrong with an article; empty when it may be published. */
export function checkArticle(a) {
  const errors = [];
  const fm = FILE.exec(a.name);
  if (!fm) errors.push("file name must be YYYY-MM-DD-<slug>.md");
  for (const k of ["title", "tags", "canonical_url", "publish_on"]) if (!(k in a.meta)) errors.push(`front matter: ${k} missing`);
  if (!a.meta.title) errors.push("title is empty");
  if (!DATE.test(a.meta.publish_on ?? "")) errors.push("publish_on must be YYYY-MM-DD");
  else if (fm && fm[1] !== a.meta.publish_on) errors.push("file date and publish_on differ");
  const tags = tagsOf(a);
  if (!tags.length || tags.length > 4 || tags.some((t) => !/^[a-z0-9]+$/.test(t))) errors.push("tags: 1 to 4, lowercase letters and digits only (Dev.to)");
  if (a.meta.canonical_url && !/^https:\/\//.test(a.meta.canonical_url)) errors.push("canonical_url must be empty or https://");
  const prose = words(stripCode(a.body)), total = words(a.body);
  if (prose < 600) errors.push(`too short: ${prose} words of prose (600 at least)`);
  if (total > 900) errors.push(`too long: ${total} words with code (900 at most)`);
  const all = `${a.meta.title}\n${a.body}`;
  for (const re of BANNED) if (re.test(all)) errors.push(`banned word: ${re}`);
  if (a.slug && !a.body.includes(`${CONSOLE_URL}?ref=devto-${a.slug}`)) errors.push(`link ${CONSOLE_URL}?ref=devto-${a.slug} missing`);
  if (!/```(ts|typescript|python)\n/.test(a.body)) errors.push("no code sample");
  return errors;
}

/** The Dev.to article for the API (the body without front matter; canonical_url only when set). */
export function devtoPayload(a) {
  return {
    article: {
      title: a.meta.title,
      published: true,
      body_markdown: a.body,
      tags: tagsOf(a),
      ...(a.meta.canonical_url ? { canonical_url: a.meta.canonical_url } : {}),
    },
  };
}

/** One Dev.to API call; a failure says why, with the key masked. Used by the daily publisher too.
 *  Dev.to limits how fast articles are created: on 429 it waits (Retry-After, else 30 s, at most 90 s) and tries
 *  again, twice at most. */
export async function devto(fetchFn, apiKey, path, init = {}, { retries = 2, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  for (let attempt = 0; ; attempt++) {
    const res = await fetchFn(`${DEVTO}${path}`, {
      ...init,
      headers: { "Content-Type": "application/json", "api-key": apiKey, ...(init.headers ?? {}) },
    });
    const text = await res.text();
    if (res.status === 429 && attempt < retries) {
      const after = Number(res.headers?.get?.("retry-after"));
      await sleep(Math.min(90, Number.isFinite(after) && after > 0 ? after : 30) * 1000);
      continue;
    }
    if (!res.ok) throw new Error(`Dev.to API failed (${res.status}) on ${path}: ${text.slice(0, 300).replaceAll(apiKey, "[key]")}`);
    try { return JSON.parse(text); } catch { throw new Error(`Dev.to API answered ${path} with a body that is not JSON`); }
  }
}

/** The weekly ledger: { "<file name>": { url, devto_id?, recorded_on } }; empty when there is none. */
export function readLedger(path) {
  if (!path || !existsSync(path)) return {};
  const v = JSON.parse(readFileSync(path, "utf8"));
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error(`${path} is not a ledger object`);
  return v;
}

/** Publishes the next due article. Returns what it did; throws (and posts nothing more) when it cannot.
 *  Due articles Dev.to already has (posted by a run whose commit of the URL was refused or failed) are recorded and
 *  skipped, so the queue moves on even when the URL could not be committed; at most one new article per run. */
export async function publishNext({ dir, today, dryRun = false, apiKey, ledger, fetch: fetchFn = globalThis.fetch, log = () => {} }) {
  // The ledger (a JSON file on the data branch) records what was published when main cannot take the commit of the
  // URL: an article named there counts as published.
  const done = readLedger(ledger);
  const due = dueArticles(loadQueue(dir), today).filter((a) => !done[a.name]);
  if (!due.length) { log(`Nothing due on ${today}.`); return { action: "none" }; }
  for (const a of due) {
    const errors = checkArticle(a);
    if (errors.length) throw new Error(`${a.name} cannot be published:\n- ${errors.join("\n- ")}`);
  }
  if (dryRun) {
    const a = due[0];
    log(`Dry run: would publish ${a.name} ("${a.meta.title}"), tags ${tagsOf(a).join(", ")}, unless Dev.to already has it. Nothing posted, nothing changed.`);
    return { action: "dry-run", file: a.file, payload: devtoPayload(a) };
  }
  if (!apiKey) throw new Error("DEVTO_API_KEY is not set: nothing published.");

  const record = (a, url, id) => {
    let text = readFileSync(a.file, "utf8");
    text = setField(text, "published_url", url);
    if (id !== undefined && id !== null) text = setField(text, "devto_id", id);
    writeFileSync(a.file, text, "utf8");
    if (ledger) {
      done[a.name] = { url, ...(id !== undefined && id !== null ? { devto_id: id } : {}), recorded_on: today };
      mkdirSync(dirname(ledger), { recursive: true });
      writeFileSync(ledger, `${JSON.stringify(done, null, 2)}\n`, "utf8");
    }
  };

  const mine = await devto(fetchFn, apiKey, "/articles/me/all?per_page=1000");
  const recorded = [];
  for (const a of due) {
    const same = Array.isArray(mine) ? mine.find((x) => x?.title === a.meta.title) : undefined;
    if (same) {
      if (!same.published) throw new Error(`${a.name}: an unpublished Dev.to draft has the same title; publish or delete it by hand, then rerun.`);
      record(a, same.url, same.id);
      recorded.push(same.url);
      log(`${a.name} was already on Dev.to: recorded ${same.url}`);
      continue;
    }
    const made = await devto(fetchFn, apiKey, "/articles", { method: "POST", body: JSON.stringify(devtoPayload(a)) });
    if (!made?.url) throw new Error(`${a.name}: Dev.to answered without a URL`);
    record(a, made.url, made.id);
    log(`Published ${a.name}: ${made.url}`);
    return { action: "published", file: a.file, url: made.url, recorded };
  }
  return { action: "recorded-existing", file: due.at(-1).file, url: recorded.at(-1), recorded };
}

/** A Zenn copy of an article: Zenn's own front matter, kept as a draft (published: false). */
export function zennArticle(a, emoji = "🧠") {
  const topics = tagsOf(a).slice(0, 5);
  return `---\ntitle: ${JSON.stringify(a.meta.title)}\nemoji: ${JSON.stringify(emoji)}\ntype: "tech"\ntopics: ${JSON.stringify(topics)}\npublished: false\n---\n\n${a.body.replaceAll(`?ref=devto-${a.slug}`, `?ref=zenn-${a.slug}`)}`;
}
/** Zenn slugs: a-z, 0-9, hyphen and underscore, 12 to 50 characters. */
export const zennSlug = (slug) => `ains-brain-${slug}`.slice(0, 50).padEnd(12, "0");

async function main() {
  const [cmd, ...args] = process.argv.slice(2);
  const dir = process.env.QUEUE_DIR || "content/queue";
  const today = process.env.TODAY || new Date().toISOString().slice(0, 10);
  const summary = (s) => { if (process.env.GITHUB_STEP_SUMMARY) writeFileSync(process.env.GITHUB_STEP_SUMMARY, `${s}\n`, { flag: "a" }); };
  if (cmd === "publish") {
    const r = await publishNext({ dir, today, dryRun: process.env.DRY_RUN === "1", apiKey: process.env.DEVTO_API_KEY, ledger: process.env.QUEUE_LEDGER || undefined, log: (s) => { console.log(s); summary(s); } });
    if (r.action === "dry-run") console.log(JSON.stringify(r.payload.article, (k, v) => (k === "body_markdown" ? `${v.slice(0, 200)}…` : v), 2));
  } else if (cmd === "check") {
    let bad = 0;
    for (const a of loadQueue(dir)) {
      const e = checkArticle(a);
      console.log(`${e.length ? "FAIL" : "ok  "} ${a.name}  ${a.meta.publish_on}  ${words(stripCode(a.body))} words${e.length ? `\n  - ${e.join("\n  - ")}` : ""}`);
      bad += e.length ? 1 : 0;
    }
    if (bad) process.exit(1);
  } else if (cmd === "zenn") {
    const a = parseArticle(readFileSync(args[0], "utf8"), args[0]);
    const out = join(args[1] || ".", "articles");
    mkdirSync(out, { recursive: true });
    const path = join(out, `${zennSlug(a.slug)}.md`);
    writeFileSync(path, zennArticle(a), "utf8");
    console.log(`Wrote ${path} (published: false)`);
  } else {
    console.error("usage: content-queue.mjs publish | check | zenn <file> [outDir]");
    process.exit(2);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => { console.error(e.message); process.exit(1); });
}
