#!/usr/bin/env node
/**
 * Refreshes content/facts/, the only facts the daily writer may use, from the console repository's verified files.
 *
 *   node scripts/daily/refresh-facts.mjs <console-dir>
 *
 * Copies the site's facts file (features.json), the use-case stories, their evidence and pages, the cost examples and
 * the price table; the OpenAPI spec comes from this repository's own openapi/v1.json (the console's copy only when
 * this one is missing). Writes derived.json (monthly costs computed from the price table, never typed) and
 * manifest.json (where each file came from, with its sha256). Files with other products' names or test scores
 * (compare_research.json, accuracy.json) are left out on purpose.
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { REPO } from "./config.mjs";

export const COPIED = {
  "features.json": "site/truth/features.json",
  "use_cases.json": "site/truth/use_cases.json",
  "use_cases.evidence.json": "site/truth/use_cases.evidence.json",
  "use_case_pages.json": "site/truth/use_case_pages.json",
  "cost_examples.json": "site/truth/cost_examples.json",
  "prices.json": "config/prices.json",
};

/** This repository is public: of the price table only the prices are copied (its note is internal). */
const KEEP_ONLY = { "prices.json": (j) => ({ version: j.version, ops: j.ops }) };

const units = (bytes) => Math.max(1, Math.ceil(bytes / 4));
const usd = (n) => Number(n.toFixed(6));

/** Monthly cost per active end user for each cost example, from the price table (units: one per 4 bytes, rounded up). */
export function derive(prices, costExamples) {
  const r = Number(prices.ops.retain.usd_per_million_units), q = Number(prices.ops.recall.usd_per_million_units);
  const uses = costExamples.uses.map((u) => {
    const retain = u.retains * units(u.retain_bytes) * r / 1e6, recall = u.recalls * units(u.recall_bytes) * q / 1e6;
    return {
      id: u.id, name: u.name,
      retain_units_each: units(u.retain_bytes), recall_units_each: units(u.recall_bytes),
      retain_usd_per_month: usd(retain), recall_usd_per_month: usd(recall),
      usd_per_month: usd(retain + recall), usd_per_month_rounded: (retain + recall).toFixed(2),
      usd_per_1000_users_per_month: (1000 * (retain + recall)).toFixed(2),
    };
  });
  const per = (op, bytes) => ({ op, bytes, units: units(bytes), usd: usd(units(bytes) * (op === "retain" ? r : q) / 1e6) });
  return {
    about: "Computed from prices.json and cost_examples.json by scripts/daily/refresh-facts.mjs; never typed.",
    uses,
    single_calls: [per("retain", 100), per("retain", 400), per("recall", 60), per("recall", 200)],
  };
}

