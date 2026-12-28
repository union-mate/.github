#!/usr/bin/env node
/**
 * Writes one day: an English source article from the facts bundle and a topic from content/topics.json, its seven
 * translations, back-translation checks (the first 10 per language, then 1 in 7), and short social posts for the
 * languages whose gate has passed. Then runs every check and stores the results in each file's front matter.
 *
 *   node scripts/daily/write.mjs            # today (UTC); DRY_RUN=1 says what it would do: no call, no file change
 *
 * Env: GEMINI_API_KEY (the writing key), or GOOGLE_WRITER_ACCOUNT and GOOGLE_WRITER_TOKEN (signed in to Google without a
 * key; needs a full model id), DAILY_WRITER_MODEL (default in config.mjs), DAILY_WRITER_THINKING_LEVEL
 * (optional), DAILY_PRICE_IN_PER_M / DAILY_PRICE_OUT_PER_M (US$ per million tokens; needed when the writer id has no
 * price in config.mjs PRICE_TABLE), TODAY,
 * CONTENT_DIR, DRY_RUN=1, DAILY_WRITER=fake (offline; only with a CONTENT_DIR outside this repository's content/).
 * A run never spends more than US$1.00 a day (cost.json keeps the day's total across reruns).
 */
import { join, resolve } from "node:path";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import {
  LANGS, MATRIX, SOCIAL, SITE, AI_LABEL, pageUrl, addDays, today, REPO, CONTENT_DIR, DAILY_CAP_USD,
  DEFAULT_WRITER_MODEL, BACK_FIRST, SPOT_EVERY, BACK_PASS_SCORE, TOPIC_GAP_DAYS,
} from "./config.mjs";
import { loadProductBundle } from "./bundle.mjs";
import { loadConfiguredProduct, productOf, productForDate } from "./products.mjs";
import { checkItem, checkSocial, titlesBefore } from "./check.mjs";
import { CostMeter, CostCapError, geminiWriter, fakeWriter, pricesFor, writerAccess } from "./writer.mjs";
import { CLAIMS_SYSTEM, claimsSha, judge as judgeClaims, evidenceText, short as shortText, postStatements, statementsOf } from "./claims.mjs";
import { BANNED_EXAMPLES, bannedExamplesFor } from "./rules.mjs";
import { loadItems, itemFile, itemText, writeIfChanged, writeJSON, readJSON, updateItem, loadState, langState, loadHashes, hashesFile } from "./record.mjs";
import { parseArticle } from "../content-queue.mjs";

const LANG_NAME = { ja: "Japanese", "zh-Hans": "Simplified Chinese", ko: "Korean", es: "Spanish", "pt-BR": "Brazilian Portuguese", de: "German", fr: "French" };
const MAX_OUT = { source: 8192, translate: 8192, back: 6144, score: 1024, social: 2048, claims: 16384 };
/** Reasoning per task: hidden reasoning is billed as output and counts against the output cap, so a translation
 *  left at the default level ran out of room (trial day 2026-12-11). "low" is the lowest this writer accepts (it refused
 *  "minimal" with a 400). DAILY_WRITER_THINKING_LEVEL overrides all. */
const THINK = { source: "low", translate: "low", back: "low", score: "low", social: "low", claims: "low" };
const SOCIAL_LIMIT = { x: "at most 150 characters (75 for Japanese, Chinese or Korean)", bluesky: "at most 200 characters", mastodon: "at most 350 characters", threads: "at most 350 characters", linkedin: "at most 600 characters" };

// ---------------------------------------------------------------- topic choice and back-translation schedule

/** The topic used longest ago (never used first; bank order breaks ties), skipping any used in the last 60 days. */
export function pickTopic(topics, used, date) {
  const last = new Map();
  for (const u of used) if (!last.has(u.topic) || last.get(u.topic) < u.date) last.set(u.topic, u.date);
  const ok = topics.filter((t) => !last.has(t.id) || addDays(last.get(t.id), TOPIC_GAP_DAYS) <= date);
  if (!ok.length) throw new Error(`no topic is free: every topic was used in the last ${TOPIC_GAP_DAYS} days (add topics to content/topics.json)`);
  return ok.map((t, i) => ({ t, i, at: last.get(t.id) ?? "" })).sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.i - b.i))[0].t;
}

const bt = (h) => h.back_translation ?? h.meta?.back_translation ?? {};
/** Whether the next item in a language needs a back-translation check: every item until 10 pass in a row (counted
 *  from the last failure), then the first after those and every 7th from there. */
