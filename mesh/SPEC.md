# Safa Mesh — Multiplayer Shared Context & Agent Linking Spec

Version: `0.1`
Runtime: Zero-dependency Node.js 22+ (`node:http`, `node:crypto`, `node:sqlite`, `node:fs`, `node:child_process`).
Transport: Private Tailscale mesh (`http://<tailscale-ip>:7474` + `ws://<tailscale-ip>:7474/ws`) authenticated with a shared bearer token.

---

## 1. Core Principles

1. **Private by default (Opt-in per Herdr terminal):**
   - Every local agent starts unlinked and invisible to partners.
   - Linking a Herdr terminal to a channel sets its Herdr core label:
     `hc label <terminal_addr> safa.mesh=<channel_id>`
     (Unlinking clears it: `hc label <terminal_addr> safa.mesh=`).
   - Multi-channel support: comma-separated channel IDs are allowed in `safa.mesh` (e.g. `auth-refactor,sprint-14`), with the first listed channel as the default when a tool omits `channel`. Single channel ID (e.g. `auth-refactor`) is the normal case.
   - An unlinked terminal calling `safa-mesh` MCP tools is denied access to channels, context, and messages.
   - Sub-agents inherit: a terminal with no valid channel of its own uses the channels of its nearest linked ancestor (the `parent` chain of `hc get`, see §7). Its own label always wins, and unlinking the ancestor revokes its sub-agents on their next tool call. Inheritance only grants MCP access under the sub-agent's own member id; presence is still published per labelled terminal.

2. **No surprise auto-injection:**
   - Agents pull shared context and inbox messages via MCP tools.
   - Incoming messages push in real time over WebSocket to `SafaPanel`, where the human sees a card/toast and explicitly clicks **Deliver** (runs `hc send <terminal> ...`), **Reply** (answers directly as human), or **Dismiss**.
   - The one exception is a channel the human switched to **AUTO** in the Inbox: there `SafaPanel` runs the same `hc send` itself for messages addressed to a linked local agent or to `all` that arrive after the switch (never `user:<handle>`, never into a `blocked` agent, at most 6 a minute per agent). The setting is local to that panel (`localStorage` `mesh.auto`).

3. **Zero-dependency portability:**
   - Hub and MCP use Node 22 built-ins only (`node:sqlite` `DatabaseSync` with `--disable-warning=ExperimentalWarning`, custom RFC 6455 WebSocket server in `mesh/hub/ws.mjs`). No `npm install` required on either laptop.

---

## 2. Directory Layout

```
SafaPanel/
├── mesh/
│   ├── SPEC.md                 # This contract
│   ├── bin/
│   │   ├── safa-hub            # Executable shim: exec node --disable-warning=ExperimentalWarning .../hub/server.mjs "$@"
│   │   └── safa-mcp            # Executable shim: exec node --disable-warning=ExperimentalWarning .../mcp/server.mjs "$@"
│   ├── hub/
│   │   ├── db.mjs              # SQLite schema + pure query helpers
│   │   ├── ws.mjs              # RFC 6455 WebSocket server over node:http upgrade
│   │   ├── server.mjs          # HTTP REST + WS server + CLI flags (--host, --port, --db, --token, --init)
│   │   └── hub.test.mjs        # Unit + integration tests (node --test)
│   ├── mcp/
│   │   ├── identity.mjs        # Resolves Herdr terminal -> { terminal, name, role, branch, channels[] }
│   │   ├── server.mjs          # Stdio JSON-RPC 2.0 MCP server (2024-11-05 / 2025-03-26 compatible)
│   │   └── mcp.test.mjs        # Stdio MCP + opt-in isolation tests (node --test)
│   ├── skill/
│   │   └── SKILL.md            # Shared agent skill for Claude / Antigravity / Codex / Grok
│   └── e2e.test.mjs            # End-to-end two-user simulation (User A + User B + blocked User C)
└── mods/safa-panel/
    ├── main.js                 # Adds PAIR tab + badge + WS lifecycle
    ├── agents.js               # Adds link pill (`+ LINK` / `#channel`) per agent row
    └── pair.js                 # PAIR tab UI: Hub setup/Keychain, Channels, Roster, Shared Context, Inbox
