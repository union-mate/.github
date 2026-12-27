#!/usr/bin/env node
/**
 * The checks every daily article and social post passes before it can go out. A failure blocks only that item, and
 * the result says why. Mechanical only: the facts bundle (scripts/daily/bundle.mjs), the SDK source and the word lists
 * (scripts/daily/rules.mjs) decide, not the writer.
 *
 *   node scripts/daily/check.mjs [YYYY-MM-DD]   # re-checks that day's items (default today), stores the results
 *                                               # in their front matter (not with DRY_RUN=1) and prints them
 */
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { words } from "../content-queue.mjs";
import { OUR_HOSTS, OUR_PATHS, SITE, CONTENT_DIR, REPO, today } from "./config.mjs";
import { bannedIn, aiWordHits, languageClaimsIn, spelledNumbersIn, forCheck } from "./rules.mjs";
import { numberTokens, loadProductBundle } from "./bundle.mjs";
import { loadConfiguredProduct, productOf } from "./products.mjs";
import { claimsSha } from "./claims.mjs";
import { langState, loadItems, loadState, updateItem, signature, nearDuplicate } from "./record.mjs";

const URL_RE = /https?:\/\/[^\s)\]>"'`<]+/gi;
const trimUrl = (u) => u.replace(/[.,;:!?。、）]+$/u, "");
// A domain written without a scheme (example.com, www.example.dev): social sites turn these into links.
const BARE_HOST = /(?<![\w@./:-])((?:[a-z0-9-]+\.)+(?:com|net|org|io|dev|ai|app|co|jp|cn|kr|de|fr|es|br|me|xyz|info|so|sh|gg|ly|to|tv|us|uk|eu|cloud|tech|site|page|blog|link|news|online|store|run|sh))(?![\w-])/gi;

/** Markdown read the way renderers read it: fenced blocks of ``` or ~~~ (three or more; an unclosed fence runs to the
 *  end), and indented code blocks (4 spaces or a tab after a blank line). Returns the blocks and the prose. */
export function parseMarkdown(body) {
  const blocks = [], prose = [], lines = String(body).split("\n");
  let open = null, prevBlank = true;
  for (const line of lines) {
    if (open) {
      if (new RegExp(`^ {0,3}${open.char === "`" ? "`" : "~"}{${open.len},}\\s*$`).test(line)) { blocks.push({ ...open, code: open.code.join("\n"), closed: true }); open = null; }
      else open.code.push(line);
      continue;
    }
    const f = /^ {0,3}(`{3,}|~{3,})\s*([^\s`]*)/.exec(line);
    if (f) { open = { char: f[1][0], len: f[1].length, lang: f[2].toLowerCase(), code: [] }; prevBlank = false; continue; }
    if (prevBlank && /^(?: {4}|\t)\S/.test(line)) blocks.push({ char: "indent", lang: "", code: line, closed: true });
    prose.push(line);
    prevBlank = !line.trim();
  }
  if (open) blocks.push({ ...open, code: open.code.join("\n"), closed: false });
  return { blocks, prose: prose.join("\n") };
}
export const codeBlocks = (body) => parseMarkdown(body).blocks;
const proseOf = (body) => parseMarkdown(body).prose;
const BASH_LANGS = new Set(["bash", "sh", "shell", "console"]);
const withoutCommentLines = (code, lang = "") => {
  const re = BASH_LANGS.has(lang) ? /^\s*#/ : /^\s*\/\//;
  return code.split("\n").filter((l) => !re.test(l)).map((l) => l.trimEnd()).filter(Boolean).join("\n");
};
export const headings = (body) => proseOf(body).split("\n").filter((l) => /^#{1,6}\s/.test(l)).map((l) => /^#+/.exec(l)[0].length);

// ---------------------------------------------------------------- facts: numbers, endpoints, field names

const PLACEHOLDER_ID = /^(?:ainsb_(?:test|live)_[a-z0-9_]+|trk_em_[a-z0-9_]+|req_[0-9][a-z0-9]*)$/;

export function factProblems(text, bundle) {
  const out = [];
  const apiBase = bundle.product?.apiBase ?? "";
  if (apiBase) {
    for (const raw of text.match(URL_RE) ?? []) {
      let u;
      try { u = new URL(trimUrl(raw)); } catch { continue; }
      if (u.origin !== apiBase) continue;
      if (u.username || u.password || u.hash) out.push(`API URL must not carry credentials or fragment: ${u.href}`);
      if (!bundle.endpointOk(undefined, u.pathname)) out.push(`endpoint not in the API spec: ${u.pathname}`);
      for (const [k, v] of u.searchParams) {
        if (!bundle.fields.has(k)) out.push(`query parameter not in the API spec: ${k}`);
        for (const n of numberTokens(v)) if (!bundle.numberOk(n)) out.push(`number not in the facts: ${n}`);
      }
    }
  }
  const t = text.replace(URL_RE, " ");
  // the times in a sample response are examples, not facts
  const claims = t.replace(/^```json\n[\s\S]*?^```/gm, (b) => b.replace(/"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?Z"/g, '""'));
  for (const n of numberTokens(claims)) if (!bundle.numberOk(n)) out.push(`number not in the facts: ${n}`);
  for (const m of t.matchAll(/(?:\b(GET|POST|PUT|PATCH|DELETE)\s+(\/[\w{}/.:?=&-]*)|(?<![\w.])(\/(?:(?:tracker\/)?v\d+\/[\w{}/.:-]*|health\b|openapi\.json)))/gi)) {
    const method = m[1]?.toUpperCase();
    const path = (m[2] ?? m[3]).split("?")[0].replace(/[.:]+$/, "");
    if (!bundle.endpointOk(method, path)) out.push(`endpoint not in the API spec: ${method ? `${method} ` : ""}${path}`);
  }
  for (const m of t.matchAll(/(?<![\w-])([a-z][a-z0-9]*(?:_[a-z0-9]+)+)(?![\w-])/g)) {
    if (PLACEHOLDER_ID.test(m[1])) continue;
    if (!bundle.fields.has(m[1])) out.push(`field name not in the API spec or SDK: ${m[1]}`);
  }
  // a variable the article's own code sample declares may be named in prose (its members are still checked)
  const own = new Set();
  for (const b of codeBlocks(t)) {
    for (const d of String(b.code ?? "").matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/g)) own.add(d[1]);
    for (const d of String(b.code ?? "").matchAll(/^([A-Za-z_]\w*)\s*=(?!=)/gm)) own.add(d[1]);
  }
  for (const m of proseOf(t).matchAll(/`([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)(?:\(\))?`/g)) {
    for (const [i, part] of m[1].split(".").entries()) {
      if (i === 0 && own.has(part)) continue;
      if (/^[A-Z0-9_]+$/.test(part) || PLACEHOLDER_ID.test(part)) continue; // environment variable names or documented placeholder tokens
      if (!bundle.fields.has(part) && !bundle.sdk.exports.has(part)) out.push(`name not in the API spec or SDK: ${part}`);
    }
  }
  return [...new Set(out)];
}