export function needsBackTranslation(history) {
  let lastFail = -1;
  history.forEach((h, i) => { if (bt(h).checked && bt(h).pass === false) lastFail = i; });
  const after = history.slice(lastFail + 1);
  let passes = 0, tenth = -1;
  after.forEach((h, i) => { if (bt(h).checked && bt(h).pass) { passes++; if (passes === BACK_FIRST) tenth = i; } });
  if (passes < BACK_FIRST) return true;
  return (after.length - (tenth + 1)) % SPOT_EVERY === 0;
}
/** A translation's language is indexable once 10 items pass back-translation in a row (a failure starts again). */
export function languageIndexable(itemsOfLang) {
  let run = 0;
  for (const it of itemsOfLang) { const b = bt(it); if (b.checked) run = b.pass ? run + 1 : 0; }
  return run >= BACK_FIRST;
}

// ---------------------------------------------------------------- what the writer is told

function sdkSummary(bundle) {
  const src = readFileSync(bundle.sdkSrcPath ?? join(REPO, "ts", "src", "index.ts"), "utf8");
  const lines = [];
  for (const [name, info] of bundle.sdk.methods.info) {
    const sig = new RegExp(`^ {2}(?:async )?\\*?${name}\\([^\\n]*`, "m").exec(src)?.[0].trim().replace(/\s*\{$/, "") ?? name;
    lines.push(`- brain.${sig}${info.schema ? `\n    ${info.schema} fields: ${[...bundle.schemaProps[info.schema]].join(", ")}` : ""}`);
  }
  const out = (n) => `${n}: ${[...(bundle.schemaProps[n] ?? [])].join(", ")}`;
  return [
    'Package: ains-brain (npm). Import: import { AinsBrain, isPending } from "ains-brain";',
    "Client: const brain = new AinsBrain({ apiKey: process.env.AINS_BRAIN_API_KEY! });",
    `Client options: ${[...bundle.sdk.clientOptions].join(", ")}. Per-call options (last argument): ${[...bundle.sdk.requestOptions].join(", ")}.`,
    `Other exports: ${[...bundle.sdk.exports].filter((e) => /Error$|^isPending$|^DEFAULT_/.test(e)).join(", ")}.`,
    "Methods (exact signatures):", ...lines,
    "Answer shapes:", out("RetainResponse"), out("RecallResponse"), out("RecalledFact"), out("CorrectionResponse"), out("HistoryResponse"), out("Change"), out("FactsResponse"), out("Fact"), out("DeleteResponse"), out("GrantInfo"), out("PendingResponse"), out("RequestStatusResponse"),
  ].join("\n");
}
const RULES = (slug) => `Rules (a program checks every one; an article that breaks one is not published):
1. State only facts found in FACTS or SDK. Every number, price, date, endpoint and field name you write must appear there exactly as given. Do not compute or round new numbers. Do not invent customers, results or quotes.
2. Tutorial form, 600 to 900 words of prose (code not counted): a short story from the use case, why an agent gets it wrong, the API idea, one TypeScript code sample, how to use it in an agent, and a closing "## Try it" section that ends with the link ${SITE}/?ref=blog-${slug}
3. Use "## " headings. One \`\`\`ts code block (a second one is allowed). The code uses only the package "ains-brain" and only the calls under SDK, with arguments exactly as their signatures show (an object for retain, recall and correct; an id string first for the user methods). Only fields listed for each request type. Put any comment on its own line starting with //. Keep strings in the code in English.
4. Never use these words in any form: ${BANNED_EXAMPLES}. Name no company, product, engine or test other than AINS Brain and its SDK.
5. Do not mention human languages, translation or locales at all.
6. Links: only ${SITE}/... and nothing else.
7. Where FACTS says a feature is "preview", say it is in preview. The service is in public beta.
8. Write for a busy developer. Tell one story from start to end; do not drift into a second problem. In the prose, write dates the way people talk ("in January", "eight months later"), never timestamps; exact timestamps belong only in the code. Say each fact once.
9. Show the payoff: right after the code, show what the key calls return (a short \`\`\`json block or a sentence naming the answer, using only fields from the answer shapes under SDK), so the reader sees the result, not only the call. In the code, use what each call returns instead of discarding it.`;

function trackerApiSummary(bundle) {
  const product = bundle.product ?? {};
  const apiBase = product.apiBase ?? "";
  const apiKeyEnv = product.apiKeyEnv ?? "AINS_API_KEY";
  const routes = bundle.endpoints.map((e) => `- ${e.method} ${e.path}: ${e.summary}`);
  const keySchemas = Object.keys(bundle.schemaProps).map((n) => `${n}: ${[...bundle.schemaProps[n]].join(", ")}`);
  const mcpTools = bundle.raw.product?.mcp?.tools ?? [];
  const headers = bundle.raw.product?.headers ?? [];
  const out = [
    `API base URL: ${apiBase}.`,
    `Auth header: Authorization: Bearer $${apiKeyEnv}.`,
    ...(headers.length ? [`Standard headers: ${headers.join(", ")}.`] : []),
    "Endpoints (exact methods and paths):", ...routes,
    "Schemas and exact JSON fields:", ...keySchemas,
    "Allowed values (use no others, in code or in text):",
    ...(bundle.shapes ?? []).flatMap((s) => [...s.values].map(([k, v]) => `${s.name}.${k}: ${[...v].join(", ")}`)),
  ];
  if (mcpTools.length) {
    out.push(`MCP server: ${bundle.raw.product?.mcp?.endpoint ?? "/mcp"}. Tools (${mcpTools.length}): ${mcpTools.join(", ")}.`);
  }
  return out.join("\n");
}

const TRACKER_RULES = (slug, product) => {
  const apiKeyEnv = product.apiKeyEnv ?? "AINS_API_KEY";
  const site = product.site ?? SITE;
  const scenario = product.scenario ?? `a short concrete team or agent-workflow scenario, why naive task coordination breaks down, how the ${product.name} API handles it`;
  return `Rules (a program checks every one; an article that breaks one is not published):
1. State only facts found in FACTS or API. Every number, price, status code, date, endpoint and field name you write must appear there exactly as given. Do not compute or round new numbers. Do not invent customers, results or quotes.
2. Tutorial form, 600 to 900 words of prose (code not counted): ${scenario}, one \`\`\`bash code block with runnable curl calls and one \`\`\`json block showing a real response or payload, how to wire it into a team or agent loop, and a closing "## Try it" section that ends with the link ${product.ctaUrl(slug)}
3. Use "## " headings. Only \`\`\`bash and \`\`\`json code blocks are allowed (no TypeScript, Python or HTML blocks). Every bash line must be either \`export ${apiKeyEnv}=${product.apiKeyExample ?? "ainsb_test_..."}\` or a \`curl\` call targeting ${product.apiBase}/... (no pipes, no && or ; chaining, no subshells other than $(uuidgen)). Every JSON field in curl -d bodies and \`\`\`json blocks must exist in the API schemas. Put any bash comment on its own line starting with #. Keep strings in code in English.
4. Never use these words in any form: ${bannedExamplesFor(product)}.${product.forbidAIWord ? ' NEVER write the word "AI" anywhere in the title, description or article body.' : ""} Name no company, vendor, engine or product other than ${product.name}.
5. Do not mention human languages, translation or locales at all.
6. Links: only ${site}/... and ${product.apiBase}/... (only inside curl calls) and nothing else. For example origins or domains (such as embed \`origin\`), use ${site} — never write example.com, acme.com or any third-party domain name, even without https://.
7. Write for a busy developer. Tell one clear story from start to end; say each fact once.
8. Show the payoff: right after the \`\`\`bash curl block, show a \`\`\`json block of the key response or error body using only verified schema fields so the reader sees what comes back, not only the request.`;
};

/** An article without its fenced code blocks: the back-translation compares prose only (the code check covers code,
 *  and a translation may translate code comments). */
export const proseOnly = (md) => String(md).replace(/```[\s\S]*?```/g, "").replace(/\n{3,}/g, "\n\n").trim();

/** The problems a repair is told about: a too-short article gets a concrete word target above the floor. */
export function repairProblems(problems) {
  return problems.map((p) => /^length: too short/.test(p) ? `${p}. Add substance (an example, a pitfall, a step) until the prose (code not counted) is about 700 words` : p);
}

export function requestFor(task, input) {
  const product = input.product ?? input.bundle?.product ?? productOf();
  const banned = bannedExamplesFor(product);
  if (task === "source" || task === "repair_source") {
    const facts = Object.fromEntries(input.topic.facts.map((r) => [r, input.bundle.resolve(r)]));
    if (product.codeMode === "rest-http") {
      const system = `You write one developer tutorial for the ${product.name} blog. ${product.name} is ${product.tagline}.\n${TRACKER_RULES(input.topic.id, product)}\nAnswer with JSON only: {"title": string (under 80 characters), "description": string (one sentence, under 155 characters), "slug": string (lowercase words joined by hyphens, under 50 characters), "body_markdown": string}.`;
      let user = `DATE: ${input.date}\nTOPIC: ${JSON.stringify({ use_case: input.topic.label, angle: input.topic.angle, endpoints: input.topic.endpoints, mcp_tools: input.topic.mcp_tools ?? [] })}${input.topic.search ? `\nSEARCH PHRASE: readers look for "${input.topic.search}". Use it, or its words in a natural order, once in the title and once in the first paragraph; nowhere else on purpose.` : ""}${product.claimCheck ? `\nPROOF: a second reader must prove every sentence that names ${product.name}, a call, a field or a number by quoting FACTS or API. Say what they say, in their terms, with their conditions. No absolute words ("never", "instantly", "always") that they do not use, and no results, savings or customers. Show no JSON-RPC answer in a sample: say in words what an MCP tool returns.` : ""}\nFACTS: ${JSON.stringify(facts)}\nAPI:\n${trackerApiSummary(input.bundle)}`;
      if (task === "repair_source") user += `\n\nYOUR DRAFT:\n${JSON.stringify(input.draft)}\n\nThe checks found these problems; fix every one and keep the rest:\n- ${input.problems.join("\n- ")}`;
      return { system, user, maxOutputTokens: MAX_OUT.source, json: true, thinkingLevel: THINK.source };
    }
    const system = `You write one developer tutorial for the AINS Brain blog. AINS Brain is a memory API for AI agents: it stores dated facts about each end user of an app.\n${RULES(input.topic.id)}\nAnswer with JSON only: {"title": string (under 80 characters), "description": string (one sentence, under 155 characters), "slug": string (lowercase words joined by hyphens, under 50 characters), "body_markdown": string}.`;
    let user = `DATE: ${input.date}\nTOPIC: ${JSON.stringify({ use_case: input.topic.label, angle: input.topic.angle, calls: input.topic.calls })}\nFACTS: ${JSON.stringify(facts)}\nSDK:\n${sdkSummary(input.bundle)}`;
    if (task === "repair_source") user += `\n\nYOUR DRAFT:\n${JSON.stringify(input.draft)}\n\nThe checks found these problems; fix every one and keep the rest:\n- ${input.problems.join("\n- ")}`;
    return { system, user, maxOutputTokens: MAX_OUT.source, json: true, thinkingLevel: THINK.source };
  }
  if (task === "translate" || task === "repair_translate") {
    const commentHint = product.codeMode === "rest-http" ? "comment lines that start with #" : "comment lines that start with //";
    const extraNoAI = product.forbidAIWord ? ' NEVER write "AI", "人工知能", "生成AI", "埋め込み" (use "組み込み" or "アプリ内ボード" instead) or "グラフ" (use "依存関係マップ" instead).' : "";
    const system = `Translate a developer article from English into ${LANG_NAME[input.lang]} for developers. Keep exactly: every heading line (same count and level, heading text translated), every code block character for character (you may translate only ${commentHint}), every number, date, endpoint, field name, link and product name. Do not add or drop sentences. Never use these words: ${banned}.${extraNoAI} Do not mention human languages or translation. Answer with JSON only: {"title": string, "description": string, "body_markdown": string}.`;
    let user = JSON.stringify({ title: input.source.title, description: input.source.description, body_markdown: input.source.body });
    if (task === "repair_translate") user += `\n\nYOUR DRAFT:\n${JSON.stringify(input.draft)}\n\nThe checks found these problems; fix every one:\n- ${input.problems.join("\n- ")}`;
    return { system, user, maxOutputTokens: MAX_OUT.translate, json: true, thinkingLevel: THINK.translate };
  }
  if (task === "back") return { system: "Translate this developer article into English, sentence by sentence, as literally as reads naturally. Keep code blocks as they are. Answer with the English text only.", user: input.text, maxOutputTokens: MAX_OUT.back, json: false, thinkingLevel: THINK.back };
  if (task === "score") {
    return {
      system: 'Compare two English developer articles: SOURCE and BACK (a translation of SOURCE translated back). Do they say the same things: the same facts, numbers, steps and warnings? Code blocks are left out of both. Wording may differ. Answer with JSON only: {"score": number from 0 to 1, "same_meaning": boolean, "differences": [at most 3 short strings]}. same_meaning is false if any fact, number or step differs or is missing.',
      user: `SOURCE:\n${input.source}\n\nBACK:\n${input.back}`, maxOutputTokens: MAX_OUT.score, json: true, thinkingLevel: THINK.score,
    };
  }
  if (task === "claims") {
    return { system: CLAIMS_SYSTEM, user: `EVIDENCE:\n${input.evidence}\n\nSTATEMENTS:\n${input.statements.map((s) => JSON.stringify({ id: s.id, kind: s.kind, text: s.text, ...(s.problem ? { your_last_answer: s.problem } : {}) })).join("\n")}${input.statements.some((s) => s.problem) ? "\n\nYou answered these before, but your quotes did not hold (your_last_answer). Judge them again, and copy each quote exactly as it stands in EVIDENCE, short and from one line." : ""}`,
      maxOutputTokens: MAX_OUT.claims, json: true, thinkingLevel: THINK.claims };
  }
  if (task === "social") {
    const extraNoAI = product.forbidAIWord ? ' NEVER write "AI" or "人工知能" in the post text.' : ""
      + (product.claimCheck ? " Every statement must be proven by the article: promise nothing it does not say, with its conditions, and no absolute words (never, completely, instantly, real-time, 完全に, 確実に, リアルタイム) unless it uses them." : "");
    const system = `Write one short post per channel about the article below, in ${input.lang === "en" ? "English" : LANG_NAME[input.lang]}, for developers. Each post is written fresh and must make a busy developer stop scrolling: open with the reader's problem or a short question they would recognise from their own app (not with the product name), then give one concrete outcome from the article (what their user or agent gets). Name an API call or field at most once per post, and only if it helps; plain words over method names. Each post uses a different opening and a different detail. Lengths: ${input.channels.map((c) => `${c} ${SOCIAL_LIMIT[c]}`).join("; ")}. No link and no AI label (both are added). At most one hashtag. Same rules as the article: only facts in it, never these words: ${banned};${extraNoAI} no superlatives; do not mention human languages or translation. Answer with JSON only: {"posts": {${input.channels.map((c) => `"${c}": string`).join(", ")}}}.`;
    return { system, user: JSON.stringify({ title: input.title, body_markdown: input.body }), maxOutputTokens: MAX_OUT.social, json: true, thinkingLevel: THINK.social };
  }
  throw new Error(`unknown task ${task}`);
}

const parseJSON = (text, what) => {
  const t = String(text).trim().replace(/^```(?:json)?\n?/, "").replace(/\n?```$/, "");
  try { return JSON.parse(t); } catch { throw new Error(`the writer's ${what} was not JSON`); }
};
const sanitizeSlug = (s) => String(s ?? "").toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 51).replace(/-+$/, "");
const one = (s) => String(s ?? "").replace(/\s+/g, " ").trim();

