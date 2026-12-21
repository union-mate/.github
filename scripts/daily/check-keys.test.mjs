import { test } from "node:test";
import assert from "node:assert/strict";
import { checkKeys } from "./check-keys.mjs";

const answer = (status, body) => ({ ok: status < 300, status, text: async () => JSON.stringify(body), headers: new Map() });

test("check keys: read-only calls only, ok for a good key, the reason for a bad one, never the secret", async () => {
  const seen = [];
  const fetch = async (url, init = {}) => {
    seen.push(`${init.method ?? "GET"} ${new URL(url).pathname}`);
    if (url.includes("qiita.com")) return answer(401, { message: "Unauthorized" });
    if (url.includes("createSession")) return answer(200, { did: "did:plc:x", accessJwt: "jwt-abc" });
    return answer(200, { records: [] });
  };
  const env = { QIITA_TOKEN: "qiita-secret-123", BSKY_HANDLE_JA: "me.bsky.social", BSKY_APP_PASSWORD_JA: "app-pass-456" };
  const rows = await checkKeys({ env, fetch });
  const by = Object.fromEntries(rows.map((r) => [`${r.channel}:${r.lang}`, r]));
  assert.equal(by["bluesky:ja"].ok, true);
  assert.equal(by["qiita:ja"].ok, false);
  assert.match(by["qiita:ja"].why, /401/);
  assert.equal(by["bluesky:en"].ok, null);           // no key: not checked
  assert.ok(!JSON.stringify(rows).includes("qiita-secret-123") && !JSON.stringify(rows).includes("app-pass-456"));
  // only reads and the sign-in: never a post
  assert.ok(seen.every((s) => s.startsWith("GET ") || s.endsWith("/com.atproto.server.createSession")), seen.join(", "));
});
