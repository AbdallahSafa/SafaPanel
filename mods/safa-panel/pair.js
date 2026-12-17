// Safa Mesh PAIR tab: real-time multiplayer channels, linked agent roster,
// human-approved message delivery, and shared context notes.
import { Buffer } from "buffer";
import { div } from "gpui-kit";
import { h_flex, v_flex, InputState, Input, TextareaState, Textarea } from "gpui-base";
import { exec, hc, terminals, panes, spaces, run, home, checking, notify, readTextFile, writeTextFile, shared, setShared } from "herdr";
import { WebSocket } from "websocket";
import { G, MONO, section, mono, pill, empty, basename, hint } from "./ui.js";
import { ROLES, meshOf } from "./agents.js";
import { makeDir, inHome, saveText } from "./host.js";
import { CLI_NAME, agentClis, defaultCli, launchAgent } from "./launch.js";

const KEYCHAIN_SERVICE = "safa-mesh-token";
const KEYCHAIN_ACCOUNT = "safa-panel";
const KEYCHAIN_ARGS = ["-a", KEYCHAIN_ACCOUNT, "-s", KEYCHAIN_SERVICE];
const MESH_LABEL = "safa.mesh";
const ROLE_LABEL = "safa.role";
const SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const STATUS_COLOR = { working: G.cyan, blocked: G.red, error: G.red, done: G.phosphor, idle: G.dim };
const ROLE_BY_ID = new Map(ROLES.map(r => [r.id, r]));
const HUB_SNIPPET = "safa-hub --init && safa-hub";
// Longest message body typed into a terminal by DELIVER; the agent can read the rest with mesh_inbox.
const DELIVER_MAX = 8000;
// AUTO types at most this many messages a minute into one agent, so two agents
// answering each other can't run away; the rest wait their turn.
const AUTO_PER_MINUTE = 6;
// A shared screen: the last lines of an agent's terminal, sent this often while it changes.
const SCREEN_LINES = 200;
// PEEK shows this many of them in the panel; EXPAND shows them all in an overlay.
const PEEK_LINES = 24;
const SCREEN_EVERY = 10000;
// How long a partner's new channel is offered with JOIN.
const INVITE_FOR = 48 * 3600e3;

function stored(key, fallback) {
  try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; }
}

// An agent's terminal, not a plain shell or a server someone started.
const isAgent = (t) => Boolean(t.program?.agent || t.status);

const configPath = () => inHome(home(), ".config", "safa-mesh", "config.json");

// The macOS Keychain CLI. Where it can't be run (Windows, Linux) the result says
// `missing`, and the token is kept in the config file instead.
const keychain = (args) => exec("security", args)
  .catch(e => ({ code: -1, stdout: "", stderr: String(e), missing: true }));

// ~/.config/safa-mesh/config.json, shared with safa-mcp: `{}` when absent or malformed.
async function readMeshConfig() {
  const raw = await readTextFile(configPath()).catch(() => null);
  let cfg = {};
  if (raw) { try { cfg = JSON.parse(raw.replace(/^\uFEFF/, "")) ?? {}; } catch { cfg = {}; } }
  return { raw, cfg: typeof cfg === "object" && !Array.isArray(cfg) ? cfg : {} };
}

async function writeMeshConfig(change) {
  const { raw, cfg } = await readMeshConfig();
  await makeDir(inHome(home(), ".config", "safa-mesh"));
  await saveText(configPath(), `${JSON.stringify(change(cfg), null, 2)}\n`, raw);
}

const clean = (s) => (s ?? "").replace(/^[^\p{L}\p{N}\p{Ps}\p{Pi}]+/u, "").trim();

// "#a-very-long-channel-name" → "#a-very-long-chan…": pills don't wrap at 380px.
const short = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

// Partner text is pasted into a local terminal: drop control characters (ESC could end a
// bracketed paste early and inject keys), keeping newlines and tabs.
function sanitizeForTerminal(s) {
  return String(s ?? "")
    .replace(/\r\n?/g, "\n")
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029]/g, "");
}

// Error text shown in the panel must never carry the bearer token.
function redact(text, ...secrets) {
  let out = String(text ?? "");
  for (const s of secrets) if (typeof s === "string" && s.length >= 4) out = out.split(s).join("•••");
  return out;
}

function slugify(s) {
  return (s ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[^a-z0-9]+|[-_]+$/g, "")
    .slice(0, 48);
}

function parseChannels(raw) {
  return [...new Set(
    (raw ?? "").split(",").map(s => s.trim().toLowerCase()).filter(s => SLUG_RE.test(s)),
  )];
}

function parseTags(raw) {
  if (Array.isArray(raw)) return raw.map(t => String(t).trim()).filter(Boolean);
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed.map(t => String(t).trim()).filter(Boolean);
    } catch { /* treat as csv */ }
    return raw.split(",").map(t => t.trim()).filter(Boolean);
  }
  return [];
}

function timeAgo(ms) {
  if (!ms) return "";
  const d = Math.max(0, Date.now() - ms);
  if (d < 60000) return "now";
  const m = Math.floor(d / 60000);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h`;
  return `${Math.floor(h / 24)}d`;
}

function hcError(r) {
  try { return JSON.parse(r.stderr).error.message; } catch { return r.stderr?.trim() || "failed"; }
}

function decodeFrame(raw) {
  return typeof raw === "string" ? raw : Buffer.from(raw).toString("utf8");
}

function field(state, height = 30) {
  return Input.new(state).h(height).px(10).rounded(10)
    .border_1().border_color(G.lineHi).bg(G.track)
    .font_family(MONO).text_size(11).text_color(G.ink);
}

function fallbackMarkdown(snapshot) {
  if (!snapshot?.channel) return "";
  const entries = [...(snapshot.context ?? [])].sort((a, b) =>
    (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0) || (b.updated_at || 0) - (a.updated_at || 0));
  const lines = [`# ${snapshot.channel.title || snapshot.channel.id}`, ""];
  if (snapshot.channel.description) lines.push(snapshot.channel.description, "");
  for (const e of entries) {
    lines.push(`## ${e.pinned ? "[PINNED] " : ""}${e.title || e.key} (\`${e.key}\` v${e.version ?? 1})`);
    const tags = parseTags(e.tags);
    if (tags.length) lines.push(`_Tags: ${tags.join(", ")}_`);
    lines.push("", e.content ?? "", "");
  }
  return lines.join("\n").trim() + "\n";
}

export class PairTab {
  constructor() {
    this.url = (localStorage.getItem("mesh.url") || "").replace(/\/+$/, "");
    this.user = (localStorage.getItem("mesh.user") || basename(home()) || "user").replace(/[\s/,]+/g, "-") || "user";
    this.token = undefined; // undefined: unread, null: none saved, string: loaded
    this.tokenInFile = false; // no Keychain on this machine: the token lives in config.json
    this.selectedChannel = localStorage.getItem("mesh.channel") || null;

    this.conn = "disconnected"; // live | polling | connecting | offline | disconnected
    this.ws = null;
    this.wsGen = 0;
    this.started = false;
    this.busy = false;
    this.error = null;
    this.configError = null;
    this.flash = null;
    this.flashUntil = 0;

    this.channels = [];
    this.showArchived = false;
    this.snapshot = null;
    this.lastPresenceHash = null;
    this.lastPresenceAt = 0;
    this.lastPollAt = 0;
    this.lastPingAt = 0;

    // UI state
    this.showSettings = false;
    this.showNewChannel = false;
    this.confirmArchiveCh = false;
    this.showAllMessages = false;
    this.replyingTo = null;
    this.composeTarget = "all";
    this.pickingDeliver = null; // msgId when picking which local agent gets a broadcast
    this.confirmDeliver = null; // { msgId, terminal, name, status }
    this.delivering = new Set(); // msgIds with an `hc send` in flight (it can wait up to 60s on a draft)
    this.expandedCtx = new Set();
    this.editingCtx = null; // null | "__new__" | entry.key
    this.editingCtxPinned = false;
    this.confirmDeleteCtx = null;

    // AUTO, per channel: {channel id: the newest message's time when it was switched
    // on, by the hub's clock}. Only messages after that are typed in without a click.
    this.auto = stored("mesh.auto", {});
    this.autoSent = new Set(); // "msg id>terminal" already typed in
    this.autoBusy = new Set(); // msg ids being delivered now
    this.autoTimes = new Map(); // terminal -> when AUTO last typed into it
    this.lastSweepAt = 0;
    // Channels where this laptop shares its agents' screens, and what was sent last.
    this.sharing = new Set(stored("mesh.screens", []));
    this.screenSent = new Map(); // "channel/terminal" -> {text, at}
    this.lastScreensAt = 0;
    // Partners' screens fetched for the shown channel: member id -> {text, at}.
    this.screens = new Map();
    this.peeking = null; // member id whose screen is pinned open

    // Retained input states (created once outside render)
    this.urlInput = InputState.new({ placeholder: "http://100.x.y.z:7474", value: this.url });
    this.userInput = InputState.new({ placeholder: "your handle (e.g. safa)", value: this.user });
    this.tokenInput = InputState.new({ placeholder: "mesh bearer token" });
    this.tokenInput.set_masked(true);
    this.tokenInput.on("submit", (_e, cx) => this.saveConfig(cx));

    this.newChTitle = InputState.new({ placeholder: "Channel title (e.g. Auth Refactor)" });
    this.newChId = InputState.new({ placeholder: "slug (optional, auto from title)" });
    this.newChDesc = InputState.new({ placeholder: "Description (optional)" });
    this.newChTitle.on("submit", (_e, cx) => this.createChannel(cx));
    this.newChDesc.on("submit", (_e, cx) => this.createChannel(cx));

    this.replyInput = InputState.new({ placeholder: "Reply as human…" });
    this.replyInput.on("submit", (_e, cx) => this.sendReply(cx));

    this.composeInput = InputState.new({ placeholder: "Message channel as human…" });
    this.composeInput.on("submit", (_e, cx) => this.sendCompose(cx));

    this.ctxKeyInput = InputState.new({ placeholder: "key-slug (optional, auto from title)" });
    this.ctxTitleInput = InputState.new({ placeholder: "Note title" });
    this.ctxTagsInput = InputState.new({ placeholder: "tags, comma-separated" });
    this.ctxBodyInput = TextareaState.new({ placeholder: "Shared context content (Markdown)…", rows: 5 });
    this.ctxBodyInput.set_auto_grow(4, 12);
    this.ctxBodyInput.set_soft_wrap(true);
  }

  configured() { return Boolean(this.url && this.token); }

  // The snapshot only counts when it belongs to the selected channel: right after a
  // switch it still holds the previous channel's messages.
  currentSnapshot() {
    return this.snapshot && this.snapshot.channel?.id === this.selectedChannel ? this.snapshot : null;
  }

  // Applies `fn(snapshot) → changed fields` only if the snapshot still holds `channelId`:
  // an action's await can outlast a channel switch.
  patchSnapshot(channelId, fn) {
    const snap = this.snapshot;
    if (snap?.channel?.id === channelId) this.snapshot = { ...snap, ...fn(snap) };
  }

  // Whether a message is addressed to this human or their agents (and wasn't written by them).
  // Covers same-laptop traffic: safa/t10 → safa/t11 or → user:safa needs this human's DELIVER,
  // while partner-to-partner traffic and our own broadcasts don't.
  isForMe(m) {
    if (!m) return false;
    const to = m.to_target ?? "";
    const fromMe = m.from_user === this.user;
    if (fromMe && m.from_agent === "human") return false;
    if (to === "all") return !fromMe;
    if (to === `user:${this.user}`) return true;
    if (to.startsWith(`${this.user}/`)) return to !== m.from_agent;
    return false;
  }

  isUnreadForMe(m) { return m?.state === "unread" && this.isForMe(m); }

