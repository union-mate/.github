// One HTTP call for a publisher. A failure says which host answered what, with every secret masked: the secrets
// given, every auth header value, and their URL-encoded forms. Never the query string (it can carry a token).

const AUTH_HEADER = /auth|key|token|secret|cookie/i;

export function redact(text, secrets = []) {
  let out = String(text);
  const all = new Set();
  for (const s of secrets) if (s && String(s).length >= 4) { all.add(String(s)); all.add(encodeURIComponent(String(s))); all.add(JSON.stringify(String(s)).slice(1, -1)); }
  for (const s of [...all].sort((a, b) => b.length - a.length)) out = out.split(s).join("[secret]");
  return out;
}
const where = (url) => { try { const u = new URL(url); return `${u.host}${u.pathname}`; } catch { return "a service"; } };
const hiddenOf = (init, secrets) => [...secrets, ...Object.entries(init.headers ?? {}).filter(([k]) => AUTH_HEADER.test(k)).map(([, v]) => v)];

/** fetch, then text; throws on a non-2xx answer or a network error, with secrets masked. */
export async function call(fetchFn, url, init = {}, secrets = []) {
  const hidden = hiddenOf(init, secrets);
  let res, text;
  try {
    res = await fetchFn(url, init);
    text = await res.text();
  } catch (e) {
    throw new Error(`${where(url)} unreachable: ${redact(String(e?.message ?? e), hidden)}`);
  }
  if (!res.ok) throw Object.assign(new Error(`${where(url)} answered ${res.status}: ${redact(text.slice(0, 300), hidden)}`), { status: res.status, body: redact(text, hidden) });
  return {
    status: res.status, headers: res.headers, text,
    json() { try { return JSON.parse(text); } catch { throw new Error(`${where(url)} answered with a body that is not JSON`); } },
  };
}
export const jsonHeaders = (extra = {}) => ({ "content-type": "application/json", accept: "application/json", ...extra });
