// The writer: the writing service's REST API (one call = one generateContent request), a running cost meter with a
// hard daily cap, and a fake writer for offline tests (no network, no key). The writer's id comes from the
// environment and is never written into an article or a record.
import { DEFAULT_PRICE_IN_PER_M, DEFAULT_PRICE_OUT_PER_M, DAILY_CAP_USD, DEFAULT_WRITER_MODEL, PRICE_TABLE, THINKING_ALLOWANCE, pageUrl, SITE } from "./config.mjs";
import { redact } from "./channels/http.mjs";
import { numberTokens } from "./bundle.mjs";

export class CostCapError extends Error {}

const price = (v, name) => { const n = Number(v); if (!(typeof v === "number" || /^\d+(\.\d+)?$/.test(String(v).trim())) || !Number.isFinite(n) || n <= 0) throw new Error(`${name}: not a price in US$ per million tokens (${v})`); return n; };
/** The prices for a writer id: DAILY_PRICE_IN_PER_M / DAILY_PRICE_OUT_PER_M when both are set, else the table; an id
 *  not in the table needs both set. */
export function pricesFor(model, env = {}) {
  if (env.DAILY_PRICE_IN_PER_M || env.DAILY_PRICE_OUT_PER_M) {
    return { inPerM: price(env.DAILY_PRICE_IN_PER_M, "DAILY_PRICE_IN_PER_M"), outPerM: price(env.DAILY_PRICE_OUT_PER_M, "DAILY_PRICE_OUT_PER_M"), explicit: true };
  }
  const row = PRICE_TABLE.find((r) => r.re.test(model));
  if (!row) throw new Error("the writer id set in DAILY_WRITER_MODEL has no price in config.mjs: set DAILY_PRICE_IN_PER_M and DAILY_PRICE_OUT_PER_M");
  return { inPerM: row.inPerM, outPerM: row.outPerM, explicit: false };
}
export const versionPriced = (version) => PRICE_TABLE.some((r) => r.re.test(String(version)));

/** Spending so far today and the cap. reserve() before a call refuses one whose worst case (input estimated high,
 *  output at its token cap) could pass the cap; add() after a call counts what it reported, thinking tokens as output.
 *  A call that cost more than its worst case stops every later call: the estimate can no longer be trusted. */
export class CostMeter {
  constructor({ capUsd = DAILY_CAP_USD, inPerM = DEFAULT_PRICE_IN_PER_M, outPerM = DEFAULT_PRICE_OUT_PER_M, spentUsd = 0 } = {}) {
    Object.assign(this, { capUsd: price(capUsd, "cap"), inPerM: price(inPerM, "input price"), outPerM: price(outPerM, "output price"), spentUsd, calls: 0, tokensIn: 0, tokensOut: 0, stopped: null });
  }
  /** Prior spending of the same day (from its cost.json). */
  seed(prior = {}) {
    const spent = Number(prior.spent_usd ?? 0);
    if (!Number.isFinite(spent) || spent < 0) { this.stopped = "the day's cost record cannot be read"; return this; }
    this.spentUsd += spent; this.calls += Number(prior.calls ?? 0);
    this.tokensIn += Number(prior.tokens_in ?? 0); this.tokensOut += Number(prior.tokens_out ?? 0);
    if (prior.stopped) this.stopped = prior.stopped;
    return this;
  }
  /** Input tokens estimated high: half the UTF-8 bytes (English runs near a quarter; CJK near a third). */
  estimateIn = (text) => Math.ceil(Buffer.byteLength(String(text), "utf8") / 2);
  worstCase(input, maxOut) { return (this.estimateIn(input) * this.inPerM + (maxOut + THINKING_ALLOWANCE) * this.outPerM) / 1e6; }
  reserve(input, maxOut) {
    if (this.stopped) throw new CostCapError(`cost cap: ${this.stopped}`);
    const worst = this.worstCase(input, maxOut);
    if (this.spentUsd + worst > this.capUsd)
      throw new CostCapError(`cost cap: US$${this.spentUsd.toFixed(4)} spent today; the next call could cost up to US$${worst.toFixed(4)}, past the US$${this.capUsd.toFixed(2)} cap`);
    return worst;
  }
  add(usage = {}, worst = 0) {
    const tin = Number(usage.promptTokenCount ?? 0), tout = Number(usage.candidatesTokenCount ?? 0) + Number(usage.thoughtsTokenCount ?? 0);
    let cost = (tin * this.inPerM + tout * this.outPerM) / 1e6;
    if (!tin && !tout) cost = worst; // no usage reported: count the worst case
    this.spentUsd += cost; this.calls++; this.tokensIn += tin; this.tokensOut += tout;
    if (worst && cost > worst + 1e-9) this.stopped = `a call cost US$${cost.toFixed(4)}, more than its estimate of US$${worst.toFixed(4)}; no more calls today`;
    return cost;
  }
  /** A call refused before any writing (a 4xx answer): counted as a call, billed nothing. */
  rejected() { this.calls++; return 0; }
  toJSON() {
    return { spent_usd: Number(this.spentUsd.toFixed(6)), cap_usd: this.capUsd, calls: this.calls, tokens_in: this.tokensIn, tokens_out: this.tokensOut,
      price_in_per_m: this.inPerM, price_out_per_m: this.outPerM, stopped: this.stopped };
  }
}