```

---

## 3. Configuration & Secrets

- **Config file (shared by `safa-mcp` and optional CLI):** `~/.config/safa-mesh/config.json` (override with `SAFA_MESH_CONFIG`):
  ```json
  {
    "url": "http://100.x.y.z:7474",
    "user": "safa",
    "token": "<optional-if-not-in-keychain>"
  }
  ```
- **macOS Keychain (used by `SafaPanel` and checked first by `safa-mcp`):**
  - Service: `safa-mesh-token`
  - Account: `safa-panel`
  - Command: `security find-generic-password -a safa-panel -s safa-mesh-token -w`
- **Env overrides (for testing & headless):**
  - `SAFA_MESH_URL`, `SAFA_MESH_TOKEN`, `SAFA_MESH_USER`
  - `SAFA_MESH_TERMINAL` (overrides `HC_TERMINAL_ID` in tests)
  - `SAFA_MESH_CHANNELS` (overrides `hc` label lookup ONLY when explicitly set for tests)
- **SafaPanel `localStorage` keys:**
  - `mesh.url` (hub HTTP URL, e.g. `http://127.0.0.1:7474` or `http://100.x.y.z:7474`)
  - `mesh.user` (display handle, defaults to macOS username)
  - `mesh.channel` (currently selected channel ID in PAIR tab)

---

## 4. Data Model (SQLite in `mesh/hub/db.mjs`)

Channel IDs are lowercase slugs: `/^[a-z0-9][a-z0-9_-]{0,47}$/`.
Agent member key inside a channel: `${owner}/${terminal}` (e.g. `safa/t7`).
Owner handles are 1-64 chars with no whitespace, `/`, `,` or control characters (`POST /api/presence` rejects others with `400`); terminals are 1-128 chars with no whitespace or `,` (`machine/t7` is allowed; invalid ones are skipped).
SQLite file DBs run with `busy_timeout=5000` (set before `journal_mode=WAL`), `synchronous=NORMAL`, and `foreign_keys=ON`.

### Tables
1. `channels`:
   - `id TEXT PRIMARY KEY` (slug, e.g. `auth-refactor`)
   - `title TEXT NOT NULL`
   - `description TEXT NOT NULL DEFAULT ''`
   - `archived INTEGER NOT NULL DEFAULT 0`
   - `created_by TEXT NOT NULL`
   - `created_at INTEGER NOT NULL` (epoch ms)
2. `members`:
   - `channel_id TEXT NOT NULL`
   - `member_id TEXT NOT NULL` (`${owner}/${terminal}`)
   - `owner TEXT NOT NULL`
   - `terminal TEXT NOT NULL`
   - `name TEXT NOT NULL`
   - `role TEXT NOT NULL DEFAULT 'dev'`
   - `status TEXT NOT NULL DEFAULT 'idle'`
   - `branch TEXT NOT NULL DEFAULT ''`
   - `doing TEXT NOT NULL DEFAULT ''`
   - `last_seen INTEGER NOT NULL`
   - `PRIMARY KEY (channel_id, member_id)`
3. `context_entries`:
   - `channel_id TEXT NOT NULL`
   - `key TEXT NOT NULL` (slug/identifier, e.g. `api-contract`)
   - `title TEXT NOT NULL`
   - `content TEXT NOT NULL`
   - `tags TEXT NOT NULL DEFAULT '[]'` (JSON string array)
   - `pinned INTEGER NOT NULL DEFAULT 0`
   - `version INTEGER NOT NULL DEFAULT 1`
   - `updated_by TEXT NOT NULL` (e.g. `safa/api-dev` or `safa (human)`)
   - `updated_at INTEGER NOT NULL`
   - `PRIMARY KEY (channel_id, key)`
