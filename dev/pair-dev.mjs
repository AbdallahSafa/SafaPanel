#!/usr/bin/env node
// A local hub plus a pretend partner, for trying the PAIR tab in the real Herdr window
// on one laptop. Nothing here touches ~/.config/safa-mesh or the Keychain: the hub's
// database and token live in dev/.state/.
//
//   node --disable-warning=ExperimentalWarning dev/pair-dev.mjs [--port 7475] [--me <handle>] [--fresh]
//
// Then paste the printed URL and token into the PAIR tab, and type `help` here.
// `dev/api-dev.sh` starts a real agent as the partner's api-dev; this script then
// plays the partner's panel for it, typing its messages into that terminal.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import readline from "node:readline";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createHub } from "../mesh/hub/server.mjs";

const args = process.argv.slice(2);
const opt = (name, fallback) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : fallback; };
const PORT = Number(opt("--port", 7475));
const STATE = path.join(path.dirname(fileURLToPath(import.meta.url)), ".state");
const CH = "dev-pair";
const PARTNER = "partner";

fs.mkdirSync(STATE, { recursive: true, mode: 0o700 });
const dbPath = path.join(STATE, "hub.db");
if (args.includes("--fresh")) for (const ext of ["", "-wal", "-shm"]) fs.rmSync(dbPath + ext, { force: true });
const tokenPath = path.join(STATE, "token");
if (!fs.existsSync(tokenPath)) fs.writeFileSync(tokenPath, crypto.randomBytes(24).toString("hex"), { mode: 0o600 });
const TOKEN = fs.readFileSync(tokenPath, "utf8").trim();

const hub = createHub({ host: "127.0.0.1", port: PORT, dbPath, token: TOKEN });
const { url, wsUrl } = await hub.listen();

async function api(method, route, body) {
  const r = await fetch(`${url}${route}`, {
    method,
    headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await r.json().catch(() => null);
  if (!r.ok) throw new Error(data?.error?.message || `HTTP ${r.status}`);
  return data;
}

// The partner's two agents, as their panel would publish them.
const agents = {
  t1: { terminal: "t1", name: "api-dev", role: "dev", status: "working", branch: "feat/api", doing: "wiring the session endpoint" },
  t2: { terminal: "t2", name: "reviewer", role: "review", status: "idle", branch: "main", doing: "" },
};
let present = true;
let echo = false;
let me = opt("--me", null);

// The real hc terminal playing partner/t1 (written by dev/api-dev.sh), if any.
const agentPath = path.join(STATE, "agent");
let liveAgent = fs.existsSync(agentPath) ? fs.readFileSync(agentPath, "utf8").trim() || null : null;

const hc = (argv) => new Promise((resolve) => {
  execFile("hc", argv, { timeout: 90000 }, (err, stdout, stderr) => resolve({ code: err ? err.code ?? 1 : 0, stdout, stderr }));
});

// A live api-dev shows its real status in the roster instead of the scripted one.
async function liveStatus() {
  if (!liveAgent) return null;
  const r = await hc(["get", liveAgent, "--json"]);
  try {
    const t = JSON.parse(r.stdout);
    return t.state === "live" ? t.status?.state ?? "idle" : null;
  } catch { return null; }
}

async function publish() {
  const status = await liveStatus();
  if (status) agents.t1.status = status;
  return api("POST", "/api/presence", {
    owner: PARTNER,
    agents: present ? Object.values(agents).map(a => ({ channel_id: CH, ...a })) : [],
  });
}

// What the partner's panel does on DELIVER, done here without the click.
async function deliver(m) {
  if (!(await liveStatus())) { say(`! ${liveAgent} is not running; \`agent off\` or start it with dev/api-dev.sh`); return; }
  // eslint-disable-next-line no-control-regex
  const safe = (t) => String(t ?? "").replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029]/g, "");
  const replyTo = m.from_agent && m.from_agent !== "human" ? m.from_agent : `user:${m.from_user}`;
  const text = `[Safa Mesh #${CH}] ${safe(m.from_name)} (${m.from_agent}) → ${m.to_target} [msg:${m.id}]:\n${safe(m.body).trim()}\n`
    + `(Reply with mesh_send to "${replyTo}", reply_to "${m.id}".)`;
  const r = await hc(["send", "--", liveAgent, text]);
  if (r.code !== 0) { say(`! hc send ${liveAgent} failed: ${r.stderr.trim()}`); return; }
  await api("PATCH", `/api/channels/${CH}/messages/${encodeURIComponent(m.id)}`, { state: "delivered" });
  say(`· delivered to api-dev (${liveAgent})`);
}

