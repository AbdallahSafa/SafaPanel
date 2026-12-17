// LINEAR tab's open-in-panel, picking and START driven headlessly: the real linear.js and
// pair.js against a real in-memory hub, with Herdr stubbed (dev/stubs) and Linear's API faked.
//   node --disable-warning=ExperimentalWarning --import ./dev/register.mjs --test dev/linear.test.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import { createHub } from "../mesh/hub/server.mjs";
import { PairTab } from "../mods/safa-panel/pair.js";
import { LinearTab, workChannelId } from "../mods/safa-panel/linear.js";
import { fake } from "./stubs/herdr.mjs";
import { makeCx, until, texts, find, click } from "./harness.mjs";

const TOKEN = "dev-linear-token-0123456789";
const ISSUES = [
  { id: "u-412", identifier: "ENG-412", title: "Session refresh", url: "https://linear.app/acme/issue/ENG-412", priority: 2, state: { name: "Todo", type: "unstarted" }, assignee: null },
  { id: "u-415", identifier: "ENG-415", title: "Token rotation", url: "https://linear.app/acme/issue/ENG-415", priority: 3, state: { name: "Todo", type: "unstarted" }, assignee: null },
];
const FULL = { "ENG-412": "Refresh the session cookie.\n\nSecond paragraph.", "ENG-415": "Rotate tokens nightly." };

let hub, url, pair, tab, cx, asked, moved, readOnlyKey;
const realFetch = globalThis.fetch;