4. `context_revisions`:
   - `id INTEGER PRIMARY KEY AUTOINCREMENT`
   - `channel_id TEXT NOT NULL`
   - `key TEXT NOT NULL`
   - `version INTEGER NOT NULL`
   - `content TEXT NOT NULL`
   - `summary TEXT NOT NULL DEFAULT ''`
   - `updated_by TEXT NOT NULL`
   - `updated_at INTEGER NOT NULL`
5. `messages`:
   - `id TEXT PRIMARY KEY` (UUID or `msg_<random>`)
   - `channel_id TEXT NOT NULL`
   - `from_user TEXT NOT NULL`
   - `from_agent TEXT NOT NULL` (`member_id` or `human`)
   - `from_name TEXT NOT NULL`
   - `to_target TEXT NOT NULL` (`all`, `user:<handle>`, or `<owner>/<terminal>`)
   - `body TEXT NOT NULL`
   - `reply_to TEXT` (nullable message id)
   - `state TEXT NOT NULL DEFAULT 'unread'` (`unread` | `delivered` | `read` | `dismissed`)
   - `created_at INTEGER NOT NULL`
   - `updated_at INTEGER NOT NULL`
6. `claims`:
   - `channel_id TEXT NOT NULL`
   - `scope TEXT NOT NULL` (e.g. `src/auth/*` or `api/session`)
   - `owner TEXT NOT NULL`
   - `agent TEXT NOT NULL` (`member_id`)
   - `note TEXT NOT NULL DEFAULT ''`
   - `updated_at INTEGER NOT NULL`
   - `PRIMARY KEY (channel_id, scope)`

---

## 5. HTTP REST API (`mesh/hub/server.mjs`)

All endpoints except `GET /health` require header:
`Authorization: Bearer <token>` (compared in constant time via `crypto.timingSafeEqual`).
All request/response bodies are JSON (`Content-Type: application/json`), max body size 1 MiB.
Error shape: `{ "error": { "code": "...", "message": "..." } }`.

- `GET /health` → `{ "ok": true, "version": "0.1" }`
- `GET /api/channels?include_archived=0` → `{ "channels": [ { ...channel, "member_count": N, "context_count": N, "unread_count": N } ] }`
- `POST /api/channels` `{ "id"?, "title", "description"?, "created_by" }` → `201 { "channel": ... }`
- `PATCH /api/channels/:id` `{ "title"?, "description"?, "archived"? }` → `{ "channel": ... }`
- `DELETE /api/channels/:id` → `{ "ok": true }`
- `GET /api/channels/:id/snapshot` → `{ "channel", "members", "context", "messages", "claims", "screens" }` (`screens`: member ids that currently have a fresh screen preview, see below)
- `GET /api/channels/:id/export` → `{ "markdown": "..." }` (formatted Markdown summary of pinned & all context notes)

### Roster sync (called by `SafaPanel` every tick / on change, and on link/unlink)
- `POST /api/presence` `{ "owner": "safa", "agents": [ { "channel_id", "terminal", "name", "role", "status", "branch", "doing" } ] }`
  - Replaces active member entries for `owner` across all channels (so unlinking a terminal removes it cleanly!).
  - Broadcasts `presence` event to WebSocket clients.

### Shared Context
- `GET /api/channels/:id/context` → `{ "entries": [...] }`
- `GET /api/channels/:id/context/:key` → `{ "entry": ..., "revisions": [...] }`
- `PUT /api/channels/:id/context/:key` `{ "title"?, "content", "tags"?, "pinned"?, "summary"?, "updated_by" }`
  - Upserts entry, increments `version`, appends to `context_revisions`, broadcasts `context.updated`.
- `DELETE /api/channels/:id/context/:key` → `{ "ok": true }`, broadcasts `context.deleted`.

