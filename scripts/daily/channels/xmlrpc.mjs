// The small part of XML-RPC the cnblogs MetaWeblog API needs: strings, booleans, ints, arrays and structs.
const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const unesc = (s) => String(s).replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");
export function value(v) {
  if (typeof v === "boolean") return `<value><boolean>${v ? 1 : 0}</boolean></value>`;
  if (typeof v === "number") return `<value><int>${v}</int></value>`;
  if (Array.isArray(v)) return `<value><array><data>${v.map(value).join("")}</data></array></value>`;
  if (v && typeof v === "object") return `<value><struct>${Object.entries(v).map(([k, x]) => `<member><name>${esc(k)}</name>${value(x)}</member>`).join("")}</struct></value>`;
  return `<value><string>${esc(v)}</string></value>`;
}
export const request = (method, params) => `<?xml version="1.0" encoding="utf-8"?><methodCall><methodName>${method}</methodName><params>${params.map((p) => `<param>${value(p)}</param>`).join("")}</params></methodCall>`;

/** Parses the first <value> of a methodResponse; a <fault> becomes an Error. */
export function response(xml) {
  const tokens = xml.replace(/<\?xml[^>]*\?>/, "").match(/<[^>]+>|[^<]+/g) ?? [];
  let i = 0;
  const next = () => tokens[i++];
  const skipWs = () => { while (i < tokens.length && !tokens[i].startsWith("<") && !tokens[i].trim()) i++; };
  function parseValue() {
    skipWs(); next(); // <value>
    skipWs();
    const t = tokens[i];
    if (!t.startsWith("<")) { const s = unesc(next()); next(); return s; } // bare string, then </value>
    if (t === "</value>") { next(); return ""; }
    const tag = /^<([\w.]+)/.exec(next())[1];
    let out;
    if (tag === "struct") {
      out = {};
      for (;;) { skipWs(); if (tokens[i] === "</struct>") { next(); break; } next(); skipWs(); next(); const name = unesc(tokens[i].startsWith("<") ? "" : next()); next(); out[name] = parseValue(); skipWs(); next(); }
    } else if (tag === "array") {
      out = []; skipWs(); next(); // <data>
      for (;;) { skipWs(); if (tokens[i] === "</data>") { next(); break; } out.push(parseValue()); }
      skipWs(); next(); // </array>
    } else {
      const text = tokens[i].startsWith("<") ? "" : next();
      next(); // </tag>
      out = tag === "boolean" ? text.trim() === "1" : tag === "int" || tag === "i4" || tag === "double" ? Number(text) : unesc(text);
    }
    skipWs(); next(); // </value>
    return out;
  }
  const faultAt = tokens.indexOf("<fault>");
  if (faultAt >= 0) { i = faultAt + 1; const f = parseValue(); throw new Error(`XML-RPC fault ${f.faultCode ?? ""}: ${String(f.faultString ?? "").slice(0, 300)}`); }
  i = tokens.indexOf("<param>");
  if (i < 0) throw new Error("XML-RPC answer without a value");
  i++;
  return parseValue();
}
