// The facts bundle the writer may use, read mechanically: every number, endpoint and field name in a product's facts
// folder (and, for AINS Brain, the SDK's public surface read from ts/src/index.ts). The checks compare an article
// against this, nothing else.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { productOf } from "./products.mjs";

const FILES = {
  features: "features.json", use_cases: "use_cases.json", evidence: "use_cases.evidence.json", pages: "use_case_pages.json",
  prices: "prices.json", cost: "cost_examples.json", derived: "derived.json", openapi: "openapi.v1.json",
};

// A number as written: a date or time, a number with thousands separators, or a plain number. Not one glued to a
// Latin letter, underscore or "letter-" on its left (v1, ES2022, sdk_3, customer-8812), so identifiers are not read
// as numbers.
const NUM = /(?<![A-Za-z_\d.,])(?<![A-Za-z]-)(\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})?)?|\d{1,3}(?:[,.   ]\d{3})+(?:[.,]\d+)?(?![\d])|\d+(?:[.,]\d+)?)/gu;
const DATE = /^\d{4}-\d{2}-\d{2}/;

/** The numbers in a text, as written. */
export const numberTokens = (text) => [...String(text).matchAll(NUM)].map((m) => m[1]);
const canon = (s) => { const n = Number(s); return Number.isFinite(n) ? String(n) : null; };
/** The values a written number can mean: 1,950 / 1.950 / 1 950 are 1950; 0,5 is 0.5 (a comma decimal). */
export function readings(token) {
  if (DATE.test(token)) return [token];
  const t = token.replace(/[   ]/g, "");
  const out = new Set();
  const a = canon(t.replace(/,/g, ""));
  if (a) out.add(a);
  const b = canon(t.replace(/\./g, "").replace(/,/g, "."));
  if (b) out.add(b);
  return [...out];
}

function walk(x, visit, key = "") {
  if (Array.isArray(x)) x.forEach((v) => walk(v, visit, key));
  else if (x && typeof x === "object") for (const [k, v] of Object.entries(x)) { visit(k, "key"); walk(v, visit, k); }
  else visit(x, "value", key);
}

/** The SDK's public surface from its TypeScript source. */
export function sdkSurface(src) {
  const exports = new Set([...src.matchAll(/^export (?:class|const|function|type|interface) (\w+)/gm)].map((m) => m[1]));
  for (const m of src.matchAll(/^export type \{([^}]*)\}/gm)) for (const n of m[1].split(",")) exports.add(n.trim());
  const typeToSchema = Object.fromEntries([...src.matchAll(/^export type (\w+) = S\["(\w+)"\]/gm)].map((m) => [m[1], m[2]]));
  const iface = (name) => {
    const m = new RegExp(`export interface ${name} \\{([\\s\\S]*?)\\n\\}`).exec(src);
    return new Set(m ? [...m[1].matchAll(/^\s+(\w+)\??:/gm)].map((x) => x[1]) : []);
  };
  const start = src.indexOf("export class AinsBrain {");
  const body = src.slice(start, src.indexOf("\n}\n", start));
  const methods = new Map();
  const optionKeys = new Set();
  for (const m of body.matchAll(/^ {2}(?!private\b)(?:async )?\*?([a-zA-Z]\w*)\(([^)]*)\)/gm)) {
    if (m[1] === "constructor") continue;
    const params = m[2];
    for (const k of params.matchAll(/\{([^}]*)\}/g)) for (const x of k[1].matchAll(/(\w+)\??:/g)) optionKeys.add(x[1]);
    const first = /^\s*(\w+)\??:\s*([\w |]+)/.exec(params);
    let kind = "none", schema;
    if (first) {
      const type = first[2].trim();
      if (typeToSchema[type]) { kind = "object"; schema = typeToSchema[type]; }
      else if (type === "string") kind = "string";
      else if (type === "RequestOptions") kind = "options";
      else kind = "any";
    }
    methods.set(m[1], { kind, schema, params });
  }
  const identifiers = new Set(src.match(/[A-Za-z_]\w*/g));
  return {
    exports, methods, optionKeys, identifiers, typeToSchema,
    clientOptions: iface("ClientOptions"), requestOptions: iface("RequestOptions"),
    classes: new Set([...src.matchAll(/^export class (\w+)/gm)].map((m) => m[1])),
  };
}