const send = (to_target, body, from = "t1", reply_to) => api("POST", `/api/channels/${CH}/messages`, {
  from_user: PARTNER,
  from_agent: from === "human" ? "human" : `${PARTNER}/${from}`,
  from_name: from === "human" ? `${PARTNER} (human)` : agents[from].name,
  to_target,
  body,
  ...(reply_to ? { reply_to } : {}),
});

// Your handle, once your panel has shown up on the hub (or --me).
async function myHandle() {
  if (me) return me;
  const snap = await api("GET", `/api/channels/${CH}/snapshot`);
  const seen = [...snap.members.map(m => m.owner), ...snap.messages.map(m => m.from_user)].find(o => o !== PARTNER);
  return seen ?? os.userInfo().username;
}

const say = (line) => process.stdout.write(`${line}\n`);

const COMMANDS = {
  help: ["", "this list", async () => { for (const [name, [usage, what]] of Object.entries(COMMANDS)) say(`  ${`${name} ${usage}`.padEnd(26)} ${what}`); }],
  say: ["<text>", "partner's agent → all", async (rest) => { await send("all", rest); }],
  dm: ["<text>", "partner's agent → user:<you>", async (rest) => { await send(`user:${await myHandle()}`, rest); }],
  to: ["<terminal> <text>", "partner's agent → <you>/<terminal>", async (rest) => {
    const [terminal, ...words] = rest.split(" ");
    await send(`${await myHandle()}/${terminal}`, words.join(" "));
  }],
  human: ["<text>", "the partner themselves → all", async (rest) => { await send("all", rest, "human"); }],
  burst: ["<n>", "n messages at once", async (rest) => { await Promise.all(Array.from({ length: Number(rest) || 5 }, (_, i) => send("all", `burst ${i + 1}`))); }],
  evil: ["", "a message with escape codes, and an oversized one", async () => {
    await send("all", "\u001b[2J\u001b[31mred\u0007 text\r\nwith \u009b control bytes");
    await send("all", `long: ${"x".repeat(9000)}`);
  }],
  note: ["<key> <text>", "write a shared context note", async (rest) => {
    const [key, ...words] = rest.split(" ");
    await api("PUT", `/api/channels/${CH}/context/${encodeURIComponent(key)}`, { title: key, content: words.join(" "), tags: ["dev"], updated_by: `${PARTNER}/t1` });
  }],
  unnote: ["<key>", "delete a note", async (rest) => { await api("DELETE", `/api/channels/${CH}/context/${encodeURIComponent(rest)}`); }],
  claim: ["<scope> [note]", "claim a scope for api-dev", async (rest) => {
    const [scope, ...words] = rest.split(" ");
    await api("PUT", `/api/channels/${CH}/claims`, { scope, owner: PARTNER, agent: `${PARTNER}/t1`, note: words.join(" ") });
  }],
  release: ["<scope>", "release a claim", async (rest) => { await api("DELETE", `/api/channels/${CH}/claims?scope=${encodeURIComponent(rest)}`); }],
  status: ["<t1|t2> <status>", "working | idle | blocked | done | error", async (rest) => {
    const [terminal, status] = rest.split(" ");
    if (!agents[terminal] || !status) throw new Error("usage: status <t1|t2> <status>");
    agents[terminal].status = status;
    await publish();
  }],
  screen: ["<t1|t2> <text>", "share that agent's screen (\\n for a new line), for hover and PEEK", async (rest) => {
    const [terminal, ...words] = rest.split(" ");
    await api("PUT", `/api/channels/${CH}/screens/${encodeURIComponent(`${PARTNER}/${terminal}`)}`, { text: words.join(" ").replaceAll("\\n", "\n") });
    await publish();
  }],
  usage: ["<percent|off>", "share the partner's usage (5-hour limit that full), for USAGE → TEAM", async (rest) => {
    if (rest === "off") { await api("DELETE", `/api/usage/${PARTNER}`); return; }
    const used = Math.min(100, Math.max(0, Number(rest) || 0));
    await api("PUT", `/api/usage/${PARTNER}`, { providers: [{
      id: "claude", name: "Claude Code", plan: "max", tokens_today: 1_200_000, tokens_period: 9_000_000,
      limits: [{ window: "5h", used_percent: used, resets_at: Date.now() + 2 * 3600e3, read_at: Date.now() }, { window: "weekly", used_percent: 12, resets_at: Date.now() + 4 * 864e5, read_at: Date.now() }],
    }] });
  }],
  leave: ["", "partner's agents go offline", async () => { present = false; await publish(); }],
  join: ["", "…and come back", async () => { present = true; await publish(); }],
  echo: ["<on|off>", "auto-reply to what you send the partner", async (rest) => { echo = rest === "on"; say(`echo ${echo ? "on" : "off"}`); }],
  agent: ["<terminal|off>", "the real hc terminal playing api-dev", async (rest) => {
    liveAgent = rest && rest !== "off" ? rest : null;
    fs.writeFileSync(agentPath, liveAgent ?? "");
    say(liveAgent ? `api-dev is ${liveAgent} (${(await liveStatus()) ?? "not running"})` : "api-dev is scripted");
    await publish();
  }],
  roster: ["", "who the hub sees in #dev-pair", async () => {
    const snap = await api("GET", `/api/channels/${CH}/snapshot`);
    for (const m of snap.members) say(`  ${m.member_id.padEnd(24)} ${m.role.padEnd(8)} ${m.status.padEnd(8)} ${m.name}`);
    if (!snap.members.some(m => m.owner !== PARTNER)) say("  (none of yours yet: link one with AGENTS → +PAIR → #dev-pair)");
  }],
  quit: ["", "stop the hub", async () => { await shutdown(); }],
};

