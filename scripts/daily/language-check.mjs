#!/usr/bin/env node
/**
 * The production language check: for each language, a fresh test end user says "I live in X", then "I moved to Y last
 * month"; recall asks where they live and expects Y; the user is deleted. Sets content/language_state.json to passed or
 * failed per language. Nothing in a language goes out until its check has passed.
 *
 *   AINS_PROD_TEST_KEY=ainsb_live_... node scripts/daily/language-check.mjs
 *
 * The key must be a live key (of a separate test account): a test key (ainsb_test_) reaches the sandbox, which stores
 * sentences as given, so it would prove nothing. Without a key the run does nothing. The calls cost a few units each.
 * Env: AINS_BRAIN_BASE_URL (default the SDK's), CONTENT_DIR.
 */
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { LANGS, CONTENT_DIR } from "./config.mjs";
import { readJSON, writeJSON } from "./record.mjs";
import { call, jsonHeaders, redact } from "./channels/http.mjs";

export const DEFAULT_BASE_URL = "https://api-brain.ai-no-te.io";

/** Per language: where the user lived, where they moved (every way the new place may be written), and the question. */
export const CASES = {
  en: { home: "I live in Leeds.", moved: "I moved to Bristol last month.", query: "Where do I live?", then: ["Leeds"], now: ["Bristol"] },
  ja: { home: "私は大阪に住んでいます。", moved: "先月、札幌に引っ越しました。", query: "私はどこに住んでいますか？", then: ["大阪", "Osaka"], now: ["札幌", "Sapporo"] },
  "zh-Hans": { home: "我住在上海。", moved: "我上个月搬到了成都。", query: "我住在哪里？", then: ["上海", "Shanghai"], now: ["成都", "Chengdu"] },
  ko: { home: "저는 대구에 살아요.", moved: "지난달에 부산으로 이사했어요.", query: "저는 어디에 살아요?", then: ["대구", "Daegu"], now: ["부산", "Busan"] },
  es: { home: "Vivo en Sevilla.", moved: "Me mudé a Valencia el mes pasado.", query: "¿Dónde vivo?", then: ["Sevilla", "Seville"], now: ["Valencia"] },
  "pt-BR": { home: "Eu moro em Recife.", moved: "Eu me mudei para Curitiba no mês passado.", query: "Onde eu moro?", then: ["Recife"], now: ["Curitiba"] },
  de: { home: "Ich wohne in Köln.", moved: "Ich bin letzten Monat nach Leipzig umgezogen.", query: "Wo wohne ich?", then: ["Köln", "Cologne"], now: ["Leipzig"] },
  fr: { home: "J'habite à Nantes.", moved: "J'ai déménagé à Lille le mois dernier.", query: "Où est-ce que j'habite ?", then: ["Nantes"], now: ["Lille"] },
};

const daysAgo = (now, n) => new Date(now.getTime() - n * 86400000).toISOString().replace(/\.\d{3}Z$/, "Z");

export async function languageCheck({ apiKey, statePath, baseUrl = DEFAULT_BASE_URL, fetch = globalThis.fetch, log = () => {}, now = new Date(), langs = LANGS, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), waitMs = 420_000 }) {
  if (!apiKey) { log("AINS_PROD_TEST_KEY is not set: language check skipped, nothing changed."); return { action: "skipped", results: [] }; }
  if (apiKey.startsWith("ainsb_test_")) throw new Error("AINS_PROD_TEST_KEY is a test key: the sandbox stores sentences as given, so the check would prove nothing. Use a live key of a separate test account.");
  const base = baseUrl.replace(/\/+$/, "");
  const headers = (extra = {}) => jsonHeaders({ authorization: `Bearer ${apiKey}`, ...extra });
  const api = async (method, path, body) => (await call(fetch, `${base}${path}`, { method, headers: headers(method === "GET" ? {} : { "idempotency-key": `langcheck_${randomUUID()}` }), ...(body ? { body: JSON.stringify(body) } : {}) }, [apiKey])).json();
  /** A write answered 202: read its status until it is no longer pending. */
  const settle = async (r) => {
    if (r?.status !== "pending" || !r.request_id) return r;
    const until = Date.now() + waitMs;
    for (;;) {
      await sleep(5000);
      let st;
      try { st = await api("GET", `/v1/requests/${encodeURIComponent(r.request_id)}`); } catch (e) { if (Date.now() > until) throw e; continue; }
      if (st.status !== "pending") { if (st.status !== "stored") throw new Error(`write ended ${st.status}`); return st; }
      if (Date.now() > until) throw new Error("write still pending after the wait");
    }
  };
  const state = readJSON(statePath, { languages: {} });
  const results = [];
  for (const lang of langs) {
    const c = CASES[lang];
    const user_id = `langcheck-${lang.toLowerCase()}-${randomUUID().slice(0, 8)}`;
    let verdict = "failed", why = "";
    try {
      await settle(await api("POST", "/v1/memories", { user_id, text: c.home, occurred_at: daysAgo(now, 90) }));
      await settle(await api("POST", "/v1/memories", { user_id, text: c.moved, occurred_at: daysAgo(now, 30) }));
      const r = await api("POST", "/v1/recall", { user_id, query: c.query });
      const top = r.facts?.[0];
      const said = `${top?.fact ?? ""} ${top?.source_text ?? ""}`;
      if (!top) why = "recall returned no fact";
      else if (c.now.some((p) => said.includes(p))) { verdict = "passed"; why = "recall put the new place first"; }
      else why = c.then.some((p) => said.includes(p)) ? "recall put the old place first" : "recall's first fact named neither place";
    } catch (e) {
      why = redact(e.message, [apiKey]);
    } finally {
      try { await api("DELETE", `/v1/users/${encodeURIComponent(user_id)}`); } catch (e) { why += `; the test user ${user_id} could not be deleted: ${redact(e.message, [apiKey])}`; }
    }
    results.push({ lang, state: verdict, why });
    state.languages ??= {};
    state.languages[lang] = { state: verdict, checked_at: now.toISOString(), why };
    log(`${verdict === "passed" ? "passed" : "FAILED"} ${lang}: ${why}`);
  }
  writeJSON(statePath, state);
  return { action: "checked", results };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const contentDir = resolve(process.env.CONTENT_DIR || CONTENT_DIR);
  languageCheck({ apiKey: process.env.AINS_PROD_TEST_KEY ?? "", statePath: join(contentDir, "language_state.json"), baseUrl: process.env.AINS_BRAIN_BASE_URL || DEFAULT_BASE_URL, log: (s) => console.log(s) })
    .catch((e) => { console.error(redact(e.message, [process.env.AINS_PROD_TEST_KEY ?? ""])); process.exit(1); });
}