export function loadBundle(repo, factsDir = join(repo, "content", "facts"), productOverride) {
  const product = productOverride ?? productOf("brain");
  const raw = Object.fromEntries(Object.entries(FILES).map(([k, f]) => [k, JSON.parse(readFileSync(join(factsDir, f), "utf8"))]));
  const sdkSrcPath = product.sdkEntry ?? join(repo, "ts", "src", "index.ts");
  const sdkSrc = readFileSync(sdkSrcPath, "utf8");
  const sdk = sdkSurface(sdkSrc);
  sdk.methods = Object.assign(new Set(sdk.methods.keys()), { info: sdk.methods });

  // numbers: every reading of every number in every value of the bundle (and dates without their time)
  const numbers = new Set();
  const addNum = (v) => {
    for (const t of numberTokens(v)) for (const r of readings(t)) { numbers.add(r); if (DATE.test(r)) numbers.add(r.slice(0, 10)); }
    if (typeof v === "number") numbers.add(String(v));
  };
  for (const [k, v] of Object.entries(raw)) walk(v, (x, kind) => { if (kind === "value") addNum(x); });

  // field names: every property, parameter and enum value in the API spec, and every name in the SDK source
  const fields = new Set([...sdk.identifiers, ...sdk.optionKeys]);
  walk(raw.openapi, (x, kind, key) => {
    if (kind === "key") return;
    if (key === "name" || key === "enum") fields.add(String(x));
  });
  const schemas = raw.openapi.components?.schemas ?? {};
  const props = {};
  for (const [name, s] of Object.entries(schemas)) {
    props[name] = new Set(Object.keys(s.properties ?? {}));
    walk(s, (x, kind) => { if (kind === "key") fields.add(x); });
    walk(s, (x, kind, key) => { if (kind === "value" && key === "enum") fields.add(String(x)); });
  }
  const endpoints = [];
  for (const [path, ops] of Object.entries(raw.openapi.paths ?? {})) {
    const re = new RegExp(`^${path.replace(/[.]/g, "\\.").replace(/\{[^}]+\}/g, "[^/?#\\s]+")}$`);
    for (const method of Object.keys(ops)) if (/^(get|post|put|patch|delete)$/.test(method)) endpoints.push({ method: method.toUpperCase(), path, re });
    for (const op of Object.values(ops)) walk(op?.parameters ?? [], (x, kind, key) => { if (kind === "value" && key === "name") fields.add(String(x)); });
  }

  const byId = (list, id) => list.find((x) => x.id === id || x.slug === id);
  const resolve = (ref) => {
    const [file, id] = ref.split("#");
    switch (file) {
      case "features": return byId(raw.features.features, id);
      case "use_cases": return byId(raw.use_cases.cases, id);
      case "evidence": return byId(raw.evidence.runs, id);
      case "pages": return byId(raw.pages.pages, id);
      case "prices": return raw.prices.ops[id];
      case "cost": return byId(raw.cost.uses, id);
      case "derived": return byId(raw.derived.uses, id) ?? raw.derived[id];
      case "launch": return raw.features.launch;
      default: return undefined;
    }
  };
  const numberOk = (token) => readings(token).some((r) => numbers.has(r));
  const endpointOk = (method, path) => endpoints.some((e) => e.re.test(path) && (!method || e.method === method));
  return { raw, sdk, sdkSrcPath, numbers, numberOk, fields, endpoints, endpointOk, schemaProps: props, resolve, files: readdirSync(factsDir), product, codeMode: product.codeMode };
}

