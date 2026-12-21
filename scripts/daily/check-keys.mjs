// Check every channel key that is set, without posting: each channel's own read of the account's recent posts
// (Bluesky signs in first). Prints one line per channel and language; a secret never appears.
import { pathToFileURL } from "node:url";
import { CHANNELS } from "./channels/index.mjs";
import { MATRIX, pageUrl } from "./config.mjs";
import { redact } from "./channels/http.mjs";

const SECRETISH = /KEY|TOKEN|PASSWORD|SECRET|PAT$/;

export async function checkKeys({ env = process.env, fetch = globalThis.fetch } = {}) {
  const hidden = Object.entries(env).filter(([k, v]) => SECRETISH.test(k) && v).map(([, v]) => v);
  const rows = [];
  for (const ch of CHANNELS) for (const lang of Object.keys(MATRIX[ch.id] ?? {})) {
    const on = ch.enabled(env, lang);
    if (on !== true) { rows.push({ channel: ch.id, lang, ok: null, why: on }); continue; }
    const ctx = { env, lang, fetch, item: { meta: { title: "(key check)", slug: "key-check" }, body: "" }, url: pageUrl(lang, "key-check"), cache: {} };
    try { await ch.find(ctx); rows.push({ channel: ch.id, lang, ok: true, why: "key works" }); }
    catch (e) { rows.push({ channel: ch.id, lang, ok: false, why: redact(String(e?.message ?? e), hidden) }); }
  }
  return rows;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const rows = await checkKeys();
  for (const r of rows) console.log(`${r.ok === true ? "OK  " : r.ok === false ? "FAIL" : "off "} ${r.channel}:${r.lang}  ${r.why}`);
  if (rows.some((r) => r.ok === false)) process.exitCode = 1;
}
