// Qiita API v2: POST /api/v2/items with a Bearer token (scope write_qiita). No canonical field: the body links back.
import { call, jsonHeaders } from "./http.mjs";
import { productOf } from "../products.mjs";
import { needs, secretFor, articleBody, cacheOf } from "./base.mjs";

const API = "https://qiita.com/api/v2";
const auth = (ctx) => { const t = secretFor(ctx.env, "QIITA_TOKEN", ctx.lang); return { t, headers: jsonHeaders({ authorization: `Bearer ${t}` }) }; };
export default {
  id: "qiita", kind: "article", secrets: ["QIITA_TOKEN"],
  enabled: needs("QIITA_TOKEN"),
  async find(ctx) {
    const { t, headers } = auth(ctx);
    const mine = (cacheOf(ctx).mine ??= (await call(ctx.fetch, `${API}/authenticated_user/items?page=1&per_page=100`, { headers }, [t])).json());
    return (Array.isArray(mine) ? mine : []).find((x) => x?.title === ctx.item.meta.title)?.url ?? null;
  },
  async post(ctx) {
    const { t, headers } = auth(ctx);
    const tags = (productOf(ctx.item.meta.product).tags?.qiita ?? ["API"]).map((name) => ({ name, versions: [] }));
    const made = (await call(ctx.fetch, `${API}/items`, { method: "POST", headers, body: JSON.stringify({ title: ctx.item.meta.title, body: articleBody(ctx), tags, private: false, tweet: false }) }, [t])).json();
    if (!made?.url) throw new Error("Qiita answered without a URL");
    return { url: made.url, id: made.id };
  },
};