function walkSchemaProps(node, jsonKeys, fields) {
  if (!node || typeof node !== "object") return;
  if (node.properties && typeof node.properties === "object") {
    for (const [k, v] of Object.entries(node.properties)) {
      jsonKeys.add(k);
      fields.add(k);
      walkSchemaProps(v, jsonKeys, fields);
    }
  }
  if (Array.isArray(node.enum)) for (const v of node.enum) fields.add(String(v));
  if (node.items) walkSchemaProps(node.items, jsonKeys, fields);
  for (const k of ["anyOf", "oneOf", "allOf"]) if (Array.isArray(node[k])) for (const x of node[k]) walkSchemaProps(x, jsonKeys, fields);
}

/** Every object shape in the API spec: its name, its fields, and the values a field may have where the spec lists them. */
export function objectShapes(schemas) {
  const shapes = [];
  const enumOf = (v) => {
    const parts = [v, ...(v?.anyOf ?? []), ...(v?.oneOf ?? [])].flatMap((p) => [p, p?.items]);
    return parts.filter((p) => Array.isArray(p?.enum)).flatMap((p) => p.enum.map(String));
  };
  const visit = (node, name) => {
    if (!node || typeof node !== "object") return;
    if (node.properties) {
      const values = new Map();
      for (const [k, v] of Object.entries(node.properties)) { const e = enumOf(v); if (e.length) values.set(k, new Set(e)); visit(v, `${name}.${k}`); }
      shapes.push({ name, keys: new Set(Object.keys(node.properties)), values });
    }
    if (node.items) visit(node.items, name);
    for (const k of ["anyOf", "oneOf", "allOf"]) for (const x of node[k] ?? []) visit(x, name);
  };
  for (const [name, s] of Object.entries(schemas ?? {})) visit(s, name);
  return shapes;
}

function compactPathSpec(path, ops) {
  const methods = {};
  for (const [m, op] of Object.entries(ops ?? {})) {
    if (!/^(get|post|put|patch|delete)$/.test(m)) continue;
    const reqRef = op.requestBody?.content?.["application/json"]?.schema?.$ref;
    const resCodes = Object.keys(op.responses ?? {}).filter((c) => /^\d{3}$/.test(c));
    methods[m.toUpperCase()] = {
      operationId: op.operationId,
      summary: op.summary,
      charged: op["x-charged-as"] ?? "free",
      query: (op.parameters ?? []).filter((p) => p.in === "query").map((p) => p.name),
      request_schema: reqRef ? reqRef.split("/").at(-1) : null,
      responses: resCodes,
    };
  }
  return { path, methods };
}