// ---------------------------------------------------------------- code: only the SDK's own calls

const BUILTIN_CALLS = new Set(("log error warn info table stringify parse map filter find findIndex some every forEach reduce slice join split push " +
  "includes indexOf startsWith endsWith trim toLowerCase toUpperCase replace replaceAll match test toISOString toString toFixed getTime now keys " +
  "values entries from isArray then catch finally all allSettled at flat flatMap sort reverse concat padStart padEnd floor ceil round min max abs " +
  "randomUUID exit assign localeCompare toLocaleString repeat substring next").split(" "));
const BUILTIN_NEW = new Set(["Date", "Error", "Map", "Set", "URL", "AbortController", "Array", "Promise"]);
const SHELL_OK = /^(?:\$ )?(?:npm (?:install|i)|pnpm add|yarn add|bun add) ains-brain$|^(?:\$ )?export AINS_BRAIN_API_KEY=(?:"[A-Za-z0-9_.-]+"|'[A-Za-z0-9_.-]+'|[A-Za-z0-9_.-]+)$/;
const exportKeyRe = (envName = "AINS_API_KEY") => new RegExp(`^export ${envName}=(?:"[A-Za-z0-9_.-]+"|'[A-Za-z0-9_.-]+'|[A-Za-z0-9_.-]+)$`);

/** The text of the first argument of a call whose "(" is at index i (balanced brackets; strings skipped). */
function firstArg(code, i) {
  let depth = 0, quote = null;
  for (let j = i + 1; j < code.length; j++) {
    const c = code[j];
    if (quote) { if (c === "\\") j++; else if (c === quote) quote = null; continue; }
    if (c === '"' || c === "'" || c === "`") quote = c;
    else if ("({[".includes(c)) depth++;
    else if (")}]".includes(c)) { if (depth === 0) return code.slice(i + 1, j).trim(); depth--; }
    else if (c === "," && depth === 0) return code.slice(i + 1, j).trim();
  }
  return code.slice(i + 1).trim();
}
/** Top-level keys of an object literal `{ a, b: 1, ...c }`. */
function objectKeys(lit) {
  const inner = lit.trim().replace(/^\{/, "").replace(/\}$/, "");
  const keys = [];
  let depth = 0, quote = null, part = "";
  const flush = () => { const p = part.trim(); if (p) { const m = /^(\.\.\.)?([A-Za-z_$][\w$]*)/.exec(p); keys.push(m ? (m[1] ? "..." : m[2]) : p); } part = ""; };
  for (let j = 0; j < inner.length; j++) {
    const c = inner[j];
    if (quote) { part += c; if (c === "\\") { part += inner[++j] ?? ""; } else if (c === quote) quote = null; continue; }
    if (c === '"' || c === "'" || c === "`") { quote = c; part += c; continue; }
    if ("({[".includes(c)) depth++;
    if (")}]".includes(c)) depth--;
    if (c === "," && depth === 0) flush(); else part += c;
  }
  flush();
  return keys;
}

