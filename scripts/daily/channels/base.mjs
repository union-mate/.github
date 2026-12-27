// What every publisher shares: which secrets turn it on, and the body an article channel posts.
import { secretFor, DISCLOSURE, READ_MORE, AI_LABEL } from "../config.mjs";

/** enabled(env, lang): true when every secret exists (per language or for all), else why it is off. */
export const needs = (...names) => (env, lang) => {
  const missing = names.filter((n) => !secretFor(env, n, lang));
  return missing.length ? `set ${missing.join(", ")}` : true;
};
export const secrets = (env, lang, ...names) => names.map((n) => secretFor(env, n, lang));
/** An article as a channel posts it: the disclosure first, the text, then the own-site page. */
export const articleBody = ({ item, lang, url }) => `*${item.meta.approved === true ? AI_LABEL[lang] : DISCLOSURE[lang]}*\n\n${item.body.trim()}\n\n---\n\n${READ_MORE[lang]}: ${url}\n`;
/** Per run, per channel and language: an account's listing read once and reused for every item. */
export const cacheOf = (ctx) => (ctx.cache ??= {});
/** The exact link a social post of this channel carries (so /blog/en/foo never matches /blog/en/foo-bar). */
export const postLink = (ctx, channel) => `${ctx.url}?ref=${channel}`;
export const hasLink = (text, link) => { const t = String(text); let i = t.indexOf(link); while (i >= 0) { if (!/[\w-]/.test(t[i + link.length] ?? "")) return true; i = t.indexOf(link, i + 1); } return false; };
export { AI_LABEL, secretFor };
