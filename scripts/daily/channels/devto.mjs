// Dev.to (Forem API): POST /api/articles with the api-key header, through the weekly queue's client
// (scripts/content-queue.mjs). Canonical: the own-site page. Never twice: the account's own articles are read first.
import { devto } from "../../content-queue.mjs";
import { productOf } from "../products.mjs";
import { needs, secretFor, articleBody, cacheOf } from "./base.mjs";

export default {
  id: "devto", kind: "article", secrets: ["DEVTO_API_KEY"],
  enabled: needs("DEVTO_API_KEY"),
  async find(ctx) {
    const { item, env, lang, fetch } = ctx;
    const mine = (cacheOf(ctx).mine ??= await devto(fetch, secretFor(env, "DEVTO_API_KEY", lang), "/articles/me/all?per_page=1000"));
    const same = Array.isArray(mine) ? mine.find((x) => x?.title === item.meta.title) : undefined;
    if (same && !same.published) throw new Error("an unpublished Dev.to draft has the same title: publish or delete it by hand, then rerun");
    return same?.url ?? null;
  },
  async post(ctx) {
    const { item, env, lang, fetch, url } = ctx;
    const tags = productOf(item.meta.product).tags?.devto ?? ["api"];
    const article = { title: item.meta.title, published: true, body_markdown: articleBody(ctx), tags, canonical_url: url, description: item.meta.description };
    const made = await devto(fetch, secretFor(env, "DEVTO_API_KEY", lang), "/articles", { method: "POST", body: JSON.stringify({ article }) });
    if (!made?.url) throw new Error("Dev.to answered without a URL");
    return { url: made.url, id: made.id };
  },
};