const CURL_BOOL_FLAGS = new Set(["-s", "-S", "-i", "-v", "-f", "-sS", "-fsS", "-sf", "--silent", "--show-error", "--include", "--fail"]);
const HTTP_METHOD_RE = /^(?:GET|POST|PUT|PATCH|DELETE)$/;
const MCP_JSON_KEYS = [
  "mcpServers", "tracker", "type", "url", "headers", "Authorization",
  "AINS-Actor", "AINS-Actor-Kind", "AINS-Session", "AINS-Workspace",
  "jsonrpc", "id", "method", "params", "name", "arguments", "result", "content", "text", "isError", "assigned", "ok",
  "uri", "contents", "handoff_note", "mimeType", "protocolVersion", "capabilities", "clientInfo", "serverInfo",
  "tools", "resources", "resourceTemplates", "uriTemplate",
];

/** A listed value must be one the spec has for that field, in a shape that has all of the object's fields. */
function valueProblems(obj, shapes, label) {
  const keys = Object.keys(obj), fit = (shapes ?? []).filter((s) => keys.every((k) => s.keys.has(k)));
  const out = [];
  for (const [k, v] of Object.entries(obj)) {
    if (!fit.length || fit.some((s) => !s.values.has(k))) continue;
    const ok = new Set(fit.flatMap((s) => [...s.values.get(k)]));
    for (const x of [v].flat()) if (typeof x === "string" && !ok.has(x)) out.push(`${label}: value the API does not have for ${k}: ${x} (use ${[...ok].join(", ")})`);
  }
  return out;
}

function checkJsonKeys(val, allowed, out, label, shapes) {
  if (Array.isArray(val)) { for (const x of val) checkJsonKeys(x, allowed, out, label, shapes); return; }
  if (!val || typeof val !== "object") return;
  out.push(...valueProblems(val, shapes, label));
  for (const [k, v] of Object.entries(val)) {
    if (!allowed.has(k)) out.push(`${label}: field not in the API spec: ${k}`);
    checkJsonKeys(v, allowed, out, label, shapes);
  }
}

/** Splits one shell command into tokens while refusing chaining, pipes, redirects, backticks, unquoted backslashes and arbitrary subshells. */
function tokenizeShell(cmd) {
  const tokens = [];
  let cur = "", inTok = false, quote = null;
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i];
    if (quote === "'") {
      if (c === "'") quote = null;
      else cur += c;
      continue;
    }
    if (quote === '"') {
      if (c === "\\" && i + 1 < cmd.length) {
        const next = cmd[i + 1];
        if ('"\\$`'.includes(next)) { cur += next; i++; continue; }
        cur += c; continue;
      }
      if (c === "`") return { error: "backtick subshell not allowed" };
      if (c === "$" && cmd[i + 1] === "(") {
        if (cmd.slice(i, i + 10) === "$(uuidgen)") { cur += "$(uuidgen)"; i += 9; continue; }
        return { error: "subshell expansion not allowed" };
      }
      if (c === '"') quote = null;
      else cur += c;
      continue;
    }
    if (/\s/.test(c)) { if (inTok) { tokens.push(cur); cur = ""; inTok = false; } continue; }
    if (c === "'" || c === '"') { quote = c; inTok = true; continue; }
    if (c === "\\") return { error: "unquoted backslash not allowed" };
    if (";|&<>`".includes(c)) return { error: `shell operator not allowed: ${c}` };
    if (c === "$" && cmd[i + 1] === "(") {
      if (cmd.slice(i, i + 10) === "$(uuidgen)") { cur += "$(uuidgen)"; inTok = true; i += 9; continue; }
      return { error: "subshell expansion not allowed" };
    }
    cur += c; inTok = true;
  }
  if (quote) return { error: "unclosed quote in shell command" };
  if (inTok) tokens.push(cur);
  return { tokens };
}

function joinShellCommands(code) {
  const cmds = [];
  let acc = "";
  for (const raw of code.split("\n")) {
    const line = raw.trim();
    if (!line) { if (acc.trim()) { cmds.push(acc.trim()); acc = ""; } continue; }
    if (!acc && line.startsWith("#")) continue;
    if (/(?<!\\)(?:\\\\)*\\$/.test(line)) { acc += `${line.slice(0, -1).trim()} `; continue; }
    cmds.push(`${acc}${line}`.trim());
    acc = "";
  }
  if (acc.trim()) cmds.push(acc.trim());
  return cmds;
}

