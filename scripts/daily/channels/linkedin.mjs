// LinkedIn Posts API: POST https://api.linkedin.com/rest/posts as a member (w_member_social), a text post with an
// article card for the own-site page. Reading one's own posts needs a restricted permission, so the record in the
// repo is the guard. LINKEDIN_VERSION (YYYYMM) can be set when the default version is retired.
import { call, jsonHeaders } from "./http.mjs";
import { needs, secretFor } from "./base.mjs";

/** LinkedIn's "little text" format reserves these characters; a backslash keeps them as text. */
export const littleText = (s) => s.replace(/[\\|{}@[\]()<>#*_~]/g, (c) => `\\${c}`);
export default {
  id: "linkedin", kind: "social", secrets: ["LINKEDIN_TOKEN", "LINKEDIN_PERSON_ID"],
  enabled: needs("LINKEDIN_TOKEN", "LINKEDIN_PERSON_ID"),
  async post(ctx) {
    const token = secretFor(ctx.env, "LINKEDIN_TOKEN", ctx.lang), person = secretFor(ctx.env, "LINKEDIN_PERSON_ID", ctx.lang);
    const body = {
      author: `urn:li:person:${person}`, commentary: littleText(ctx.text), visibility: "PUBLIC",
      distribution: { feedDistribution: "MAIN_FEED", targetEntities: [], thirdPartyDistributionChannels: [] },
      content: { article: { source: ctx.url, title: ctx.item.meta.title, description: ctx.item.meta.description } },
      lifecycleState: "PUBLISHED", isReshareDisabledByAuthor: false,
    };
    const headers = jsonHeaders({ authorization: `Bearer ${token}`, "linkedin-version": ctx.env.LINKEDIN_VERSION || "202511", "x-restli-protocol-version": "2.0.0" });
    const r = await call(ctx.fetch, "https://api.linkedin.com/rest/posts", { method: "POST", headers, body: JSON.stringify(body) }, [token]);
    const urn = r.headers.get("x-restli-id");
    if (!urn) throw new Error("LinkedIn answered without the post's id");
    return { url: `https://www.linkedin.com/feed/update/${urn}/`, id: urn };
  },
};