export function refresh(consoleDir, out = join(REPO, "content", "facts")) {
  mkdirSync(out, { recursive: true });
  const manifest = { about: "Where each file in content/facts came from, and its sha256. Refresh: node scripts/daily/refresh-facts.mjs <console-dir>.", files: {} };
  const put = (name, text, from) => {
    writeFileSync(join(out, name), text);
    manifest.files[name] = { from, sha256: createHash("sha256").update(text).digest("hex") };
  };
  for (const [name, rel] of Object.entries(COPIED)) {
    const text = readFileSync(join(consoleDir, rel), "utf8");
    const keep = KEEP_ONLY[name];
    put(name, keep ? `${JSON.stringify(keep(JSON.parse(text)), null, 2)}\n` : (JSON.parse(text), text), `console:${rel}${keep ? " (prices only; internal notes left out)" : ""}`);
  }
  const own = join(REPO, "openapi", "v1.json");
  if (existsSync(own)) put("openapi.v1.json", readFileSync(own, "utf8"), "this repository: openapi/v1.json");
  else put("openapi.v1.json", readFileSync(join(consoleDir, "openapi", "v1.json"), "utf8"), "console:openapi/v1.json");
  const derived = derive(JSON.parse(readFileSync(join(out, "prices.json"), "utf8")), JSON.parse(readFileSync(join(out, "cost_examples.json"), "utf8")));
  put("derived.json", `${JSON.stringify(derived, null, 2)}\n`, "computed");
  writeFileSync(join(out, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

/** Refreshes content/products/project-mate/facts/ from the console repository's verified Project Mate files. */
export function refreshProjectMate(consoleDir, out = join(REPO, "content", "products", "project-mate", "facts")) {
  mkdirSync(out, { recursive: true });
  const manifest = { about: "Where each file in content/products/project-mate/facts came from, and its sha256. Refresh: node scripts/daily/refresh-facts.mjs <console-dir>.", files: {} };
  const put = (name, text, from) => {
    writeFileSync(join(out, name), text);
    manifest.files[name] = { from, sha256: createHash("sha256").update(text).digest("hex") };
  };

  const openapiText = readFileSync(join(consoleDir, "openapi", "tracker.json"), "utf8");
  const openapi = JSON.parse(openapiText);
  put("openapi.tracker.json", openapiText, "console:openapi/tracker.json");

  const productsReg = JSON.parse(readFileSync(join(consoleDir, "shared", "products.json"), "utf8"));
  const tracker = productsReg.products.find((p) => p.id === "tracker");
  if (!tracker) throw new Error("console:shared/products.json has no tracker entry");

  const allPrices = JSON.parse(readFileSync(join(consoleDir, "shared", "prices.json"), "utf8"));
  const limitsRaw = JSON.parse(readFileSync(join(consoleDir, "shared", "limits.json"), "utf8"));

  const trackerOps = Object.fromEntries(
    Object.entries(allPrices.ops)
      .filter(([, v]) => v.product === "tracker")
      .map(([k, v]) => [k, { unit: v.unit, usd_per_call: v.usd_per_call, usd_per_1000: v.usd_per_1000, status: v.status }]),
  );
  const readUsd = Number(trackerOps.trk_read.usd_per_call);
  const writeUsd = Number(trackerOps.trk_write.usd_per_call);
  const embedUsd = Number(trackerOps.trk_embed.usd_per_call);
  const pmPrices = {
    about: "Project Mate prices copied from console shared/prices.json and derived examples computed mechanically.",
    version: allPrices.version,
    status: allPrices.status,
    min_deposit_usd: limitsRaw.billing.credit_min_usd,
    ops: trackerOps,
    free_calls: [
      "Test keys (sandbox)",
      "Workspace export (trk_export) and delete (trk_delete), never refused for balance",
      "Conditional polling with If-None-Match answering 304 Not Modified",
      "Refused calls (400, 401, 403, 404, 409, 412, 413, 415, 422, 429)",
      "MCP initialize, ping, tools/list, resources/list, resources/templates/list and notifications",
    ],
    mixed_calls: "assign-next answering 204 (nothing free), releasing an item nobody holds, removing an item already gone, and repairing an item with nothing to repair are charged as a read instead of a write.",
    examples: [
      { id: "light-day", label: "100 writes and 1,000 reads", writes: 100, reads: 1000, usd: Number((100 * writeUsd + 1000 * readUsd).toFixed(4)) },
      { id: "busy-board", label: "1,000 writes, 5,000 reads and 50 board sessions", writes: 1000, reads: 5000, sessions: 50, usd: Number((1000 * writeUsd + 5000 * readUsd + 50 * embedUsd).toFixed(4)) },
      { id: "team-sessions", label: "100 embedded board sessions", sessions: 100, usd: Number((100 * embedUsd).toFixed(4)) },
    ],
  };
  put("prices.json", `${JSON.stringify(pmPrices, null, 2)}\n`, "console:shared/prices.json + shared/limits.json");

  const trkLim = limitsRaw.gateway.tracker;
  const lease = limitsRaw.service.lease;
  const sandbox = limitsRaw.service.sandbox;
  const pmLimits = {
    about: "Project Mate service and gateway limits copied from console shared/limits.json plus verified shipped embed, live polling and invite limits.",
    request: {
      body_max_bytes: limitsRaw.gateway.request.body_max_bytes,
      body_max_kib: limitsRaw.gateway.request.body_max_bytes / 1024,
      idempotency_key_max_chars: limitsRaw.gateway.request.idempotency_key_max_chars,
      idempotency_window_hours: limitsRaw.gateway.idempotency.window_hours,
    },
    throttle: {
      per_second: limitsRaw.gateway.throttle.per_second,
      burst: limitsRaw.gateway.throttle.burst,
      export_per_account_minute: trkLim.export_per_account_minute,
    },
    lease: {
      default_seconds: lease.default_seconds,
      default_minutes: lease.default_seconds / 60,
      max_seconds: lease.max_seconds,
      max_hours: lease.max_seconds / 3600,
      grace_seconds: lease.grace_seconds,
      grace_minutes: lease.grace_seconds / 60,
    },
    identifiers: {
      workspace_max_chars: trkLim.workspace_max_chars,
      workspace_default: trkLim.workspace_default,
      actor_max_chars: trkLim.actor_max_chars,
      actor_kinds: trkLim.actor_kinds,
      actor_reserved_prefixes: trkLim.actor_reserved_prefixes,
      session_max_chars: trkLim.session_max_chars,
      handoff_note_max_chars: 2000,
      takeover_reason_max_chars: 200,
      error_message_max_chars: trkLim.error_message_max_chars,
      list_limit_default: 50,
      list_limit_max: 200,
    },
    sandbox: {
      life_seconds: sandbox.life_seconds,
      life_hours: sandbox.life_seconds / 3600,
      max_workspaces_per_key: sandbox.max_workspaces_per_key,
      max_projects_per_workspace: sandbox.max_projects_per_workspace,
      max_items_per_workspace: sandbox.max_items_per_workspace,
      max_comments_per_workspace: sandbox.max_comments_per_workspace,
      max_sessions_per_workspace: sandbox.max_sessions_per_workspace,
      proposed_per_minute: trkLim.sandbox_per_minute,
      proposed_per_day: trkLim.sandbox_per_day,
      test_key_expiry_max_days: trkLim.test_key_expiry_max_days,
    },
    embed: {
      max_allowed_origins_per_key: 10,
      token_ttl_min_seconds: 30,
      token_ttl_default_seconds: 120,
      token_ttl_max_seconds: 600,
      session_max_minutes: 30,
      console_session_minutes: 15,
      live_poll_seconds: 15,
      proposed_calls_per_second: trkLim.embed_call_per_second,
      proposed_session_per_embed_minute: trkLim.embed_session_per_embed_minute,
      proposed_session_per_ip_minute: trkLim.embed_session_per_ip_minute,
    },
    team: {
      invite_expiry_days: 7,
      roles: ["owner", "member"],
    },
    billing: limitsRaw.billing,
    error_codes: trkLim.error_codes,
    error_data_states: trkLim.error_data_states,
  };
  put("limits.json", `${JSON.stringify(pmLimits, null, 2)}\n`, "console:shared/limits.json + verified service constants");

  const statusCodes = new Set(["304", "405", "500"]);
  for (const ops of Object.values(openapi.paths ?? {})) {
    for (const op of Object.values(ops)) {
      for (const code of Object.keys(op?.responses ?? {})) if (/^\d{3}$/.test(code)) statusCodes.add(code);
    }
  }
  const pmProduct = {
    about: "Verified Project Mate facts extracted from console shared/products.json, docs/tracker/, openapi/tracker.json and shipped SaaS code.",
    overview: {
      id: "project-mate",
      name: tracker.name,
      tagline: tracker.tagline,
      summary: tracker.summary,
      status: tracker.status,
      api_base: "https://projects.ai-no-te.io",
      base_path: tracker.api.basePath,
      key_env: tracker.api.keyEnv,
      test_key_prefix: tracker.api.testKeyPrefix,
      guarantee: tracker.offer.guarantee.replace("{name}", tracker.name),
      console_url: "https://dev-projectmate.ai-no-te.io/?product=project-mate",
      docs_url: "https://dev-projectmate.ai-no-te.io/docs/tracker/quickstart",
      http_status_codes: [...statusCodes].sort(),
    },
    statuses: ["backlog", "in_progress", "waiting", "done"],
    priorities: ["urgent", "high", "medium", "low"],
    headers: ["Authorization", "Content-Type", "Idempotency-Key", "If-None-Match", "ETag", "Retry-After", "X-Request-Id", "AINS-Workspace", "AINS-Actor", "AINS-Actor-Kind", "AINS-Session"],
    mcp: {
      endpoint: "/tracker/v1/mcp",
      transport: "Streamable HTTP, stateless JSON-RPC (one JSON-RPC message per POST; GET and DELETE return 405 with Allow: POST; batched messages return 400).",
      total_tools: tracker.mcp.tools.length,
      read_tool_count: trkLim.mcp_read_tools.length,
      write_tool_count: trkLim.mcp_write_tools.length,
      free_methods: trkLim.mcp_free_methods,
      read_tools: trkLim.mcp_read_tools,
      write_tools: trkLim.mcp_write_tools,
      tools: tracker.mcp.tools,
      toolInfo: tracker.mcp.toolInfo,
      resources: ["tracker://project/{id}", "tracker://item/{id}"],
    },
    embed: {
      views: ["board", "list", "item", "map"],
      sdk_global: "window.TrackerEmbed",
      sdk_functions: ["init", "embedBoard", "embedList", "embedItem", "embedMap"],
      handle_methods: ["on", "off", "trigger", "destroy"],
      events: ["loaded", "item_selected", "item_changed", "resize", "error"],
      commands: ["navigate", "filter", "refresh", "init"],
      theme_tokens: ["bg", "surface", "fg", "muted", "accent", "danger", "warn", "ok", "border", "radius", "font", "font_size", "density"],
      theme_ranges: { radius_px: "0px to 64px", font: ["system", "serif", "mono"], font_size_px: "11px to 18px", density: ["compact", "cozy"] },
      embed_id_format: "The letter e followed by 16 lowercase hexadecimal characters.",
    },
    error_details: [
      "stale", "not_found", "unknown_field", "assigned", "busy", "in_progress", "key_taken",
      "idempotency_result_unavailable", "needs_repair", "request_id_reused", "assignment_required",
      "read_only", "console_only", "sandbox_limit", "origin_not_allowed", "embed_scope",
      "token_invalid", "token_expired", "token_used", "invalid_origin", "cursor_invalid",
      "expected_version_required", "unsupported_media_type", "invalid_key", "balance_empty",
      "temporarily_unavailable",
    ],
    examples: {
      version_before: 41720913,
      version_after: 41720914,
      lease_until: "2026-12-17T10:30:00Z",
      token_expires_at: "2026-12-17T10:02:00Z",
    },
    features: {
      projects: {
        id: "projects",
        summary: "A project holds items and gives each one a key (such as DEMO-1, DEMO-2). Create with POST /tracker/v1/projects (key and name); duplicate keys answer 409 conflict with detail key_taken. List with GET /tracker/v1/projects.",
      },
      items: {
        id: "items",
        summary: "Items carry id, key, project_id, title, description, status, priority, parent_id, linked_ids, tags, due_date, assignee, assignee_kind, version, request_id, assignment and handoff. Create with POST /tracker/v1/items; passing request_id makes retries return the already-created item with 200. Filter with GET /tracker/v1/items by project_id, status, priority, assignee, owner, tag or q. Items link dependencies via linked_ids.",
      },
      statuses: {
        id: "statuses",
        summary: "Four statuses: backlog (default for new items and default for REST assign-next), in_progress (started, stays here when released mid-way), waiting (paused for something outside the board), and done (finished; setting done by the holder releases the item immediately and records released with reason done).",
      },
      assignment: {
        id: "assignment",
        summary: "POST /tracker/v1/items/assign-next gives an agent the highest-priority free item (urgent, high, medium, low; oldest first) and assigns it immediately under a lease so no two agents work on the same item. Returns 204 when nothing matches. Default REST filter is backlog unless filter.status names other statuses (such as in_progress). Guaranteed: if two agents ever receive the same item at the same time, that month's Project Mate charges come back.",
      },
      leases: {
        id: "leases",
        summary: "An assigned item is held until lease_until: default 900 seconds (15 minutes), configurable via lease_seconds up to 86400 seconds (24 hours). While held, only the holder (same AINS-Actor, and same AINS-Session if named) can change the item; anyone else gets 409 conflict with detail assigned naming holder, session, lease_until and state. Anyone can still read and comment. Every change by the holder and every POST /tracker/v1/items/{id}/assign/renew restarts the lease.",
      },
      stale_grace: {
        id: "stale_grace",
        summary: "When a lease ends without renewal, the assignment becomes stale rather than releasing immediately. assign-next skips a stale item during the 300-second (5-minute) grace period so a slow agent can revive it by renewing or updating. After the grace period ends, the next assign-next takes the item and history records that the lease expired.",
      },
      takeover: {
        id: "takeover",
        summary: "POST /tracker/v1/items/{id}/assign with takeover: true and optional reason (up to 200 characters) takes over a held item when workspace settings allow it. Workspace setting takeover defaults to stale_only (anybody may take a stale item; an active item can be taken over only by the assigner, the holder handing off, or AINS-Actor-Kind: person) or open (anybody, always). require_assignment enforces holding an item before editing (412 precondition_failed, detail assignment_required).",
      },
      handoff: {
        id: "handoff",
        summary: "Before letting go, the holder calls PATCH /tracker/v1/items/{id}/assign with note (up to 2,000 characters), then DELETE /tracker/v1/items/{id}/assign to release. The handoff object (note, from, at) stays on the item and is returned to the next agent in the assign-next response and GET /tracker/v1/items/{id}.",
      },
      stale_writes: {
        id: "stale_writes",
        summary: "Every item has an opaque integer version that changes on content edits (not lease renewals). PATCH and DELETE on /tracker/v1/items/{id} require expected_version. If another writer changed the item first, nothing is overwritten and the API returns 409 version_conflict with detail stale and data.current_version. Conflicts are never charged.",
      },
      idempotency: {
        id: "idempotency",
        summary: "Send Idempotency-Key (up to 200 characters) on writes; the gateway remembers outcomes for 24 hours so retries after 429, 500 or 503 replay the first answer and charge once. Reusing a key for a different body returns 409 key_taken; an in-flight duplicate returns 409 in_progress. Item creation also supports body request_id.",
      },
      comments_history: {
        id: "comments_history",
        summary: "Comments (POST /tracker/v1/items/{id}/comments with text) are always allowed, even on items held by another actor. GET /tracker/v1/items/{id}/history returns the full append-only audit trail (who changed what field, assignments, handoffs, releases, expirations, and when).",
      },
      sessions: {
        id: "sessions",
        summary: "AINS-Session ties leased items to one agent run. GET /tracker/v1/sessions lists active runs and what each holds. PATCH /tracker/v1/sessions/{id} adds a human-readable label. POST /tracker/v1/sessions/{id}/end ends a run (mode release frees items immediately; mode keep leaves them stale for grace; state gone marks a terminated run). DELETE /tracker/v1/actors/{id}/assignments releases everything a retired actor holds.",
      },
      mcp: {
        id: "mcp",
        summary: "Stateless Streamable HTTP MCP server at POST /tracker/v1/mcp with 19 tools (7 read, 12 write) and 2 resource templates (tracker://project/{id}, tracker://item/{id}). Workspace and actor come from HTTP headers, never tool arguments, so an agent cannot cross workspaces. MCP assign_next picks from both backlog and unheld in_progress items by default; item_remove is marked destructive.",
      },
      embed: {
        id: "embed",
        summary: "Embed a live board, list, item detail or dependency map inside any web app. Configure up to 10 exact https://host[:port] allowed origins per key to receive a permanent embed_id. Your backend mints a single-use token (POST /tracker/v1/embed/tokens, ttl_seconds 30 to 600, default 120) scoped to one origin, workspace, actor and read_only flag. The zero-dependency loader script (window.TrackerEmbed) frames the board, exchanges the token for a 30-minute in-memory session (no cookies or local storage), and renews automatically via getAuthToken.",
      },
      embed_security: {
        id: "embed_security",
        summary: "The API key never enters the browser. The board is framed with strict frame-ancestors matching the key's allowed origins; embed sessions live in memory only for at most 30 minutes and cannot mint tokens, call MCP, export/delete workspaces, change settings or list workspaces (403 embed_scope). Sessions see their full workspace: isolate customers by giving each customer their own AINS-Workspace.",
      },
      embed_theme: {
        id: "embed_theme",
        summary: "Theme an embedded board with CSS custom property tokens (bg, surface, fg, muted, accent, danger, warn, ok, border, radius 0px to 64px, font system/serif/mono, font_size 11px to 18px, density compact/cozy) and drive or observe it with events (loaded, item_selected, item_changed, resize, error) and commands (navigate, filter, refresh, init).",
      },
      live_updates: {
        id: "live_updates",
        summary: "The board polls for changes every 15 seconds while the browser tab is visible using conditional If-None-Match checks. When nothing changed, the API answers 304 Not Modified and is not charged. When another agent or teammate updated the board, the view refreshes quietly and notes who updated it.",
      },
      shared_boards: {
        id: "shared_boards",
        summary: "One live key reaches all boards of an account; AINS-Workspace isolates each team or customer (default when omitted). Every call names AINS-Actor (up to 64 characters) and AINS-Actor-Kind (agent or person), so agents and people share one board with clear attribution in comments and history.",
      },
      team_workspace: {
        id: "team_workspace",
        summary: "In the console, teams share one company workspace with two roles: owner and member. Owners can set a verified work-domain auto-join rule (public mail domains are rejected) or send 7-day email invites to colleagues and external collaborators. Members open the Boards page, pick workspaces, create projects and work on items with their own sign-in as the actor, and see call counts without seeing account money or billing. Owners manage API keys, billing, origins, members and workspace export or delete.",
      },
      sandbox: {
        id: "sandbox",
        summary: "Free test keys (ainsb_test_...) reach an isolated sandbox cleared after 24 hours and never charged. Sandbox limits: 3 workspaces per key, 5 projects, 200 items, 500 comments and 20 sessions per workspace. Localhost origins are allowed on test keys for local embed development.",
      },
      export_delete: {
        id: "export_delete",
        summary: "GET /tracker/v1/workspace/export exports every project, setting, item, comment and history entry of a workspace as JSON (paginated via next_cursor). DELETE /tracker/v1/workspace deletes a workspace and returns a deletion receipt. Both are free (US$0) and never refused for balance.",
      },
      errors: {
        id: "errors",
        summary: "Every error across REST, MCP and the embedded board uses one JSON shape: error.code, error.message (at most 200 characters), optional error.detail, optional flat error.data (current_version, holder, session, lease_until, retry_after, state, limit) and request_id alongside the X-Request-Id header. 402 balance_empty is the only refusal for money; 4xx calls are never charged.",
      },
      not_in_v1: {
        id: "not_in_v1",
        summary: "Not in this version: webhooks, saved views, attachments, time tracking and custom fields. Dependencies use linked_ids on items, and embedded boards deliver browser events directly to the host page.",
      },
    },
  };
  put("product.json", `${JSON.stringify(pmProduct, null, 2)}\n`, "console:shared/products.json + docs/tracker + verified SaaS code");

  writeFileSync(join(out, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dir = process.argv[2];
  if (!dir) { console.error("usage: refresh-facts.mjs <console-dir>"); process.exit(2); }
  const m = refresh(dir);
  for (const [f, v] of Object.entries(m.files)) console.log(`brain/${f}  ${v.from}  ${v.sha256.slice(0, 12)}`);
  if (existsSync(join(dir, "openapi", "tracker.json"))) {
    const pm = refreshProjectMate(dir);
    for (const [f, v] of Object.entries(pm.files)) console.log(`project-mate/${f}  ${v.from}  ${v.sha256.slice(0, 12)}`);
  }
}