function restHttpCodeProblems(body, bundle, { requireSample = false, calls } = {}) {
  const out = [];
  const blocks = codeBlocks(body);
  const apiBase = bundle.product?.apiBase ?? "";
  const allowedKeys = new Set([...(bundle.jsonKeys ?? bundle.fields), ...MCP_JSON_KEYS]);
  let samples = 0;

  for (const b of blocks) {
    if (b.char === "~") out.push("code fence with ~~~: use ```");
    if (b.char === "indent") { out.push("indented code block: use a ``` fence"); continue; }
    if (!b.closed) out.push("code fence never closed");
    if (b.lang === "json") {
      try {
        const parsed = JSON.parse(b.code);
        checkJsonKeys(parsed, allowedKeys, out, "json block", bundle.shapes);
      } catch {
        out.push("json block is not valid JSON");
      }
      continue;
    }
    if (!BASH_LANGS.has(b.lang)) {
      out.push(`code block language not checked, so not allowed: "${b.lang || "none"}" (use bash or json)`);
      continue;
    }
    const exportOk = exportKeyRe(bundle.product?.apiKeyEnv || "AINS_API_KEY");
    for (const rawCmd of joinShellCommands(b.code)) {
      const cmd = rawCmd.replace(/^\$\s+/, "");
      if (exportOk.test(cmd)) continue;
      if (!/^curl(?:\s|$)/.test(cmd)) { out.push(`shell line not allowed: ${cmd}`); continue; }
      const parsed = tokenizeShell(cmd);
      if (parsed.error) { out.push(`shell command refused: ${parsed.error}`); continue; }
      const toks = parsed.tokens;
      let explicitMethod = null, data = null, urlTok = null, bad = false;
      const headers = [];
      for (let i = 1; i < toks.length; i++) {
        const tok = toks[i];
        if (tok === "-X" || tok === "--request") {
          const next = (toks[++i] ?? "").toUpperCase();
          if (!HTTP_METHOD_RE.test(next)) { out.push(`curl -X invalid HTTP method: ${next || "(missing)"}`); bad = true; }
          else explicitMethod = next;
          continue;
        }
        if (tok === "-H" || tok === "--header") { if (i + 1 >= toks.length) { out.push("curl -H missing header"); bad = true; } else headers.push(toks[++i]); continue; }
        if (tok === "-d" || tok === "--data" || tok === "--data-raw") {
          if (i + 1 >= toks.length) { out.push("curl -d missing body"); bad = true; }
          else if (data !== null) { out.push("curl may pass at most one -d body"); bad = true; i++; }
          else data = toks[++i];
          continue;
        }
        if (CURL_BOOL_FLAGS.has(tok)) continue;
        if (tok.startsWith("-")) { out.push(`curl option not allowed: ${tok}`); bad = true; continue; }
        if (urlTok) { out.push(`unexpected extra curl argument: ${tok}`); bad = true; continue; }
        urlTok = tok;
      }
      if (bad) continue;
      const method = explicitMethod || (data !== null ? "POST" : "GET");
      if (!urlTok) { out.push("curl command has no URL"); continue; }
      let u;
      try { u = new URL(urlTok); } catch { out.push(`curl URL not understood: ${urlTok}`); continue; }
      if (u.protocol !== "https:" || (apiBase && u.origin !== apiBase)) {
        out.push(`curl URL must target ${apiBase || "our API"}: ${urlTok}`);
        continue;
      }
      if (u.username || u.password || u.hash) {
        out.push(`curl URL must not carry credentials or fragment: ${urlTok}`);
        continue;
      }
      if (!bundle.endpointOk(method, u.pathname)) {
        out.push(`endpoint not in the API spec: ${method} ${u.pathname}`);
        continue;
      }
      for (const [k, v] of u.searchParams) {
        if (!bundle.fields.has(k)) out.push(`curl query parameter not in the API spec: ${k}`);
        for (const n of numberTokens(v)) if (!bundle.numberOk(n)) out.push(`curl query number not in the facts: ${n}`);
      }
      samples++;
      calls?.push({ method, path: u.pathname, data, headers });
      if (data !== null) {
        try {
          const parsedBody = JSON.parse(data);
          if (!parsedBody || typeof parsedBody !== "object" || Array.isArray(parsedBody)) {
            out.push("curl body must be a JSON object");
          } else {
            checkJsonKeys(parsedBody, allowedKeys, out, "curl body", bundle.shapes);
          }
        } catch {
          out.push("curl body is not valid JSON");
        }
      }
    }
  }
  if (requireSample && samples === 0) out.push("no curl code sample calling the API");
  return [...new Set(out)];
}