// ---------------------------------------------------------------- one day

export async function writeDay({ contentDir, date, writer, bundle, topics, meter, product, dryRun = false, log = () => {} }) {
  const prod = product ? (typeof product === "string" ? productOf(product) : product) : (bundle?.product ?? productOf());
  const langs = prod.langs;
  const dailyDir = join(contentDir, "daily"), dayDir = join(dailyDir, date);
  const state = loadState(contentDir);
  const all = loadItems(dailyDir);
  const day = () => all.filter((i) => i.date === date);
  const socialFile = join(dayDir, "social.json"), costFile = join(dayDir, "cost.json");
  const social = readJSON(socialFile, {});
  const socialWanted = (prod.social === false ? [] : SOCIAL).flatMap((ch) => Object.keys(MATRIX[ch]).filter((l) => langs.includes(l) && (prod.requireLanguageGate === false || langState(state, l) === "passed")).map((l) => `${ch}:${l}`));
  const missing = langs.filter((l) => !day().some((i) => i.lang === l));
  const claimsPending = () => { const en = day().find((i) => i.lang === "en"); return Boolean(prod.claimCheck && en && en.meta.approved !== true && !en.meta.claims?.checked); };
  const btPending = day().filter((i) => i.lang !== "en" && (i.meta.back_translation?.required && !i.meta.back_translation?.checked));
  const socialMissing = socialWanted.filter((k) => !social[k]);
  const result = { written: [], skipped: [], cost: null, product: prod.id };
  const productUsed = () => all.filter((i) => i.lang === "en" && (i.meta.product ?? "brain") === prod.id).map((i) => ({ topic: i.meta.topic, date: i.date }));

  if (dryRun) {
    const en = day().find((i) => i.lang === "en");
    const topic = en ? en.meta.topic : pickTopic(topics, productUsed(), date).id;
    const calls = missing.length + (missing.length - (missing.includes("en") ? 1 : 0)) * 2 + btPending.length * 2 + new Set(socialMissing.map((k) => k.split(":")[1])).size;
    log(`Dry run: ${date} [${prod.id}], topic ${topic}; would write ${missing.length ? missing.join(", ") : "nothing new"}; ${socialMissing.length} social posts; at most ${calls} writer calls, never past US$${meter.capUsd.toFixed(2)} for the day. Nothing called, nothing changed.`);
    return { ...result, dryRun: true, topic, missing, socialMissing };
  }
  if (!missing.length && !btPending.length && !socialMissing.length && !claimsPending()) {
    log(`${date}: every item and post is written already; nothing to do.`);
    recheck({ contentDir, date, bundle, state, all, langs, productId: prod.id, log });
    return result;
  }

  meter.seed(readJSON(costFile, {}));
  const ask = async (task, input) => {
    const req = requestFor(task, input);
    const worst = meter.reserve(req.system + req.user, req.maxOutputTokens);
    try {
      const r = await writer.generate({ task, input, ...req });
      meter.add(r.usage, worst);
      if (r.modelVersion && writer.versionPriced && !writer.versionPriced(r.modelVersion))
        meter.stopped = "the writer answered as a version whose price is not in config.mjs (PRICE_TABLE): set DAILY_PRICE_IN_PER_M and DAILY_PRICE_OUT_PER_M";
      return r.text;
    } catch (e) {
      if (e.notCharged) meter.rejected(); // refused before any writing: not billed
      else meter.add(e.usage ?? {}, worst); // a failed call may still have been charged: count its worst case
      throw e;
    } finally {
      writeJSON(costFile, { date, ...meter.toJSON() });
      result.cost = meter.toJSON();
    }
  };
  const askClaims = (evidence) => async (statements) => parseJSON(await ask("claims", { statements, evidence, product: prod }), "claims").answers;
  const skip = (what, e) => { result.skipped.push({ what, reason: e.message }); log(`${date} ${what}: not written (${e.message})`); };
  const productMeta = prod.id !== "brain" ? { product: prod.id } : {};

  // 1. the English source
  let en = day().find((i) => i.lang === "en");
  if (!en) {
    try {
      const topic = pickTopic(topics, productUsed(), date);
      let draft = parseJSON(await ask("source", { topic, bundle, date, product: prod }), "article");
      const taken = new Set(all.map((i) => i.meta.slug));
      let slug = sanitizeSlug(draft.slug) || sanitizeSlug(topic.id);
      if (taken.has(slug)) slug = `${slug.slice(0, 42).replace(/-+$/, "")}-${date.replace(/-/g, "")}`;
      const build = (d) => ({ date, lang: "en", file: itemFile(dailyDir, date, "en"), body: String(d.body_markdown ?? ""),
        meta: { title: one(d.title), description: one(d.description), slug, lang: "en", date, topic: topic.id, ...productMeta, index: false, publish: false, checks: {}, back_translation: { checked: false, required: false, reason: "source article" }, published: {} } });
      let it = build(draft);
      const enCtx = { bundle, languageState: { languages: { en: { state: "passed" } } } };
      const c = checkItem(it, enCtx);
      let reasons = c.reasons, cur = draft;
      for (let round = 1; reasons.length && round <= 2; round++) {
        log(`${date} en: draft failed ${reasons.length} checks; repair ${round} of 2`);
        try {
          const d2 = parseJSON(await ask("repair_source", { topic, bundle, date, product: prod, draft: cur, problems: repairProblems(reasons) }), "article");
          const fixed = build(d2), r2 = checkItem(fixed, enCtx).reasons;
          if (r2.length < reasons.length || (r2.length === reasons.length && r2.join() !== reasons.join())) { it = fixed; cur = d2; reasons = r2; }
        } catch (e) { if (e instanceof CostCapError) throw e; log(`${date} en: repair failed (${e.message})`); }
      }
      writeIfChanged(it.file, itemText(it.meta, it.body));
      all.push(it); en = it; result.written.push("en");
    } catch (e) {
      skip("en", e);
      return result; // no source, nothing else can be written
    }
  }

  // 1b. every claim proven from the facts, for a product that asks for it: the sentences that are not go back to the
  //     writer twice; what still stands unproven holds the article
  if (claimsPending()) {
    const judge = async (it) => {
      const statements = statementsOf({ title: it.meta.title, description: it.meta.description, body: it.body });
      const evidence = evidenceText(bundle, [it.body, ...(topics.find((t) => t.id === it.meta.topic)?.endpoints ?? [])]);
      const problems = await judgeClaims(statements, evidence, prod, askClaims(evidence));
      return { pass: !problems.length, checked: true, on: date, sha: claimsSha(it), statements: statements.length, problems };
    };
    const enCtx = { bundle, languageState: { languages: { en: { state: "passed" } } } };
    const mechanical = (it) => { const c = checkItem(it, enCtx); return c.reasons.filter((r) => !/^(?:claims|review): /.test(r)); };
    const topic = topics.find((t) => t.id === en.meta.topic);
    try {
      en.meta.claims = await judge(en);
      for (let round = 1; !en.meta.claims.pass && topic && missing.includes("en") && round <= 2; round++) {
        log(`${date} en: ${en.meta.claims.problems.length} of ${en.meta.claims.statements} statements not proven; repair ${round} of 2`);
        let draft = { title: en.meta.title, description: en.meta.description, slug: en.meta.slug, body_markdown: en.body }, problems = [...en.meta.claims.problems, ...mechanical(en)], fixed;
        for (let i = 0; i < 2; i++) { // a repair that breaks another check gets one more try
          draft = parseJSON(await ask("repair_source", { topic, bundle, date, product: prod, draft, problems: repairProblems(problems.map((p) => (/^not proven/.test(p) ? `${p}: say only what FACTS or API state, or take the sentence out` : p))) }), "article");
          fixed = { ...en, body: String(draft.body_markdown ?? ""), meta: { ...en.meta, title: one(draft.title), description: one(draft.description) } };
          problems = mechanical(fixed);
          if (!problems.length) break;
        }
        if (problems.length > mechanical(en).length) continue;
        fixed.meta.claims = await judge(fixed);
        if (fixed.meta.claims.problems.length <= en.meta.claims.problems.length) { en.body = fixed.body; en.meta = fixed.meta; }
      }
    } catch (e) { skip("claim check", e); }
    if (en.meta.claims) {
      writeIfChanged(en.file, itemText(en.meta, en.body));
      log(en.meta.claims.pass ? `${date} en: all ${en.meta.claims.statements} statements proven from the facts` : `${date} en: ${en.meta.claims.problems.length} of ${en.meta.claims.statements} statements not proven`);
    }
  }

  // 2. translations
  for (const lang of langs.filter((l) => l !== "en" && !day().some((i) => i.lang === l))) {
    try {
      const source = { title: en.meta.title, description: en.meta.description, body: en.body };
      let draft = parseJSON(await ask("translate", { lang, source, product: prod }), "translation");
      const build = (d) => ({ date, lang, file: itemFile(dailyDir, date, lang), body: String(d.body_markdown ?? ""),
        meta: { title: one(d.title), description: one(d.description), slug: en.meta.slug, lang, date, topic: en.meta.topic, ...productMeta, source: "en", index: false, publish: false, checks: {}, published: {} } });
      let it = build(draft);
      const ctx = { bundle, languageState: { languages: { [lang]: { state: "passed" } } }, source: en };
      const firstProblems = checkItem({ ...it, meta: { ...it.meta, back_translation: { checked: false, required: false } } }, ctx).reasons;
      if (firstProblems.length) {
        log(`${date} ${lang}: first draft failed ${firstProblems.length} checks; one repair`);
        try { const fixed = build(parseJSON(await ask("repair_translate", { lang, source, product: prod, draft, problems: firstProblems }), "translation")); if (checkItem({ ...fixed, meta: { ...fixed.meta, back_translation: { checked: false, required: false } } }, ctx).reasons.length < firstProblems.length) it = fixed; } catch (e) { if (e instanceof CostCapError) throw e; log(`${date} ${lang}: repair failed (${e.message})`); }
      }
      const history = all.filter((i) => i.lang === lang && (i.meta.product ?? "brain") === prod.id && i.date < date);
      it.meta.back_translation = needsBackTranslation(history) ? { checked: false, required: true } : { checked: false, required: false, reason: "spot check: not this one" };
      writeIfChanged(it.file, itemText(it.meta, it.body));
      all.push(it); result.written.push(lang);
    } catch (e) {
      skip(lang, e);
      if (e instanceof CostCapError) break;
    }
  }

  // 3. back-translation checks that are due
  if (!meter.stopped) for (const it of day().filter((i) => i.lang !== "en" && i.meta.back_translation?.required && !i.meta.back_translation?.checked)) {
    try {
      const back = await ask("back", { lang: it.lang, text: proseOnly(it.body), product: prod });
      const s = parseJSON(await ask("score", { source: proseOnly(en.body), back, product: prod }), "score");
      const score = Number(s.score);
      const pass = Boolean(s.same_meaning) && Number.isFinite(score) && score >= BACK_PASS_SCORE;
      updateItem(it, { back_translation: { checked: true, required: true, pass, score: Number.isFinite(score) ? score : null, on: date, differences: (s.differences ?? []).slice(0, 3).map((d) => one(d).slice(0, 160)) } });
    } catch (e) {
      skip(`${it.lang} back-translation`, e);
      if (e instanceof CostCapError) break;
    }
  }

  // 4. social posts, fresh per channel and language, only for languages whose gate passed (or when product has no language gate)
  const hashes = loadHashes(contentDir);
  const byLang = {};
  for (const k of socialWanted.filter((k) => !social[k])) { const [ch, l] = k.split(":"); (byLang[l] ??= []).push(ch); }
  for (const [lang, channels] of Object.entries(byLang)) {
    if (meter.stopped) { skip(`social ${lang}`, new CostCapError(`cost cap: ${meter.stopped}`)); continue; }
    const it = day().find((i) => i.lang === lang);
    if (!it) continue;
    try {
      const out = parseJSON(await ask("social", { lang, channels, date, slug: it.meta.slug, title: it.meta.title, body: it.body, product: prod }), "posts");
      let unproven = {};
      if (prod.claimCheck) { // the article is the proof: a post may say only what it says
        const statements = postStatements(Object.fromEntries(channels.map((ch) => [ch, one(out.posts?.[ch])])));
        const evidence = `${it.meta.title}\n${it.meta.description}\n${it.body}`;
        const problems = await judgeClaims(statements, evidence, prod, askClaims(evidence));
        unproven = Object.fromEntries(statements.map((s) => [s.channel, problems.filter((p) => p.startsWith(`not proven: "${shortText(s.text)}"`))]));
      }
      for (const ch of channels) {
        const core = one(out.posts?.[ch]);
        const url = pageUrl(lang, it.meta.slug, prod.blogSite);
        const text = `${core}\n\n${AI_LABEL[lang]}\n${url}?ref=${ch}`;
        const c = checkSocial({ channel: ch, lang, text, core, url }, { bundle, record: hashes.posts, languageState: state });
        if (unproven[ch]?.length) { c.pass = false; c.reasons.push(...unproven[ch]); }
        social[`${ch}:${lang}`] = { text, ok: c.pass, reasons: c.reasons };
        if (c.pass) hashes.posts.push({ key: `${ch}:${lang}`, date, sig: c.sig });
        else log(`${date} ${ch}:${lang} post refused: ${c.reasons.join("; ")}`);
      }
      hashes.posts = hashes.posts.filter((p) => p.date >= addDays(date, -365));
      writeJSON(socialFile, social);
      writeJSON(hashesFile(contentDir), hashes);
    } catch (e) {
      skip(`social ${lang}`, e);
      if (e instanceof CostCapError) break;
    }
  }

  recheck({ contentDir, date, bundle, state, all, langs, productId: prod.id, log });
  if (meter.stopped || result.skipped.some((s) => /cost cap/.test(s.reason))) log(`${date}: stopped at the cost cap (US$${meter.spentUsd.toFixed(4)} of US$${meter.capUsd.toFixed(2)}). A rerun today continues within what is left.`);
  return result;
}

