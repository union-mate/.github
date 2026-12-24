// Shared settings of the daily article pipeline (design: one English source a day, seven translations, capped
// channel posts). Every number here is a rule from the design's channel matrix, not a measurement.
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

export const REPO = process.env.BLOG_SOURCE_REPO || join(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const CONTENT_DIR = process.env.CONTENT_DIR || join(REPO, "content");

/** The source language first; then the seven translations. File names are content/daily/<date>/<lang>.md. */
export const LANGS = ["en", "ja", "zh-Hans", "ko", "es", "pt-BR", "de", "fr"];
export const SITE = process.env.BLOG_SITE || "https://dev-brain.ai-no-te.io";
/** The own-site page of an article: one language per URL (path segment in lower case: zh-hans, pt-br), on the site that
 *  serves its product's articles (`blogSite` in the product's blog/product.json; the shared one when it names none). */
export const pageUrl = (lang, slug, blogSite = SITE) => `${blogSite}/blog/${lang.toLowerCase()}/${slug}`;

/** Hosts an article or post may link to: ours only. */
export const OUR_HOSTS = [/^(?:[a-z0-9-]+\.)*ai-no-te\.io$/];
export const OUR_PATHS = [/^https:\/\/github\.com\/union-mate\//];

/** Posts per week, per channel and language (the design's matrix). A channel and language not listed never posts. */
export const MATRIX = {
  devto: { en: 2, es: 1, "pt-BR": 1 },
  hashnode: { en: 2 },
  qiita: { ja: 3 },
  hatena: { ja: 2 },
  cnblogs: { "zh-Hans": 2 },
  bluesky: { en: 7, ja: 7 },
  mastodon: { en: 3, de: 2, fr: 1 },
  x: { en: 7, ja: 7, ko: 2 },
  threads: { ja: 2, ko: 3, es: 2, "pt-BR": 2 },
  linkedin: { en: 3, de: 1, fr: 1 },
};
export const SOCIAL = ["bluesky", "mastodon", "x", "threads", "linkedin"];
/** Paste packs for channels with no API: one item a week each, posted by a person. */
export const PASTE = { juejin: "zh-Hans", csdn: "zh-Hans", velog: "ko" };

/** The writer's daily spending limit, in US dollars (hard stop). */
export const DAILY_CAP_USD = 1;
/** Prices for the running estimate, US$ per million tokens, per writer id (first match wins), set at the higher
 *  list price that starts 2027-01-01 so the estimate errs high. An id not listed needs DAILY_PRICE_IN_PER_M and
 *  DAILY_PRICE_OUT_PER_M, or the run refuses to start; an answer from a version not listed stops the day. */
export const PRICE_TABLE = [
  { re: /^gemini-flash-lite-latest$|^gemini-\d+(?:\.\d+)?-flash-lite(?:-[\w.-]+)?$/, inPerM: 0.3, outPerM: 2.5 },
  { re: /^gemini-flash-latest$|^gemini-\d+(?:\.\d+)?-flash(?:-preview[\w.-]*|-\d+)?$/, inPerM: 1.5, outPerM: 7.5 },
];
export const DEFAULT_PRICE_IN_PER_M = 1.5;
export const DEFAULT_PRICE_OUT_PER_M = 7.5;
/** Thinking tokens are billed as output; the worst case of a call adds this many on top of its output cap. */
export const THINKING_ALLOWANCE = 4096;
export const DEFAULT_WRITER_MODEL = "gemini-flash-latest";

/** Back-translation: every item until this many pass in a row, then one in SPOT_EVERY. */
export const BACK_FIRST = 10;
export const SPOT_EVERY = 7;
export const BACK_PASS_SCORE = 0.8;
export const TOPIC_GAP_DAYS = 60;

/** The AI label each language's pages and posts carry (the Chinese one is the label China's rules ask for). */
export const AI_LABEL = {
  en: "AI-assisted", ja: "AI支援で作成", "zh-Hans": "本文由AI辅助生成", ko: "AI 지원으로 작성",
  es: "Escrito con ayuda de IA", "pt-BR": "Escrito com ajuda de IA", de: "Mit KI-Unterstützung geschrieben", fr: "Rédigé avec l'aide de l'IA",
};
/** The disclosure an article carries on every channel: how it was made, in the reader's language. */
export const DISCLOSURE = {
  en: "AI-assisted: written by an automated writer from checked product facts and the API reference; not reviewed by a person before publishing.",
  ja: "AI支援で作成：確認済みの製品情報とAPIリファレンスをもとに自動で書かれた記事です。公開前に人による確認はしていません。",
  "zh-Hans": "本文由AI辅助生成：根据核实过的产品信息和API参考自动撰写，发布前未经人工审核。",
  ko: "AI 지원으로 작성: 확인된 제품 정보와 API 레퍼런스를 바탕으로 자동 작성되었으며, 게시 전에 사람이 검토하지 않았습니다.",
  es: "Escrito con ayuda de IA: redactado automáticamente a partir de datos verificados del producto y de la referencia de la API; nadie lo revisó antes de publicarlo.",
  "pt-BR": "Escrito com ajuda de IA: redigido automaticamente a partir de dados verificados do produto e da referência da API; ninguém o revisou antes da publicação.",
  de: "Mit KI-Unterstützung geschrieben: automatisch aus geprüften Produktangaben und der API-Referenz erstellt; vor der Veröffentlichung nicht von einer Person geprüft.",
  fr: "Rédigé avec l'aide de l'IA : écrit automatiquement à partir de faits vérifiés sur le produit et de la référence de l'API ; non relu par une personne avant publication.",
};
export const READ_MORE = {
  en: "Full article", ja: "記事全文", "zh-Hans": "全文", ko: "전체 글", es: "Artículo completo", "pt-BR": "Artigo completo", de: "Ganzer Artikel", fr: "Article complet",
};

/** YYYY-MM-DD plus n days (UTC). */
export function addDays(date, n) {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
export const today = () => new Date().toISOString().slice(0, 10);
/** ISO week label, e.g. 2027-W01. */
export function isoWeek(date) {
  const d = new Date(`${date}T00:00:00Z`);
  const day = (d.getUTCDay() + 6) % 7;
  d.setUTCDate(d.getUTCDate() - day + 3);
  const firstThursday = new Date(Date.UTC(d.getUTCFullYear(), 0, 4));
  const week = 1 + Math.round(((d - firstThursday) / 86400000 - 3 + ((firstThursday.getUTCDay() + 6) % 7)) / 7);
  return `${d.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
}
/** The env name for a secret, per language first (X_ACCESS_TOKEN_JA), then for every language (X_ACCESS_TOKEN). */
export function secretFor(env, name, lang) {
  const suffix = lang ? `_${lang.toUpperCase().replace(/-/g, "_")}` : "";
  return (suffix && env[`${name}${suffix}`]) || env[name] || "";
}
