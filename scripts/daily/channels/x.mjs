// X API v2: POST https://api.x.com/2/tweets, signed with OAuth 1.0a user context (long-lived keys; no refresh).
// Pay per use. Reading the account's own posts costs money too, so the record in the repo is the guard; X also
// refuses an identical text, and the run posts the stored text, so a rerun after a lost record is refused there.
import { createHmac, randomBytes } from "node:crypto";
import { call, jsonHeaders } from "./http.mjs";
import { needs, secretFor } from "./base.mjs";

const API = "https://api.x.com/2/tweets";
const pct = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
/** The OAuth 1.0a Authorization header for a request without form parameters (a JSON body is not signed). */
export function oauthHeader({ method, url, consumerKey, consumerSecret, token, tokenSecret, nonce = randomBytes(16).toString("hex"), timestamp = Math.floor(Date.now() / 1000) }) {
  const params = { oauth_consumer_key: consumerKey, oauth_nonce: nonce, oauth_signature_method: "HMAC-SHA1", oauth_timestamp: String(timestamp), oauth_token: token, oauth_version: "1.0" };
  const u = new URL(url);
  for (const [k, v] of u.searchParams) params[k] = v;
  const base = [method.toUpperCase(), pct(`${u.origin}${u.pathname}`), pct(Object.keys(params).sort().map((k) => `${pct(k)}=${pct(params[k])}`).join("&"))].join("&");
  const signature = createHmac("sha1", `${pct(consumerSecret)}&${pct(tokenSecret)}`).update(base).digest("base64");
  const oauth = { ...Object.fromEntries(Object.entries(params).filter(([k]) => k.startsWith("oauth_"))), oauth_signature: signature };
  return `OAuth ${Object.keys(oauth).sort().map((k) => `${pct(k)}="${pct(oauth[k])}"`).join(", ")}`;
}
export default {
  id: "x", kind: "social", secrets: ["X_API_KEY", "X_API_SECRET", "X_ACCESS_TOKEN", "X_ACCESS_SECRET"],
  enabled: needs("X_API_KEY", "X_API_SECRET", "X_ACCESS_TOKEN", "X_ACCESS_SECRET"),
  async post(ctx) {
    const [consumerKey, consumerSecret, token, tokenSecret] = ["X_API_KEY", "X_API_SECRET", "X_ACCESS_TOKEN", "X_ACCESS_SECRET"].map((n) => secretFor(ctx.env, n, ctx.lang));
    const authorization = oauthHeader({ method: "POST", url: API, consumerKey, consumerSecret, token, tokenSecret });
    let r;
    try {
      r = (await call(ctx.fetch, API, { method: "POST", headers: jsonHeaders({ authorization }), body: JSON.stringify({ text: ctx.text }) }, [consumerKey, consumerSecret, token, tokenSecret])).json();
    } catch (e) {
      if (e.status === 403 && /duplicate/i.test(e.body ?? "")) throw new Error('X refused the text as a duplicate: an earlier run probably posted it and its record was lost. Find the post on the account and set the item\'s published.x to {"url": "<its URL>", "at": "<the item\'s date>"} by hand.');
      throw e;
    }
    const id = r?.data?.id;
    if (!id) throw new Error("X answered without a post id");
    return { url: `https://x.com/i/web/status/${id}`, id };
  },
};