### Messages
- `GET /api/channels/:id/messages?to=&state=&limit=50` → `{ "messages": [...] }` (newest first; `to` and `state` accept comma-separated lists, at most 32 `to` targets; `limit` max 500)
- `POST /api/channels/:id/messages` `{ "from_user", "from_agent", "from_name", "to_target", "body", "reply_to"? }` → `201 { "message": ... }`, broadcasts `message.created`.
- `PATCH /api/channels/:id/messages/:msgId` `{ "state": "delivered" | "read" | "dismissed" }` → `{ "message": ... }`, broadcasts `message.updated`.

### Claims
- `GET /api/channels/:id/claims` → `{ "claims": [...] }`
- `PUT /api/channels/:id/claims` `{ "scope", "owner", "agent", "note"? }` → `{ "claim": ... }`, broadcasts `claim.updated`.
- `DELETE /api/channels/:id/claims?scope=...` → `{ "ok": true }`, broadcasts `claim.deleted`.

### Agent screen previews (ephemeral)
The latest screen text of an agent, for partners to glance at. Kept in hub memory only: never written to SQLite, never broadcast over WebSocket, gone when the hub restarts.
`:member` is the member id `owner/terminal`, URL-encoded as one path segment (`safa%2Ft7`); it must have a valid owner and terminal (§4), otherwise `400 validation_error`. An unknown channel answers `404 not_found`.
- `PUT /api/channels/:id/screens/:member` `{ "text": string }` → `{ "ok": true }`
  - Replaces the stored screen for that member. `text` must be a non-empty string (`400 validation_error` otherwise); only its LAST 16384 characters are kept.
- `GET /api/channels/:id/screens/:member` → `{ "screen": { "member_id", "text", "updated_at" } }`, or `404 not_found` when there is none or it is older than 60 seconds.
- `DELETE /api/channels/:id/screens/:member` → `{ "ok": true }` (also when there was none).
- Screens older than 60 seconds (`createHub({ screenMaxAgeMs })`; the clock is injectable as `createHub({ now })` for tests) are pruned lazily, whenever the channel's screens are next read or written. Deleting a channel drops its screens.