/** Runs every check on the day's items, stores the results, and sets `index` on every item of each language for that product. */
function recheck({ date, bundle, state, all, langs = LANGS, productId = "brain", log }) {
  const en = all.find((i) => i.date === date && i.lang === "en");
  for (const it of all.filter((i) => i.date === date)) {
    const c = checkItem(it, { bundle, languageState: state, source: en, titles: titlesBefore(all, it) });
    updateItem(it, { checks: c, publish: c.pass });
    log(`${c.pass ? "ok  " : "HELD"} ${date} ${it.lang}${c.pass ? "" : `: ${c.reasons.join("; ")}`}`);
  }
  for (const lang of langs) {
    const items = all.filter((i) => i.lang === lang && (i.meta.product ?? "brain") === productId);
    const open = lang === "en" || languageIndexable(items);
    for (const it of items) {
      const b = it.meta.back_translation ?? {};
      const index = open && it.meta.publish === true && !(b.checked && b.pass === false);
      if (it.meta.index !== index) updateItem(it, { index });
    }
  }
}

// ---------------------------------------------------------------- command line

async function main() {
  const contentDir = resolve(process.env.CONTENT_DIR || CONTENT_DIR);
  const date = process.env.TODAY || today();
  const dryRun = process.env.DRY_RUN === "1";
  const summary = (s) => { console.log(s); if (process.env.GITHUB_STEP_SUMMARY) writeFileSync(process.env.GITHUB_STEP_SUMMARY, `${s}\n`, { flag: "a" }); };
  const configured = loadConfiguredProduct(process.env);
  // If today already has an English source, keep its product so a rerun mid-day never switches products.
  // In org-level multi-repo mode (BLOG_CONFIG set), skip cleanly if another product repo already claimed today.
  const existingEnFile = itemFile(join(contentDir, "daily"), date, "en");
  let prod;
  if (existsSync(existingEnFile)) {
    const existing = parseArticle(readFileSync(existingEnFile, "utf8"), existingEnFile);
    const existingId = existing.meta.product || "brain";
    if (configured && existingId !== configured.id) {
      summary(`${date}: already written by product "${existingId}"; skipping "${configured.id}" run.`);
      return;
    }
    prod = configured ?? productOf(existingId);
  } else {
    prod = configured ?? productForDate(date, process.env);
  }
  const overrideTopics = prod.id === "brain"
    ? join(contentDir, "topics.json")
    : join(contentDir, "products", prod.id, "topics.json");
  const topicsFile = configured ? prod.topicsFile(REPO) : (existsSync(overrideTopics) ? overrideTopics : prod.topicsFile(REPO));
  const topics = JSON.parse(readFileSync(topicsFile, "utf8")).topics;
  const bundle = loadProductBundle(REPO, prod);
  const model = process.env.DAILY_WRITER_MODEL || DEFAULT_WRITER_MODEL;
  const prices = pricesFor(model, process.env);
  const meter = new CostMeter({ capUsd: DAILY_CAP_USD, inPerM: prices.inPerM, outPerM: prices.outPerM });
  const access = dryRun ? null : writerAccess(process.env);
  let writer;
  if (dryRun) writer = { generate: () => { throw new Error("dry run"); } };
  else if (process.env.DAILY_WRITER === "fake") {
    if (resolve(contentDir) === resolve(CONTENT_DIR)) throw new Error("DAILY_WRITER=fake writes placeholder text: set CONTENT_DIR to a folder outside this repository's content/");
    writer = fakeWriter();
  } else if (!access) {
    summary("::warning::GEMINI_API_KEY is not set: no article written today (content/README.md, owner steps).");
    return;
  } else writer = geminiWriter({ ...access, model, thinkingLevel: process.env.DAILY_WRITER_THINKING_LEVEL || undefined, pricesExplicit: prices.explicit });
  const r = await writeDay({ contentDir, date, writer, bundle, topics, meter, product: prod, dryRun, log: summary });
  if (r.cost) summary(`Writer cost today: US$${r.cost.spent_usd.toFixed(4)} of US$${r.cost.cap_usd.toFixed(2)} (${r.cost.calls} calls).`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => { console.error(e.message); process.exit(1); });
}
