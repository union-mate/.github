#!/usr/bin/env node
/**
 * Posts the day's items to the channels in the design's matrix, each within its weekly cap, and records every URL in
 * the item's front matter (`published`). Also writes the weekly paste pack for channels with no API.
 *
 *   node scripts/daily/publish.mjs              # today's items (UTC); DRY_RUN=1: what would be posted, no call, no change
 *   node scripts/daily/publish.mjs intent       # marks today's X and LinkedIn posts (commit before publishing)
 *                                               # LATE_DAYS=6: the articles of the last 6 days instead of today's (a
 *                                               # product with postWhenLive, once its site has the pages)
 *   node scripts/daily/publish.mjs pastepack    # content/paste-pack/<ISO week>.md for Juejin, CSDN and Velog
 *
 * An item is posted only when every check passes again now (so a hand-edited `publish: true` changes nothing), its
 * language's gate has passed, the channel is on (its secrets exist), the record does not show it posted, the weekly
 * cap and spacing allow it, and (where the API can list the account's posts) the channel does not already have it.
 */
import { join, resolve } from "node:path";
import { writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { MATRIX, PASTE, AI_LABEL, DISCLOSURE, READ_MORE, pageUrl, addDays, isoWeek, today, REPO, CONTENT_DIR } from "./config.mjs";
import { loadProductBundle } from "./bundle.mjs";
import { PRODUCTS, loadConfiguredProduct } from "./products.mjs";
import { checkItem, checkSocial, titlesBefore } from "./check.mjs";
import { loadItems, loadState, langState, updateItem, readJSON, loadHashes, writeIfChanged } from "./record.mjs";
import { CHANNELS } from "./channels/index.mjs";
import { redact } from "./channels/http.mjs";

const SECRETISH = /KEY|TOKEN|PASSWORD|SECRET|PAT$/;
const secretValues = (env) => Object.entries(env).filter(([k, v]) => SECRETISH.test(k) && v).map(([, v]) => v);

/** Whether a channel may post in a language on a date: under its weekly cap (posts recorded in the 7 days ending
 *  that date) and spaced at least 7/cap days (rounded down) after the last post. Counted from the repo's record. */
export function capAllows({ items, channel, lang, date }) {
  const cap = MATRIX[channel]?.[lang];
  if (!cap) return { ok: false, reason: `${channel} does not post in ${lang}` };
  const at = items.filter((i) => i.lang === lang).map((i) => i.meta.published?.[channel]?.at).filter(Boolean);
  const week = at.filter((d) => d >= addDays(date, -6) && d <= date).length;
  if (week >= cap) return { ok: false, reason: `weekly cap reached (${week} of ${cap} in the 7 days to ${date})` };
  const last = at.filter((d) => d <= date).sort().at(-1);
  const gap = Math.floor(7 / cap);
  if (last && addDays(last, gap) > date) return { ok: false, reason: `spacing: last post ${last}, next from ${addDays(last, gap)}` };
  return { ok: true };
}

/** Whether an article's page answers: a product with postWhenLive links to no page that is not there yet. */
export async function pageLive(url, fetch = globalThis.fetch) {
  try { const r = await fetch(url, { signal: AbortSignal.timeout(20_000) }); return r.status === 200; } catch { return false; }
}
async function livePages(d, resolveBundle, fetch) {
  const live = new Map();
  for (const it of d.todays) if (resolveBundle(it).product?.postWhenLive && it.meta.publish === true) live.set(it.lang, await pageLive(pageUrl(it.lang, it.meta.slug, blogSiteOf(it)), fetch));
  return live;
}

/** Where an article's product serves its articles; undefined for the shared site. */
const blogSiteOf = (it) => (Object.hasOwn(PRODUCTS, it.meta.product || "brain") ? PRODUCTS[it.meta.product || "brain"].blogSite : undefined);

function makeBundleResolver(bundle, bundleFor) {
  const cache = new Map();
  return (it) => {
    const id = it?.meta?.product || "brain";
    if (bundle && (bundle.product?.id ?? "brain") === id) return bundle;
    if (bundleFor) return bundleFor(id);
    if (!cache.has(id)) cache.set(id, loadProductBundle(REPO, id));
    return cache.get(id);
  };
}

/** Whether one channel may post one language's item today, and what it would post; { skip } says why not. */
function due({ ch, lang, todays, items, en, env, resolveBundle, state, social, hashes, date, on: postOn = date, live, ownMarker = false }) {
  const it = todays.find((i) => i.lang === lang);
  if (!it) return { skip: "no item today" };
  if (PRODUCTS[it.meta.product || "brain"]?.social === false) return { skip: "off: this product's articles go to its own site only" };
  const on = ch.enabled(env, lang);
  if (on !== true) return { skip: `off: ${on}` };
  const itemBundle = resolveBundle(it);
  const c = checkItem(it, { bundle: itemBundle, languageState: state, source: en, titles: titlesBefore(items, it) });
  if (!c.pass) return { skip: `checks failed: ${Object.entries(c.results).filter(([, v]) => v === "fail").map(([k]) => (k === "gate" ? `gate (language ${langState(state, lang)})` : k)).join(", ")}` };
  if (itemBundle.product?.postWhenLive && !live?.get(lang)) return { skip: "its page is not live yet: the later run posts it" };
  const rec = it.meta.published?.[ch.id];
  if (rec?.url) return { skip: `already posted: ${rec.url}` };
  if (rec?.pending && !ownMarker) return { skip: `marked as being posted by run ${rec.run} on ${rec.at}, with no URL recorded: it may be on ${ch.id} already. Check the account by hand, then set its url (and keep at) or delete the marker.` };
  if (!ownMarker) { const cap = capAllows({ items, channel: ch.id, lang, date: postOn }); if (!cap.ok) return { skip: cap.reason }; }
  const url = pageUrl(lang, it.meta.slug, blogSiteOf(it));
  let text;
  if (ch.kind === "social") {
    const p = social[`${ch.id}:${lang}`];
    if (!p?.ok) return { skip: p ? `post refused: ${p.reasons.join("; ")}` : "no post written" };
    const others = hashes.posts.filter((h) => !(h.key === `${ch.id}:${lang}` && h.date === date));
    const sc = checkSocial({ channel: ch.id, lang, text: p.text, core: p.text.split("\n\n")[0], url }, { bundle: itemBundle, record: others, languageState: state });
    if (!sc.pass) return { skip: `post refused: ${sc.reasons.join("; ")}` };
    text = p.text;
  }
  return { it, url, text };
}

function load(contentDir, date, productId) {
  const items = loadItems(join(contentDir, "daily"));
  const todaysAll = items.filter((i) => i.date === date);
  const todays = productId ? todaysAll.filter((i) => (i.meta.product || "brain") === productId) : todaysAll;
  return { items, todays, en: todays.find((i) => i.lang === "en"), state: loadState(contentDir), social: readJSON(join(contentDir, "daily", date, "social.json"), {}), hashes: loadHashes(contentDir) };
}

/** Channels that cannot list the account's own posts (X, LinkedIn) post only under a marker committed first:
 *  published.<channel> = { pending: true, at, run }. The workflow commits the markers, then publishes with the same
 *  RUN_ID; a marker from another run blocks the post until a person checks the channel. */
export async function markIntents({ contentDir, date, on = date, env = process.env, fetch = globalThis.fetch, bundle, bundleFor, productId, runId, dryRun = false, log = () => {}, channels = CHANNELS }) {
  if (!runId) throw new Error("RUN_ID is not set: markers need the run's id");
  const d = load(contentDir, date, productId);
  const resolveBundle = makeBundleResolver(bundle, bundleFor);
  const marked = [], live = await livePages(d, resolveBundle, fetch);
  for (const ch of channels.filter((c) => !c.find)) {
    for (const lang of Object.keys(MATRIX[ch.id] ?? {})) {
      const x = due({ ch, lang, ...d, env, resolveBundle, date, on, live });
      if (x.skip) { log(`skip ${ch.id}:${lang}: ${x.skip}`); continue; }
      marked.push({ channel: ch.id, lang });
      if (dryRun) { log(`Dry run: would mark ${ch.id}:${lang} as being posted.`); continue; }
      updateItem(x.it, { published: { ...(x.it.meta.published ?? {}), [ch.id]: { pending: true, at: on, run: runId } } });
      log(`marked ${ch.id}:${lang} as being posted (run ${runId})`);
    }
  }
  return { marked };
}

export async function publishDay({ contentDir, date, on = date, env = process.env, fetch = globalThis.fetch, dryRun = false, log = () => {}, bundle, bundleFor, productId, channels = CHANNELS, runId = "" }) {
  const d = load(contentDir, date, productId);
  const resolveBundle = makeBundleResolver(bundle, bundleFor);
  const hidden = secretValues(env), live = await livePages(d, resolveBundle, fetch);
  const r = { posted: [], skipped: [], errors: [], wouldPost: [] };
  const skip = (channel, lang, reason) => { r.skipped.push({ channel, lang, reason }); log(`skip ${channel}:${lang}: ${reason}`); };
  const fail = (channel, lang, e) => { const error = redact(String(e?.message ?? e), hidden); r.errors.push({ channel, lang, error }); log(`FAILED ${channel}:${lang}: ${error}`); };
  const caches = new Map();
  const cache = (ch, lang) => { const k = `${ch}:${lang}`; if (!caches.has(k)) caches.set(k, {}); return caches.get(k); };
  const record = (it, ch, rec) => updateItem(it, { published: { ...(it.meta.published ?? {}), [ch]: rec } });

  // Records lost in the last 6 days (a run that posted but could not commit): read back from the channel's own list.
  if (!dryRun && on === date) for (const ch of channels.filter((c) => c.find)) {
    for (const lang of Object.keys(MATRIX[ch.id] ?? {})) {
      if (ch.enabled(env, lang) !== true) continue;
      for (const it of d.items.filter((i) => i.lang === lang && i.date < date && i.date >= addDays(date, -6) && i.meta.publish === true && !i.meta.published?.[ch.id])) {
        try {
          const found = await ch.find({ item: it, lang, url: pageUrl(lang, it.meta.slug, blogSiteOf(it)), env, fetch, date: it.date, cache: cache(ch.id, lang) });
          if (found) { record(it, ch.id, { url: found, at: it.date, recovered: true }); log(`${ch.id}:${lang} ${it.date} was posted but not recorded: recorded ${found}`); }
        } catch (e) { fail(ch.id, lang, e); }
      }
    }
  }

  if (!d.todays.length) { log(`${dryRun ? "Dry run: n" : "N"}othing to publish on ${date}.`); return r; }
  for (const ch of channels) {
    for (const lang of Object.keys(MATRIX[ch.id] ?? {})) {
      const it0 = d.todays.find((i) => i.lang === lang);
      const rec = it0?.meta.published?.[ch.id];
      const ownMarker = Boolean(!ch.find && rec?.pending && runId && rec.run === runId);
      if (!ch.find && !ownMarker && !rec && !dryRun) { const x0 = due({ ch, lang, ...d, env, resolveBundle, date, on, live }); skip(ch.id, lang, x0.skip ?? "needs a committed marker first (publish.mjs intent), so a lost record can never post it twice"); continue; }
      const x = due({ ch, lang, ...d, env, resolveBundle, date, on, live, ownMarker });
      if (x.skip) { skip(ch.id, lang, x.skip); continue; }
      if (dryRun) { r.wouldPost.push({ channel: ch.id, lang, url: x.url }); log(`Dry run: would post ${date} ${lang} to ${ch.id} (${x.url}), unless the channel already has it.`); continue; }
      const ctx = { item: x.it, lang, url: x.url, text: x.text, env, fetch, date, cache: cache(ch.id, lang) };
      try {
        const found = ch.find ? await ch.find(ctx) : null;
        if (found) {
          record(x.it, ch.id, { url: found, at: on, recovered: true });
          r.posted.push({ channel: ch.id, lang, url: found, recovered: true });
          log(`${ch.id}:${lang} was already there: recorded ${found}`);
          continue;
        }
        const made = await ch.post(ctx);
        record(x.it, ch.id, { url: made.url, at: on });
        r.posted.push({ channel: ch.id, lang, url: made.url });
        log(`posted ${ch.id}:${lang}: ${made.url}`);
      } catch (e) { fail(ch.id, lang, e); }
    }
  }
  if (dryRun) log(`Dry run: ${r.wouldPost.length} posts would go out on ${date}. Nothing posted, nothing changed.`);
  return r;
}

/** The weekly paste pack: for each channel with no API, the newest item of this ISO week whose checks and language gate
 *  pass, with its AI label, for a person to post by hand. */
export async function pastePack({ contentDir, date, dryRun = false, log = () => {}, bundle, bundleFor, productId }) {
  const week = isoWeek(date);
  const file = join(contentDir, "paste-pack", `${week}.md`);
  if (bundle?.product?.langs && !Object.values(PASTE).some((l) => bundle.product.langs.includes(l))) {
    log(`Skip paste pack: product "${bundle.product.id}" does not publish in paste-pack languages (${Object.values(PASTE).join(", ")}).`);
    return { file, skipped: true };
  }
  const state = loadState(contentDir);
  const resolveBundle = makeBundleResolver(bundle, bundleFor);
  const everything = loadItems(join(contentDir, "daily"));
  const items = everything.filter((i) => isoWeek(i.date) === week && i.date <= date && (!productId || (i.meta.product || "brain") === productId));
  const parts = [`# Paste pack ${week}`, "", "For a person to post by hand: one item a week per channel. Paste the title and the text as they are; the AI label stays at the top.", ""];
  for (const [channel, lang] of Object.entries(PASTE)) {
    const name = { juejin: "Juejin", csdn: "CSDN", velog: "Velog" }[channel];
    parts.push(`## ${name} (${lang})`, "");
    if (langState(state, lang) !== "passed") { parts.push(`Nothing this week: the language gate for ${lang} is ${langState(state, lang)}.`, ""); continue; }
    const en = (d) => everything.find((i) => i.date === d && i.lang === "en");
    const pick = items.filter((i) => i.lang === lang && checkItem(i, { bundle: resolveBundle(i), languageState: state, source: en(i.date), titles: titlesBefore(everything, i) }).pass).at(-1);
    if (!pick) { parts.push("Nothing this week: no item in this language passed every check.", ""); continue; }
    const url = pageUrl(lang, pick.meta.slug, blogSiteOf(pick));
    parts.push(`Title: ${pick.meta.title}`, "", "~~~~markdown", `> ${AI_LABEL[lang]}`, "", `*${DISCLOSURE[lang]}*`, "", pick.body.trim(), "", `${READ_MORE[lang]}: ${url}?ref=${channel}`, "~~~~", "");
  }
  const text = `${parts.join("\n").trim()}\n`;
  if (dryRun) { log(`Dry run: would write ${file}. Nothing changed.`); return { file, text }; }
  writeIfChanged(file, text);
  log(`Wrote ${file}`);
  return { file, text };
}

async function main() {
  const [cmd] = process.argv.slice(2);
  const contentDir = resolve(process.env.CONTENT_DIR || CONTENT_DIR);
  const date = process.env.TODAY || today();
  const dryRun = process.env.DRY_RUN === "1";
  const hidden = secretValues(process.env);
  const log = (s) => { const t = redact(s, hidden); console.log(t); if (process.env.GITHUB_STEP_SUMMARY) writeFileSync(process.env.GITHUB_STEP_SUMMARY, `${t}\n`, { flag: "a" }); };
  const runId = process.env.RUN_ID || "";
  const configured = loadConfiguredProduct(process.env);
  const bundle = configured ? loadProductBundle(REPO, configured) : undefined;
  const productId = configured?.id;
  if (configured?.social === false) { log(`${configured.name}: articles go to its own site only; no channel is called.`); return; }
  if (cmd === "pastepack") { await pastePack({ contentDir, date, dryRun, log, bundle, productId }); return; }
  const late = Number(process.env.LATE_DAYS || 0);
  if (!Number.isInteger(late) || late < 0 || late > 30) throw new Error("LATE_DAYS: a number of days, 30 at most");
  if (late && !configured?.postWhenLive) { log("This product posts on the day itself: nothing to do."); return; }
  const written = new Set(loadItems(join(contentDir, "daily")).map((i) => i.date));
  const dates = late ? Array.from({ length: late + 1 }, (_, i) => addDays(date, i - late)).filter((d) => written.has(d)) : [date];
  if (cmd === "intent") { for (const d of dates) await markIntents({ contentDir, date: d, on: date, dryRun, log, bundle, productId, runId: runId || (dryRun ? "dry-run" : "") }); return; }
  if (cmd) { console.error("usage: publish.mjs [intent | pastepack]"); process.exit(2); }
  const errors = [];
  for (const d of dates) errors.push(...(await publishDay({ contentDir, date: d, on: date, dryRun, log, bundle, productId, runId })).errors);
  if (errors.length) { log(`${errors.length} channel posts failed (above); the others went out.`); process.exitCode = 1; }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => { console.error(redact(e.message, secretValues(process.env))); process.exit(1); });
}