  unreadIn(ch) {
    const snap = this.currentSnapshot();
    if (snap?.channel?.id === ch.id && Array.isArray(snap.messages)) {
      return snap.messages.filter(m => this.isUnreadForMe(m)).length;
    }
    return Number(ch.my_unread ?? ch.unread_count) || 0;
  }

  unreadCount() {
    if (!this.configured()) return 0;
    return this.channels.reduce((n, ch) => n + (ch.archived ? 0 : this.unreadIn(ch)), 0);
  }

  redact(text, ...more) { return redact(text, this.token, ...more); }

  setFlash(text, cx) {
    this.flash = text;
    this.flashUntil = Date.now() + 3500;
    cx.notify();
  }

  publishKnownChannels() {
    if (checking()) return;
    const summary = this.channels.map(c => ({ id: c.id, title: c.title, archived: Boolean(c.archived) }));
    try { localStorage.setItem("mesh.channels", JSON.stringify(summary)); } catch { /* ignore */ }
    setShared("mesh.channels", summary);
  }

  start(cx) {
    if (checking() || this.started) return;
    this.started = true;
    // The agent CLIs here, for JOIN's new agent.
    cx.spawn(async (cx) => { this.clis = await agentClis(); cx.notify(); });
    cx.spawn(async (cx) => {
      // Read token from macOS Keychain first.
      const r = await keychain(["find-generic-password", ...KEYCHAIN_ARGS, "-w"]);
      const saved = await readMeshConfig();
      this.tokenInFile = Boolean(r.missing);
      if (r.code === 0 && r.stdout.trim()) {
        this.token = r.stdout.trim();
      } else if (r.missing) {
        this.token = (typeof saved.cfg.token === "string" && saved.cfg.token.trim()) || null;
      } else {
        this.token = null;
        if (r.code !== 44 && r.code !== 0) {
          this.configError = `Keychain: ${r.stderr?.trim() || `exit ${r.code}`}`;
        }
      }
      // If no URL saved yet, opportunistically prefill URL & user from ~/.config/safa-mesh/config.json.
      if (!this.url) {
        const cfg = saved.cfg;
        if (cfg.url && typeof cfg.url === "string") {
          this.url = cfg.url.replace(/\/+$/, "");
          this.urlInput.set_value(this.url);
          localStorage.setItem("mesh.url", this.url);
        }
        if (cfg.user && typeof cfg.user === "string" && !localStorage.getItem("mesh.user")) {
          this.user = cfg.user.trim() || this.user;
          this.userInput.set_value(this.user);
          localStorage.setItem("mesh.user", this.user);
        }
      }
      if (this.configured()) {
        await this.refreshAll(cx);
        this.syncPresence(cx, true);
        this.connectWs(cx);
      }
      cx.notify();
    });
  }

  load(cx) {
    if (checking()) return;
    if (!this.started) { this.start(cx); return; }
    if (!this.configured()) { cx.notify(); return; }
    cx.spawn(async (cx) => {
      await this.refreshAll(cx);
      this.syncPresence(cx, false);
      if (this.conn !== "live" && this.conn !== "connecting") this.connectWs(cx);
    });
  }

  tick(cx) {
    if (checking()) return;
    if (this.flash && Date.now() > this.flashUntil) { this.flash = null; cx.notify(); }
    this.backgroundTick(cx, true);
  }

  backgroundTick(cx, active = false) {
    if (checking() || !this.configured()) return;
    this.syncPresence(cx, false);
    const now = Date.now();
    if (this.conn === "live" && this.ws && now - this.lastPingAt > 25000) {
      this.lastPingAt = now;
      this.ws.write(JSON.stringify({ type: "ping" })).catch(() => {});
    }
    if (now - this.lastSweepAt >= 10000) { this.lastSweepAt = now; this.autoSweep(cx); }
    if (now - this.lastScreensAt >= SCREEN_EVERY) { this.lastScreensAt = now; this.shareScreens(cx); }
    if (active) this.fetchScreens(cx);
    // Graceful HTTP polling fallback whenever WS is not live.
    const interval = active ? 5000 : 15000;
    if (this.conn !== "live" && now - this.lastPollAt >= interval) {
      this.lastPollAt = now;
      cx.spawn(async (cx) => { await this.refreshAll(cx); });
    }
  }

  close() {
    this.wsGen++;
    if (this.ws) {
      const sock = this.ws;
      this.ws = null;
      sock.close().catch(() => {});
    }
    this.conn = "disconnected";
  }

