// Mastodon: POST /api/v1/statuses on the chosen instance with a token (scope write:statuses), with an
// Idempotency-Key. Never twice: the account's latest statuses are read first.
import { call, jsonHeaders } from "./http.mjs";
import { needs, secretFor, cacheOf, postLink, hasLink } from "./base.mjs";
import { sha } from "../record.mjs";

const conn = (ctx) => {
  const base = secretFor(ctx.env, "MASTODON_URL", ctx.lang).replace(/\/+$/, ""), token = secretFor(ctx.env, "MASTODON_TOKEN", ctx.lang);
  return { base, token, headers: jsonHeaders({ authorization: `Bearer ${token}` }) };
};
export default {
  id: "mastodon", kind: "social", secrets: ["MASTODON_URL", "MASTODON_TOKEN"],
  enabled: needs("MASTODON_URL", "MASTODON_TOKEN"),
  async find(ctx) {
    const c = conn(ctx);
    const cache = cacheOf(ctx);
    if (!cache.list) {
      const me = (await call(ctx.fetch, `${c.base}/api/v1/accounts/verify_credentials`, { headers: c.headers }, [c.token])).json();
      cache.list = (await call(ctx.fetch, `${c.base}/api/v1/accounts/${encodeURIComponent(me.id)}/statuses?limit=40&exclude_replies=true`, { headers: c.headers }, [c.token])).json();
    }
    return (Array.isArray(cache.list) ? cache.list : []).find((s) => hasLink(String(s?.content ?? "").replace(/&amp;/g, "&"), postLink(ctx, "mastodon")))?.url ?? null;
  },
  async post(ctx) {
    const c = conn(ctx);
    const headers = { ...c.headers, "idempotency-key": sha(`${ctx.item.date}|${ctx.lang}|${ctx.item.meta.slug}|mastodon`).slice(0, 32) };
    const r = (await call(ctx.fetch, `${c.base}/api/v1/statuses`, { method: "POST", headers, body: JSON.stringify({ status: ctx.text, language: ctx.lang.split("-")[0], visibility: "public" }) }, [c.token])).json();
    if (!r?.url) throw new Error("Mastodon answered without the status's address");
    return { url: r.url, id: r.id };
  },
};
