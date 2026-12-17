// PAIR tab driven headlessly: the real pair.js against a real in-memory hub, with Herdr
// stubbed (dev/stubs) and a partner played over the hub's REST API.
//   node --disable-warning=ExperimentalWarning --import ./dev/register.mjs --test dev/pair.test.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import { createHub } from "../mesh/hub/server.mjs";
import { PairTab } from "../mods/safa-panel/pair.js";
import { fake } from "./stubs/herdr.mjs";
import { makeCx, until, texts, find, click } from "./harness.mjs";

const TOKEN = "dev-test-token-0123456789";
const CH = "dev-pair";
const KEY = "safa-panel/safa-mesh-token";

let hub;
let url;
let tab;
let cx;

// The partner's laptop: plain REST calls as another user.
async function partner(method, route, body) {
  const r = await fetch(`${url}${route}`, {
    method,
    headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await r.json();
  assert.ok(r.ok, `${method} ${route} → ${r.status} ${JSON.stringify(data)}`);
  return data;
}

const partnerSays = (to_target, body) => partner("POST", `/api/channels/${CH}/messages`, {
  from_user: "partner", from_agent: "partner/t1", from_name: "api-dev", to_target, body,
}).then(r => r.message);

const agent = (address, over = {}) => ({
  address, state: "live", name: `agent-${address}`, title: "", status: "idle",
  labels: { "safa.mesh": CH }, program: { name: "claude", agent: "claude" }, ...over,
});

async function startHub() {
  hub = createHub({ host: "127.0.0.1", port: 0, token: TOKEN });
  url = (await hub.listen()).url;
  await partner("POST", "/api/channels", { id: CH, title: "Dev Pair", created_by: "partner" });
}

// Fills the setup card and clicks CONNECT, as a person would.
async function connect() {
  tab = new PairTab();
  cx = makeCx();
  tab.start(cx);
  await until(() => tab.token !== undefined, "keychain read");
  tab.urlInput.set_value(url);
  tab.userInput.set_value("safa");
  tab.tokenInput.set_value(TOKEN);
  click(tab, "mesh-connect", cx);
  await until(() => tab.conn === "live" && tab.currentSnapshot(), "WS live");
}

const inbox = () => tab.currentSnapshot()?.messages ?? [];

describe("PAIR tab", () => {
  before(startHub);
  after(() => hub.close());

  beforeEach(() => {
    localStorage.clear();
    fake.reset();
    fs.rmSync(path.join(fake.home, ".config"), { recursive: true, force: true });
  });
  afterEach(() => tab?.close());

  it("connects from the setup card and keeps the token out of files", async () => {
    await connect();
    assert.equal(fake.keychain.get(KEY), TOKEN);
    assert.equal(localStorage.getItem("mesh.url"), url);
    const cfg = JSON.parse(fs.readFileSync(path.join(fake.home, ".config/safa-mesh/config.json"), "utf8"));
    assert.deepEqual(cfg, { url, user: "safa" });
    assert.ok(texts(tab.render()).includes("WS LIVE"));
    assert.equal(tab.selectedChannel, CH);
  });

  it("keeps the token in config.json where there is no Keychain (Windows, Linux)", async () => {
    fake.noKeychain = true;
    await connect();
    const cfgPath = path.join(fake.home, ".config/safa-mesh/config.json");
    assert.deepEqual(JSON.parse(fs.readFileSync(cfgPath, "utf8")), { url, user: "safa", token: TOKEN });
    assert.equal(tab.configError, null);

    // A restarted panel finds it again.
    tab.close();
    tab = new PairTab();
    tab.start(cx);
    await until(() => tab.conn === "live", "reconnect from the saved file");

    click(tab, "mesh-settings", cx);
    click(tab, "mesh-forget", cx);
    await until(() => !("token" in JSON.parse(fs.readFileSync(cfgPath, "utf8"))), "token removed from the file");
    assert.equal(tab.configured(), false);
  });

  it("keeps a token already in config.json current (the hub host reads it there)", async () => {
    const cfgPath = path.join(fake.home, ".config/safa-mesh/config.json");
    fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
    fs.writeFileSync(cfgPath, JSON.stringify({ url: "http://127.0.0.1:1", user: "safa", token: "old" }));
    localStorage.setItem("mesh.url", "http://127.0.0.1:1");
    await connect();
    assert.equal(JSON.parse(fs.readFileSync(cfgPath, "utf8")).token, TOKEN);
    assert.equal(fake.keychain.get(KEY), TOKEN);
  });

  it("rejects a wrong token without saving it", async () => {
    tab = new PairTab();
    cx = makeCx();
    tab.start(cx);
    await until(() => tab.token !== undefined, "keychain read");
    tab.urlInput.set_value(url);
    tab.tokenInput.set_value("not-the-token");
    click(tab, "mesh-connect", cx);
    await until(() => tab.configError, "config error");
    assert.match(tab.configError, /401/);
    assert.equal(fake.keychain.size, 0);
    assert.equal(tab.configured(), false);
  });

  it("publishes only terminals linked to a channel", async () => {
    fake.terminals = [agent("t7"), agent("t8", { labels: {} }), agent("t9", { state: "exited" })];
    await connect();
    await until(() => tab.currentSnapshot().members.length === 1, "own agent in roster");
    assert.deepEqual(tab.currentSnapshot().members.map(m => m.member_id), ["safa/t7"]);
  });

  it("shows a partner message live and DELIVERs it into the linked agent", async () => {
    fake.terminals = [agent("t7")];
    await connect();
    const msg = await partnerSays("all", "can you take \u001b[31mauth\u0007?");
    await until(() => inbox().some(m => m.id === msg.id), "message over WS");

    assert.equal(tab.unreadCount(), 1);
    assert.equal(fake.notifications.length, 1);
    assert.match(fake.notifications[0].title, /#dev-pair · api-dev/);
    assert.ok(texts(tab.render()).includes("NEW"));

    click(tab, `msg-del-${msg.id}`, cx);
    await until(() => inbox().find(m => m.id === msg.id)?.state === "delivered", "delivered state");

    assert.equal(fake.hcCalls.length, 1);
    const [verb, dashes, terminal, text] = fake.hcCalls[0];
    assert.deepEqual([verb, dashes, terminal], ["send", "--", "t7"]);
    assert.match(text, /^\[Safa Mesh #dev-pair\] api-dev \(partner\/t1\) → all \[msg:/);
    assert.ok(text.includes("can you take [31mauth?"), "control characters are stripped");
    assert.ok(text.includes(`mesh_send to "partner/t1", reply_to "${msg.id}"`));
    const onHub = await partner("GET", `/api/channels/${CH}/messages?limit=100`);
    assert.equal(onHub.messages.find(m => m.id === msg.id).state, "delivered");
    assert.equal(tab.unreadCount(), 0);
  });

  it("never types into a blocked agent or a plain shell", async () => {
    fake.terminals = [agent("t7", { status: "blocked" })];
    await connect();
    const msg = await partnerSays("safa/t7", "ping");
    await until(() => inbox().some(m => m.id === msg.id), "message over WS");

    click(tab, `msg-del-${msg.id}`, cx);
    assert.equal(tab.confirmDeliver?.status, "blocked");
    assert.equal(find(tab.render(), `msg-force-${msg.id}`), null, "no DELIVER ANYWAY while blocked");
    click(tab, `msg-focus-${msg.id}`, cx);
    assert.deepEqual(fake.runs.at(-1), ["agent.focus", { terminal: "t7" }]);

    fake.terminals = [agent("t7", { status: undefined, program: { name: "zsh" } })];
    click(tab, `msg-del-${msg.id}`, cx);
    assert.match(tab.error, /isn't an agent terminal/);
    assert.equal(fake.hcCalls.length, 0);
  });

  it("asks before delivering to a working agent, then delivers on confirm", async () => {
    fake.terminals = [agent("t7", { status: "working" })];
    await connect();
    const msg = await partnerSays("user:safa", "status?");
    await until(() => inbox().some(m => m.id === msg.id), "message over WS");

    click(tab, `msg-del-${msg.id}`, cx);
    assert.equal(fake.hcCalls.length, 0);
    click(tab, `msg-force-${msg.id}`, cx);
    await until(() => fake.hcCalls.length === 1, "hc send");
  });

  it("REPLY answers the sending agent as the human and marks the original read", async () => {
    await connect();
    const msg = await partnerSays("user:safa", "which branch?");
    await until(() => inbox().some(m => m.id === msg.id), "message over WS");

    click(tab, `msg-rep-${msg.id}`, cx);
    tab.replyInput.set_value("feat/auth");
    tab.replyInput.submit(cx);
    await until(() => inbox().find(m => m.id === msg.id)?.state === "read", "original marked read");

    const onHub = await partner("GET", `/api/channels/${CH}/messages?limit=100`);
    const reply = onHub.messages.find(m => m.reply_to === msg.id);
    assert.equal(reply.to_target, "partner/t1");
    assert.equal(reply.from_agent, "human");
    assert.equal(reply.body, "feat/auth");
  });

  it("draws the partner's agents, claims and context notes as they change", async () => {
    await connect();
    await partner("POST", "/api/presence", {
      owner: "partner",
      agents: [{ channel_id: CH, terminal: "t1", name: "api-dev", role: "dev", status: "working", branch: "feat/api", doing: "wiring sessions" }],
    });
    await partner("PUT", `/api/channels/${CH}/claims`, { scope: "src/auth/*", owner: "partner", agent: "partner/t1", note: "mine" });
    await partner("PUT", `/api/channels/${CH}/context/api-contract`, { title: "API contract", content: "POST /session", updated_by: "partner/t1" });

    await until(() => {
      const snap = tab.currentSnapshot();
      return snap.members.some(m => m.member_id === "partner/t1") && snap.claims.length && snap.context.length;
    }, "roster, claim and note");
    const drawn = texts(tab.render());
    for (const want of ["api-dev", "@partner", "⎇ feat/api", "⚑ src/auth/*", "API contract"]) {
      assert.ok(drawn.includes(want), `render shows "${want}"`);
    }
  });

  it("falls back to polling when the hub goes away", async () => {
    await connect();
    await hub.close();
    try {
      await until(() => tab.conn === "polling", "polling state");
      assert.ok(texts(tab.render()).includes("POLL"));
    } finally {
      await startHub();
    }
  });
});