/** Loads the verified facts bundle for any registered product (built-in or loaded from BLOG_CONFIG). */
export function loadProductBundle(repo, productId = "brain", factsDir) {
  const product = typeof productId === "object" && productId !== null ? productId : productOf(productId);
  const dir = factsDir ?? product.factsDir(repo);
  if (product.codeMode === "ts-sdk") return loadBundle(repo, dir, product);
  const dirFiles = readdirSync(dir);
  const openapiFile = dirFiles.find((f) => /^openapi.*\.json$/i.test(f));
  if (!openapiFile) throw new Error(`${dir}: missing openapi*.json specification file`);
  const fileMap = { product: "product.json", prices: "prices.json", limits: "limits.json", openapi: openapiFile };
  const raw = Object.fromEntries(Object.entries(fileMap).map(([k, f]) => [k, JSON.parse(readFileSync(join(dir, f), "utf8"))]));

  const numbers = new Set();
  const addNum = (v) => {
    for (const t of numberTokens(v)) for (const r of readings(t)) { numbers.add(r); if (DATE.test(r)) numbers.add(r.slice(0, 10)); }
    if (typeof v === "number") numbers.add(String(v));
  };
  for (const v of Object.values(raw)) walk(v, (x, kind) => { if (kind === "value") addNum(x); });

  const fields = new Set();
  const jsonKeys = new Set();
  const schemas = raw.openapi.components?.schemas ?? {};
  const props = {};
  for (const [name, s] of Object.entries(schemas)) {
    props[name] = new Set(Object.keys(s.properties ?? {}));
    walkSchemaProps(s, jsonKeys, fields);
  }
  for (const p of Object.values(raw.openapi.components?.parameters ?? {})) {
    if (p?.name) fields.add(String(p.name));
  }
  const endpoints = [];
  for (const [path, ops] of Object.entries(raw.openapi.paths ?? {})) {
    const re = new RegExp(`^${path.replace(/[.]/g, "\\.").replace(/\{[^}]+\}/g, "[^/?#\\s]+")}$`);
    for (const [method, op] of Object.entries(ops)) {
      if (!/^(get|post|put|patch|delete)$/.test(method)) continue;
      endpoints.push({ method: method.toUpperCase(), path, re, summary: op.summary ?? "", operationId: op.operationId ?? "" });
      for (const param of op.parameters ?? []) {
        if (param?.name) {
          fields.add(String(param.name));
          if (param.in === "query") jsonKeys.add(String(param.name));
        }
      }
    }
  }
  // Verified names from product.json / limits.json / prices.json (MCP tools, webhooks, scopes, error codes/details, embed tokens/events/commands, ops).
  for (const list of [
    raw.product.statuses, raw.product.priorities, raw.product.headers, raw.product.scopes,
    raw.product.mcp?.tools, raw.product.mcp?.free_methods,
    raw.product.webhooks?.events, raw.product.webhooks?.headers,
    raw.product.embed?.views, raw.product.embed?.scopes, raw.product.embed?.sdk_functions, raw.product.embed?.handle_methods,
    raw.product.embed?.events, raw.product.embed?.commands, raw.product.embed?.theme_tokens,
    raw.product.error_details, raw.product.names, raw.limits.error_codes, raw.limits.error_data_states,
    raw.limits.identifiers?.actor_kinds, raw.limits.team?.roles,
    Object.keys(raw.prices.ops ?? {}),
  ]) {
    for (const v of list ?? []) fields.add(String(v));
  }
  // Well-known MCP, JSON literal & workspace values referenced across docs
  for (const extra of ["stale_only", "open", "default", "release", "keep", "gone", "expired", "released", "assigned", "order", "asc", "desc", "autoHeight", "embedId", "getAuthToken", "host", "theme", "itemId", "view", "options", "mcpServers", "tracker", "true", "false", "null", "ainsb_test_", "ainsb_live_", "trk_em_"]) {
    fields.add(extra);
  }
  const sdkExports = new Set([
    ...(raw.product.embed?.sdk_functions ?? []),
    ...(raw.product.embed?.handle_methods ?? []),
    "TrackerEmbed", "window", "curl", "jq", "uuidgen",
  ]);
  const sdk = {
    exports: sdkExports,
    methods: Object.assign(new Set(), { info: new Map() }),
    optionKeys: new Set(),
    identifiers: new Set(fields),
    typeToSchema: {},
    clientOptions: new Set(),
    requestOptions: new Set(),
    classes: new Set(),
  };

  const resolve = (ref) => {
    const [file, id = ""] = ref.split("#");
    switch (file) {
      case "product": return id ? (raw.product.features?.[id] ?? raw.product[id]) : raw.product.overview;
      case "prices": return id ? (raw.prices.ops?.[id] ?? raw.prices[id]) : raw.prices;
      case "limits": return id ? (raw.limits[id] ?? raw.limits.service?.[id] ?? raw.limits.gateway?.[id]) : raw.limits;
      case "mcp": return id ? (raw.product.mcp?.toolInfo?.[id] ? { tool: id, charged: raw.product.mcp.toolInfo[id][0], summary: raw.product.mcp.toolInfo[id][1] } : undefined) : raw.product.mcp;
      case "openapi": return id && raw.openapi.paths?.[id] ? compactPathSpec(id, raw.openapi.paths[id]) : undefined;
      default: return undefined;
    }
  };
  const numberOk = (token) => readings(token).some((r) => numbers.has(r));
  const endpointOk = (method, path) => endpoints.some((e) => e.re.test(path) && (!method || e.method === method));
  return { raw, sdk, numbers, numberOk, fields, jsonKeys, shapes: objectShapes(raw.openapi.components?.schemas), endpoints, endpointOk, schemaProps: props, resolve, files: readdirSync(dir), product, codeMode: product.codeMode };
}