/** The Google Cloud project of a service account's address (name@project.iam.gserviceaccount.com). */
export function projectOf(account) {
  const m = /^[a-z][a-z0-9-]{4,28}[a-z0-9]@([a-z][a-z0-9-]{4,28}[a-z0-9])\.iam\.gserviceaccount\.com$/.exec(String(account ?? ""));
  if (!m) throw new Error("google_service_account is not an address like name@project.iam.gserviceaccount.com");
  return m[1];
}

/** How a run reaches the writing service: with a key, or signed in to Google as a service account (no key; the token
 *  lasts for this run and its project pays). null when neither is set. */
export function writerAccess(env = {}) {
  if (env.GOOGLE_WRITER_ACCOUNT) {
    const project = projectOf(env.GOOGLE_WRITER_ACCOUNT);
    if (!env.GOOGLE_WRITER_TOKEN) throw new Error("the Google sign-in gave no token: check the sign-in step and the caller's id-token: write");
    return { token: env.GOOGLE_WRITER_TOKEN, project };
  }
  return env.GEMINI_API_KEY ? { apiKey: env.GEMINI_API_KEY } : null;
}

/** The writing service: POST .../models/<id>:generateContent, key in the x-goog-api-key header (never the URL); with
 *  `token` and `project` instead of a key, the same request to the project's own endpoint. */
export function geminiWriter({ apiKey, token, project, model = DEFAULT_WRITER_MODEL, fetch = globalThis.fetch, thinkingLevel, temperature = 0.4, pricesExplicit = false }) {
  if (!apiKey && !(token && project)) throw new Error("GEMINI_API_KEY is not set");
  const url = token
    ? `https://aiplatform.googleapis.com/v1/projects/${project}/locations/global/publishers/google/models/${encodeURIComponent(model)}:generateContent`
    : `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const access = token ? { authorization: `Bearer ${token}` } : { "x-goog-api-key": apiKey };
  const hidden = [token || apiKey];
  return {
    /** Whether the version that answered has a known price (explicit prices cover any version). */
    versionPriced: (v) => pricesExplicit || versionPriced(v),
    async generate({ system, user, maxOutputTokens, json = false, thinkingLevel: perCall }) {
      const asked = thinkingLevel || perCall; // the env value, when set, wins over the task's own level
      const level = token && asked ? asked.toUpperCase() : asked; // the project endpoint documents LOW, not low
      const generationConfig = { maxOutputTokens, temperature, ...(json ? { responseMimeType: "application/json" } : {}), ...(level ? { thinkingConfig: { thinkingLevel: level } } : {}) };
      let res, text;
      try {
        res = await fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json", ...access },
          body: JSON.stringify({ systemInstruction: { parts: [{ text: system }] }, contents: [{ role: "user", parts: [{ text: user }] }], generationConfig }),
        });
        text = await res.text();
      } catch (e) { throw new Error(`writing service unreachable: ${redact(String(e?.message ?? e), hidden)}`); }
      // 4xx other than 429: the request was refused before any writing, so nothing was billed
      if (!res.ok) throw Object.assign(new Error(`writing service answered ${res.status}: ${redact(text.slice(0, 300), hidden)}`), { notCharged: res.status >= 400 && res.status < 500 && res.status !== 429 });
      let body;
      try { body = JSON.parse(text); } catch { throw new Error("writing service answered with a body that is not JSON"); }
      const c = body.candidates?.[0];
      const usage = body.usageMetadata ?? {};
      if (!c) throw Object.assign(new Error(`writing service gave no text (${body.promptFeedback?.blockReason ?? "no candidate"})`), { usage });
      if (c.finishReason && c.finishReason !== "STOP") throw Object.assign(new Error(`writing service stopped early: ${c.finishReason}`), { usage });
      return { text: (c.content?.parts ?? []).map((p) => p.text ?? "").join(""), usage, finishReason: c.finishReason, modelVersion: body.modelVersion };
    },
  };
}

// ---------------------------------------------------------------- the fake writer (tests and offline runs)

const SENTENCES = [
  "Your agent reads the current fact before it acts on a detail.",
  "Each fact keeps the sentence it came from and when it was said.",
  "A newer fact about the same thing replaces the older one.",
  "The older fact stays in history instead of vanishing.",
  "Recall returns facts, not a written answer, so your code stays in charge.",
  "Ask for a past date with as_of and you get what was true then.",
  "Store what the user says, and skip small talk.",
  "Keep your own user ids, never an email address.",
  "A write that cannot be confirmed in time answers with a request id.",
  "Read its status before you send the write again.",
  "Delete and export of one end user are one call each.",
  "The service is in public beta, and several calls are in preview.",
];
const VOCAB = ("agent fact recall store history past date current older newer sentence user detail change move address plan class " +
  "contact booking rent course journal order receipt delete export grant share read write retry status pending answer query code " +
  "client call field value time record source quote keep skip replace correct update never true wrong right today earlier later " +
  "support tutor clinic lease sales game player customer patient student account team note context action reply ship slot topic " +
  "evening morning street road class mage ranger chapter step page start finish check trust clear plain short simple small").split(" ");
function seeded(str) { let h = 2166136261; for (const c of str) { h ^= c.charCodeAt(0); h = Math.imul(h, 16777619) >>> 0; } return () => { h ^= h << 13; h >>>= 0; h ^= h >>> 17; h ^= h << 5; h >>>= 0; return h / 4294967296; }; }

function storyOf(bundle, topic) {
  const page = bundle.resolve(`pages#${topic.use_case}`);
  return page.case ? bundle.resolve(`use_cases#${page.case}`) : page.story;
}