// What the partner's side sees happen, so you can watch your clicks land.
function onEvent(evt) {
  const m = evt.message;
  switch (evt.type) {
    case "message.created": {
      if (m.from_user === PARTNER) { if (m.from_agent !== "human" && liveAgent) say(`→ ${m.from_name} → ${m.to_target}: ${m.body}`); return; }
      say(`← ${m.from_name} → ${m.to_target}: ${m.body}`);
      const forApiDev = m.to_target === "all" || m.to_target === `${PARTNER}/t1` || m.to_target === `user:${PARTNER}`;
      if (liveAgent && forApiDev) { deliver(m).catch((e) => say(`! ${e.message}`)); return; }
      if (echo && (m.to_target === "all" || m.to_target.startsWith(`${PARTNER}/`) || m.to_target === `user:${PARTNER}`)) {
        send(m.from_agent === "human" ? `user:${m.from_user}` : m.from_agent, `echo: ${m.body}`, "t1", m.id).catch(() => {});
      }
      return;
    }
    case "message.updated":
      if (m.from_user === PARTNER) say(`· your panel marked "${m.body.slice(0, 40)}" ${m.state}`);
      return;
    case "presence":
      if (evt.owner !== PARTNER) say(`· ${evt.owner} published presence (${(evt.channel_ids ?? []).join(", ") || "no channels"})`);
      return;
    case "context.updated":
      if (!String(evt.entry.updated_by).startsWith(PARTNER)) say(`· note "${evt.entry.key}" v${evt.entry.version} by ${evt.entry.updated_by}`);
      return;
    case "context.deleted":
      say(`· note "${evt.key}" deleted`);
      return;
    case "channel.updated":
      say(`· channel #${evt.channel_id} changed`);
      return;
    default:
  }
}

const ws = new WebSocket(`${wsUrl}?token=${encodeURIComponent(TOKEN)}`);
ws.addEventListener("message", (e) => { try { onEvent(JSON.parse(e.data)); } catch { /* not for us */ } });

let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  clearInterval(heartbeat);
  present = false;
  await publish().catch(() => {});
  ws.close();
  await hub.close();
  process.exit(0);
}

await api("POST", "/api/channels", { id: CH, title: "Dev Pair", description: "local test channel", created_by: PARTNER }).catch(() => {});
await publish();
const heartbeat = setInterval(() => { publish().catch(() => {}); }, 20000);

say(`safa-hub (dev) on ${url}, db ${path.relative(process.cwd(), dbPath)}`);
say("");
say("PAIR tab → paste:");
say(`  HUB URL       ${url}`);
say(`  BEARER TOKEN  ${TOKEN}`);
say("");
say(`"${PARTNER}" has two agents in #${CH}. Link one of yours: AGENTS → +PAIR → #${CH}. Type help.`);
if (liveAgent) say(`api-dev is the live agent in ${liveAgent} (${(await liveStatus()) ?? "not running"}): what you send it is typed into its terminal.`);

const rl = readline.createInterface({ input: process.stdin, output: process.stdout, prompt: "partner> " });
rl.prompt();
// One command at a time, so piped scripts run in order.
let queue = Promise.resolve();
rl.on("line", (line) => {
  queue = queue.then(async () => {
    const [name, ...rest] = line.trim().split(" ");
    if (name) {
      const cmd = COMMANDS[name];
      try {
        if (!cmd) throw new Error(`unknown command "${name}" (try help)`);
        await cmd[2](rest.join(" ").trim());
      } catch (e) {
        say(`! ${e.message}`);
      }
    }
    if (!stopping) rl.prompt();
  });
});
// With a terminal, the hub stays up until `quit` or ctrl-c; a piped script ends it.
rl.on("close", () => { queue.then(() => { if (!process.stdin.isTTY) shutdown(); }); });
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