async function partner(method, route, body) {
  const r = await realFetch(`${url}${route}`, { method, headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  return r.json();
}

// Linear's GraphQL endpoint: the two queries the tab makes for an opened or picked issue.
function linear(body) {
  const { query, variables } = JSON.parse(body);
  asked.push(variables);
  const full = (i) => ({ ...i, description: FULL[i.identifier], priorityLabel: "High", branchName: `feat/${i.identifier.toLowerCase()}`, updatedAt: "2026-12-01T10:00:00Z", project: null, labels: { nodes: [{ name: "auth" }] }, comments: { nodes: [{ body: "Looks right to me", createdAt: "2026-12-02T10:00:00Z", user: { displayName: "Dana" } }] } });
  if (query.includes("issueUpdate")) {
    if (readOnlyKey) return { errors: [{ message: "forbidden", extensions: { code: "FORBIDDEN", userPresentableMessage: "This key can only read." } }] };
    moved.push(variables);
    return { data: { issueUpdate: { success: true, issue: { identifier: ISSUES.find(i => i.id === variables.id).identifier, state: { name: "In Progress", type: "started" } } } } };
  }
  if (query.includes("issue(id:")) return { data: { issue: full(ISSUES.find(i => i.identifier === variables.id)) } };
  const team = { id: "T1", states: { nodes: [{ id: "st-review", name: "In Review", type: "started", position: 3 }, { id: "st-prog", name: "In Progress", type: "started", position: 2 }, { id: "st-todo", name: "Todo", type: "unstarted", position: 1 }] } };
  return { data: { issues: { nodes: ISSUES.filter(i => variables.ids.includes(i.id)).map(i => ({ ...full(i), team })) } } };
}

function open() {
  tab = new LinearTab(pair);
  tab.clis = ["claude", "codex"];
  tab.sessions[tab.account()] = { key: "lin_api_x", org: "Acme", teams: [{ id: "T1", key: "ENG", name: "Eng" }], issues: { "T1:false": { nodes: structuredClone(ISSUES), pageInfo: { hasNextPage: false } } }, error: null };
}

async function connect() {
  pair = new PairTab();
  pair.start(cx);
  await until(() => pair.token !== undefined, "keychain read");
  pair.urlInput.set_value(url);
  pair.userInput.set_value("safa");
  pair.tokenInput.set_value(TOKEN);
  click(pair, "mesh-connect", cx);
  await until(() => pair.conn === "live", "WS live");
}

describe("LINEAR tab: open, pick, START", () => {
  before(() => {
    globalThis.fetch = (u, init) => (String(u).startsWith("https://api.linear.app")
      ? Promise.resolve(new Response(JSON.stringify(linear(init.body)), { status: 200 }))
      : realFetch(u, init));
  });
  after(() => { globalThis.fetch = realFetch; });

  // A hub of its own for each test: channels outlive a test otherwise.
  beforeEach(async () => {
    hub = createHub({ host: "127.0.0.1", port: 0, token: TOKEN });
    url = (await hub.listen()).url;
    localStorage.clear();
    fake.reset();
    fake.spaces = [{ id: "s1", active: true, name: "eng", folder: "/code/app", branch: "main" }];
    fs.rmSync(path.join(fake.home, ".config"), { recursive: true, force: true });
    asked = [];
    moved = [];
    readOnlyKey = false;
    cx = makeCx();
    pair = new PairTab();
  });
  afterEach(() => { pair?.close(); return hub.close(); });

  it("names a set of issues' channel the same way whatever the order", () => {
    assert.equal(workChannelId(["ENG-412"]), "eng-412");
    assert.equal(workChannelId(["ENG-415", "ROB-7", "ENG-412"]), "eng-412-415-rob-7");
    const many = Array.from({ length: 30 }, (_, i) => `ENG-${1000 + i}`);
    assert.match(workChannelId(many), /^[a-z0-9][a-z0-9_-]{0,47}$/);
    assert.equal(workChannelId(many), workChannelId([...many].reverse()));
    assert.notEqual(workChannelId(many), workChannelId(many.slice(1)));
  });

  it("opens an issue in the panel on a click, and in the browser from ↗", async () => {
    open();
    assert.ok(!texts(tab.render()).includes("Second paragraph."));
    click(tab, "iss-ENG-412", cx);
    await until(() => tab.details["ENG-412"]?.issue, "issue fetched");
    const shown = texts(tab.render());
    for (const t of ["Refresh the session cookie.", "Second paragraph.", "auth", "Looks right to me", "⎇ feat/eng-412"]) assert.ok(shown.includes(t), t);
    click(tab, "iss-ENG-412", cx);
    assert.ok(!texts(tab.render()).includes("Second paragraph."), "a second click closes it");
    assert.equal(asked.length, 1);
    assert.ok(find(tab.render(), "iss-open-ENG-412"));
  });

  it("picks with the box or a modified click, and offers no channel without a hub", async () => {
    open();
    assert.equal(find(tab.render(), "lin-start"), null);
    click(tab, "iss-sel-ENG-412", cx);
    find(tab.render(), "iss-ENG-415").click({ modifiers: { platform: true } }, cx);
    assert.deepEqual([...tab.selected.keys()], ["ENG-412", "ENG-415"]);
    assert.equal(tab.expanded, null, "a modified click doesn't open the row");
    assert.ok(texts(tab.render()).includes("2 picked"));
    assert.equal(find(tab.render(), "lin-channel"), null);

    // Without a hub the agent still starts, with the issues in its task.
    click(tab, "lin-start", cx);
    await until(() => fake.runs.some(([c]) => c === "tab.new"), "agent tab opened");
    const [, args] = fake.runs.find(([c]) => c === "tab.new");
    assert.deepEqual(args.argv, ["claude"]);
    assert.equal(args.folder, "/code/app");
    assert.match(args.task, /ENG-412 Session refresh[\s\S]*Refresh the session cookie\.[\s\S]*ENG-415/);
    await until(() => !tab.starting, "started");
    assert.deepEqual(moved, [{ id: "u-412", state: "st-prog" }, { id: "u-415", state: "st-prog" }], "to the team's first started state");
    assert.ok(texts(tab.render()).includes("In progress".toUpperCase()), "the rows are under In Progress now");
  });

  it("says so when the key can't move an issue, and still starts the agent", async () => {
    open();
    readOnlyKey = true;
    click(tab, "iss-sel-ENG-412", cx);
    click(tab, "lin-start", cx);
    await until(() => !tab.starting && fake.runs.some(([c]) => c === "tab.new"), "started");
    assert.match(tab.startError, /not moved to In Progress — ENG-412: No access: This key can only read\./);
  });

  it("leaves Linear alone for CHANNEL ONLY", async () => {
    await connect();
    open();
    click(tab, "iss-sel-ENG-412", cx);
    click(tab, "lin-channel", cx);
    await until(() => tab.selected.size === 0, "channel made");
    assert.deepEqual(moved, []);
    assert.equal(fake.runs.some(([c]) => c === "tab.new"), false);
  });

  it("starts a channel with the issues pinned, links the new orchestrator, and finds the channel again", async () => {
    await connect();
    open();
    click(tab, "iss-sel-ENG-415", cx);
    click(tab, "iss-sel-ENG-412", cx);
    click(tab, "lin-agent", cx);
    click(tab, "lin-default-codex", cx);
    assert.equal(localStorage.getItem("linear.agent"), "codex");
    assert.ok(texts(find(tab.render(), "lin-start")).includes("START WITH CODEX"));

    click(tab, "lin-start", cx);
    await until(() => fake.runs.some(([c]) => c === "tab.new"), "agent tab opened");
    fake.terminals = [{ address: "t50", state: "live", name: "", title: "", status: "working", labels: {}, program: { name: "codex", agent: "codex" } }];
    await until(() => !tab.starting, "started");
    assert.equal(tab.startError, null);

    const snap = await partner("GET", "/api/channels/eng-412-415/snapshot");
    assert.equal(snap.channel.title, "ENG-412, ENG-415");
    assert.deepEqual(snap.context.map(e => e.key).sort(), ["eng-412", "eng-415"]);
    assert.ok(snap.context.every(e => e.pinned));
    assert.match(snap.context.find(e => e.key === "eng-412").content, /linear\.app\/acme\/issue\/ENG-412[\s\S]*Refresh the session cookie\./);
    assert.match(snap.messages[0].body, /Started from Linear: ENG-412 Session refresh; ENG-415 Token rotation/);
    const [, args] = fake.runs.find(([c]) => c === "tab.new");
    assert.deepEqual(args.argv, ["codex"]);
    assert.match(args.task, /orchestrator[\s\S]*#eng-412-415[\s\S]*mesh_context_read/);
    assert.deepEqual(fake.hcCalls.filter(a => a[0] === "label"), [["label", "t50", "safa.mesh=eng-412-415"], ["label", "t50", "safa.role=orchestrator"]]);
    assert.equal(pair.selectedChannel, "eng-412-415");
    assert.equal(tab.selected.size, 0);
    assert.equal(moved.length, 2);
    assert.match(snap.channel.description, /^Linear: ENG-412, ENG-415 — /);

    // The same issues again: the channel is reused, a partner's edit to a note is kept.
    await partner("PUT", "/api/channels/eng-412-415/context/eng-412", { title: "ENG-412", content: "edited by a partner", pinned: true, updated_by: "partner" });
    click(tab, "iss-sel-ENG-412", cx);
    click(tab, "iss-sel-ENG-415", cx);
    assert.ok(texts(find(tab.render(), "lin-channel")).includes("OPEN CHANNEL"));
    click(tab, "lin-channel", cx);
    await until(() => tab.selected.size === 0, "opened again");
    const again = await partner("GET", "/api/channels/eng-412-415/snapshot");
    assert.equal(again.context.find(e => e.key === "eng-412").content, "edited by a partner");
    assert.equal(again.messages.length, 1, "no second announcement");
    assert.equal((await partner("GET", "/api/channels")).channels.filter(c => c.id.startsWith("eng-")).length, 1);
  });

  it("shows JOIN on an issue a partner has a channel for, and joins with a new default agent", async () => {
    await connect();
    await partner("POST", "/api/channels", { id: "eng-412-415", title: "ENG-412, ENG-415", description: "Linear: ENG-412, ENG-415 — Session refresh · Token rotation", created_by: "andre" });
    // Named like one but not about this issue, and one that merely mentions it.
    await partner("POST", "/api/channels", { id: "eng-41", title: "x", description: "Linear: ENG-41 — other", created_by: "andre" });
    await partner("POST", "/api/channels", { id: "standup", title: "x", description: "talked about ENG-412", created_by: "andre" });
    await pair.fetchChannels();
    open();
    pair.clis = ["claude", "codex"];
    localStorage.setItem("linear.agent", "codex");
    const pillOf = (id) => find(tab.render(), `iss-join-${id}`);
    assert.deepEqual(texts(pillOf("ENG-412")), ["JOIN"]);
    assert.deepEqual(texts(pillOf("ENG-415")), ["JOIN"]);
    assert.equal(tab.channelOf({ identifier: "ENG-41" }).id, "eng-41");
    assert.equal(tab.channelOf({ identifier: "ENG-4" }), null);

    // JOIN asks first: a new agent (the default CLI leads), or one already running here.
    fake.terminals = [{ address: "t7", state: "live", name: "api-dev", title: "", status: "idle", labels: {}, program: { name: "claude", agent: "claude" } }];
    click(tab, "iss-join-ENG-412", cx);
    assert.equal(pair.selectedChannel, "eng-412-415");
    assert.equal(fake.runs.some(([c]) => c === "tab.new"), false, "nothing starts until chosen");
    const prompt = texts(find(pair.render(), "join-prompt"));
    assert.deepEqual(prompt.filter(t => t.startsWith("+ ")), ["+ CODEX", "+ CLAUDE CODE"]);
    assert.ok(prompt.includes("api-dev"));
    click(pair, "join-new-codex", cx);
    await until(() => fake.runs.some(([c]) => c === "tab.new"), "agent tab opened");
    const [, args] = fake.runs.find(([c]) => c === "tab.new");
    assert.deepEqual(args.argv, ["codex"]);
    assert.match(args.task, /joined Safa Mesh channel #eng-412-415[\s\S]*started by andre/);
    fake.terminals = [...fake.terminals, { address: "t60", state: "live", name: "", title: "", status: "working", labels: {}, program: { name: "codex", agent: "codex" } }];
    await until(() => !pair.joining, "joined");
    assert.equal(find(pair.render(), "join-prompt"), null);
    assert.deepEqual(fake.hcCalls.filter(a => a[0] === "label"), [["label", "t60", "safa.mesh=eng-412-415"], ["label", "t60", "safa.role=dev"]]);
    assert.equal(pair.selectedChannel, "eng-412-415");
    assert.deepEqual(moved, [], "joining changes nothing in Linear");
    // In it now: the pill opens the channel instead of starting another agent.
    fake.terminals[1].labels = { "safa.mesh": "eng-412-415" };
    assert.deepEqual(texts(pillOf("ENG-412")), ["#eng-412-415"]);
    click(tab, "iss-join-ENG-412", cx);
    assert.equal(fake.runs.filter(([c]) => c === "tab.new").length, 1);
  });

  it("joins with an agent already running, and NOT NOW puts none in", async () => {
    await connect();
    await partner("POST", "/api/channels", { id: "rob-7", title: "ROB-7 Pathfinding", description: "", created_by: "andre" });
    await pair.fetchChannels();
    fake.terminals = [{ address: "t7", state: "live", name: "api-dev", title: "", status: "idle", labels: { "safa.mesh": "other" }, program: { name: "claude", agent: "claude" } }];
    assert.ok(texts(pair.render()).includes("@andre started #rob-7"));
    click(pair, "invite-join-rob-7", cx);
    assert.equal(pair.selectedChannel, "rob-7");
    click(pair, "join-skip", cx);
    assert.equal(find(pair.render(), "join-prompt"), null);
    assert.equal(fake.runs.some(([c]) => c === "tab.new"), false);
    pair.joinChannel("rob-7", cx);
    click(pair, "join-link-t7", cx);
    await until(() => fake.hcCalls.some(a => a[0] === "label"), "label written");
    assert.deepEqual(fake.hcCalls.find(a => a[0] === "label"), ["label", "t7", "safa.mesh=other,rob-7"]);
    assert.equal(find(pair.render(), "join-prompt"), null);
    fake.hcCalls.length = 0;
    assert.equal(find(pair.render(), "invite-join-rob-7"), null);
    await until(() => pair.currentSnapshot(), "snapshot");
    click(pair, "link-t7", cx);
    await until(() => fake.hcCalls.some(a => a[0] === "label"), "label written");
    assert.deepEqual(fake.hcCalls.find(a => a[0] === "label"), ["label", "t7", "safa.mesh=other,rob-7"]);
  });
});
