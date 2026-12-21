// Threads API: create a TEXT container (POST /me/threads), publish it (POST /me/threads_publish), read its permalink.
// Never twice: the account's latest threads are read first. The token goes in the form body; GETs carry it in the
// query (as the API documents), and no error or log shows a URL's query.
import { call } from "./http.mjs";
import { needs, secretFor, cacheOf, postLink, hasLink } from "./base.mjs";

const API = "https://graph.threads.net/v1.0";
const form = (o) => ({ method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(o).toString() });
export default {
  id: "threads", kind: "social", secrets: ["THREADS_TOKEN"],
  enabled: needs("THREADS_TOKEN"),
  async find(ctx) {
    const t = secretFor(ctx.env, "THREADS_TOKEN", ctx.lang);
    const r = (cacheOf(ctx).list ??= (await call(ctx.fetch, `${API}/me/threads?fields=id,text,permalink&limit=50&access_token=${encodeURIComponent(t)}`, {}, [t])).json());
    return (r.data ?? []).find((x) => hasLink(x?.text, postLink(ctx, "threads")))?.permalink ?? null;
  },
  async post(ctx) {
    const t = secretFor(ctx.env, "THREADS_TOKEN", ctx.lang);
    const made = (await call(ctx.fetch, `${API}/me/threads`, form({ media_type: "TEXT", text: ctx.text, access_token: t }), [t])).json();
    if (!made?.id) throw new Error("Threads answered without a container id");
    const pub = (await call(ctx.fetch, `${API}/me/threads_publish`, form({ creation_id: made.id, access_token: t }), [t])).json();
    if (!pub?.id) throw new Error("Threads answered without a post id");
    const p = (await call(ctx.fetch, `${API}/${encodeURIComponent(pub.id)}?fields=permalink&access_token=${encodeURIComponent(t)}`, {}, [t])).json();
    return { url: p?.permalink ?? `https://www.threads.net/post/${pub.id}`, id: pub.id };
  },
};
