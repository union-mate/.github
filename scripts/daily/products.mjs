// Product profile loader for the union-mate org-level daily article pipeline.
// Every topic/product repo defines its own `blog/product.json` (passed via BLOG_CONFIG),
// with zero hardcoded product profiles required in this shared engine.
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { LANGS, SITE } from "./config.mjs";

export const DEFAULT_PRODUCT = "brain";

export const PRODUCTS = {
  brain: {
    id: "brain",
    name: "AINS Brain",
    tagline: "a memory API for AI agents: it stores dated facts about each end user of an app",
    langs: LANGS,
    codeMode: "ts-sdk",
    requireLanguageGate: true,
    forbidAIWord: false,
    allowEnglishInvite: false,
    factsDir: (repo) => join(repo, "content", "facts"),
    topicsFile: (repo) => join(repo, "content", "topics.json"),
    ctaUrl: (slug) => `${SITE}/?ref=blog-${slug}`,
    tags: {
      devto: ["ai", "agents", "memory", "typescript"],
      qiita: ["TypeScript", "AI", "AIエージェント"],
      hatena: ["AI"],
    },
  },
  "project-mate": {
    id: "project-mate",
    name: "Project Mate",
    tagline: "a shared work list and board API where coding agents and teammates work from the same boards",
    langs: ["en", "ja"],
    codeMode: "rest-http",
    apiBase: "https://projects.ai-no-te.io",
    requireLanguageGate: false,
    forbidAIWord: true,
    allowEnglishInvite: true,
    factsDir: (repo) => join(repo, "content", "products", "project-mate", "facts"),
    topicsFile: (repo) => join(repo, "content", "products", "project-mate", "topics.json"),
    ctaUrl: (slug) => `${SITE}/?product=project-mate&ref=blog-${slug}`,
    tags: {
      devto: ["agents", "productivity", "api", "kanban"],
      qiita: ["API", "タスク管理", "MCP", "開発効率化"],
      hatena: ["API"],
    },
  },
};

/** Loads a product profile dynamically from a caller repo's `blog/product.json` and registers it in PRODUCTS. */
export function loadProductConfig(configPath) {
  const abs = resolve(configPath);
  const baseDir = dirname(abs);
  const raw = JSON.parse(readFileSync(abs, "utf8"));
  if (!raw || typeof raw.id !== "string" || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(raw.id)) {
    throw new Error(`${abs}: product.json requires a valid lowercase slug id`);
  }
  if (typeof raw.name !== "string" || !raw.name.trim()) throw new Error(`${abs}: missing product name`);
  if (typeof raw.tagline !== "string" || !raw.tagline.trim()) throw new Error(`${abs}: missing product tagline`);
  const langs = Array.isArray(raw.langs) && raw.langs.length ? raw.langs : LANGS;
  for (const l of langs) {
    if (!LANGS.includes(l)) throw new Error(`${abs}: unsupported language ${JSON.stringify(l)}`);
  }
  const codeMode = raw.codeMode === "ts-sdk" ? "ts-sdk" : "rest-http";
  const site = (typeof raw.site === "string" && raw.site.trim() ? raw.site.trim() : SITE).replace(/\/+$/, "");
  // where this product's articles are served, when not on the shared site: their links in posts name it
  const blogSite = raw.blogSite === undefined ? undefined : String(raw.blogSite).replace(/\/+$/, "");
  if (blogSite !== undefined && !/^https:\/\/[a-z0-9.-]+$/.test(blogSite)) throw new Error(`${abs}: blogSite must be an https origin`);
  const review = raw.review ?? "none";
  if (!["none", "held", "all"].includes(review)) throw new Error(`${abs}: review must be none, held or all`);
  const ctaPath = typeof raw.ctaPath === "string" ? raw.ctaPath : "/";
  const ctaQuery = typeof raw.ctaQuery === "string" ? raw.ctaQuery : "";
  const factsPath = resolve(baseDir, raw.factsDir ?? "facts");
  const topicsPath = resolve(baseDir, raw.topicsFile ?? "topics.json");
  const sdkEntry = typeof raw.sdkEntry === "string" && raw.sdkEntry.trim() ? resolve(baseDir, raw.sdkEntry) : undefined;
  const profile = {
    id: raw.id,
    name: raw.name.trim(),
    tagline: raw.tagline.trim(),
    langs,
    codeMode,
    ...(typeof raw.apiBase === "string" && raw.apiBase.trim() ? { apiBase: raw.apiBase.trim().replace(/\/+$/, "") } : {}),
    ...(typeof raw.apiKeyEnv === "string" && /^[A-Z][A-Z0-9_]*$/.test(raw.apiKeyEnv.trim()) ? { apiKeyEnv: raw.apiKeyEnv.trim() } : {}),
    site,
    ...(blogSite ? { blogSite } : {}),
    requireLanguageGate: raw.requireLanguageGate === true,
    forbidAIWord: raw.forbidAIWord === true,
    allowEnglishInvite: raw.allowEnglishInvite !== false,
    // each off unless the product turns it on: every claim proven from the facts, held articles offered as a pull request
    // ("held") or every article ("all"), and channel posts only once the article's page is live
    claimCheck: raw.claimCheck === true,
    review,
    postWhenLive: raw.postWhenLive === true,
    // false: articles go to the product's own site only; no post is written and no channel is called
    social: raw.social !== false,
    // what the article's story is about, in the writer's instructions (default: a team's or agents' task list)
    ...(typeof raw.scenario === "string" && raw.scenario.trim() ? { scenario: raw.scenario.trim() } : {}),
    ...(typeof raw.apiKeyExample === "string" && /^[A-Za-z0-9_.-]+$/.test(raw.apiKeyExample) ? { apiKeyExample: raw.apiKeyExample } : {}),
    factsDir: () => factsPath,
    topicsFile: () => topicsPath,
    ...(sdkEntry ? { sdkEntry } : {}),
    ctaUrl: (slug) => {
      const sep = ctaQuery ? (ctaQuery.includes("?") ? "&" : "?") : "?";
      const q = ctaQuery ? (ctaQuery.startsWith("?") ? ctaQuery : `?${ctaQuery}`) : "";
      return `${site}${ctaPath}${q}${q ? "&" : sep}ref=blog-${slug}`;
    },
    tags: raw.tags && typeof raw.tags === "object" ? raw.tags : {},
  };
  PRODUCTS[profile.id] = profile;
  return profile;
}

/** Loads BLOG_CONFIG from env if set; returns the registered profile or null. */
export function loadConfiguredProduct(env = process.env) {
  const cfg = String(env?.BLOG_CONFIG ?? "").trim();
  return cfg ? loadProductConfig(cfg) : null;
}

export const PRODUCT_IDS = () => Object.keys(PRODUCTS);

export function productOf(id) {
  const key = id || DEFAULT_PRODUCT;
  const p = Object.hasOwn(PRODUCTS, key) ? PRODUCTS[key] : null;
  if (!p) throw new Error(`unknown product: ${key} (known: ${Object.keys(PRODUCTS).join(", ")})`);
  return p;
}

export function productForDate(date, env = {}) {
  const configured = loadConfiguredProduct(env);
  if (configured) return configured;
  const override = String(env?.DAILY_PRODUCT ?? "").trim();
  if (override && override !== "auto") return productOf(override);
  const dayNum = Math.floor(Date.parse(`${date}T00:00:00Z`) / 86400000);
  const mod = ((dayNum % 5) + 5) % 5;
  return mod === 1 || mod === 3 ? PRODUCTS["project-mate"] : PRODUCTS.brain;
}
