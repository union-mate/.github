// Bluesky (AT Protocol): a session from the handle and an App Password (never the main password), then
// com.atproto.repo.createRecord with a link facet. Never twice: the account's latest posts are read first.
import { call, jsonHeaders } from "./http.mjs";
import { needs, secretFor, cacheOf, postLink, hasLink } from "./base.mjs";

async function session(ctx) {
  const service = (secretFor(ctx.env, "BSKY_SERVICE", ctx.lang) || "https://bsky.social").replace(/\/+$/, "");
  const handle = secretFor(ctx.env, "BSKY_HANDLE", ctx.lang), password = secretFor(ctx.env, "BSKY_APP_PASSWORD", ctx.lang);
  const s = (await call(ctx.fetch, `${service}/xrpc/com.atproto.server.createSession`, { method: "POST", headers: jsonHeaders(), body: JSON.stringify({ identifier: handle, password }) }, [password])).json();
  return { service, did: s.did, headers: jsonHeaders({ authorization: `Bearer ${s.accessJwt}` }), hidden: [password, s.accessJwt] };
}
const postUrl = (uri) => { const [, did, , rkey] = /^at:\/\/([^/]+)\/([^/]+)\/([^/]+)$/.exec(uri) ?? []; return did ? `https://bsky.app/profile/${did}/post/${rkey}` : null; };
/** Link facets: byte offsets in UTF-8. */
function facets(text) {
  const out = [];
  for (const m of text.matchAll(/https:\/\/\S+/g)) {
    const byteStart = Buffer.byteLength(text.slice(0, m.index), "utf8");
    out.push({ index: { byteStart, byteEnd: byteStart + Buffer.byteLength(m[0], "utf8") }, features: [{ $type: "app.bsky.richtext.facet#link", uri: m[0] }] });
  }
  return out;
}
export default {
  id: "bluesky", kind: "social", secrets: ["BSKY_HANDLE", "BSKY_APP_PASSWORD"],
  enabled: needs("BSKY_HANDLE", "BSKY_APP_PASSWORD"),
  async find(ctx) {
    const s = (cacheOf(ctx).session ??= await session(ctx));
    const r = (cacheOf(ctx).list ??= (await call(ctx.fetch, `${s.service}/xrpc/com.atproto.repo.listRecords?repo=${encodeURIComponent(s.did)}&collection=app.bsky.feed.post&limit=100`, { headers: s.headers }, s.hidden)).json());
    const hit = (r.records ?? []).find((x) => hasLink(x?.value?.text, postLink(ctx, "bluesky")));
    return hit ? postUrl(hit.uri) : null;
  },
  async post(ctx) {
    const s = (cacheOf(ctx).session ??= await session(ctx));
    const record = { $type: "app.bsky.feed.post", text: ctx.text, createdAt: new Date().toISOString(), langs: [ctx.lang], facets: facets(ctx.text) };
    const r = (await call(ctx.fetch, `${s.service}/xrpc/com.atproto.repo.createRecord`, { method: "POST", headers: s.headers, body: JSON.stringify({ repo: s.did, collection: "app.bsky.feed.post", record }) }, s.hidden)).json();
    const url = r.uri && postUrl(r.uri);
    if (!url) throw new Error("Bluesky answered without the post's address");
    return { url, id: r.uri };
  },
};
