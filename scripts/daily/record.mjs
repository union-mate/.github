// The repository is the record: content/daily/<date>/<lang>.md (front matter: what was written, the check results,
// and where it was posted), social.json and cost.json per day, social_hashes.json for the near-duplicate guard, and
// content/language_state.json for the language gate. Front matter is read and written with the weekly queue's
// parseArticle / setField (scripts/content-queue.mjs).
import { readFileSync, writeFileSync, readdirSync, existsSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { createHash } from "node:crypto";
import { parseArticle, setField } from "../content-queue.mjs";
import { LANGS } from "./config.mjs";

const DATE_DIR = /^\d{4}-\d{2}-\d{2}$/;
export const ITEM_KEYS = ["title", "description", "slug", "lang", "date", "topic", "product", "source", "index", "publish", "approved", "checks", "claims", "back_translation", "published"];

export const readJSON = (file, fallback) => (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : fallback);
/** Writes only when the text differs (a run with nothing new changes no file). Returns whether it wrote. */
export function writeIfChanged(file, text) {
  if (existsSync(file) && readFileSync(file, "utf8") === text) return false;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text, "utf8");
  return true;
}
export const writeJSON = (file, value) => writeIfChanged(file, `${JSON.stringify(value, null, 2)}\n`);

export function itemText(meta, body) {
  const lines = ITEM_KEYS.filter((k) => meta[k] !== undefined).map((k) => `${k}: ${JSON.stringify(meta[k])}`);
  return `---\n${lines.join("\n")}\n---\n\n${body.trim()}\n`;
}
export const itemFile = (dailyDir, date, lang) => join(dailyDir, date, `${lang}.md`);

/** Every item, oldest first, in language order within a day. */
export function loadItems(dailyDir) {
  if (!existsSync(dailyDir)) return [];
  const out = [];
  for (const date of readdirSync(dailyDir).filter((d) => DATE_DIR.test(d)).sort()) {
    for (const lang of LANGS) {
      const file = itemFile(dailyDir, date, lang);
      if (!existsSync(file)) continue;
      const a = parseArticle(readFileSync(file, "utf8"), file);
      out.push({ date, lang, file, meta: a.meta, body: a.body });
    }
  }
  return out;
}
/** Sets front matter fields on an item's file and on the item in memory. */
export function updateItem(it, patch) {
  let text = readFileSync(it.file, "utf8");
  for (const [k, v] of Object.entries(patch)) text = setField(text, k, v);
  writeIfChanged(it.file, text);
  Object.assign(it.meta, patch);
}

export const loadState = (contentDir) => readJSON(join(contentDir, "language_state.json"), { languages: {} });
export const langState = (state, lang) => state?.languages?.[lang]?.state ?? "pending";

// ---- near-duplicate guard: MinHash over 4-character shingles (works for scripts without spaces too)

const K = 64;
const SEEDS = Array.from({ length: K }, (_, i) => (0x9e3779b1 * (i + 1)) >>> 0);
function fnv(str, seed) {
  let h = (0x811c9dc5 ^ seed) >>> 0;
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  h ^= h >>> 15; h = Math.imul(h, 0x2c1b3c6d) >>> 0; h ^= h >>> 12;
  return h >>> 0;
}
export const normalize = (text) => String(text).toLowerCase().replace(/https?:\/\/\S+/g, " ").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
/** A post's signature: 64 minimum hashes of its shingles. Stored instead of the text. */
export function signature(text) {
  const t = normalize(text);
  const shingles = new Set();
  for (let i = 0; i + 4 <= Math.max(t.length, 4); i++) shingles.add(t.slice(i, i + 4));
  return SEEDS.map((seed) => { let m = 0xffffffff; for (const s of shingles) { const h = fnv(s, seed); if (h < m) m = h; } return m; });
}
export const similarity = (a, b) => a.filter((x, i) => x === b[i]).length / K;
export const NEAR_DUPLICATE = 0.5;
/** True when the signature is about as close as half the shingles in common to any recorded post. */
export const nearDuplicate = (sig, record, threshold = NEAR_DUPLICATE) => record.some((r) => similarity(sig, r.sig) >= threshold);
export const hashesFile = (contentDir) => join(contentDir, "daily", "social_hashes.json");
export const loadHashes = (contentDir) => readJSON(hashesFile(contentDir), { about: "Signatures of every accepted social post (MinHash of 4-character shingles), for the near-duplicate guard.", posts: [] });
export const sha = (s) => createHash("sha256").update(s).digest("hex");