/** What a value has that a schema does not: unknown fields at any depth, values not listed, wrong kinds. */
function misfit(val, schema, schemas, at = "", depth = 0) {
  const s = schema?.$ref ? schemas[schema.$ref.split("/").at(-1)] : schema;
  if (!s || depth > 12) return [];
  const any = s.anyOf ?? s.oneOf;
  if (any) { const all = any.map((x) => misfit(val, x, schemas, at, depth + 1)); return all.some((x) => !x.length) ? [] : all[0]; }
  if (s.allOf) return [];
  const where = at || "the top level";
  if (s.enum) return s.enum.map(String).includes(String(val)) ? [] : [`${where} cannot be ${JSON.stringify(val)}`];
  if (s.properties) {
    if (!val || typeof val !== "object" || Array.isArray(val)) return [`${where} is an object in the API`];
    return Object.entries(val).flatMap(([k, v]) => {
      if (Object.hasOwn(s.properties, k)) return misfit(v, s.properties[k], schemas, at ? `${at}.${k}` : k, depth + 1);
      return s.additionalProperties ? [] : [`${where} has no field ${k}`];
    });
  }
  if (s.items) return Array.isArray(val) ? val.flatMap((v) => misfit(v, s.items, schemas, `${at}[]`, depth + 1)) : [`${where} is a list in the API`];
  const kind = { string: "string", integer: "number", number: "number", boolean: "boolean" }[s.type];
  return kind && typeof val !== kind ? [`${where} is ${/^[aeiou]/.test(s.type) ? "an" : "a"} ${s.type} in the API, not ${val === null ? "null" : typeof val}`] : [];
}

/** Whether each sample has the shape of the call it belongs to: a curl body that of its request (required fields too), a
 *  json block that of an answer or request of a call the article makes or names, or of an error. */
export function shapeProblems(body, bundle) {
  const calls = [], out = [];
  restHttpCodeProblems(body, bundle, { calls });
  const schemas = bundle.raw.openapi.components?.schemas ?? {};
  const schemaOf = (x) => Object.values(x?.content ?? {}).find((c) => c?.schema)?.schema;
  const opOf = (method, path) => { const e = bundle.endpoints.find((x) => x.method === method && x.path === path) ?? bundle.endpoints.find((x) => x.method === method && x.re.test(path)); return e && bundle.raw.openapi.paths[e.path][method.toLowerCase()]; };
  const parse = (t) => { try { return JSON.parse(t); } catch { return undefined; } }; // the code check says so
  const ops = new Set();
  const auth = `Authorization: Bearer $${bundle.product?.apiKeyEnv || "AINS_API_KEY"}`;
  for (const c of calls) {
    if (!c.headers.includes(auth)) out.push(`${c.method} ${c.path} is sent without the header "${auth}"`);
    const op = opOf(c.method, c.path), req = schemaOf(op?.requestBody), sent = c.data === null ? undefined : parse(c.data);
    if (op) ops.add(op);
    if (!req || !sent || typeof sent !== "object") continue;
    for (const p of misfit(sent, req, schemas)) out.push(`the body of ${c.method} ${c.path}: ${p}`);
    const need = (req.$ref ? schemas[req.$ref.split("/").at(-1)] : req)?.required ?? [];
    for (const k of need) if (!Object.hasOwn(sent, k)) out.push(`the body of ${c.method} ${c.path} needs ${k}`);
  }
  for (const m of proseOf(body).matchAll(/\b(GET|POST|PUT|PATCH|DELETE)\s+(\/[\w{}/.-]*[\w}])/g)) { const op = opOf(m[1], m[2]); if (op) ops.add(op); }
  const unlisted = [...ops].some((op) => op.responses?.["200"] && !schemaOf(op.responses["200"])); // the description gives no shape for its answer
  const known = [...ops].flatMap((op) => [...Object.values(op.responses ?? {}).map(schemaOf), schemaOf(op.requestBody)]).concat(schemas.Error).filter(Boolean);
  for (const b of codeBlocks(body).filter((x) => x.lang === "json")) {
    const val = parse(b.code);
    if (val?.jsonrpc && (Object.hasOwn(val, "result") || Object.hasOwn(val, "error"))) { out.push("the json sample shows an MCP answer, and the facts do not give its shape: say in words what the tool returns, and remove the sample"); continue; }
    if (val === undefined || val?.jsonrpc || val?.mcpServers) continue; // requests of the protocol and client settings are not in the API description
    if (unlisted || !known.length) continue;
    const tries = known.map((s) => misfit(val, s, schemas)).sort((x, y) => x.length - y.length);
    if (tries[0].length) out.push(`the json sample is not what any call in the article sends or answers: ${tries[0].slice(0, 3).join("; ")}`);
  }
  return [...new Set(out)];
}