  async api(method, path, body, opts = {}) {
    if (checking()) return null;
    const base = (opts.url ?? this.url).replace(/\/+$/, "");
    const token = opts.token ?? this.token;
    if (!base || !token) throw new Error("Hub not configured");
    const headers = { Authorization: `Bearer ${token}` };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const r = await fetch(`${base}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await r.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = null; }
    if (!r.ok) {
      const err = new Error(data?.error?.message || `HTTP ${r.status}`);
      err.status = r.status;
      err.code = data?.error?.code;
      throw err;
    }
    return data;
  }

  wsUrl() {
    const base = this.url.replace(/\/+$/, "").replace(/^http/i, "ws");
    return `${base}/ws?token=${encodeURIComponent(this.token)}`;
  }

  connectWs(cx) {
    if (checking() || !this.configured()) return;
    const gen = ++this.wsGen;
    if (this.ws) {
      const prev = this.ws;
      this.ws = null;
      prev.close().catch(() => {});
    }
    this.conn = "connecting";
    cx.notify();
    cx.spawn(async (cx) => {
      let backoff = 2000;
      while (gen === this.wsGen && this.configured()) {
        let sock = null;
        try {
          sock = await WebSocket.connect(this.wsUrl());
          if (gen !== this.wsGen) { await sock.close().catch(() => {}); return; }
          this.ws = sock;
          this.conn = "live";
          this.error = null;
          this.lastPingAt = Date.now();
          backoff = 2000;
          cx.notify();
          await this.refreshAll(cx);
          for (;;) {
            const frame = await sock.read();
            if (gen !== this.wsGen) break;
            if (frame == null) break; // peer closed
            let evt = null;
            try { evt = JSON.parse(decodeFrame(frame)); } catch { continue; }
            this.handleWsEvent(evt, cx);
          }
        } catch {
          // Closed or refused: fall through to the backoff below.
        } finally {
          if (sock) {
            if (this.ws === sock) this.ws = null;
            await sock.close().catch(() => {});
          }
        }
        if (gen !== this.wsGen) return;
        // Whether it failed or closed cleanly, it is not live while we wait to retry.
        this.conn = this.channels.length || this.snapshot ? "polling" : "offline";
        cx.notify();
        await cx.sleep(backoff);
        backoff = Math.min(backoff * 2, 15000);
      }
    });
  }

  handleWsEvent(evt, cx) {
    if (!evt || typeof evt !== "object") return;
    // Patch the snapshot only when the event is for the channel it holds.
    const snap = this.currentSnapshot();
    const here = Boolean(snap) && evt.channel_id === snap.channel.id;
    switch (evt.type) {
      case "hello":
      case "pong":
        return;
      case "channel.updated":
        cx.spawn(async (cx) => { await this.refreshAll(cx); });
        return;
      case "presence": {
        const activeId = this.selectedChannel;
        cx.spawn(async (cx) => {
          try {
            await this.fetchChannels();
            if (activeId && (!evt.channel_ids || evt.channel_ids.includes(activeId))) {
              await this.fetchSnapshot(activeId);
            }
          } catch { /* the next poll or event retries */ }
          cx.notify();
        });
        return;
      }
      case "context.updated":
        if (here && evt.entry) {
          const rest = (snap.context ?? []).filter(e => e.key !== evt.entry.key);
          this.snapshot = { ...snap, context: [evt.entry, ...rest] };
          cx.notify();
        }
        return;
      case "context.deleted":
        if (here) {
          this.snapshot = { ...snap, context: (snap.context ?? []).filter(e => e.key !== evt.key) };
          cx.notify();
        }
        return;
      case "claim.updated":
        if (here && evt.claim) {
          const rest = (snap.claims ?? []).filter(c => c.scope !== evt.claim.scope);
          this.snapshot = { ...snap, claims: [evt.claim, ...rest] };
          cx.notify();
        }
        return;
      case "claim.deleted":
        if (here) {
          this.snapshot = { ...snap, claims: (snap.claims ?? []).filter(c => c.scope !== evt.scope) };
          cx.notify();
        }
        return;
      case "message.created": {
        const msg = evt.message;
        if (!msg) return;
        if (here && !(snap.messages ?? []).some(m => m.id === msg.id)) {
          this.snapshot = { ...snap, messages: [msg, ...(snap.messages ?? [])] };
        }
        this.autoDeliver(msg, evt.channel_id, cx);
        if (this.isForMe(msg) && !checking()) {
          const ch = this.channels.find(c => c.id === evt.channel_id);
          if (ch && !here) ch.my_unread = (Number(ch.my_unread ?? ch.unread_count) || 0) + 1;
          const body = msg.body?.length > 140 ? `${msg.body.slice(0, 139)}…` : (msg.body ?? "");
          const to = msg.to_target && msg.to_target !== "all" ? ` → ${msg.to_target}` : "";
          notify({
            title: `#${evt.channel_id} · ${msg.from_name || msg.from_user}${to}`,
            body,
            level: "info",
            action: { name: "safa-panel.pair" },
          });
        }
        cx.notify();
        return;
      }
      case "message.updated": {
        const msg = evt.message;
        if (here && msg) {
          this.snapshot = { ...snap, messages: (snap.messages ?? []).map(m => m.id === msg.id ? msg : m) };
        }
        cx.spawn(async (cx) => {
          try { await this.fetchChannels(); } catch { /* keep the last counts */ }
          cx.notify();
        });
        return;
      }
      default:
        return;
    }
  }

  async fetchChannels() {
    if (checking() || !this.configured()) return false;
    const res = await this.api("GET", `/api/channels?include_archived=${this.showArchived ? 1 : 0}`);
    if (!res || !this.configured()) return false;
    const channels = res.channels ?? [];
    // The hub's unread_count is every unread message, our own and partner-to-partner ones
    // included; recount the channels we aren't looking at with the same rule as the inbox.
    await Promise.all(channels.map(async (ch) => {
      if (ch.archived || !(Number(ch.unread_count) > 0) || ch.id === this.selectedChannel) return;
      try {
        const r = await this.api("GET", `/api/channels/${encodeURIComponent(ch.id)}/messages?state=unread&limit=100`);
        if (Array.isArray(r?.messages)) ch.my_unread = r.messages.filter(m => this.isUnreadForMe(m)).length;
      } catch { /* fall back to the hub's count */ }
    }));
    if (!this.configured()) return false;
    this.channels = channels;
    this.publishKnownChannels();
    // Keep selectedChannel valid if available.
    if (this.channels.length) {
      if (!this.selectedChannel || !this.channels.some(c => c.id === this.selectedChannel)) {
        const active = this.channels.find(c => !c.archived) ?? this.channels[0];
        this.selectedChannel = active.id;
        localStorage.setItem("mesh.channel", this.selectedChannel);
      }
    } else {
      this.selectedChannel = null;
      this.snapshot = null;
    }
    return true;
  }

  async fetchSnapshot(channelId = this.selectedChannel) {
    if (checking() || !this.configured() || !channelId) return false;
    const snap = await this.api("GET", `/api/channels/${encodeURIComponent(channelId)}/snapshot`);
    if (snap && channelId === this.selectedChannel && this.configured()) this.snapshot = snap;
    return Boolean(snap);
  }

  async refreshAll(cx) {
    if (checking() || !this.configured()) return;
    this.busy = true;
    cx.notify();
    try {
      await this.fetchChannels();
      if (this.selectedChannel) await this.fetchSnapshot(this.selectedChannel);
      // Clear only what a refresh reported: a failed DELIVER stays until the next action.
      if (this.refreshFailed) { this.error = null; this.refreshFailed = false; }
      if (this.conn === "offline" || this.conn === "disconnected") this.conn = "polling";
    } catch (e) {
      this.refreshFailed = true;
      if (e.status === 401) {
        this.error = "Hub rejected token (401). Open ⚙ to update your token.";
      } else {
        this.error = `Hub unreachable (${this.redact(e.message)}).`;
      }
      if (this.conn !== "live") this.conn = "offline";
    } finally {
      this.busy = false;
      cx.notify();
    }
  }

  // Publish ONLY live local terminals that explicitly carry a non-empty `safa.mesh` label.
  collectLocalLinkedAgents() {
    const paneByTerm = new Map(panes().filter(p => p.terminal).map(p => [p.terminal, p]));
    const live = terminals().filter(t => t.state === "live");
    const byAddress = new Map(live.map(t => [t.address, t]));
    const out = [];
    for (const t of live) {
      // Its own label, else its parent agent's: helpers are paired with the agent that started them.
      const { channels, from } = meshOf(t, byAddress);
      if (!channels.length || (from && !isAgent(t))) continue;
      const title = clean(t.title);
      const roleRaw = t.labels?.[ROLE_LABEL] ?? "";
      const role = ROLE_BY_ID.has(roleRaw) ? roleRaw : "dev";
      const entry = {
        terminal: t.address,
        name: t.name || title || t.template || t.program?.name || t.address,
        role,
        status: t.status ?? "idle",
        branch: paneByTerm.get(t.address)?.branch ?? "",
        doing: t.report?.msg || (t.name ? title : ""),
      };
      for (const channel_id of channels) {
        out.push({ channel_id, ...entry });
      }
    }
    return out;
  }

  syncPresence(cx, force = false) {
    if (checking() || !this.configured()) return;
    const payload = { owner: this.user, agents: this.collectLocalLinkedAgents() };
    const hash = JSON.stringify(payload);
    const now = Date.now();
    if (!force && hash === this.lastPresenceHash && now - this.lastPresenceAt < 30000) return;
    this.lastPresenceHash = hash;
    this.lastPresenceAt = now;
    cx.spawn(async (cx) => {
      try {
        await this.api("POST", "/api/presence", payload);
        if (force && this.selectedChannel) {
          await this.fetchSnapshot(this.selectedChannel);
          cx.notify();
        }
      } catch {
        // Retry next tick
        this.lastPresenceHash = null;
      }
    });
  }

  // --- Config & Keychain actions ---

  saveConfig(cx) {
    if (checking()) return;
    const url = this.urlInput.value().trim().replace(/\/+$/, "");
    const user = this.userInput.value().trim() || basename(home()) || "user";
    const typedToken = this.tokenInput.value().trim();
    const token = typedToken || (typeof this.token === "string" ? this.token : "");

    if (!/^https?:\/\/[^/\s]+/i.test(url)) {
      this.configError = "Enter a valid Hub URL (e.g. http://127.0.0.1:7474 or http://100.x.y.z:7474).";
      cx.notify();
      return;
    }
    if (/[\s/,]/.test(user)) {
      this.configError = "Handle cannot contain spaces, '/' or ','.";
      cx.notify();
      return;
    }
    if (!token) {
      this.configError = "Enter the hub bearer token.";
      cx.notify();
      return;
    }

    this.busy = true;
    this.configError = null;
    cx.notify();

    cx.spawn(async (cx) => {
      try {
        const health = await fetch(`${url}/health`);
        if (!health.ok) throw new Error(`Health check failed (HTTP ${health.status})`);
        await this.api("GET", "/api/channels?include_archived=0", undefined, { url, token });
        if (typedToken) {
          const r = await keychain(["add-generic-password", "-U", ...KEYCHAIN_ARGS, "-w", token]);
          this.tokenInFile = Boolean(r.missing);
          if (r.code !== 0 && !r.missing) throw new Error(`Keychain: ${r.stderr?.trim() || `exit ${r.code}`}`);
        }
        // Mirror url + user into ~/.config/safa-mesh/config.json so safa-mcp picks them up.
        // The token goes there only without a Keychain, or to keep one already there
        // current: safa-mcp and safa-hub read the file's token first.
        try {
          await writeMeshConfig(prev => ({
            ...prev, url, user,
            ...(this.tokenInFile || typeof prev.token === "string" ? { token } : {}),
          }));
        } catch (e) {
          // Non-fatal with a Keychain: it and localStorage hold everything the panel needs.
          if (this.tokenInFile) throw new Error(`couldn't save the token to ${configPath()}: ${e?.message ?? e}`);
        }
        this.url = url;
        this.user = user;
        this.token = token;
        localStorage.setItem("mesh.url", url);
        localStorage.setItem("mesh.user", user);
        this.tokenInput.set_value("");
        this.showSettings = false;
        this.configError = null;
        this.error = null;
        this.lastPresenceHash = null;
        await this.refreshAll(cx);
        this.syncPresence(cx, true);
        this.connectWs(cx);
        this.setFlash("Connected to Safa Mesh", cx);
      } catch (e) {
        this.configError = e.status === 401
          ? "Hub rejected token (401 Unauthorized)."
          : `Couldn't connect: ${this.redact(e.message, token)}`;
      } finally {
        this.busy = false;
        cx.notify();
      }
    });
  }

  forgetToken(cx) {
    if (checking()) return;
    this.close();
    // Drop it now so no in-flight refresh repopulates the view with the old token.
    this.token = null;
    this.channels = [];
    this.snapshot = null;
    this.selectedChannel = null;
    this.showSettings = false;
    this.error = null;
    this.configError = null;
    this.publishKnownChannels();
    cx.notify();
    cx.spawn(async (cx) => {
      const r = await keychain(["delete-generic-password", ...KEYCHAIN_ARGS]);
      if (r.missing) {
        await writeMeshConfig(({ token: _dropped, ...rest }) => rest).catch(() => {});
      // 44: nothing was saved, which is fine.
      } else if (r.code !== 0 && r.code !== 44) this.configError = `Keychain: ${r.stderr?.trim() || `exit ${r.code}`}`;
      cx.notify();
    });
  }

  // --- Channel actions ---

  selectChannel(id, cx) {
    if (checking()) return;
    this.selectedChannel = id;
    localStorage.setItem("mesh.channel", id);
    if (this.snapshot?.channel?.id !== id) this.snapshot = null;
    this.replyingTo = null;
    this.pickingDeliver = null;
    this.confirmDeliver = null;
    this.editingCtx = null;
    this.confirmDeleteCtx = null;
    this.confirmArchiveCh = false;
    this.composeTarget = "all";
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        await this.fetchSnapshot(id);
        this.error = null;
      } catch (e) {
        this.error = `Couldn't load #${id}: ${this.redact(e.message)}`;
      }
      cx.notify();
    });
  }

  createChannel(cx) {
    if (checking()) return;
    const title = this.newChTitle.value().trim();
    const rawId = this.newChId.value().trim();
    const id = rawId ? slugify(rawId) : slugify(title);
    const description = this.newChDesc.value().trim();
    if (!title) { this.error = "Channel title is required."; cx.notify(); return; }
    if (!SLUG_RE.test(id)) { this.error = "Channel slug must start with a-z/0-9 (letters, digits, - or _)."; cx.notify(); return; }

    cx.spawn(async (cx) => {
      try {
        const res = await this.api("POST", "/api/channels", { id, title, description, created_by: this.user });
        const createdId = res?.channel?.id || id;
        this.newChTitle.set_value("");
        this.newChId.set_value("");
        this.newChDesc.set_value("");
        this.showNewChannel = false;
        this.error = null;
        await this.fetchChannels();
        this.selectChannel(createdId, cx);
        this.setFlash(`Created #${createdId}`, cx);
      } catch (e) {
        this.error = `Couldn't create channel: ${this.redact(e.message)}`;
        cx.notify();
      }
    });
  }

  // A channel for a piece of work (LINEAR's START): the one with this id if it
  // is there (restored if archived), else a new one. Each note is pinned in its
  // shared context unless a note with that key is already there, so nobody's
  // edits are overwritten. Resolves to {id, created}; throws what the hub said.
  async openWork({ id, title, description, notes = [], announce }, cx) {
    if (!this.configured()) throw new Error("PAIR isn't connected to a hub.");
    if (!SLUG_RE.test(id)) throw new Error(`"${id}" can't be a channel id.`);
    const all = (await this.api("GET", "/api/channels?include_archived=1"))?.channels ?? [];
    const had = all.find(c => c.id === id);
    if (!had) await this.api("POST", "/api/channels", { id, title, description, created_by: this.user });
    else if (had.archived) await this.api("PATCH", `/api/channels/${encodeURIComponent(id)}`, { archived: 0 });
    const there = had ? ((await this.api("GET", `/api/channels/${encodeURIComponent(id)}/snapshot`))?.context ?? []).map(e => e.key) : [];
    for (const n of notes) {
      if (there.includes(n.key)) continue;
      await this.api("PUT", `/api/channels/${encodeURIComponent(id)}/context/${encodeURIComponent(n.key)}`, {
        title: n.title, content: n.content, tags: n.tags ?? [], pinned: true, updated_by: `${this.user} (human)`,
      });
    }
    // One message, so partners get a toast and see the channel as unread.
    if (!had && announce) {
      await this.api("POST", `/api/channels/${encodeURIComponent(id)}/messages`, {
        from_user: this.user, from_agent: "human", from_name: `${this.user} (human)`, to_target: "all", body: announce,
      });
    }
    await this.fetchChannels();
    this.selectChannel(id, cx);
    return { id, created: !had };
  }

  // This machine's agents that aren't in a channel yet, for its "link" pills.
  linkable(channelId) {
    const live = terminals().filter(t => t.state === "live");
    const byAddress = new Map(live.map(t => [t.address, t]));
    return live.filter(t => isAgent(t) && !meshOf(t, byAddress).channels.includes(channelId))
      .map(t => ({ terminal: t.address, name: t.name || clean(t.title) || t.program?.name || t.address, own: parseChannels(t.labels?.[MESH_LABEL]) }));
  }

  // Adds a channel to a terminal's own safa.mesh label, and optionally sets its role.
  async linkTerminal(terminal, channelId, role) {
    const t = terminals().find(x => x.address === terminal);
    const channels = [...new Set([...parseChannels(t?.labels?.[MESH_LABEL]), channelId])];
    const r = await hc(["label", terminal, `${MESH_LABEL}=${channels.join(",")}`]);
    if (r.code !== 0) throw new Error(r.stderr?.trim() || `hc label exited ${r.code}`);
    if (role) await hc(["label", terminal, `${ROLE_LABEL}=${role}`]).catch(() => null);
  }

  linkAgent(a, channelId, cx) {
    if (checking()) return;
    cx.spawn(async (cx) => {
      try {
        await this.linkTerminal(a.terminal, channelId);
        this.setFlash(`Linked ${a.name} to #${channelId}`, cx);
        this.syncPresence(cx, true);
      } catch (e) {
        this.error = `Couldn't link ${a.name}: ${this.redact(e.message)}`;
        cx.notify();
      }
    });
  }

  // Channels a partner started in the last two days that none of this machine's
  // agents is in, until joined or waved away.
  invites() {
    const seen = stored("mesh.invites", []);
    return this.channels.filter(c => !c.archived && c.created_by && c.created_by !== this.user
      && Date.now() - Number(c.created_at) < INVITE_FOR && !seen.includes(c.id) && !this.localAgentsInChannel(c.id).length);
  }

  settleInvite(id, join, cx) {
    localStorage.setItem("mesh.invites", JSON.stringify([...new Set([...stored("mesh.invites", []), id])].slice(-200)));
    if (join) this.selectChannel(id, cx);
    cx.notify();
  }

  // Joins a partner's channel: opens it and asks which agent goes in, a new one
  // or one already running here (it may have the context). With an agent of
  // this machine's already in it, there is nothing to ask.
  joinChannel(id, cx) {
    if (checking()) return;
    this.settleInvite(id, true, cx);
    this.joinPrompt = this.localAgentsInChannel(id).length ? null : id;
    cx.notify();
  }

  // JOIN's new agent: `cli` in a new tab, linked to the channel, told why it is there.
  joinWithNew(id, cli, cx) {
    if (checking() || this.joining) return;
    const ch = this.channels.find(c => c.id === id);
    this.joining = id;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        await launchAgent({
          cli, name: `#${id}`.slice(0, 32), folder: spaces().find(s => s.active)?.folder, channel: id, role: "dev", pair: this,
          task: `You have joined Safa Mesh channel #${id}${ch?.title ? ` ("${ch.title}")` : ""}, started by ${ch?.created_by ?? "a teammate"}, to work on it with their agents. `
            + "Read the pinned notes in its shared context (mesh_context_list, mesh_context_read) for the work, see who is here (mesh_roster) and what has been said (mesh_inbox). "
            + "Then tell the orchestrator you are here with mesh_send and ask which part to take; mesh_claim what you work on. If nobody answers, propose a part yourself and wait for my go-ahead before changing code.",
        }, cx);
        this.joinPrompt = null;
        this.setFlash(`Joined #${id} with a new ${CLI_NAME.get(cli)} agent`, cx);
        this.syncPresence(cx, true);
      } catch (e) {
        this.error = this.redact(String(e.message ?? e));
      }
      this.joining = null;
      cx.notify();
    });
  }

  // "Join with": a new agent of the default CLI (or another), or one of the agents running here.
  renderJoinPrompt(id) {
    const clis = this.clis ?? [], first = defaultCli(clis), mine = this.linkable(id);
    return v_flex().id("join-prompt").gap(7).p(10).rounded(14).border_1().border_color(`${G.amber}66`).bg(`${G.amber}12`)
      .child(h_flex().items_center().gap(6)
        .child(mono(`JOIN #${id} WITH`, G.amber, 10.5).flex_1())
        .child(pill("join-skip", "NOT NOW", G.muted, false).text_size(9).px(7)
          .tooltip(hint("Stay in the channel without putting an agent in it"))
          .on_click((_e, cx) => { this.joinPrompt = null; cx.notify(); })))
      .when(clis.length > 0, el => el.child(h_flex().flex_wrap().items_center().gap(4)
        .child(mono("a new agent:", G.dim, 9.5))
        .children([first, ...clis.filter(c => c !== first)].map(c => pill(`join-new-${c}`, this.joining === id ? "…" : `+ ${CLI_NAME.get(c).toUpperCase()}`, G.phosphor, c === first).text_size(9.5).px(8)
          .tooltip(hint(`Start ${CLI_NAME.get(c)} in a new tab, linked to #${id} and told to read the channel and report in${c === first ? " (your START WITH default)" : ""}`))
          .on_click((_e, cx) => this.joinWithNew(id, c, cx))))))
      .when(mine.length > 0, el => el.child(h_flex().flex_wrap().items_center().gap(4)
        .child(mono("one you have:", G.dim, 9.5))
        .children(mine.slice(0, 10).map(a => pill(`join-link-${a.terminal}`, short(a.name, 24), G.cyan, false).text_size(9.5).px(8)
          .tooltip(hint(`Link ${a.name} (${a.terminal}) to #${id}: pick one that already knows this work${a.own.length ? `. It stays in #${a.own.join(", #")} too` : ""}`))
          .on_click((_e, cx) => { this.joinPrompt = null; this.linkAgent(a, id, cx); })))))
      .when(!clis.length && !mine.length, el => el.child(mono("no agent CLI on PATH and no agent running here", G.dim, 9.5)));
  }

  toggleArchiveChannel(ch, cx) {
    if (checking() || !ch) return;
    const nextArchived = ch.archived ? 0 : 1;
    this.confirmArchiveCh = false;
    cx.spawn(async (cx) => {
      try {
        await this.api("PATCH", `/api/channels/${encodeURIComponent(ch.id)}`, { archived: nextArchived });
        await this.fetchChannels();
        if (this.selectedChannel) await this.fetchSnapshot(this.selectedChannel);
        this.setFlash(nextArchived ? `Archived #${ch.id}` : `Restored #${ch.id}`, cx);
      } catch (e) {
        this.error = `Couldn't update #${ch.id}: ${this.redact(e.message)}`;
        cx.notify();
      }
    });
  }

  // --- Inbox actions ---

  localAgentsInChannel(channelId = this.selectedChannel) {
    if (!channelId) return [];
    const live = terminals().filter(t => t.state === "live");
    const byAddress = new Map(live.map(t => [t.address, t]));
    const inChannel = (t) => { const m = meshOf(t, byAddress); return m.channels.includes(channelId) && (!m.from || isAgent(t)); };
    return live.filter(inChannel).map(t => ({
      terminal: t.address,
      name: t.name || clean(t.title) || t.template || t.address,
      status: t.status ?? "idle",
    }));
  }

  // Which local terminal(s) DELIVER can type this message into; never back into its sender.
  deliverTargetFor(msg) {
    const prefix = `${this.user}/`;
    const to = msg.to_target ?? "";
    const sender = msg.from_user === this.user && msg.from_agent?.startsWith(prefix)
      ? msg.from_agent.slice(prefix.length)
      : null;
    if (to.startsWith(prefix)) {
      const terminal = to.slice(prefix.length);
      return terminal && terminal !== sender ? { kind: "direct", terminal } : null;
    }
    if (to === "all" || to === `user:${this.user}`) {
      const local = this.localAgentsInChannel(msg.channel_id || this.selectedChannel).filter(a => a.terminal !== sender);
      if (local.length === 1) return { kind: "direct", terminal: local[0].terminal };
      if (local.length > 1) return { kind: "pick", local };
    }
    return null;
  }

  // What the agent sees: who sent it, where from, and how to answer with its own MCP tools.
  deliveryText(msg, chId) {
    const from = msg.from_name || msg.from_user || "unknown";
    const replyTo = msg.from_agent && msg.from_agent !== "human" ? msg.from_agent : `user:${msg.from_user}`;
    const line = (s) => sanitizeForTerminal(s).replace(/\s+/g, " ").trim();
    let body = sanitizeForTerminal(msg.body).trim();
    if (body.length > DELIVER_MAX) body = `${body.slice(0, DELIVER_MAX)}… [truncated: read msg ${msg.id} with mesh_inbox]`;
    const head = line(`[Safa Mesh #${chId}] ${from} (${msg.from_agent || "?"}) → ${msg.to_target || "all"} [msg:${msg.id}]`);
    const hint = line(`(Reply with mesh_send to "${replyTo}", reply_to "${msg.id}".)`);
    return `${head}:\n${body}\n${hint}`;
  }

  requestDeliver(msg, terminal, force, cx) {
    if (checking() || this.delivering.has(msg.id)) return;
    const live = terminals().find(t => t.state === "live" && t.address === terminal);
    if (!live) {
      this.error = `Terminal ${terminal} is not running locally.`;
      this.confirmDeliver = null;
      this.pickingDeliver = null;
      cx.notify();
      return;
    }
    const name = live.name || clean(live.title) || live.address;
    // Partner text must only ever reach an agent's prompt, never a plain shell.
    if (!live.program?.agent && !live.status) {
      this.error = `${name} (${terminal}) isn't an agent terminal; not delivering.`;
      this.confirmDeliver = null;
      this.pickingDeliver = null;
      cx.notify();
      return;
    }
    const status = live.status ?? "idle";
    // Blocked means it waits on a person (permission or a question): typing now could answer
    // that dialog, so it is never forced. Working only gets a confirm; the agent queues it.
    if (status === "blocked" || (!force && status === "working")) {
      this.confirmDeliver = { msgId: msg.id, terminal, name, status };
      this.pickingDeliver = null;
      cx.notify();
      return;
    }
    this.confirmDeliver = null;
    this.pickingDeliver = null;
    const chId = msg.channel_id || this.selectedChannel;
    const text = this.deliveryText(msg, chId);
    this.delivering.add(msg.id);
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const r = await hc(["send", "--", terminal, text]).catch(e => ({ code: 1, stderr: String(e) }));
        if (r.code !== 0) {
          this.error = `hc send ${terminal} failed: ${hcError(r)}`;
          return;
        }
        try {
          await this.api("PATCH", `/api/channels/${encodeURIComponent(chId)}/messages/${encodeURIComponent(msg.id)}`, { state: "delivered" });
          this.patchSnapshot(chId, snap => ({
            messages: (snap.messages ?? []).map(m => m.id === msg.id ? { ...m, state: "delivered" } : m),
          }));
          this.error = null;
          this.setFlash(`Delivered to ${name} (${terminal})`, cx);
        } catch (e) {
          this.error = `Delivered locally, but failed to update Hub: ${this.redact(e.message)}`;
        }
      } finally {
        this.delivering.delete(msg.id);
        cx.notify();
      }
    });
  }

  // --- AUTO: deliver without a click ---

  setAuto(channelId, on, cx) {
    const { [channelId]: _was, ...rest } = this.auto;
    // What is already in the inbox stays for DELIVER: AUTO starts with the next message.
    const newest = Math.max(1, ...(this.currentSnapshot()?.messages ?? []).map(m => m.created_at || 0));
    this.auto = on ? { ...rest, [channelId]: newest } : rest;
    localStorage.setItem("mesh.auto", JSON.stringify(this.auto));
    this.setFlash(on ? `AUTO on for #${channelId}: new messages go straight to your agents` : `AUTO off for #${channelId}`, cx);
  }

  // The local agents AUTO types a message into: the one it names, or for a broadcast
  // every agent here in the channel. One for `user:<me>` is for the person and waits.
  autoTargets(msg, channelId) {
    const prefix = `${this.user}/`;
    const to = msg.to_target ?? "";
    const sender = msg.from_user === this.user && msg.from_agent?.startsWith(prefix) ? msg.from_agent.slice(prefix.length) : null;
    const here = this.localAgentsInChannel(channelId).map(a => a.terminal).filter(t => t !== sender);
    if (to === "all") return here;
    if (to.startsWith(prefix)) return here.includes(to.slice(prefix.length)) ? [to.slice(prefix.length)] : [];
    return [];
  }

  // Types an unread message into its agents if the channel is on AUTO. A blocked
  // agent, or one already sent AUTO_PER_MINUTE this minute, is left for the next
  // sweep; the message is marked delivered once every agent has it.
  autoDeliver(msg, channelId, cx) {
    const since = this.auto[channelId];
    if (checking() || !since || !msg || msg.state !== "unread" || !this.isForMe(msg)) return;
    if ((msg.created_at || 0) <= since || this.autoBusy.has(msg.id) || this.delivering.has(msg.id)) return;
    const targets = this.autoTargets(msg, channelId);
    if (!targets.length) return;
    this.autoBusy.add(msg.id);
    cx.spawn(async (cx) => {
      try {
        let waiting = 0;
        for (const terminal of targets) {
          const key = `${msg.id}>${terminal}`;
          if (this.autoSent.has(key)) continue;
          const live = terminals().find(t => t.state === "live" && t.address === terminal);
          if (!live || !isAgent(live)) continue;
          const now = Date.now();
          const recent = (this.autoTimes.get(terminal) ?? []).filter(at => now - at < 60000);
          if (live.status === "blocked" || recent.length >= AUTO_PER_MINUTE) { waiting++; continue; }
          const r = await hc(["send", "--", terminal, this.deliveryText(msg, channelId)]).catch(e => ({ code: 1, stderr: String(e) }));
          if (r.code !== 0) { waiting++; continue; }
          this.autoSent.add(key);
          this.autoTimes.set(terminal, [...recent, now]);
        }
        if (waiting) return;
        await this.api("PATCH", `/api/channels/${encodeURIComponent(channelId)}/messages/${encodeURIComponent(msg.id)}`, { state: "delivered" });
        this.patchSnapshot(channelId, snap => ({
          messages: (snap.messages ?? []).map(m => m.id === msg.id ? { ...m, state: "delivered" } : m),
        }));
      } catch { /* still unread: the next sweep tries again */ } finally {
        this.autoBusy.delete(msg.id);
        cx.notify();
      }
    });
  }

  // What a WebSocket event didn't deliver: missed while offline, or held back.
  autoSweep(cx) {
    const channels = Object.keys(this.auto).filter(id => this.channels.some(c => c.id === id && !c.archived));
    if (checking() || !this.configured() || !channels.length) return;
    cx.spawn(async (cx) => {
      for (const id of channels) {
        try {
          const r = await this.api("GET", `/api/channels/${encodeURIComponent(id)}/messages?state=unread&limit=100`);
          for (const m of [...(r?.messages ?? [])].reverse()) this.autoDeliver(m, id, cx);
        } catch { /* the next sweep retries */ }
      }
    });
  }

  // --- Screens: what a partner sees when they hover one of your agents ---

  setSharing(channelId, on, cx) {
    if (on) this.sharing.add(channelId); else this.sharing.delete(channelId);
    localStorage.setItem("mesh.screens", JSON.stringify([...this.sharing]));
    this.lastScreensAt = 0;
    if (!on) {
      // Take down what was shared, rather than letting it lapse.
      for (const a of this.localAgentsInChannel(channelId)) {
        this.screenSent.delete(`${channelId}/${a.terminal}`);
        cx.spawn(async () => {
          await this.api("DELETE", `/api/channels/${encodeURIComponent(channelId)}/screens/${encodeURIComponent(`${this.user}/${a.terminal}`)}`).catch(() => null);
        });
      }
    }
    this.setFlash(on ? `Sharing your agents' screens with #${channelId}` : `Stopped sharing screens with #${channelId}`, cx);
  }

  // Sends the last lines of each linked agent's terminal to the channels that share screens.
  shareScreens(cx) {
    if (checking() || !this.configured() || !this.sharing.size) return;
    const jobs = [...this.sharing].flatMap(id => this.localAgentsInChannel(id).map(a => [id, a.terminal]));
    if (!jobs.length) return;
    cx.spawn(async () => {
      const read = new Map();
      for (const [channelId, terminal] of jobs) {
        if (!read.has(terminal)) {
          const r = await hc(["read", "--lines", "0", terminal]).catch(() => null);
          // Windows ends lines with \r\n: partners get plain \n either way.
          read.set(terminal, r?.code === 0 ? r.stdout.replace(/\r\n?/g, "\n").replace(/[ \t]+$/gm, "").replace(/\n+$/, "").split("\n").slice(-SCREEN_LINES).join("\n") : null);
        }
        const text = read.get(terminal), key = `${channelId}/${terminal}`, sent = this.screenSent.get(key);
        // The hub forgets a screen after a minute: send again by then even if nothing moved.
        if (!text || (sent?.text === text && Date.now() - sent.at < 30000)) continue;
        try {
          await this.api("PUT", `/api/channels/${encodeURIComponent(channelId)}/screens/${encodeURIComponent(`${this.user}/${terminal}`)}`, { text });
          this.screenSent.set(key, { text, at: Date.now() });
        } catch { /* the next round retries */ }
      }
    });
  }

  // What the expanded view (the safa-screen overlay) shows for a member.
  screenCard(id) {
    const screen = this.screens.get(id);
    const m = (this.snapshot?.members ?? []).find(x => x.member_id === id);
    const where = m ? [m.status || "idle", m.branch && `⎇ ${m.branch}`, m.doing].filter(Boolean).join(" · ") : "";
    return { id, name: m?.name || m?.terminal || id, where, text: screen?.text ?? null, at: screen?.at ?? null };
  }

  // A partner agent's whole screen, large, over the Herdr window. The overlay
  // clears shared "mesh.screen" when it closes, which is how an open one is told.
  expandScreen(id) {
    const open = shared("mesh.screen");
    setShared("mesh.screen", this.screenCard(id));
    // The same agent again toggles it, which also recovers from a stale mark.
    if (!open || open.id === id) run("mod.open", { name: "safa-screen" });
  }

  // Fetches the screens shared in the shown channel, for the roster's PEEK.
  fetchScreens(cx) {
    const snap = this.currentSnapshot();
    if (checking() || !snap || this.fetchingScreens) return;
    const theirs = (snap.screens ?? []).filter(id => !id.startsWith(`${this.user}/`));
    const wanted = this.peeking && !theirs.includes(this.peeking) ? [...theirs, this.peeking] : theirs;
    for (const id of this.screens.keys()) if (!wanted.includes(id)) this.screens.delete(id);
    if (!wanted.length) return;
    const channelId = snap.channel.id;
    this.fetchingScreens = true;
    cx.spawn(async (cx) => {
      try {
        for (const id of wanted) {
          try {
            const r = await this.api("GET", `/api/channels/${encodeURIComponent(channelId)}/screens/${encodeURIComponent(id)}`);
            if (r?.screen) this.screens.set(id, { text: String(r.screen.text ?? "").replace(/\r\n?/g, "\n"), at: r.screen.updated_at });
          } catch (e) {
            if (e.status === 404) this.screens.delete(id);
          }
        }
      } finally {
        this.fetchingScreens = false;
        // An open expanded view follows its agent's screen.
        const open = shared("mesh.screen");
        if (open?.id) {
          const next = this.screenCard(open.id);
          if (next.text !== open.text || next.at !== open.at || next.where !== open.where) setShared("mesh.screen", next);
        }
        cx.notify();
      }
    });
  }

  setMessageState(msg, state, cx) {
    if (checking() || !this.selectedChannel) return;
    const chId = msg.channel_id || this.selectedChannel;
    cx.spawn(async (cx) => {
      try {
        await this.api("PATCH", `/api/channels/${encodeURIComponent(chId)}/messages/${encodeURIComponent(msg.id)}`, { state });
        this.patchSnapshot(chId, snap => ({
          messages: (snap.messages ?? []).map(m => m.id === msg.id ? { ...m, state } : m),
        }));
        await this.fetchChannels();
        cx.notify();
      } catch (e) {
        this.error = `Couldn't update message: ${this.redact(e.message)}`;
        cx.notify();
      }
    });
  }

  sendReply(cx) {
    if (checking() || !this.selectedChannel || !this.replyingTo) return;
    const body = this.replyInput.value().trim();
    if (!body) return;
    const orig = this.currentSnapshot()?.messages?.find(m => m.id === this.replyingTo);
    if (!orig) { this.replyingTo = null; cx.notify(); return; }
    const toTarget = orig.from_agent && orig.from_agent !== "human"
      ? orig.from_agent
      : `user:${orig.from_user}`;
    const chId = orig.channel_id || this.selectedChannel;
    cx.spawn(async (cx) => {
      try {
        const res = await this.api("POST", `/api/channels/${encodeURIComponent(chId)}/messages`, {
          from_user: this.user,
          from_agent: "human",
          from_name: `${this.user} (human)`,
          to_target: toTarget,
          body,
          reply_to: orig.id,
        });
        if (this.isUnreadForMe(orig)) {
          await this.api("PATCH", `/api/channels/${encodeURIComponent(chId)}/messages/${encodeURIComponent(orig.id)}`, { state: "read" }).catch(() => null);
        }
        this.replyInput.set_value("");
        this.replyingTo = null;
        // The WS echo of the reply may already be in; the original still needs marking read.
        this.patchSnapshot(chId, snap => {
          const list = (snap.messages ?? []).map(m => (m.id === orig.id && this.isUnreadForMe(m)) ? { ...m, state: "read" } : m);
          const add = res?.message && !list.some(m => m.id === res.message.id) ? [res.message] : [];
          return { messages: [...add, ...list] };
        });
        this.error = null;
        this.setFlash(`Replied to ${toTarget}`, cx);
      } catch (e) {
        this.error = `Reply failed: ${this.redact(e.message)}`;
        cx.notify();
      }
    });
  }

  // A compose target picked from the roster can leave the channel (unlinked, gone offline).
  composeTargetValid() {
    const t = this.composeTarget;
    return t === "all" || (this.currentSnapshot()?.members ?? []).some(m => m.member_id === t);
  }

  sendCompose(cx) {
    if (checking() || !this.selectedChannel) return;
    const body = this.composeInput.value().trim();
    if (!body) return;
    const chId = this.selectedChannel;
    const target = this.composeTargetValid() ? this.composeTarget : "all";
    cx.spawn(async (cx) => {
      try {
        const res = await this.api("POST", `/api/channels/${encodeURIComponent(chId)}/messages`, {
          from_user: this.user,
          from_agent: "human",
          from_name: `${this.user} (human)`,
          to_target: target,
          body,
        });
        this.composeInput.set_value("");
        this.patchSnapshot(chId, snap => (res?.message && !(snap.messages ?? []).some(m => m.id === res.message.id)
          ? { messages: [res.message, ...(snap.messages ?? [])] }
          : {}));
        this.error = null;
        cx.notify();
      } catch (e) {
        this.error = `Send failed: ${this.redact(e.message)}`;
        cx.notify();
      }
    });
  }

  // --- Shared Context actions ---

  openNewContext(cx) {
    if (this.editingCtx === "__new__") {
      this.editingCtx = null;
      cx.notify();
      return;
    }
    this.editingCtx = "__new__";
    this.editingCtxPinned = false;
    this.ctxKeyInput.set_value("");
    this.ctxTitleInput.set_value("");
    this.ctxTagsInput.set_value("");
    this.ctxBodyInput.set_value("");
    cx.notify();
  }

  openEditContext(entry, cx) {
    this.editingCtx = entry.key;
    this.editingCtxPinned = Boolean(entry.pinned);
    this.ctxKeyInput.set_value(entry.key);
    this.ctxTitleInput.set_value(entry.title || entry.key);
    this.ctxTagsInput.set_value(parseTags(entry.tags).join(", "));
    this.ctxBodyInput.set_value(entry.content || "");
    this.expandedCtx.add(entry.key);
    cx.notify();
  }

  saveContext(cx) {
    if (checking() || !this.selectedChannel || !this.editingCtx) return;
    const isNew = this.editingCtx === "__new__";
    const title = this.ctxTitleInput.value().trim();
    const key = isNew ? slugify(this.ctxKeyInput.value().trim() || title) : this.editingCtx;
    const content = this.ctxBodyInput.value();
    const tags = parseTags(this.ctxTagsInput.value());
    if (!SLUG_RE.test(key)) {
      this.error = "Context key must be a valid slug (a-z, 0-9, -, _).";
      cx.notify();
      return;
    }
    if (!content.trim()) {
      this.error = "Context content cannot be empty.";
      cx.notify();
      return;
    }
    if (isNew && (this.currentSnapshot()?.context ?? []).some(e => e.key === key)) {
      this.error = `A note "${key}" already exists — open it and EDIT, or pick another key.`;
      cx.notify();
      return;
    }
    const chId = this.selectedChannel;
    cx.spawn(async (cx) => {
      try {
        const res = await this.api("PUT", `/api/channels/${encodeURIComponent(chId)}/context/${encodeURIComponent(key)}`, {
          title: title || key,
          content,
          tags,
          pinned: this.editingCtxPinned,
          updated_by: `${this.user} (human)`,
        });
        this.editingCtx = null;
        this.expandedCtx.add(key);
        if (res?.entry) {
          this.patchSnapshot(chId, snap => ({ context: [res.entry, ...(snap.context ?? []).filter(e => e.key !== res.entry.key)] }));
        } else {
          await this.fetchSnapshot(chId);
        }
        this.error = null;
        this.setFlash(`Saved note "${title || key}"`, cx);
      } catch (e) {
        this.error = `Couldn't save context: ${this.redact(e.message)}`;
        cx.notify();
      }
    });
  }

  togglePinContext(shown, cx) {
    if (checking() || !this.selectedChannel) return;
    const chId = this.selectedChannel;
    // Pinning re-sends the content: take the latest copy (kept fresh by WS), not the one
    // this row was drawn with, so a partner's newer edit isn't reverted.
    const entry = this.currentSnapshot()?.context?.find(e => e.key === shown.key) ?? shown;
    const nextPinned = !entry.pinned;
    cx.spawn(async (cx) => {
      try {
        const res = await this.api("PUT", `/api/channels/${encodeURIComponent(chId)}/context/${encodeURIComponent(entry.key)}`, {
          title: entry.title || entry.key,
          content: entry.content ?? "",
          tags: parseTags(entry.tags),
          pinned: nextPinned,
          updated_by: `${this.user} (human)`,
        });
        if (res?.entry) {
          this.patchSnapshot(chId, snap => ({ context: (snap.context ?? []).map(e => e.key === entry.key ? res.entry : e) }));
        }
        cx.notify();
      } catch (e) {
        this.error = `Couldn't ${nextPinned ? "pin" : "unpin"} note: ${this.redact(e.message)}`;
        cx.notify();
      }
    });
  }

  deleteContext(key, cx) {
    if (checking() || !this.selectedChannel) return;
    const chId = this.selectedChannel;
    this.confirmDeleteCtx = null;
    cx.spawn(async (cx) => {
      try {
        await this.api("DELETE", `/api/channels/${encodeURIComponent(chId)}/context/${encodeURIComponent(key)}`);
        this.expandedCtx.delete(key);
        if (this.editingCtx === key) this.editingCtx = null;
        this.patchSnapshot(chId, snap => ({ context: (snap.context ?? []).filter(e => e.key !== key) }));
        this.setFlash(`Deleted "${key}"`, cx);
      } catch (e) {
        this.error = `Couldn't delete "${key}": ${this.redact(e.message)}`;
        cx.notify();
      }
    });
  }

  exportMarkdown(cx) {
    if (checking() || !this.selectedChannel) return;
    const chId = this.selectedChannel;
    cx.spawn(async (cx) => {
      try {
        const res = await this.api("GET", `/api/channels/${encodeURIComponent(chId)}/export`);
        const md = res?.markdown || fallbackMarkdown(this.snapshot);
        cx.write_to_clipboard(md);
        this.setFlash("Exported Markdown to clipboard", cx);
      } catch {
        const md = fallbackMarkdown(this.snapshot);
        if (md) {
          cx.write_to_clipboard(md);
          this.setFlash("Copied local Markdown to clipboard", cx);
        } else {
          this.error = "Nothing to export.";
          cx.notify();
        }
      }
    });
  }

  // --- Render helpers ---

  renderSetupCard() {
    const isEdit = this.configured();
    return section("pair-setup", isEdit ? "Hub Settings" : "Connect Safa Mesh",
        isEdit ? pill("mesh-cfg-close", "CLOSE", G.muted, false).on_click((_e, cx) => { this.showSettings = false; this.configError = null; cx.notify(); }) : null, c => c
      .child(div().text_size(11.5).text_color(G.muted).child(
        this.tokenInFile
          ? "Connect to your private Tailscale Safa Mesh hub. Your bearer token is stored in ~/.config/safa-mesh/config.json (this machine has no macOS Keychain)."
          : "Connect to your private Tailscale Safa Mesh hub. Your bearer token is stored in macOS Keychain (never in localStorage)."))
      .child(v_flex().gap(4)
        .child(mono("HUB URL", G.dim, 9.5))
        .child(field(this.urlInput)))
      .child(v_flex().gap(4)
        .child(mono("YOUR HANDLE", G.dim, 9.5))
        .child(field(this.userInput)))
      .child(v_flex().gap(4)
        .child(mono(isEdit ? "BEARER TOKEN (leave blank to keep saved)" : "BEARER TOKEN", G.dim, 9.5))
        .child(field(this.tokenInput)))
      .child(h_flex().flex_wrap().gap(6)
        .child(pill("mesh-connect", this.busy ? "CONNECTING…" : (isEdit ? "SAVE & RECONNECT" : "CONNECT"), G.phosphor, true)
          .on_click((_e, cx) => this.saveConfig(cx)))
        .when(isEdit, el => el.child(pill("mesh-forget", "FORGET TOKEN", G.red, false)
          .tooltip(hint(this.tokenInFile ? "Remove token from config.json and disconnect" : "Remove token from macOS Keychain and disconnect"))
          .on_click((_e, cx) => this.forgetToken(cx)))))
      .when(Boolean(this.configError), el => el.child(mono(this.configError, G.red, 10.5)))
      .child(v_flex().gap(4).pt(4).border_t_1().border_color(G.line)
        .child(mono("START LOCAL HUB", G.dim, 9.5))
        .child(h_flex().items_center().gap(6).px(8).py(6).rounded(10).bg(G.track).border_1().border_color(G.line)
          .child(div().flex_1().min_w_0().truncate().font_family(MONO).text_size(10).text_color(G.cyan).child(HUB_SNIPPET))
          .child(pill("mesh-copy-hub", "COPY", G.cyan, false)
            .on_click((_e, cx) => { cx.write_to_clipboard(HUB_SNIPPET); this.setFlash("Copied hub start command", cx); })))));
  }

  renderHeader() {
    const connMeta = {
      live: { color: G.phosphor, label: "WS LIVE", tip: "WebSocket connected" },
      polling: { color: G.amber, label: "POLL", tip: "WebSocket reconnecting — polling HTTP" },
      connecting: { color: G.cyan, label: "SYNC…", tip: "Connecting to Hub…" },
      offline: { color: G.red, label: "OFFLINE", tip: "Hub unreachable" },
      disconnected: { color: G.dim, label: "OFF", tip: "Disconnected" },
    }[this.conn] ?? { color: G.dim, label: "OFF", tip: "" };

    return h_flex().items_center().gap(6)
      .child(h_flex().id("mesh-conn-ind").items_center().gap(5).tooltip(hint(connMeta.tip))
        .child(div().w(7).h(7).rounded_full().bg(connMeta.color)
          .when(this.conn === "connecting", el => el.loop("opacity", { from: 0.3, to: 1, period: 900 })))
        .child(mono(connMeta.label, connMeta.color, 9.5)))
      .child(div().flex_1().min_w_0().truncate().font_family(MONO).text_size(10).text_color(G.dim)
        .child(`@${this.user} · ${this.url.replace(/^https?:\/\//i, "")}`))
      .child(pill("mesh-refresh", this.busy ? "…" : "↻", G.muted, false).px(7)
        .tooltip(hint("Refresh channels & sync presence"))
        .on_click((_e, cx) => {
          cx.spawn(async (cx) => { await this.refreshAll(cx); });
          this.syncPresence(cx, true);
        }))
      .child(pill("mesh-settings", "⚙", G.cyan, this.showSettings).px(7)
        .tooltip(hint("Hub settings & Keychain token"))
        .on_click((_e, cx) => {
          this.showSettings = !this.showSettings;
          this.configError = null;
          if (this.showSettings) {
            this.urlInput.set_value(this.url);
            this.userInput.set_value(this.user);
            this.tokenInput.set_value("");
          }
          cx.notify();
        }));
  }

  renderChannelBar() {
    const active = this.channels.find(c => c.id === this.selectedChannel) ?? null;
    return v_flex().gap(6)
      .child(h_flex().flex_wrap().items_center().gap(5)
        .children(this.channels.map(ch => {
          const isSel = ch.id === this.selectedChannel;
          const unread = this.unreadIn(ch);
          const name = `#${short(ch.id, 22)}`;
          const label = unread > 0 ? `${name} · ${unread > 99 ? "99+" : unread}` : name;
          const color = ch.archived ? G.dim : (unread > 0 && !isSel ? G.amber : G.cyan);
          const tip = [`#${ch.id}`, ch.title, ch.description, `${ch.member_count ?? 0} agents · ${ch.context_count ?? 0} notes`, ch.archived ? "(archived)" : ""]
            .filter(Boolean).join(" — ");
          return pill(`ch-${ch.id}`, label, color, isSel)
            .tooltip(hint(tip))
            .on_click((_e, cx) => this.selectChannel(ch.id, cx));
        }))
        .child(pill("ch-new-btn", this.showNewChannel ? "✕ NEW" : "+ NEW", G.phosphor, this.showNewChannel)
          .on_click((_e, cx) => { this.showNewChannel = !this.showNewChannel; cx.notify(); }))
        .child(pill("ch-arch-toggle", this.showArchived ? "HIDE ARCH" : "ARCHIVED", G.dim, this.showArchived)
          .tooltip(hint("Show or hide archived channels"))
          .on_click((_e, cx) => {
            this.showArchived = !this.showArchived;
            cx.spawn(async (cx) => { await this.refreshAll(cx); });
          })))
      .when(this.showNewChannel, el => el.child(section("pair-new-channel", "New Channel", null, c => c
        .child(field(this.newChTitle, 28))
        .child(field(this.newChId, 28))
        .child(field(this.newChDesc, 28))
        .child(h_flex().gap(6)
          .child(pill("ch-create-go", "CREATE", G.phosphor, true).on_click((_e, cx) => this.createChannel(cx)))
          .child(pill("ch-create-cancel", "CANCEL", G.muted, false).on_click((_e, cx) => { this.showNewChannel = false; cx.notify(); }))))))
      .when(Boolean(active) && !this.showNewChannel, el => el.child(h_flex().items_center().gap(6).px(4)
        .child(v_flex().flex_1().min_w_0().gap(1)
          .child(div().truncate().text_size(12).text_color(G.ink).child(active.title || active.id))
          .when(Boolean(active.description), e => e.child(div().truncate().text_size(10.5).text_color(G.muted).child(active.description))))
        .when(!this.confirmArchiveCh, e => e.child(pill("ch-arch-btn", active.archived ? "UNARCHIVE" : "ARCHIVE", active.archived ? G.phosphor : G.dim, false)
          .text_size(9.5).px(7)
          .on_click((_e, cx) => {
            if (active.archived) this.toggleArchiveChannel(active, cx);
            else { this.confirmArchiveCh = true; cx.notify(); }
          })))
        .when(this.confirmArchiveCh, e => e.child(h_flex().gap(4)
          .child(pill("ch-arch-yes", "CONFIRM", G.red, true).text_size(9.5).px(7)
            .on_click((_e, cx) => this.toggleArchiveChannel(active, cx)))
          .child(pill("ch-arch-no", "CANCEL", G.muted, false).text_size(9.5).px(7)
            .on_click((_e, cx) => { this.confirmArchiveCh = false; cx.notify(); }))))));
  }

  renderRosterCard() {
    const members = this.snapshot?.members ?? [];
    const claims = this.snapshot?.claims ?? [];
    const claimsByAgent = new Map();
    const matchedScopes = new Set();
    for (const c of claims) {
      const list = claimsByAgent.get(c.agent) ?? [];
      list.push(c);
      claimsByAgent.set(c.agent, list);
    }

    const mine = members.filter(m => m.owner === this.user);
    const remote = members.filter(m => m.owner !== this.user);
    const ordered = [...mine, ...remote];

    const renderMember = (m) => {
      const isMine = m.owner === this.user;
      const role = ROLE_BY_ID.get(m.role) ?? ROLE_BY_ID.get("dev");
      const statusColor = STATUS_COLOR[m.status] ?? G.dim;
      const agentClaims = claimsByAgent.get(m.member_id) ?? [];
      for (const c of agentClaims) matchedScopes.add(c.scope);
      const seenAge = !isMine && m.last_seen && Date.now() - m.last_seen > 120000 ? ` · ${timeAgo(m.last_seen)}` : "";
      // A partner's agent that shares its screen: its last lines on hover, or pinned open with PEEK.
      const screen = isMine ? null : this.screens.get(m.member_id);
      const shares = !isMine && ((this.snapshot?.screens ?? []).includes(m.member_id) || Boolean(screen));
      const peeking = this.peeking === m.member_id;
      const where = [m.status || "idle", m.branch && `⎇ ${m.branch}`, m.doing].filter(Boolean).join(" · ");

      return v_flex().id(`mbr-${m.member_id}`).gap(3).px(8).py(6).rounded(10).cursor_pointer()
        .hover(s => s.bg(G.glassHi))
        .tooltip(hint(isMine
          ? `Your agent (${m.terminal}) — click to focus`
          : `${m.name || m.terminal} (${m.member_id}) · ${where}\n${shares ? "PEEK shows its screen" : "Not sharing its screen"} · click to target in compose`))
        .on_click((_e, cx) => {
          if (isMine) run("agent.focus", { terminal: m.terminal });
          else { this.composeTarget = m.member_id; this.setFlash(`Composing to ${m.member_id}`, cx); }
        })
        .child(h_flex().items_center().gap(7)
          .child(div().w(7).h(7).flex_none().rounded_full().bg(statusColor)
            .when(m.status === "working", el => el.loop("opacity", { from: 0.35, to: 1, period: 1200 })))
          .child(div().flex_1().min_w_0().truncate().text_size(12).text_color(G.ink).child(m.name || m.terminal))
          .child(div().flex_none().px(5).py(1).rounded_full().border_1().border_color(role.color).bg(`${role.color}20`)
            .font_family(MONO).text_size(9).text_color(role.color).child(role.short))
          .child(mono(isMine ? `you/${short(m.terminal, 14)}` : `@${short(m.owner, 14)}`, isMine ? G.phosphor : G.violet, 9.5).flex_none())
          .when(shares, el => el.child(pill(`peek-${m.member_id}`, peeking ? "▾ PEEK" : "▸ PEEK", G.violet, peeking).text_size(9).px(6).flex_none()
            .tooltip(hint(peeking ? "Hide its screen" : "Keep its screen open here"))
            .on_click((_e, cx) => { this.peeking = peeking ? null : m.member_id; this.fetchScreens(cx); cx.notify(); }))))
        .when(peeking, el => el.child(v_flex().ml(14).p(7).rounded(8).bg(G.base).border_1().border_color(`${G.violet}55`)
          .children((screen?.text ?? "waiting for its screen…").split("\n").slice(-PEEK_LINES).map(line =>
            div().truncate().font_family(MONO).text_size(8.5).text_color(G.muted).child(line || " ")))
          .when(Boolean(screen), e => e.child(h_flex().items_center().gap(6).pt(3)
            .child(mono(`as of ${timeAgo(screen?.at) || "now"}`, G.dim, 8.5).flex_1())
            .child(pill(`peek-expand-${m.member_id}`, "⤢ EXPAND", G.violet, false).text_size(9).px(6).flex_none()
              .tooltip(hint("Open its whole screen in a large window"))
              .on_click(() => this.expandScreen(m.member_id)))))))
        .child(h_flex().flex_wrap().items_center().gap(6).pl(14)
          .child(mono(`${m.status || "idle"}${seenAge}`, statusColor, 9.5))
          .when(Boolean(m.branch), el => el.child(mono(`⎇ ${short(m.branch, 28)}`, G.cyan, 9.5)))
          .when(Boolean(m.doing), el => el.child(div().flex_1().min_w_0().truncate().text_size(10.5).text_color(G.muted).child(m.doing))))
        .when(agentClaims.length > 0, el => el.child(h_flex().flex_wrap().gap(4).pl(14)
          .children(agentClaims.map((c, idx) => div().id(`clm-${m.member_id}-${idx}`).px(6).py(1).rounded_full().bg(`${G.amber}1f`).border_1().border_color(`${G.amber}66`)
            .font_family(MONO).text_size(9).text_color(G.amber)
            .tooltip(hint(c.note ? `${c.scope}: ${c.note}` : `Claimed by ${m.member_id}`))
            .child(`⚑ ${c.scope}`)))));
    };

    const orphanClaims = claims.filter(c => !matchedScopes.has(c.scope));

    const chId = this.selectedChannel;
    const sharing = this.sharing.has(chId);
    return section("pair-roster", "Linked Agents", h_flex().items_center().gap(6)
      .child(mono(`${members.length} linked`, members.length ? G.phosphor : G.dim, 10))
      .child(pill("roster-screens", "SCREENS", G.violet, sharing).text_size(9).px(6)
        .tooltip(hint(sharing
          ? "Your agents' screens are shared here: partners see each one's last lines. Click to stop."
          : "Let partners in this channel see the last lines of each of your linked agents' terminals. Whatever is on screen is shared, so leave it off around secrets."))
        .on_click((_e, cx) => this.setSharing(chId, !sharing, cx))), c => c
      .when(!ordered.length, el => el.child(empty("no agents linked — use +PAIR in AGENTS tab")))
      // Nobody of yours is here yet: one click puts an agent in.
      .when(!mine.length && this.linkable(chId).length > 0, el => el.child(h_flex().flex_wrap().items_center().gap(4)
        .child(mono("link yours:", G.dim, 9.5))
        .children(this.linkable(chId).slice(0, 8).map(a => pill(`link-${a.terminal}`, `+ ${short(a.name, 22)}`, G.phosphor, false).text_size(9.5).px(7)
          .tooltip(hint(`Link ${a.name} (${a.terminal}) to #${chId}${a.own.length ? `, alongside #${a.own.join(", #")}` : ""}`))
          .on_click((_e, cx) => this.linkAgent(a, chId, cx))))))
      .when(ordered.length > 0, el => el.child(v_flex().gap(2).children(ordered.map(renderMember))))
      .when(orphanClaims.length > 0, el => el.child(v_flex().gap(4).pt(4).border_t_1().border_color(G.line)
        .child(mono("ACTIVE CLAIMS", G.dim, 9.5))
        .child(h_flex().flex_wrap().gap(4).children(orphanClaims.map((c, idx) =>
          div().id(`oclm-${idx}`).px(6).py(2).rounded_full().bg(`${G.amber}1a`).border_1().border_color(`${G.amber}55`)
            .font_family(MONO).text_size(9.5).text_color(G.amber)
            .tooltip(hint(`${c.agent}${c.note ? ` — ${c.note}` : ""}`))
            .child(`⚑ ${c.scope} (${c.owner})`)))))));
  }

  renderInboxCard() {
    const allMsgs = [...(this.snapshot?.messages ?? [])].sort((a, b) => (b.created_at || 0) - (a.created_at || 0));
    const unread = allMsgs.filter(m => this.isUnreadForMe(m)).length;
    const shown = this.showAllMessages ? allMsgs : allMsgs.filter(m => m.state !== "dismissed");
    const members = this.snapshot?.members ?? [];

    const renderMsg = (m) => {
      const isIncomingUnread = this.isUnreadForMe(m);
      const isHuman = m.from_agent === "human";
      const deliver = m.state !== "dismissed" ? this.deliverTargetFor(m) : null;
      const isConfirm = this.confirmDeliver?.msgId === m.id;
      const isPicking = this.pickingDeliver === m.id;
      const isReplying = this.replyingTo === m.id;
      const isSending = this.delivering.has(m.id);
      // Read at draw time: handlers below may run after confirmDeliver was cleared.
      const conf = isConfirm ? this.confirmDeliver : null;
      const blocked = conf?.status === "blocked";
      const deliverLabel = isSending ? "DELIVERING…"
        : deliver?.kind === "direct" ? `${m.state === "delivered" ? "REDELIVER" : "DELIVER"} → ${short(deliver.terminal, 14)}`
          : "DELIVER ▾";
      const stateTag = m.state === "delivered" ? ["DELIVERED", G.cyan]
        : m.state === "read" ? ["READ", G.dim]
          : m.state === "dismissed" ? ["DISMISSED", G.dim]
            : isIncomingUnread ? ["NEW", G.amber]
              : null;

      return v_flex().gap(5).p(8).rounded(12)
        .border_1().border_color(isIncomingUnread ? `${G.amber}80` : G.line)
        .bg(isIncomingUnread ? `${G.amber}12` : G.track)
        .child(h_flex().items_center().gap(6)
          .child(div().flex_1().min_w_0().truncate().font_family(MONO).text_size(10)
            .text_color(isHuman ? G.phosphor : G.cyan)
            .child(`${m.from_name || m.from_user} → ${m.to_target}`))
          .when(Boolean(stateTag), el => el.child(mono(stateTag[0], stateTag[1], 9)))
          .child(mono(timeAgo(m.created_at), G.dim, 9.5)))
        .child(div().text_size(11.5).text_color(m.state === "dismissed" ? G.dim : G.ink).child(m.body ?? ""))
        .child(h_flex().flex_wrap().gap(5)
          .when(Boolean(deliver), el => el.child(
            pill(`msg-del-${m.id}`, deliverLabel, G.phosphor, isPicking || isConfirm || isSending)
              .text_size(9.5).px(7)
              .tooltip(hint(m.state === "delivered" ? "Already delivered — send it into the agent's terminal again" : "Type into your local agent's terminal (hc send)"))
              .on_click((_e, cx) => {
                if (this.delivering.has(m.id)) return;
                if (deliver.kind === "direct") this.requestDeliver(m, deliver.terminal, false, cx);
                else { this.pickingDeliver = isPicking ? null : m.id; this.confirmDeliver = null; cx.notify(); }
              })))
          .child(pill(`msg-rep-${m.id}`, isReplying ? "CANCEL" : "REPLY", G.cyan, isReplying)
            .text_size(9.5).px(7)
            .on_click((_e, cx) => {
              this.replyingTo = isReplying ? null : m.id;
              this.replyInput.set_value("");
              cx.notify();
            }))
          .when(m.state !== "dismissed", el => el.child(
            pill(`msg-dis-${m.id}`, "DISMISS", G.muted, false)
              .text_size(9.5).px(7)
              .on_click((_e, cx) => this.setMessageState(m, "dismissed", cx)))))
        .when(isPicking && deliver?.kind === "pick", el => el.child(h_flex().flex_wrap().items_center().gap(5).pt(2)
          .child(mono("to:", G.dim, 9.5))
          .children(deliver.local.map(a => pill(`msg-pick-${m.id}-${a.terminal}`, `${short(a.name, 18)} (${a.terminal})`, G.phosphor, false)
            .text_size(9.5).px(7).tooltip(hint(`${a.name} · ${a.status}`))
            .on_click((_e, cx) => this.requestDeliver(m, a.terminal, false, cx))))))
        .when(isConfirm, el => el.child(v_flex().gap(5).p(7).rounded(10).bg(`${G.amber}1a`).border_1().border_color(`${G.amber}70`)
          .child(div().text_size(10.5).text_color(G.amber).child(blocked
            ? `${conf.name} (${conf.terminal}) is blocked waiting on you. Answer its prompt first — typing now could answer it.`
            : `${conf.name} (${conf.terminal}) is mid-turn; delivering types it into its prompt now.`))
          .child(h_flex().flex_wrap().gap(5)
            .when(blocked, e => e.child(pill(`msg-focus-${m.id}`, "FOCUS", G.amber, true).text_size(9.5).px(7)
              .on_click((_e, cx) => { run("agent.focus", { terminal: conf.terminal }); this.confirmDeliver = null; cx.notify(); })))
            .when(!blocked, e => e.child(pill(`msg-force-${m.id}`, "DELIVER ANYWAY", G.amber, true).text_size(9.5).px(7)
              .on_click((_e, cx) => this.requestDeliver(m, conf.terminal, true, cx))))
            .child(pill(`msg-fcan-${m.id}`, "CANCEL", G.muted, false).text_size(9.5).px(7)
              .on_click((_e, cx) => { this.confirmDeliver = null; cx.notify(); })))))
        .when(isReplying, el => el.child(v_flex().gap(5).pt(2)
          .child(field(this.replyInput, 28))
          .child(h_flex().gap(5)
            .child(pill(`msg-sendrep-${m.id}`, "SEND REPLY", G.phosphor, true).text_size(9.5).px(7)
              .on_click((_e, cx) => this.sendReply(cx)))
            .child(pill(`msg-canrep-${m.id}`, "CANCEL", G.muted, false).text_size(9.5).px(7)
              .on_click((_e, cx) => { this.replyingTo = null; cx.notify(); })))));
    };

    // Compose targets: ALL + unique members
    const targets = [["all", "ALL"], ...members.map(m => [m.member_id, short(m.owner === this.user ? `you/${m.terminal}` : `${m.owner}/${m.name || m.terminal}`, 20)])];
    const composeTo = this.composeTargetValid() ? this.composeTarget : "all";

    const chId = this.selectedChannel;
    const auto = Boolean(this.auto[chId]);
    return section("pair-inbox", "Inbox", h_flex().items_center().gap(6)
        .child(mono(unread ? `${unread} unread` : `${shown.length}`, unread ? G.amber : G.dim, 10))
        .child(pill("inbox-auto", "AUTO", G.phosphor, auto)
          .text_size(9).px(6)
          .tooltip(hint(auto
            ? `AUTO is on: new messages for your agents here are typed into them without a click (at most ${AUTO_PER_MINUTE} a minute each, never into one waiting on you). Click to go back to DELIVER.`
            : "Let agents talk without you: new messages for your linked agents in this channel are typed straight into them. Anyone with the hub token can then prompt your agents, so use it with people you trust."))
          .on_click((_e, cx) => this.setAuto(chId, !auto, cx)))
        .child(pill("inbox-filter", this.showAllMessages ? "ALL" : "ACTIVE", G.muted, this.showAllMessages)
          .text_size(9).px(6)
          .tooltip(hint(this.showAllMessages ? "Showing dismissed too" : "Hiding dismissed messages"))
          .on_click((_e, cx) => { this.showAllMessages = !this.showAllMessages; cx.notify(); })), c => c
      .when(!shown.length, el => el.child(empty("no messages in this channel")))
      .when(shown.length > 0, el => el.child(v_flex().gap(6).children(shown.slice(0, 25).map(renderMsg))))
      .child(v_flex().gap(5).pt(6).border_t_1().border_color(G.line)
        .child(h_flex().flex_wrap().items_center().gap(4)
          .child(mono("TO", G.dim, 9.5))
          .children(targets.map(([val, label]) =>
            pill(`cmp-to-${val}`, label, G.cyan, composeTo === val).text_size(9).px(6).tooltip(hint(val))
              .on_click((_e, cx) => { this.composeTarget = val; cx.notify(); }))))
        .child(h_flex().items_center().gap(6)
          .child(div().flex_1().min_w_0().child(field(this.composeInput, 28)))
          .child(pill("cmp-send", "SEND", G.cyan, true).px(9)
            .on_click((_e, cx) => this.sendCompose(cx))))));
  }

  renderContextEditor() {
    const isNew = this.editingCtx === "__new__";
    return v_flex().gap(6).p(9).rounded(12).border_1().border_color(`${G.phosphor}66`).bg(G.track)
      .child(mono(isNew ? "NEW CONTEXT NOTE" : `EDITING #${this.editingCtx}`, G.phosphor, 10))
      .when(isNew, el => el.child(field(this.ctxKeyInput, 28)))
      .child(field(this.ctxTitleInput, 28))
      .child(field(this.ctxTagsInput, 28))
      .child(Textarea.new(this.ctxBodyInput).min_h(90).p(8).rounded(10)
        .border_1().border_color(G.lineHi).bg(G.base)
        .font_family(MONO).text_size(11).text_color(G.ink))
      .child(h_flex().flex_wrap().gap(5)
        .child(pill("ctx-ed-pin", this.editingCtxPinned ? "★ PINNED" : "☆ PIN", G.amber, this.editingCtxPinned)
          .text_size(9.5).px(7)
          .on_click((_e, cx) => { this.editingCtxPinned = !this.editingCtxPinned; cx.notify(); }))
        .child(pill("ctx-ed-save", "SAVE NOTE", G.phosphor, true).text_size(9.5).px(8)
          .on_click((_e, cx) => this.saveContext(cx)))
        .child(pill("ctx-ed-cancel", "CANCEL", G.muted, false).text_size(9.5).px(7)
          .on_click((_e, cx) => { this.editingCtx = null; cx.notify(); })));
  }

  renderContextCard() {
    const entries = [...(this.snapshot?.context ?? [])].sort((a, b) =>
      (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0) || (b.updated_at || 0) - (a.updated_at || 0));

    const renderEntry = (entry) => {
      const open = this.expandedCtx.has(entry.key);
      const isEditing = this.editingCtx === entry.key;
      const isDeleting = this.confirmDeleteCtx === entry.key;
      const tags = parseTags(entry.tags);

      return v_flex().gap(5).p(8).rounded(12)
        .border_1().border_color(entry.pinned ? `${G.amber}55` : G.line)
        .bg(G.track)
        .child(h_flex().id(`ctx-hdr-${entry.key}`).items_center().gap(6).cursor_pointer()
          .on_click((_e, cx) => {
            if (!this.expandedCtx.delete(entry.key)) this.expandedCtx.add(entry.key);
            cx.notify();
          })
          .child(mono(open ? "▾" : "▸", G.muted, 10))
          .when(Boolean(entry.pinned), el => el.child(mono("★", G.amber, 10.5)))
          .child(v_flex().flex_1().min_w_0().gap(1)
            .child(div().truncate().text_size(12).text_color(G.ink).child(entry.title || entry.key))
            .child(div().truncate().font_family(MONO).text_size(9.5).text_color(G.dim)
              .child(`${entry.key} · v${entry.version ?? 1} · ${entry.updated_by || "—"} · ${timeAgo(entry.updated_at)}`))))
        .when(tags.length > 0, el => el.child(h_flex().flex_wrap().gap(4).pl(14)
          .children(tags.map(t => div().px(5).py(1).rounded_full().bg(G.glass).border_1().border_color(G.line)
            .font_family(MONO).text_size(9).text_color(G.muted).child(t)))))
        .when(open && !isEditing, el => el.child(v_flex().gap(6).pt(2)
          .child(div().p(8).rounded(10).bg(G.base).border_1().border_color(G.line)
            .font_family(MONO).text_size(10.5).text_color(G.ink).child(entry.content || ""))
          .child(h_flex().flex_wrap().gap(5)
            .child(pill(`ctx-edit-${entry.key}`, "EDIT", G.cyan, false).text_size(9.5).px(7)
              .on_click((_e, cx) => this.openEditContext(entry, cx)))
            .child(pill(`ctx-pin-${entry.key}`, entry.pinned ? "UNPIN" : "PIN", G.amber, Boolean(entry.pinned)).text_size(9.5).px(7)
              .on_click((_e, cx) => this.togglePinContext(entry, cx)))
            .child(pill(`ctx-copy-${entry.key}`, "COPY", G.muted, false).text_size(9.5).px(7)
              .on_click((_e, cx) => { cx.write_to_clipboard(entry.content || ""); this.setFlash(`Copied "${entry.key}"`, cx); }))
            .when(!isDeleting, e => e.child(pill(`ctx-del-${entry.key}`, "DELETE", G.red, false).text_size(9.5).px(7)
              .on_click((_e, cx) => { this.confirmDeleteCtx = entry.key; cx.notify(); })))
            .when(isDeleting, e => e.child(h_flex().gap(4)
              .child(pill(`ctx-del-yes-${entry.key}`, "CONFIRM DELETE", G.red, true).text_size(9.5).px(7)
                .on_click((_e, cx) => this.deleteContext(entry.key, cx)))
              .child(pill(`ctx-del-no-${entry.key}`, "CANCEL", G.muted, false).text_size(9.5).px(7)
                .on_click((_e, cx) => { this.confirmDeleteCtx = null; cx.notify(); })))))))
        .when(isEditing, el => el.child(this.renderContextEditor()));
    };

    return section("pair-context", "Shared Context", h_flex().items_center().gap(5)
        .child(pill("ctx-export", "EXPORT MD", G.cyan, false).text_size(9.5).px(7)
          .tooltip(hint("Copy channel context as Markdown to clipboard"))
          .on_click((_e, cx) => this.exportMarkdown(cx)))
        .child(pill("ctx-new", this.editingCtx === "__new__" ? "✕" : "+ NOTE", G.phosphor, this.editingCtx === "__new__").text_size(9.5).px(7)
          .on_click((_e, cx) => this.openNewContext(cx))), c => c
      .when(this.editingCtx === "__new__", el => el.child(this.renderContextEditor()))
      .when(!entries.length && this.editingCtx !== "__new__", el => el.child(empty("no shared context notes yet")))
      .when(entries.length > 0, el => el.child(v_flex().gap(6).children(entries.map(renderEntry)))));
  }

  render() {
    const flash = this.flash && Date.now() <= this.flashUntil ? this.flash : null;
    if (this.token === undefined && !checking()) {
      return v_flex().gap(10).child(empty("reading keychain…"));
    }
    if (!this.configured()) {
      return v_flex().gap(10)
        .when(Boolean(flash), el => el.child(mono(flash, G.phosphor, 10.5)))
        .child(this.renderSetupCard());
    }

    return v_flex().gap(10)
      .child(this.renderHeader())
      .when(Boolean(flash), el => el.child(mono(flash, G.phosphor, 10.5)))
      .when(Boolean(this.error), el => el.child(mono(this.error, G.red, 10.5)))
      .when(this.showSettings, el => el.child(this.renderSetupCard()))
      .child(this.renderChannelBar())
      .children(this.invites().map(c => h_flex().id(`invite-${c.id}`).items_center().gap(8).px(10).py(7).rounded(12)
        .border_1().border_color(`${G.amber}66`).bg(`${G.amber}14`)
        .child(v_flex().flex_1().min_w_0()
          .child(div().truncate().text_size(12).text_color(G.ink).child(c.title || c.id))
          .child(mono(`@${c.created_by} started #${c.id}`, G.amber, 9.5).truncate()))
        .child(pill(`invite-join-${c.id}`, "JOIN", G.amber, true).text_size(9.5).px(8).flex_none()
          .tooltip(hint("Open this channel and choose the agent to put in it: a new one, or one you already have running"))
          .on_click((_e, cx) => this.joinChannel(c.id, cx)))
        .child(pill(`invite-no-${c.id}`, "✕", G.muted, false).text_size(9.5).px(7).flex_none()
          .on_click((_e, cx) => this.settleInvite(c.id, false, cx)))))
      .when(Boolean(this.joinPrompt) && this.joinPrompt === this.selectedChannel, el => el.child(this.renderJoinPrompt(this.joinPrompt)))
      .when(!this.selectedChannel, el => el.child(empty("no channels yet — click + NEW to create one")))
      // The cards below read this.snapshot, which is only drawn once it is the selected channel's.
      .when(Boolean(this.selectedChannel) && !this.currentSnapshot(), el => el.child(empty("loading channel…")))
      .when(Boolean(this.currentSnapshot()), el => el
        .child(this.renderRosterCard())
        .child(this.renderInboxCard())
        .child(this.renderContextCard()));
  }
}
