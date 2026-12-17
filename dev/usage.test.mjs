// USAGE tab's SHARE pill and TEAM section driven headlessly: the real usage.js and pair.js
// against a real in-memory hub, with Herdr stubbed (dev/stubs) and a partner over REST.
//   node --disable-warning=ExperimentalWarning --import ./dev/register.mjs --test dev/usage.test.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import { createHub } from "../mesh/hub/server.mjs";
import { PairTab } from "../mods/safa-panel/pair.js";
import { UsageTab, summarize, reading } from "../mods/safa-panel/usage.js";
import { fake } from "./stubs/herdr.mjs";
import { makeCx, until, texts, find, click } from "./harness.mjs";

const TOKEN = "dev-usage-token-0123456789";

let hub;
let url;
let pair;
let tab;
let cx;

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

const onHub = async () => (await partner("GET", "/api/usage")).usage;
const mine = async () => (await onHub()).find(u => u.owner === "safa");
const pause = (ms) => new Promise(r => setTimeout(r, ms));

// `until` for a check that has to ask the hub.
async function eventually(fn, what) {
  for (let i = 0; i < 300; i++) {
    const v = await fn();
    if (v) return v;
    await pause(10);
  }
  throw new Error(`timed out waiting for ${what}`);
}

// Connects PAIR through its setup card, then hands its connection to a USAGE tab.
async function connect() {
  pair = new PairTab();
  cx = makeCx();
  pair.start(cx);
  await until(() => pair.token !== undefined, "keychain read");
  pair.urlInput.set_value(url);
  pair.userInput.set_value("safa");
  pair.tokenInput.set_value(TOKEN);
  click(pair, "mesh-connect", cx);
  await until(() => pair.conn === "live", "WS live");
  tab = new UsageTab(pair);
  read(tab);
}

const RESET = Math.floor(Date.now() / 1000) + 2 * 3600;
const READ_AT = Date.now() - 5 * 60e3;

