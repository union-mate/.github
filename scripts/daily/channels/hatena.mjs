// Hatena Blog AtomPub: POST an Atom entry to https://blog.hatena.ne.jp/<id>/<blog>/atom/entry with Basic auth
// (Hatena ID and the blog's API key). The blog's editing mode should be Markdown. No canonical field.
import { call } from "./http.mjs";
import { productOf } from "../products.mjs";
import { needs, secretFor, articleBody, cacheOf } from "./base.mjs";

const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const unesc = (s) => String(s).replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&");
function conn(ctx) {
  const [id, blog, key] = ["HATENA_ID", "HATENA_BLOG_ID", "HATENA_API_KEY"].map((n) => secretFor(ctx.env, n, ctx.lang));
  const basic = Buffer.from(`${id}:${key}`).toString("base64");
  return { url: `https://blog.hatena.ne.jp/${encodeURIComponent(id)}/${encodeURIComponent(blog)}/atom/entry`, headers: { authorization: `Basic ${basic}` }, hidden: [key, basic] };
}
const alternate = (xml) => /<link[^>]*rel="alternate"[^>]*href="([^"]+)"/.exec(xml)?.[1] ?? /<link[^>]*href="([^"]+)"[^>]*rel="alternate"/.exec(xml)?.[1];
export default {
  id: "hatena", kind: "article", secrets: ["HATENA_ID", "HATENA_BLOG_ID", "HATENA_API_KEY"],
  enabled: needs("HATENA_ID", "HATENA_BLOG_ID", "HATENA_API_KEY"),
  async find(ctx) {
    const c = conn(ctx);
    const xml = (cacheOf(ctx).xml ??= (await call(ctx.fetch, c.url, { headers: c.headers }, c.hidden)).text);
    for (const e of xml.split("<entry").slice(1)) {
      const title = /<title[^>]*>([\s\S]*?)<\/title>/.exec(e)?.[1];
      if (title !== undefined && unesc(title) === ctx.item.meta.title) return alternate(e) ?? null;
    }
    return null;
  },
  async post(ctx) {
    const c = conn(ctx);
    const category = productOf(ctx.item.meta.product).tags.hatena?.[0] ?? "API";
    const xml = `<?xml version="1.0" encoding="utf-8"?>
<entry xmlns="http://www.w3.org/2005/Atom" xmlns:app="http://www.w3.org/2007/app">
  <title>${esc(ctx.item.meta.title)}</title>
  <content type="text/x-markdown">${esc(articleBody(ctx))}</content>
  <category term="${esc(category)}" />
  <app:control><app:draft>no</app:draft></app:control>
</entry>`;
    const r = await call(ctx.fetch, c.url, { method: "POST", headers: { ...c.headers, "content-type": "application/atom+xml; charset=utf-8" }, body: xml }, c.hidden);
    const url = alternate(r.text);
    if (!url) throw new Error("Hatena answered without the entry's page link");
    return { url };
  },
};