const PM_SENTENCES = [
  "Project Mate gives every worker and teammate one shared board over HTTP.",
  "Each agent sends AINS-Actor and AINS-Session headers so every change lands in history with clear attribution.",
  "Calling POST /tracker/v1/items/assign-next hands a worker one exclusive item under a 900-second lease.",
  "While an item is held, only the holder may change its fields, while anyone else may still read or comment.",
  "Every edit by the holder restarts the lease, and POST /tracker/v1/items/{id}/assign/renew keeps a quiet worker covered.",
  "If a worker stops renewing, the hold becomes stale and waits through the 300-second grace window before another worker takes it.",
  "Before letting go, the holder saves a hand-off note up to 2,000 characters and releases the item.",
  "Every update sends expected_version so a stale write answers 409 version_conflict instead of overwriting newer edits.",
  "Sending Idempotency-Key keeps write retries safe across 24 hours without duplicate items or double billing.",
  "Setting status to done ends the hold immediately, with no separate release call required.",
  "Teams can open the same boards in the console with owner and member roles, verified work-domain rules and 7-day email invites.",
  "Conditional polling with If-None-Match refreshes visible boards every 15 seconds while 304 Not Modified checks cost US$0.",
];

function fakeProjectMateSource({ topic, bundle }) {
  const slug = topic.id;
  const api = bundle.product?.apiBase ?? "https://projects.ai-no-te.io";
  const cta = bundle.product?.ctaUrl(slug) ?? `${SITE}/?product=project-mate&ref=blog-${slug}`;
  const para = (n, off) => Array.from({ length: n }, (_, i) => PM_SENTENCES[(i + off) % PM_SENTENCES.length]).join(" ");
  const bash = [
    "# Use a free test key from the console",
    "export AINS_API_KEY=ainsb_test_demo",
    "",
    `curl -X POST "${api}/tracker/v1/projects" \\`,
    '  -H "Authorization: Bearer $AINS_API_KEY" \\',
    '  -H "Idempotency-Key: $(uuidgen)" \\',
    '  -H "Content-Type: application/json" \\',
    '  -d \'{"key":"DEMO","name":"Demo board"}\'',
    "",
    `curl -X POST "${api}/tracker/v1/items/assign-next" \\`,
    '  -H "Authorization: Bearer $AINS_API_KEY" \\',
    '  -H "AINS-Actor: worker-agent" \\',
    '  -H "AINS-Session: run-1" \\',
    '  -H "Content-Type: application/json" \\',
    '  -d \'{"filter":{"project_id":"DEMO"}}\'',
  ].join("\n");
  const json = JSON.stringify({
    item: { id: "DEMO-1", project_id: "DEMO", title: "Verify release checklist", status: "backlog", priority: "high", version: 41720913 },
    assignment: { assignee: "worker-agent", session: "run-1", lease_until: "2026-12-17T10:30:00Z", state: "active" },
  }, null, 2);
  const body = [
    `${topic.angle} ${para(8, 0)}`,
    `## Why naive coordination fails\n\n${para(10, 2)}`,
    `## How Project Mate handles it\n\n${para(10, 4)}`,
    `## Running the calls\n\n\`\`\`bash\n${bash}\n\`\`\`\n\n\`\`\`json\n${json}\n\`\`\`\n\n${para(6, 6)}`,
    `## Try it\n\n${para(8, 8)} ${cta}`,
  ].join("\n\n");
  return { title: `Project Mate: ${topic.angle_title}`, description: `${topic.angle_title} with shared boards and safe writes.`, slug, body_markdown: body };
}