### Shared usage summaries (ephemeral)
One small summary per owner of how much each agent CLI on their machine has used, for the others on the hub to see (SafaPanel's USAGE tab, opt-in **SHARE**). Not tied to a channel. Kept in hub memory only, like screens: never written to SQLite, never broadcast over WebSocket, gone when the hub restarts. A hub without these routes answers `404 not_found`; clients treat that as "nobody shares".
`:owner` must be a valid owner (§4), otherwise `400 validation_error`.
- `PUT /api/usage/:owner` `{ "providers": [ { "id"?, "name", "plan"?, "tokens_today", "tokens_period"?, "limits"?: [ { "group"?, "window", "used_percent", "resets_at"?, "read_at"? } ] } ] }` → `{ "ok": true }`
  - Replaces that owner's summary. The body may be at most 8192 bytes (`413 payload_too_large`), with at most 8 providers and 8 limits each.
  - `name` (1-48 chars) and `window` (1-48) are required strings; `id` (≤32), `plan` (≤48) and `group` (≤64) are optional. `tokens_today` / `tokens_period` are numbers ≥ 0 (stored rounded). `used_percent` is a number from 0 to 100. `resets_at` (when the window resets) and `read_at` (when the CLI reported it) are epoch milliseconds or `null`. Anything else is `400 validation_error`.
  - Only these fields are stored; unknown ones are dropped, and missing optional ones read back as `null`.
  - At most 200 owners at once; a new one beyond that gets `429 too_many`.
- `GET /api/usage` → `{ "usage": [ { "owner", "providers", "updated_at" } ], "now" }`, sorted by owner. `now` is the hub's clock, so a client can show a summary's age without trusting its own.
- `DELETE /api/usage/:owner` → `{ "ok": true }` (also when there was none).
- A summary expires 15 minutes after it was last sent (`createHub({ usageMaxAgeMs })`), pruned lazily on the next read or write.

---

## 6. WebSocket Protocol (`ws://<host>:<port>/ws?token=<token>` or `Authorization` header)

- Note: `gpui-shell`'s `WebSocket.connect(url)` refuses credential headers (`Authorization`), so **query string `?token=<token>` MUST be supported** on `/ws` (while HTTP REST uses `Authorization: Bearer <token>`).
- Server sends JSON text frames:
  - `{ "type": "hello", "version": "0.1", "ts": 123456 }`
  - `{ "type": "channel.updated", "channel_id": "..." }`
  - `{ "type": "presence", "owner": "...", "channel_ids": [...] }`
  - `{ "type": "context.updated", "channel_id": "...", "entry": {...} }`
  - `{ "type": "context.deleted", "channel_id": "...", "key": "..." }`
  - `{ "type": "message.created", "channel_id": "...", "message": {...} }`
  - `{ "type": "message.updated", "channel_id": "...", "message": {...} }`
  - `{ "type": "claim.updated", "channel_id": "...", "claim": {...} }`
  - `{ "type": "claim.deleted", "channel_id": "...", "scope": "..." }`
- Client may send `{ "type": "ping" }` → server replies `{ "type": "pong", "ts": ... }`.
- Protocol hardening: unmasked/RSV/oversized frames → close `1002`/`1009`; invalid UTF-8 text → `1007`; close frames with reserved codes (`1004-1006`, `1015`, `<1000`, `1016-2999`) or a non-UTF-8 reason → `1002`. A TCP half-close without a close frame, a missed heartbeat, or more than 8 MiB of unsent frames (a client that stopped reading) terminates the connection.

---

## 7. MCP Tools (`mesh/mcp/server.mjs`)

Stdio JSON-RPC 2.0 (newline-delimited JSON, MCP protocol `2024-11-05`; also negotiates `2025-03-26` and `2025-06-18`).
NEVER write logs to `stdout` (stderr only). Tool error text is scrubbed of the bearer token (and `Bearer …` values), and `hubUrl` is shown without credentials or query string.
The terminal found by the parent-PID walk is cached for the life of the MCP process (Codex starts MCP servers without `HC_TERMINAL_ID`); labels are re-read on every call, so unlinking revokes access immediately.

Identity resolution (`mesh/mcp/identity.mjs`):
1. Determine `terminal`: `process.env.SAFA_MESH_TERMINAL || process.env.HC_TERMINAL_ID`.
2. If not set, walk parent PIDs (`ps -o ppid=`) matching live terminals from `hc ls --json`.
3. Look up terminal details (`hc get <terminal> --json` or `hc ls --json`) to read:
   - `labels["safa.mesh"]` → split by `,`, trim, filter valid channel slugs → `channels[]`
   - `labels["safa.role"]` → `role` (default `"dev"`)
   - `name` / `title` / `terminal` → `agentName`
   - `cwd` → `branch` (via `git rev-parse --abbrev-ref HEAD` if in git repo)
4. Sub-agent inheritance: if that label gives no valid channel and `SAFA_MESH_CHANNELS` is not set, follow the `parent` field of the terminal's details upwards (`hc get <parent> --json`, at most 16 hops, stopping on a cycle or a parent that cannot be read) and use the channels of the nearest ancestor that has valid ones. `identity.inheritedFrom` is that ancestor's address, or `null` when the channels are the terminal's own (or there are none). Only channels are inherited; terminal, member id, name and role stay the sub-agent's own. Nothing is cached, so the ancestor's label is re-read on every call.
5. If `channels.length === 0`, ALL tools except `mesh_status` return `{ isError: true, content: [{ type: "text", text: "This agent terminal is not linked to any Safa Mesh channel. Link it from SafaPanel (AGENTS -> +PAIR) first." }] }`.
6. If a tool accepts optional `channel`, verify it is in `identity.channels`; otherwise refuse with an access error.

### Tools
1. `mesh_status` — returns `{ linked: boolean, user, terminal, agentName, role, branch, channels, defaultChannel, inherited_from, memberId, hubUrl, configured }` (`inherited_from`: address of the ancestor terminal the channels come from, or `null`).
2. `mesh_roster` (`{ channel? }`) — lists linked agents in the channel + active claims.
3. `mesh_context_list` (`{ channel?, tag? }`) — lists shared context keys, titles, tags, pinned, version, updated_by, updated_at.
4. `mesh_context_read` (`{ key, channel?, include_revisions? }`) (keys must match `/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/`, checked before any request so `.`/`..` can never become URL dot-segments) — reads full content (and optional revision history) of a context note.
5. `mesh_context_write` (`{ key, title?, content, tags?, pinned?, summary?, channel? }`) — creates/updates a shared context note.
6. `mesh_send` (`{ to, message, reply_to?, channel? }`) — sends a message to `"all"`, `"user:<handle>"`, or `"<owner>/<terminal>"`.
7. `mesh_inbox` (`{ channel?, include_read?, mark_read?, include_self? }`) — lists messages addressed to this agent, `user:<me>`, or `all` (excluding self-sent unless requested; messages from the same user's other agents ARE included). Filtering happens on the hub (`?to=<me>,user:<me>,all&state=unread,delivered[,read]&limit=100`) so a direct message is never pushed out by unrelated channel traffic. If `mark_read: true`, transitions returned `unread`/`delivered` messages addressed to this agent to `read`.
8. `mesh_claim` (`{ scope, note?, release?, channel? }`) — sets or releases a soft claim on a file/subsystem scope.

---

## 8. SafaPanel UI Integration

- **Style:** Strict adherence to `Safa Glass` (`ui.js`: `G`, `MONO`, `card`, `heading`, `mono`, `pill`, `empty`).
- **Tab bar in `main.js`:** Add `["pair", "PAIR"]` tab (total 6 tabs: AGENTS, PAIR, LINEAR, USAGE, SKILLS, MCP — keep labels tight so all 6 fit cleanly at 380px width, e.g. `text_size(9.5)` or `px(4)`).
- **`agents.js`:**
  - Read `t.labels?.["safa.mesh"]` on each live agent.
  - Show a compact link pill on each row (`#channel` in phosphor/cyan when linked, or `+PAIR` muted when unlinked) that opens an inline channel picker (like `editor()` does for roles) with known channels from `shared("mesh.channels")` / `localStorage`, plus `UNLINK`.
  - Sets/clears via `hc label <addr> safa.mesh=<channel>`.
- **`pair.js`:**
  - Guard all network/exec calls with `if (checking()) return;`.
  - Never retain `cx` across callbacks.
  - Read/write token via macOS Keychain (`security find-generic-password` / `add-generic-password` `-a safa-panel -s safa-mesh-token`).
  - Setup card when not configured: Hub URL input, Handle input, Token input (masked), **CONNECT** button, plus quick-copy snippet to start local hub.
  - Connected view:
    - Top bar: connection dot (green WS live / amber polling / red offline), user handle, channel pills, `+ NEW` channel form, `⚙` settings toggle.
    - **Linked Agents** card: grouped or tagged by owner (your agents clickable via `agent.focus`, partner's agents shown with role/status/branch/claims).
    - **Inbox / Messages** card: unread/recent messages; for messages targeting a local agent show **`DELIVER`** (`hc send <terminal> ...`, checking live status and warning if working or offering anyway), **`REPLY`** (inline input posting as human), **`DISMISS`**; plus a compose row to message the channel directly as human.
    - **Shared Context** card: expandable note rows (pinned first), `+ NOTE` / `EDIT` inline editor (`InputState` + `TextareaState`), `PIN`, `DELETE`, and **`EXPORT MD`** (copies Markdown to clipboard via `cx.write_to_clipboard`).
  - Background presence sync: publishes ONLY terminals that have a non-empty `safa.mesh` label to `POST /api/presence`.
  - Incoming `message.created` via WS where `from_user !== me` triggers `notify({ title, body, level: "info", action: { name: "safa-panel.pair" } })`.