// What load() would have left after reading this machine: Claude Code with limits, Codex without.
function read(t) {
  const d = new Date();
  const hour = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}T${String(d.getHours()).padStart(2, "0")}`;
  t.found = ["claude", "codex"];
  t.plan = "max";
  t.claude = summarize({ [hour]: { "claude-secret-model": [1000, 200, 30000, 4000, 5, 0] } });
  t.claudeQuota = reading(READ_AT, [["5h", 42, RESET], ["weekly", 91, RESET + 86400], ["old", 80, RESET - 86400]]);
  t.codex = summarize({ [hour]: { "gpt-x": [10, 5, 0, 0, 1, 0] } });
  t.codexQuota = { note: "No reading yet. Codex reports its limits with each reply." };
  t.at = new Date();
}

describe("USAGE tab: SHARE and TEAM", () => {
  before(async () => {
    hub = createHub({ host: "127.0.0.1", port: 0, token: TOKEN });
    url = (await hub.listen()).url;
  });
  after(() => hub.close());

  beforeEach(() => {
    localStorage.clear();
    fake.reset();
    fs.rmSync(path.join(fake.home, ".config"), { recursive: true, force: true });
  });
  afterEach(async () => {
    pair?.close();
    for (const u of await onHub()) await partner("DELETE", `/api/usage/${u.owner}`);
  });

  it("offers nothing until a hub is set up", () => {
    cx = makeCx();
    pair = new PairTab();
    tab = new UsageTab(pair);
    read(tab);
    assert.equal(find(tab.render(), "use-share"), null);
    assert.equal(find(tab.render(), "fold-usage-team"), null);
    tab.meshTick(cx, true);
    assert.equal(tab.team, null);
  });

  it("shares nothing until SHARE is on, then only percentages and totals, and takes them down when off", async () => {
    await connect();
    assert.equal(tab.sharing, false);
    tab.meshTick(cx, true);
    tab.publish(cx);
    await until(() => tab.team, "team asked for");
    assert.deepEqual(await onHub(), []);
    assert.match(find(tab.render(), "use-share").tooltip, /never\s+prompts/);

    click(tab, "use-share", cx);
    assert.equal(localStorage.getItem("usage.share"), "1");
    const sent = await eventually(mine, "summary on the hub");
    assert.deepEqual(sent.providers, [
      {
        id: "claude", name: "Claude Code", plan: "max", tokens_today: 35200, tokens_period: 35200,
        limits: [
          { group: null, window: "5h", used_percent: 42, resets_at: RESET * 1000, read_at: READ_AT },
          { group: null, window: "weekly", used_percent: 91, resets_at: (RESET + 86400) * 1000, read_at: READ_AT },
          // Its reset time has passed: empty again.
          { group: null, window: "old", used_percent: 0, resets_at: null, read_at: READ_AT },
        ],
      },
      { id: "codex", name: "Codex", plan: null, tokens_today: 15, tokens_period: 15, limits: [] },
    ]);
    assert.ok(!JSON.stringify(sent).includes("secret-model"), "model names stay here");
    assert.match(find(tab.render(), "use-share").tooltip, /Click\s+to\s+stop/);

    // About once a minute, whatever tab is up: not again within the minute, then again.
    await partner("DELETE", "/api/usage/safa");
    tab.meshTick(cx, false);
    await pause(50);
    assert.equal(await mine(), undefined);
    tab.sharedAt = Date.now() - 61e3;
    tab.meshTick(cx, false);
    await eventually(mine, "sent again a minute later");

    // A restarted panel keeps sharing.
    assert.equal(new UsageTab(pair).sharing, true);

    click(tab, "use-share", cx);
    assert.equal(localStorage.getItem("usage.share"), "0");
    await eventually(async () => !(await mine()), "switching SHARE off takes it down");
    tab.sharedAt = 0;
    tab.meshTick(cx, false);
    await pause(50);
    assert.equal(await mine(), undefined);
  });

  it("lists what the others share under TEAM, with meters and how old it is", async () => {
    await connect();
    await partner("PUT", "/api/usage/partner", {
      providers: [
        { id: "claude", name: "Claude Code", plan: "pro", tokens_today: 1_200_000, tokens_period: 9_000_000,
          limits: [{ window: "5h", used_percent: 88, resets_at: Date.now() + 3600e3, read_at: Date.now() }, { window: "weekly", used_percent: 12, resets_at: null, read_at: Date.now() }] },
        { name: "Some New CLI", tokens_today: 7, limits: [{ group: "Models", window: "daily", used_percent: 50, resets_at: Date.now() - 1000 }] },
      ],
    });
    await partner("PUT", "/api/usage/safa", { providers: [{ name: "Mine", tokens_today: 1 }] });
    await partner("PUT", "/api/usage/idle", { providers: [] });

    tab.fetchTeam(cx);
    await until(() => tab.team?.list.length === 3, "team fetched");
    const drawn = texts(tab.render());
    for (const want of ["TEAM", "2 sharing", "@partner", "as of just now", "pro plan", "1.2M today", "9.0M in 14d", "88% used", "12% used", "not started", "Some New CLI", "Models", "0% used", "@idle", "no agent CLI there"]) {
      assert.ok(drawn.includes(want), `render shows "${want}"; drew ${JSON.stringify(drawn)}`);
    }
    assert.ok(!drawn.includes("@safa") && !drawn.includes("Mine"), "this machine isn't listed with the team");
    assert.ok(drawn.some(t => /^resets in (1h 0m|59m) · /.test(t)));

    // It ages by this machine's clock from when it was fetched.
    tab.team.at -= 3 * 60e3;
    assert.ok(texts(tab.render()).includes("as of 3m ago"));

    click(tab, "fold-usage-team", cx);
    try {
      const folded = texts(tab.render());
      assert.ok(folded.includes("TEAM") && !folded.includes("@partner"));
      assert.deepEqual(JSON.parse(localStorage.getItem("folds")), { "usage-team": true });
    } finally {
      click(tab, "fold-usage-team", cx);
    }

    // Refreshed while the tab is shown, and gone when the hub is.
    await partner("DELETE", "/api/usage/partner");
    tab.teamAt = 0;
    tab.meshTick(cx, true);
    await until(() => tab.team?.list.length === 2, "team refreshed");
    assert.ok(!texts(tab.render()).includes("@partner"));
    pair.conn = "offline";
    assert.equal(find(tab.render(), "fold-usage-team"), null);
  });

  it("stays quiet against an older hub without /api/usage", async () => {
    const calls = [];
    const old = {
      user: "safa", conn: "live", configured: () => true,
      api: async (method, route) => {
        calls.push(`${method} ${route}`);
        throw Object.assign(new Error("Route not found"), { status: 404, code: "not_found" });
      },
    };
    cx = makeCx();
    tab = new UsageTab(old);
    read(tab);
    click(tab, "use-share", cx);
    tab.fetchTeam(cx);
    await until(() => calls.length === 2 && !tab.teamBusy, "both calls answered");
    assert.deepEqual(calls.sort(), ["GET /api/usage", "PUT /api/usage/safa"]);
    assert.equal(cx.lastError, undefined);
    assert.equal(find(tab.render(), "fold-usage-team"), null);
    assert.ok(find(tab.render(), "use-share"));
    click(tab, "use-share", cx);
    await until(() => calls.length === 3, "DELETE tried");
    assert.equal(cx.lastError, undefined);
  });
});
