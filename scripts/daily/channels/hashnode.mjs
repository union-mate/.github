// Hashnode (GraphQL, needs the paid Pro plan): off unless HASHNODE_ENABLED=1 and its secrets exist.
// The canonical field (originalArticleURL) and the header shape are from third-party code; confirm with one test post.
import { call, jsonHeaders } from "./http.mjs";
import { secretFor, articleBody, cacheOf } from "./base.mjs";

const API = "https://gql.hashnode.com";
async function gql(ctx, query, variables) {
  const pat = secretFor(ctx.env, "HASHNODE_PAT", ctx.lang);
  const r = (await call(ctx.fetch, API, { method: "POST", headers: jsonHeaders({ authorization: pat }), body: JSON.stringify({ query, variables }) }, [pat])).json();
  if (r.errors?.length) throw new Error(`Hashnode: ${r.errors.map((e) => e.message).join("; ").slice(0, 300)}`);
  return r.data;
}
export default {
  id: "hashnode", kind: "article", secrets: ["HASHNODE_PAT", "HASHNODE_PUBLICATION_ID"],
  enabled(env, lang) {
    if (env.HASHNODE_ENABLED !== "1") return "set HASHNODE_ENABLED=1 (needs the paid Pro plan)";
    const missing = ["HASHNODE_PAT", "HASHNODE_PUBLICATION_ID"].filter((n) => !secretFor(env, n, lang));
    return missing.length ? `set ${missing.join(", ")}` : true;
  },
  async find(ctx) {
    const d = (cacheOf(ctx).d ??= await gql(ctx, "query($id: ObjectId!) { publication(id: $id) { posts(first: 50) { edges { node { title url } } } } }", { id: secretFor(ctx.env, "HASHNODE_PUBLICATION_ID", ctx.lang) }));
    return d?.publication?.posts?.edges?.map((e) => e.node).find((n) => n.title === ctx.item.meta.title)?.url ?? null;
  },
  async post(ctx) {
    const input = { title: ctx.item.meta.title, contentMarkdown: articleBody(ctx), publicationId: secretFor(ctx.env, "HASHNODE_PUBLICATION_ID", ctx.lang), originalArticleURL: ctx.url, tags: [] };
    const d = await gql(ctx, "mutation($input: PublishPostInput!) { publishPost(input: $input) { post { id url } } }", { input });
    const url = d?.publishPost?.post?.url;
    if (!url) throw new Error("Hashnode answered without a URL");
    return { url, id: d.publishPost.post.id };
  },
};