export function codeProblems(body, bundle, { requireSample = false } = {}) {
  if (bundle.codeMode === "rest-http") return restHttpCodeProblems(body, bundle, { requireSample });
  const out = [];
  const { sdk } = bundle;
  const blocks = codeBlocks(body);
  let samples = 0;
  for (const b of blocks) {
    if (b.char === "~") out.push("code fence with ~~~: use ```");
    if (b.char === "indent") { out.push("indented code block: use a ``` fence"); continue; }
    if (!b.closed) out.push("code fence never closed");
    if (["bash", "sh", "shell", "console"].includes(b.lang)) {
      for (const line of b.code.split("\n").map((l) => l.trim()).filter(Boolean)) if (!SHELL_OK.test(line)) out.push(`shell line not allowed: ${line}`);
      continue;
    }
    if (!["ts", "typescript", "js", "javascript"].includes(b.lang)) { out.push(`code block language not checked, so not allowed: "${b.lang || "none"}" (use ts)`); continue; }
    const code = withoutCommentLines(b.code);
    if (/\brequire\s*\(/.test(code)) out.push("require() is not allowed: import from \"ains-brain\"");
    if (/\bimport\s*\(/.test(code)) out.push("import() is not allowed: import from \"ains-brain\" at the top");
    if (/\[\s*["'`][^"'`\]]*["'`]\s*\]\s*(?:\?\.)?\s*\(/.test(code)) out.push("a call through brackets (x[\"name\"]()) cannot be checked: call methods by name");
    for (const m of code.matchAll(/^\s*import\s+(.*?)\s+from\s+["']([^"']+)["']/gm)) {
      if (m[2] !== "ains-brain") { out.push(`import from a package other than ains-brain: ${m[2]}`); continue; }
      const names = /^(?:type\s+)?\{([^}]*)\}$/.exec(m[1].trim());
      if (!names) { out.push(`import shape not used by the SDK: import ${m[1]}`); continue; }
      for (const n of names[1].split(",").map((x) => x.trim().replace(/^type\s+/, "").split(/\s+as\s+/)[0]).filter(Boolean))
        if (!sdk.exports.has(n)) out.push(`not exported by ains-brain: ${n}`);
    }
    if (/^\s*import\s+(?!.*\sfrom\s)/m.test(code)) out.push("bare import is not allowed");
    const receivers = new Set(["brain"]);
    for (const m of code.matchAll(/(?:const|let|var)\s+(\w+)\s*=\s*new\s+AinsBrain\b/g)) receivers.add(m[1]);
    for (const m of code.matchAll(/\bnew\s+([A-Za-z_$][\w$]*)\s*\(/g)) {
      if (!sdk.classes.has(m[1]) && !BUILTIN_NEW.has(m[1])) out.push(`new ${m[1]}(): not a class of the SDK`);
      if (m[1] === "AinsBrain") {
        const arg = firstArg(code, m.index + m[0].length - 1);
        if (arg.startsWith("{")) for (const k of objectKeys(arg)) if (k !== "..." && !sdk.clientOptions.has(k)) out.push(`AinsBrain option not in the SDK: ${k}`);
      }
    }
    for (const m of code.matchAll(/([A-Za-z_$][\w$]*)\s*(?:\?\.|\.)\s*([A-Za-z_$][\w$]*)\s*\(/g)) {
      const [, recv, name] = m;
      const info = sdk.methods.info.get(name);
      if (receivers.has(recv) && !info) { out.push(`not an SDK call: ${recv}.${name}()`); continue; }
      if (!info) { if (!BUILTIN_CALLS.has(name)) out.push(`call not in the SDK or the language's built-ins: .${name}()`); continue; }
      samples++;
      const arg = firstArg(code, m.index + m[0].length - 1);
      const isObj = arg.startsWith("{");
      if (info.kind === "object") {
        if (!isObj) out.push(`${name}() takes an object (${info.schema})`);
        else for (const k of objectKeys(arg)) if (k !== "..." && !bundle.schemaProps[info.schema]?.has(k)) out.push(`${name}(): field not in ${info.schema}: ${k}`);
      } else if (info.kind === "string" && (isObj || !arg)) out.push(`${name}() takes an id string first, as in the SDK: ${name}(${info.params.split(",")[0]})`);
      else if (info.kind === "options" && isObj) for (const k of objectKeys(arg)) if (!sdk.requestOptions.has(k)) out.push(`${name}(): option not in the SDK: ${k}`);
    }
    for (const m of code.matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*)\s*\(/g)) {
      const n = m[1];
      if (["if", "for", "while", "switch", "catch", "function", "return", "await", "async", "typeof", "new"].includes(n)) continue;
      if (sdk.exports.has(n) && !/^[A-Z]/.test(n)) continue; // isPending
      const declared = new RegExp(`(?:function\\s+${n}\\b|(?:const|let)\\s+${n}\\s*=)`).test(code);
      if (!declared && !/^[A-Z]/.test(n) && !["setTimeout", "parseInt", "Number", "String", "Boolean"].includes(n)) out.push(`function not defined in the sample or the SDK: ${n}()`);
    }
  }
  if (requireSample && samples === 0) out.push("no code sample using the SDK");
  return [...new Set(out)];
}

// ---------------------------------------------------------------- links, structure, length

export function linkProblems(text, product) {
  const out = [];
  const extraHosts = new Set();
  for (const raw of [product?.apiBase, product?.site]) {
    if (!raw) continue;
    try { extraHosts.add(new URL(raw).hostname.toLowerCase()); } catch { /* ignore */ }
  }
  const hostOk = (h) => OUR_HOSTS.some((re) => re.test(h)) || extraHosts.has(h.toLowerCase());
  const ours = (u) => hostOk(u.hostname) || OUR_PATHS.some((re) => re.test(u.href));
  for (const raw of text.match(URL_RE) ?? []) {
    let u;
    try { u = new URL(trimUrl(raw)); } catch { out.push(`link not understood: ${raw}`); continue; }
    if (u.protocol !== "https:") out.push(`link is not https: ${u.href}`);
    else if (!ours(u)) out.push(`link to a domain that is not ours: ${u.hostname}`);
  }
  const rest = text.replace(URL_RE, " ");
  for (const m of rest.matchAll(/(?:\]\(|href=["']?|src=["']?|<)\s*(\/\/[^\s)"'>]+)/gi)) out.push(`protocol-relative link: ${m[1]}`);
  for (const m of rest.matchAll(/\]\(\s*([a-z][a-z0-9+.-]*:)/gi)) if (!/^https:$/i.test(m[1])) out.push(`link with scheme ${m[1]}`);
  for (const m of rest.matchAll(BARE_HOST)) { const host = m[1].toLowerCase(); if (!hostOk(host)) out.push(`domain that is not ours: ${host}`); }
  return [...new Set(out)];
}
export function structureProblems(body, source) {
  const out = [];
  const a = headings(source.body), b = headings(body);
  if (a.join() !== b.join()) out.push(`headings differ from the source (${a.length} in the source, ${b.length} here)`);
  const ca = codeBlocks(source.body), cb = codeBlocks(body);
  if (ca.length !== cb.length) out.push(`code blocks differ from the source (${ca.length} in the source, ${cb.length} here)`);
  else ca.forEach((c, i) => { if (c.lang !== cb[i].lang || withoutCommentLines(c.code, c.lang) !== withoutCommentLines(cb[i].code, cb[i].lang)) out.push(`code block ${i + 1} differs from the source`); });
  return out;
}

// ---------------------------------------------------------------- items and posts

/** What the stored answer of the claim check says (scripts/daily/claims.mjs); a translation follows its English source. */
function claimsHeld(item, source) {
  const it = item.lang === "en" ? item : source;
  if (!it) return ["no English source to follow"];
  const c = it.meta.claims;
  if (!c?.checked) return ["the claims are not checked yet"];
  if (c.sha !== claimsSha(it)) return ["the text changed after its claims were checked"];
  if (item.lang !== "en") return c.pass ? [] : ["the English source has claims that are not proven"];
  return c.pass ? [] : c.problems ?? ["claims not proven"];
}

/** Every check on one item: { pass, results: { name: "pass" | "fail" }, reasons }. With review on, an article a person
 *  approved (`approved: true`, by merging its pull request) passes; what it was held for is kept as "waived". */
export function checkItem(item, { bundle, languageState, source, titles }) {
  const results = {}, reasons = [];
  const put = (name, problems) => { results[name] = problems.length ? "fail" : "pass"; for (const p of problems) reasons.push(`${name}: ${p}`); };
  const m = item.meta ?? {};
  const asWritten = { item, source };
  const body = forCheck(item.body);
  item = { ...item, body };
  if (source) source = { ...source, body: forCheck(source.body) };
  const text = forCheck(`${m.title ?? ""}\n${m.description ?? ""}\n${item.body}`);
  const product = bundle.product ?? productOf(m.product);
  const fm = [];
  if (!m.title) fm.push("title is empty");
  if (m.title && titles?.has(m.title)) fm.push("title already used by an earlier item in this language");
  if (!m.description) fm.push("description is empty");
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(m.slug ?? "")) fm.push("slug must be lowercase words joined by hyphens");
  put("front_matter", fm);
  put("banned", bannedIn(text, { lang: item.lang, product }).map((w) => `banned word: ${w}`));
  put("language_claims", languageClaimsIn(text).map((w) => `language claim: ${w}`));
  put("facts", [...factProblems(text, bundle), ...spelledNumbersIn(text, item.lang).map((w) => `number spelled out (write digits, so it can be checked): ${w}`)]);
  put("code", codeProblems(item.body, bundle, { requireSample: item.lang === "en" }));
  put("links", linkProblems(text, product));
  if (item.lang === "en") {
    const prose = words(proseOf(item.body));
    put("length", prose < 600 ? [`too short: ${prose} words of text (600 at least)`] : prose > 900 ? [`too long: ${prose} words of text (900 at most)`] : []);
    put("structure", []);
    put("back_translation", []);
  } else {
    put("length", []);
    put("structure", source ? structureProblems(item.body, source) : ["no English source to compare with"]);
    const bt = m.back_translation;
    put("back_translation", !bt ? ["not decided yet"] : bt.checked && bt.pass === false ? [`meaning did not match the source (score ${bt.score})`] : bt.required && !bt.checked ? ["required, not done yet"] : []);
  }
  const st = langState(languageState, item.lang);
  put("gate", product.requireLanguageGate === false || st === "passed" ? [] : [`language gate: ${item.lang} is ${st} (it needs a passed production check)`]);
  if (product.claimCheck) {
    put("shape", shapeProblems(item.body, bundle));
    put("claims", claimsHeld(asWritten.item, asWritten.source));
  }
  if (product.review === "all") put("review", m.approved === true ? [] : ["waits for a person to approve it"]);
  if (m.approved === true && ["held", "all"].includes(product.review)) {
    for (const [k, v] of Object.entries(results)) if (v === "fail" && k !== "front_matter") results[k] = "waived";
  }
  return { pass: Object.values(results).every((r) => r !== "fail"), results, reasons };
}

/** X counts a link as 23 and a CJK character as 2; Bluesky counts graphemes; Mastodon counts a link as 23. */
const graphemes = (s) => [...new Intl.Segmenter().segment(s)].length;
const xLength = (s) => [...s.replace(URL_RE, "x".repeat(23))].reduce((n, c) => n + (/[ᄀ-ᇿ⺀-鿿가-힯豈-﫿＀-￯]/.test(c) ? 2 : 1), 0);
export const LIMITS = {
  x: (s) => xLength(s) <= 280, bluesky: (s) => graphemes(s) <= 300, mastodon: (s) => graphemes(s.replace(URL_RE, "x".repeat(23))) <= 500,
  threads: (s) => graphemes(s) <= 500, linkedin: (s) => graphemes(s) <= 3000,
};

/** Every check on one social post; `core` (the writer's words, no link or label) is what the near-duplicate guard compares. */
export function checkSocial({ channel, lang, text, core, url }, { bundle, record = [], languageState }) {
  const reasons = [];
  const product = bundle.product ?? productOf();
  text = forCheck(text);
  for (const w of spelledNumbersIn(text, lang)) reasons.push(`number spelled out: ${w}`);
  for (const w of bannedIn(text, { lang, product, checkAIWord: false })) reasons.push(`banned word: ${w}`);
  if (product.forbidAIWord) for (const w of aiWordHits(forCheck(core ?? text), lang, product)) reasons.push(`banned word: ${w}`);
  for (const w of languageClaimsIn(text)) reasons.push(`language claim: ${w}`);
  for (const p of factProblems(text, bundle)) reasons.push(p);
  for (const p of linkProblems(text, product)) reasons.push(p);
  if (!text.includes(url ?? `${SITE}/blog/`)) reasons.push("no link to the own-site page");
  if (LIMITS[channel] && !LIMITS[channel](text)) reasons.push(`too long for ${channel}`);
  const sig = signature(core ?? text);
  if (nearDuplicate(sig, record)) reasons.push("near-duplicate of an earlier post");
  if (product.requireLanguageGate !== false && langState(languageState, lang) !== "passed") reasons.push(`language gate: ${lang} is ${langState(languageState, lang)}`);
  return { pass: reasons.length === 0, reasons, sig };
}

/** Titles of the other items in the same language (a title used twice makes title-based duplicate checks unsafe). */
export const titlesBefore = (all, it) => new Set(all.filter((x) => x.lang === it.lang && x.date !== it.date).map((x) => x.meta.title));

/** Re-checks one day's items against the current language state and stores the results. */
export function checkDay({ contentDir, date, bundle, bundleFor, productId, dryRun = false, log = () => {} }) {
  const state = loadState(contentDir);
  const allDay = loadItems(join(contentDir, "daily")).filter((i) => i.date === date);
  const items = productId ? allDay.filter((i) => (i.meta.product || "brain") === productId) : allDay;
  const en = items.find((i) => i.lang === "en");
  const out = [];
  const all = loadItems(join(contentDir, "daily"));
  const cache = new Map();
  const resolveBundle = (prodId) => {
    const id = prodId || "brain";
    if (bundle && (bundle.product?.id ?? "brain") === id) return bundle;
    if (bundleFor) return bundleFor(id);
    if (!cache.has(id)) cache.set(id, loadProductBundle(REPO, id));
    return cache.get(id);
  };
  for (const it of items) {
    const b = resolveBundle(it.meta.product);
    const c = checkItem(it, { bundle: b, languageState: state, source: en, titles: titlesBefore(all, it) });
    out.push({ lang: it.lang, ...c });
    log(`${c.pass ? "ok  " : "HELD"} ${date} ${it.lang}${c.pass ? "" : `\n  - ${c.reasons.join("\n  - ")}`}`);
    if (!dryRun) updateItem(it, { checks: c, publish: c.pass });
  }
  if (!items.length) log(`No items${productId ? ` for product "${productId}"` : ""} on ${date}.`);
  return out;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const date = process.argv[2] || process.env.TODAY || today();
  const contentDir = process.env.CONTENT_DIR || CONTENT_DIR;
  const configured = loadConfiguredProduct(process.env);
  const bundle = configured ? loadProductBundle(REPO, configured) : undefined;
  checkDay({ contentDir, date, bundle, productId: configured?.id, dryRun: process.env.DRY_RUN === "1", log: (s) => console.log(s) });
}