function fakeSource(input) {
  if (input.bundle?.codeMode === "rest-http" || input.product?.codeMode === "rest-http") return fakeProjectMateSource(input);
  const { topic, bundle } = input;
  const s = storyOf(bundle, topic);
  const slug = topic.id;
  const para = (n, off) => Array.from({ length: n }, (_, i) => SENTENCES[(i + off) % SENTENCES.length]).join(" ");
  const code = [
    'import { AinsBrain, isPending } from "ains-brain";',
    "",
    "const brain = new AinsBrain({ apiKey: process.env.AINS_BRAIN_API_KEY! });",
    'const user_id = "user-1";',
    "",
    `const first = await brain.retain({ user_id, text: ${JSON.stringify(s.before.text)}, occurred_at: ${JSON.stringify(s.before.occurred_at)} });`,
    "if (isPending(first)) await brain.waitForRequest(first);",
    `const second = await brain.retain({ user_id, text: ${JSON.stringify(s.change.text)}, occurred_at: ${JSON.stringify(s.change.occurred_at)} });`,
    "if (isPending(second)) await brain.waitForRequest(second);",
    "",
    `const now = await brain.recall({ user_id, query: ${JSON.stringify(s.query)} });`,
    "console.log(now.facts[0].fact, now.facts[0].source_text);",
    `const then = await brain.recall({ user_id, query: ${JSON.stringify(s.query)}, as_of: ${JSON.stringify(s.as_of)} });`,
    "console.log(then.facts[0].fact);",
  ].join("\n");
  const body = [
    `A user says: "${s.before.text}" Later the same user says: "${s.change.text}" ${para(10, 0)}`,
    `## Why the agent gets it wrong\n\n${para(14, 2)}`,
    `## Dated facts\n\n${para(14, 5)}`,
    `## The code\n\n\`\`\`ts\n${code}\n\`\`\`\n\n${para(6, 7)}`,
    `## Try it\n\n${para(12, 9)} ${SITE}/?ref=blog-${slug}`,
  ].join("\n\n");
  return { title: `Memory for ${topic.label}: ${topic.angle_title}`, description: `How to ${topic.angle_title.toLowerCase()} with dated facts.`, slug, body_markdown: body };
}

/** A writer that needs no network: it builds a passing article from the bundle, "translates" by copying, scores
 *  back-translations with backScore, and writes varied social posts (or socialText()). Records each call. */
export function fakeWriter({ usage = { promptTokenCount: 2000, candidatesTokenCount: 800 }, backScore = 0.95, socialText, modelVersion, claims } = {}) {
  const calls = [];
  return {
    calls,
    async generate(req) {
      calls.push(req.task);
      const { task, input } = req;
      let out;
      if (task === "source" || task === "repair_source") out = JSON.stringify(fakeSource(input));
      else if (task === "translate" || task === "repair_translate") out = JSON.stringify({ title: `[${input.lang}] ${input.source.title}`, description: input.source.description, body_markdown: input.source.body });
      else if (task === "back") out = input.text;
      else if (task === "score") out = JSON.stringify({ score: backScore, same_meaning: backScore >= 0.8, differences: [] });
      else if (task === "claims") {
        // proven by the first line of the evidence that has every number of the statement, or as many lines as it takes
        const lines = input.evidence.split("\n").map((l) => l.trim()).filter((l) => l.length >= 20);
        out = JSON.stringify({ answers: input.statements.map((s) => claims?.(s) ?? { id: s.id, verdict: "proven", quotes: [lines[0], ...numberTokens(s.text).map((n) => lines.find((l) => numberTokens(l).includes(n))).filter(Boolean)] }) });
      } else if (task === "social") {
        const posts = {};
        for (const ch of input.channels) {
          if (socialText) { posts[ch] = socialText(ch, input.lang); continue; }
          const rnd = seeded(`${ch}|${input.lang}|${input.date}|${input.slug}`);
          const pick = Array.from({ length: 14 }, () => VOCAB[Math.floor(rnd() * VOCAB.length)]);
          posts[ch] = `${pick[0][0].toUpperCase()}${pick.join(" ").slice(1)}.`;
        }
        out = JSON.stringify({ posts });
      } else throw new Error(`fake writer: unknown task ${task}`);
      return { text: out, usage: { ...usage }, modelVersion };
    },
  };
}
export { pageUrl };
