// The strict check for provable claims (a product turns it on with `claimCheck` in blog/product.json). The article is cut
// into numbered statements: the title, the description, every sentence and every code block. A reader that sees only the
// product's facts and API answers each one with exact quotes that prove it. This file does not take that answer's word:
// every statement must be answered, every quote must stand in the facts, and every number must stand in the quotes.
import { createHash } from "node:crypto";
import { parseMarkdown } from "./check.mjs";
import { numberTokens, readings } from "./bundle.mjs";

export const claimsSha = (it) => createHash("sha256").update(`${it.meta.title}\n${it.meta.description}\n${String(it.body).trim()}`).digest("hex").slice(0, 16);

const LIST_MARK = /^\s*(?:[-*+]|\d+[.)])\s+/;
/** Sentences of one line of prose. A full stop inside `code`, a URL or a number ends nothing. */
export const sentencesOf = (line) => line.split(/(?<=[.!?][)"'*_`]*)\s+(?=["'(*_`]*[A-Z\d`])/).map((s) => s.trim()).filter((s) => /\p{L}/u.test(s));

/** The article's statements: [{ id, kind: title | description | sentence | code, text }]. */
export function statementsOf({ title, description, body }) {
  const out = [];
  const add = (kind, text) => { if (String(text ?? "").trim()) out.push({ id: out.length + 1, kind, text: String(text).trim() }); };
  add("title", title);
  add("description", description);
  const { blocks, prose } = parseMarkdown(body);
  let para = [];
  const flush = () => { for (const s of sentencesOf(para.join(" "))) add("sentence", s); para = []; };
  for (const line of prose.split("\n")) {
    if (!line.trim()) { flush(); continue; }
    if (/^#{1,6}\s/.test(line)) { flush(); add("sentence", line.replace(/^#+\s*/, "")); continue; }
    if (LIST_MARK.test(line)) flush();
    para.push(line.replace(LIST_MARK, "").trim());
  }
  flush();
  for (const b of blocks) add("code", b.code);
  return out;
}

// ---------------------------------------------------------------- what a claim may be proven with

/** A schema as short text: each field with its type, allowed values and description, references followed. */
function schemaText(schema, schemas, depth = 0, seen = []) {
  if (!schema || typeof schema !== "object") return "any";
  const ref = schema.$ref?.split("/").at(-1);
  if (ref) return seen.includes(ref) || depth > 5 ? ref : schemaText(schemas[ref], schemas, depth, [...seen, ref]);
  if (schema.enum) return schema.enum.join(" | ");
  if (schema.items) return `list of ${schemaText(schema.items, schemas, depth, seen)}`;
  const any = schema.anyOf ?? schema.oneOf ?? schema.allOf;
  if (any && !schema.properties) return any.map((x) => schemaText(x, schemas, depth, seen)).join(" or ");
  if (!schema.properties) return [schema.type, schema.format, schema.default !== undefined ? `default ${JSON.stringify(schema.default)}` : ""].filter(Boolean).join(" ") || "any";
  const pad = "  ".repeat(depth + 1), need = new Set(schema.required ?? []);
  return `{\n${Object.entries(schema.properties).map(([k, v]) => `${pad}${k}${need.has(k) ? " (always)" : ""}: ${schemaText(v, schemas, depth + 1, seen)}${v.description ? `. ${v.description}` : ""}`).join("\n")}\n${"  ".repeat(depth)}}`;
}
const jsonSchema = (x) => Object.values(x?.content ?? {}).find((c) => c?.schema)?.schema;

/** The calls an article is about: those it names (`POST /path`), those its samples make, and its topic's. */
export function callsNamed(bundle, texts) {
  const text = texts.join("\n");
  const paths = new Set([...text.matchAll(/\/(?:[\w.-]+\/)*v\d+\/[\w{}/.-]*/g)].map((m) => m[0].replace(/[./]+$/, "")));
  return bundle.endpoints.filter((e) => [...paths].some((p) => p === e.path || e.re.test(p)));
}

/** Everything a claim may be proven with, as the text the reader sees: all of the product's facts, and the calls the
 *  article uses with their fields. A quote must stand in this text. */
export function evidenceText(bundle, texts) {
  const { product, prices, limits, openapi } = bundle.raw;
  const lines = [];
  const walk = (x, at) => {
    if (Array.isArray(x) && x.every((v) => typeof v !== "object")) lines.push(`${at}: ${x.join(", ")}`);
    else if (x && typeof x === "object") for (const [k, v] of Object.entries(x)) walk(v, at ? `${at}.${k}` : k);
    else lines.push(`${at}: ${x}`);
  };
  walk(product, "product"); walk(prices, "prices"); walk(limits, "limits");
  const schemas = openapi.components?.schemas ?? {};
  lines.push("", "CALLS OF THE API");
  for (const e of bundle.endpoints) lines.push(`${e.method} ${e.path}: ${e.summary}`);
  for (const e of callsNamed(bundle, texts)) {
    const op = openapi.paths[e.path][e.method.toLowerCase()];
    lines.push("", `${e.method} ${e.path} in detail: ${op.description ?? op.summary ?? ""}`);
    for (const p of op.parameters ?? []) if (p.name) lines.push(`  parameter ${p.name} (${p.in}): ${schemaText(p.schema, schemas)}. ${p.description ?? ""}`);
    const body = jsonSchema(op.requestBody);
    if (body) lines.push(`  request body: ${schemaText(body, schemas, 1)}`);
    for (const [code, r] of Object.entries(op.responses ?? {})) lines.push(`  answer ${code}: ${r.description ?? ""}${/^2/.test(code) && jsonSchema(r) ? ` ${schemaText(jsonSchema(r), schemas, 1)}` : ""}`);
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------- the reader's task, and what is accepted

export const CLAIMS_SYSTEM = `You check a developer article before it is published. You get EVIDENCE (everything known to be true about the product) and numbered STATEMENTS from the article. Judge every statement against EVIDENCE only; never use other knowledge about the product.
For each statement answer one of:
- "proven": everything it says about the product, its calls, fields, numbers, behaviour or prices follows from EVIDENCE. Give "quotes": 1 to 4 short passages copied character for character from EVIDENCE (one line or part of a line each, 12 to 200 characters) that together prove it. Every number in the statement must be in the quotes.
- "general": it says nothing about the product: an everyday observation about software work, the example story, a transition or advice. No quotes.
- "wrong": EVIDENCE does not show it, or shows something else. Say why in "why", in under 25 words.
A statement that names the product, a call, a field, a header or a number is never "general". Be strict: "wrong" if it promises more than EVIDENCE says ("instantly", "never", "eliminates"), if it leaves out a condition that changes the meaning, or if it reports a customer, a result, a measurement or a quote from a person. A plain call to try the product is "proven" by its address or summary.
For a "code" statement check that the request sends what that call takes, that a sample answer has the shape and nesting that call returns, that ids, keys and versions look as EVIDENCE describes them, and that request and answer fit each other. Left-out fields are fine. Quote the call or fields it rests on.
Answer with JSON only: {"answers": [{"id": number, "verdict": "proven" | "general" | "wrong", "quotes": [string], "why": string}]}, one entry for every statement, in order.`;

/** Text compared without the marks that a copy may change: quotes, backslashes, backticks and spacing. */
const plain = (s) => String(s).replace(/[\\"'`“”‘’*]/g, "").replace(/\s+/g, " ").trim().toLowerCase();
const valuesIn = (text) => new Set(numberTokens(text).flatMap(readings));
export const short = (s) => { const t = String(s).replace(/\s+/g, " ").trim(); return t.length > 160 ? `${t.slice(0, 157)}...` : t; };

/** Whether a statement speaks of the product, so that "general" is not an answer. */
const speaksOfProduct = (s, product) => s.toLowerCase().includes(product.name.toLowerCase()) || /`[^`]+`|\/v\d+\/|\b[a-z]+_[a-z_]+\b|\b(?:GET|POST|PUT|PATCH|DELETE)\b/.test(s) || numberTokens(s).length > 0;

/** What the answers leave unproven: [] when every statement stands. A statement that is itself a passage of the evidence
 *  needs no quote. `misquoted` collects the statements called proven whose quotes do not carry them: the reader is asked
 *  once more about those (reask), before the writer has to change a sentence that may be right. */
export function claimProblems(statements, answers, evidence, product, misquoted = []) {
  const out = [], hay = plain(evidence);
  // the facts' note on ids and versions in samples (`conventions.samples`) speaks to the writer: it proves
  // the numbers of a sample, and no sentence for readers may repeat it
  const isNote = (line) => /^product\.conventions\.samples: /.test(line);
  const lines = String(evidence).split("\n"), prose = plain(lines.filter((l) => !isNote(l)).join("\n")), note = plain(lines.filter(isNote).join("\n"));
  const byId = new Map((Array.isArray(answers) ? answers : []).map((a) => [Number(a?.id), a]));
  for (const s of statements) {
    const a = byId.get(s.id), bad = (why) => out.push(`not proven: "${short(s.text)}" (${why})`);
    const own = plain(s.text).replace(/[.:!]$/, ""), whole = s.kind !== "code" && own.length >= 25;
    if (whole && prose.includes(own)) continue;
    if (whole && (note.includes(own) || /^in code samples:|\ban article (?:sends|describes)\b/.test(own))) { bad("it repeats a note to the writer about samples: take it out"); continue; }
    if (!a) { bad("not judged"); misquoted.push({ ...s, problem: "you gave no answer" }); continue; }
    if (a.verdict === "general") { if (s.kind === "code" || speaksOfProduct(s.text, product)) bad("says something about the product without proof"); continue; }
    if (a.verdict !== "proven") { bad(short(a.why || "the facts do not show it")); continue; }
    const quotes = (Array.isArray(a.quotes) ? a.quotes : []).map(String).filter((q) => plain(q).length >= 12);
    const real = quotes.filter((q) => hay.includes(plain(q)));
    if (!real.length) { misquoted.push({ ...s, problem: "no quote was found in EVIDENCE as you wrote it" }); bad(quotes.length ? "the quoted proof is not in the facts" : "no proof quoted"); continue; }
    if (s.kind === "code") continue; // its numbers are examples; the fact check reads them
    const have = valuesIn(real.join("\n"));
    const missing = numberTokens(s.text.replace(/https?:\/\/\S+/g, " ")).filter((n) => !readings(n).some((r) => have.has(r)));
    if (missing.length) misquoted.push({ ...s, problem: `no quote has the number ${missing.join(", ")}` });
    if (missing.length) bad(`the quoted proof does not have the number ${missing.join(", ")}`);
  }
  return [...new Set(out)];
}

/** Asks the reader about every statement, and once more about those it misquoted: what is unproven after that. */
export async function judge(statements, evidence, product, ask) {
  const answers = await ask(statements), misquoted = [];
  const problems = claimProblems(statements, answers, evidence, product, misquoted);
  if (!misquoted.length) return problems;
  const again = await ask(misquoted);
  const byId = new Map((Array.isArray(answers) ? answers : []).map((a) => [Number(a?.id), a]));
  for (const a of Array.isArray(again) ? again : []) if (misquoted.some((s) => s.id === Number(a?.id))) byId.set(Number(a.id), a);
  return claimProblems(statements, [...byId.values()], evidence, product);
}

/** Social posts are proven by the article itself, which has already passed. */
export const postStatements = (posts) => Object.entries(posts).map(([channel, text], i) => ({ id: i + 1, kind: "sentence", channel, text }));
