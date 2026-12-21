// cnblogs MetaWeblog (XML-RPC) at https://rpc.cnblogs.com/metaweblog/<user>; the secret is the blog's MetaWeblog
// token. Markdown through the "[Markdown]" category. Every post carries the Chinese AI label (China's labelling rule).
import { call } from "./http.mjs";
import { needs, secretFor, articleBody, AI_LABEL, cacheOf } from "./base.mjs";
import { request, response } from "./xmlrpc.mjs";

function conn(ctx) {
  const user = secretFor(ctx.env, "CNBLOGS_USER", ctx.lang), token = secretFor(ctx.env, "CNBLOGS_TOKEN", ctx.lang);
  return {
    user, token,
    rpc: async (method, params) => response((await call(ctx.fetch, `https://rpc.cnblogs.com/metaweblog/${encodeURIComponent(user)}`, { method: "POST", headers: { "content-type": "text/xml; charset=utf-8" }, body: request(method, params) }, [token])).text),
  };
}
async function blogId(c) {
  const blogs = await c.rpc("blogger.getUsersBlogs", ["", c.user, c.token]);
  const id = Array.isArray(blogs) ? blogs[0]?.blogid : undefined;
  if (!id) throw new Error("cnblogs: no blog for this user");
  return id;
}
export default {
  id: "cnblogs", kind: "article", secrets: ["CNBLOGS_USER", "CNBLOGS_TOKEN"],
  enabled: needs("CNBLOGS_USER", "CNBLOGS_TOKEN"),
  async find(ctx) {
    const c = conn(ctx);
    const posts = (cacheOf(ctx).posts ??= await c.rpc("metaWeblog.getRecentPosts", [await blogId(c), c.user, c.token, 20]));
    return (Array.isArray(posts) ? posts : []).find((p) => p?.title === ctx.item.meta.title)?.link ?? null;
  },
  async post(ctx) {
    const c = conn(ctx);
    const id = await blogId(c);
    const description = `> ${AI_LABEL[ctx.lang] ?? AI_LABEL["zh-Hans"]}\n\n${articleBody(ctx)}`;
    const postId = await c.rpc("metaWeblog.newPost", [id, c.user, c.token, { title: ctx.item.meta.title, description, categories: ["[Markdown]"] }, true]);
    const post = await c.rpc("metaWeblog.getPost", [String(postId), c.user, c.token]);
    if (!post?.link) throw new Error("cnblogs answered without the post's link");
    return { url: post.link, id: String(postId) };
  },
};
