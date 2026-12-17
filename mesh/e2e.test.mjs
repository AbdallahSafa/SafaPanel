import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { UNLINKED_ERROR_MESSAGE } from "./mcp/identity.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SAFA_HUB_BIN = path.resolve(__dirname, "bin", "safa-hub");
const SAFA_MCP_BIN = path.resolve(__dirname, "bin", "safa-mcp");

/**
 * Return a clean copy of process.env stripped of SAFA_MESH_*, SAFA_HUB_*, and HC_* vars
 * so tests are completely isolated from any live Herdr session or ~/.config/safa-mesh.
 */
function buildCleanEnv(overrides = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (
      key.startsWith("SAFA_MESH_") ||
      key.startsWith("SAFA_HUB_") ||
      key.startsWith("HC_")
    ) {
      delete env[key];
    }
  }
  return { ...env, ...overrides };
}

/**
 * Create a lightweight fake `hc` executable backed by a JSON state file.
 * Supports `hc ls --json` and `hc get <addr> --json` just like Herdr Core.
 */
function createFakeHc(tmpDir, label, initialTerminals) {
  const statePath = path.join(tmpDir, `hc-${label}-state.json`);
  const scriptPath = path.join(tmpDir, `fake-hc-${label}`);
  fs.writeFileSync(statePath, JSON.stringify({ terminals: initialTerminals }, null, 2));

  const script = `#!/usr/bin/env node
import fs from "node:fs";
const state = JSON.parse(fs.readFileSync(${JSON.stringify(statePath)}, "utf8"));
const args = process.argv.slice(2);
if (args[0] === "ls") {
  process.stdout.write(JSON.stringify({ terminals: state.terminals }));
  process.exit(0);
}
if (args[0] === "get") {
  const id = args[1];
  const found = state.terminals.find((t) => t.address === id);
  if (!found) {
    process.stderr.write(JSON.stringify({ error: { message: "not found" } }));
    process.exit(1);
  }
  process.stdout.write(JSON.stringify(found));
  process.exit(0);
}
process.exit(1);
`;
  fs.writeFileSync(scriptPath, script, { mode: 0o755 });
  return {
    hcBin: scriptPath,
    update(nextTerminals) {
      fs.writeFileSync(statePath, JSON.stringify({ terminals: nextTerminals }, null, 2));
    },
  };
}

/**
 * Boot the real `mesh/bin/safa-hub` process on an ephemeral port with a temp SQLite DB and token.
 */
async function startRealHub({ dbPath, token, configPath }) {
  const child = spawn(
    SAFA_HUB_BIN,
    ["--host", "127.0.0.1", "--port", "0", "--db", dbPath, "--token", token],
    {
      env: buildCleanEnv({
        SAFA_MESH_CONFIG: configPath,
      }),
      stdio: ["ignore", "pipe", "pipe"],
    }
  );

  let stdout = "";
  let stderr = "";

  const endpoints = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(
        new Error(
          `Timed out waiting for safa-hub to listen.\nstdout: ${stdout}\nstderr: ${stderr}`
        )
      );
    }, 8000);

    const onExit = (code, signal) => {
      clearTimeout(timer);
      reject(
        new Error(
          `safa-hub exited early (code=${code}, signal=${signal}).\nstdout: ${stdout}\nstderr: ${stderr}`
        )
      );
    };

    child.once("exit", onExit);

    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
      const match = stdout.match(/listening on (http:\/\/[^\s]+)\s+\(ws:\s+(ws:\/\/[^,\s]+)/);
      if (match) {
        clearTimeout(timer);
        child.off("exit", onExit);
        resolve({ url: match[1], wsUrl: match[2] });
      }
    });

    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
  });

  async function stop() {
    if (child.exitCode !== null || child.signalCode !== null) {
      return child.exitCode ?? 0;
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error("safa-hub did not exit cleanly on SIGTERM"));
      }, 5000);
      child.once("exit", (code) => {
        clearTimeout(timer);
        resolve(code);
      });
      child.kill("SIGTERM");
    });
  }

  return {
    child,
    url: endpoints.url,
    wsUrl: endpoints.wsUrl,
    stop,
    get stdout() {
      return stdout;
    },
    get stderr() {
      return stderr;
    },
  };
}

/**
 * Connect a real Node 22 WebSocket client and buffer all received JSON events
 * with cursor-based `mark()` / `waitForEvent()` to avoid any timing races.
 */
async function connectRealWs(wsUrlWithQuery, { timeoutMs = 5000 } = {}) {
  const ws = new WebSocket(wsUrlWithQuery);
  const events = [];
  const waiters = [];
  let closed = false;

  function notifyWaiters() {
    for (let i = waiters.length - 1; i >= 0; i--) {
      const w = waiters[i];
      for (let idx = w.since; idx < events.length; idx++) {
        if (w.predicate(events[idx])) {
          clearTimeout(w.timer);
          waiters.splice(i, 1);
          w.resolve(events[idx]);
          break;
        }
      }
    }
  }

  ws.addEventListener("message", (ev) => {
    const parsed = JSON.parse(String(ev.data));
    events.push(parsed);
    notifyWaiters();
  });

  ws.addEventListener("close", () => {
    closed = true;
    while (waiters.length > 0) {
      const w = waiters.shift();
      clearTimeout(w.timer);
      w.reject(new Error("WebSocket closed while waiting for event"));
    }
  });

  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Timed out connecting WebSocket to ${wsUrlWithQuery}`));
    }, timeoutMs);
    ws.addEventListener(
      "open",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true }
    );
    ws.addEventListener(
      "error",
      (err) => {
        clearTimeout(timer);
        reject(new Error(`WebSocket connection error: ${err?.message || "handshake failed"}`));
      },
      { once: true }
    );
  });

  function mark() {
    return events.length;
  }

  function waitForEvent(predicate, { since = 0, timeout = 5000 } = {}) {
    for (let idx = since; idx < events.length; idx++) {
      if (predicate(events[idx])) {
        return Promise.resolve(events[idx]);
      }
    }
    if (closed) {
      return Promise.reject(new Error("WebSocket is already closed"));
    }
    return new Promise((resolve, reject) => {
      const entry = {
        since,
        predicate,
        resolve,
        reject,
        timer: setTimeout(() => {
          const pos = waiters.indexOf(entry);
          if (pos >= 0) waiters.splice(pos, 1);
          reject(
            new Error(
              `Timed out waiting for WS event after ${timeout}ms. Events since ${since}: ${JSON.stringify(events.slice(since))}`
            )
          );
        }, timeout),
      };
      waiters.push(entry);
    });
  }

  function sendJson(obj) {
    ws.send(JSON.stringify(obj));
  }

  async function close() {
    if (ws.readyState === WebSocket.CLOSED) return;
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 1500);
      ws.addEventListener(
        "close",
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true }
      );
      ws.close(1000, "test done");
    });
  }

  return {
    ws,
    events,
    mark,
    waitForEvent,
    sendJson,
    close,
  };
}

/**
 * Spawn a real `mesh/bin/safa-mcp` stdio JSON-RPC 2.0 server and perform MCP initialize.
 */
async function spawnRealMcp({ url, token, user, terminal, hcBin, configPath }) {
  const child = spawn(SAFA_MCP_BIN, [], {
    env: buildCleanEnv({
      SAFA_MESH_URL: url,
      SAFA_MESH_TOKEN: token,
      SAFA_MESH_USER: user,
      SAFA_MESH_CONFIG: configPath,
      SAFA_MESH_NO_KEYCHAIN: "1",
      HC_BIN: hcBin,
      HC_TERMINAL_ID: terminal,
    }),
    stdio: ["pipe", "pipe", "pipe"],
  });

  let stdoutBuf = "";
  let stderrText = "";
  const pendingResponses = new Map();
  let nextId = 1;

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    stdoutBuf += chunk;
    let idx;
    while ((idx = stdoutBuf.indexOf("\n")) !== -1) {
      const line = stdoutBuf.slice(0, idx);
      stdoutBuf = stdoutBuf.slice(idx + 1);
      if (!line.trim()) continue;
      // Strict check: stdout MUST contain only valid JSON-RPC 2.0 frames (no log pollution)
      const parsed = JSON.parse(line);
      const waiter = pendingResponses.get(parsed.id);
      if (waiter) {
        pendingResponses.delete(parsed.id);
        clearTimeout(waiter.timer);
        waiter.resolve(parsed);
      }
    }
  });

  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderrText += chunk;
  });

  child.once("exit", (code) => {
    for (const [id, waiter] of pendingResponses.entries()) {
      clearTimeout(waiter.timer);
      waiter.reject(
        new Error(
          `safa-mcp (${user}/${terminal}) exited with code ${code} before answering id=${id}. stderr=${stderrText}`
        )
      );
    }
    pendingResponses.clear();
  });

  function request(method, params, timeoutMs = 8000) {
    const id = nextId++;
    const payload = { jsonrpc: "2.0", id, method };
    if (params !== undefined) payload.params = params;

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingResponses.delete(id);
        reject(
          new Error(
            `Timed out waiting for MCP ${method} (${user}/${terminal}). stderr=${stderrText}`
          )
        );
      }, timeoutMs);
      pendingResponses.set(id, { resolve, reject, timer });
      child.stdin.write(`${JSON.stringify(payload)}\n`);
    }).then((resp) => {
      assert.equal(resp.jsonrpc, "2.0");
      assert.equal(resp.id, id);
      return resp;
    });
  }

  function notify(method, params) {
    const payload = { jsonrpc: "2.0", method };
    if (params !== undefined) payload.params = params;
    child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  async function callTool(name, args = {}) {
    const resp = await request("tools/call", { name, arguments: args });
    assert.equal(
      resp.error,
      undefined,
      `Unexpected JSON-RPC error from ${user}/${terminal} calling ${name}: ${JSON.stringify(resp.error)}`
    );
    return resp.result;
  }

  async function callToolJson(name, args = {}) {
    const res = await callTool(name, args);
    assert.ok(
      !res.isError,
      `Expected ${name} to succeed for ${user}/${terminal}, got error: ${res.content?.[0]?.text}`
    );
    assert.equal(res.content[0].type, "text");
    return JSON.parse(res.content[0].text);
  }

  async function callToolError(name, args = {}) {
    const res = await callTool(name, args);
    assert.equal(
      res.isError,
      true,
      `Expected ${name} to fail for ${user}/${terminal}, got success: ${res.content?.[0]?.text}`
    );
    assert.equal(res.content[0].type, "text");
    return res.content[0].text;
  }

  async function close() {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.stdin.end();
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        child.kill("SIGTERM");
        resolve();
      }, 2000);
      child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  // Perform MCP handshake
  const initResp = await request("initialize", {
    protocolVersion: "2024-11-05",
    capabilities: {},
    clientInfo: { name: `e2e-${user}-${terminal}`, version: "0.1.0" },
  });
  assert.equal(initResp.result.protocolVersion, "2024-11-05");
  assert.equal(initResp.result.serverInfo.name, "safa-mesh");
  notify("notifications/initialized");

  return {
    child,
    user,
    terminal,
    request,
    notify,
    callTool,
    callToolJson,
    callToolError,
    close,
    get stderr() {
      return stderrText;
    },
  };
}

describe("Safa Mesh E2E: real safa-hub + WS + 4 real safa-mcp stdio servers", () => {
  let tmpDir;
  let dbPath;
  let configPath;
  let token;
  let hub;
  let wsClient;

  // 4 real safa-mcp stdio server instances
  let userA; // safa/t10 linked to auth-refactor
  let userB; // partner/t20 linked to auth-refactor
  let uninvited; // safa/t99 with NO safa.mesh channels
  let otherProj; // safa/t30 linked ONLY to other-proj

  async function hubApi(method, apiPath, { body, authToken = token } = {}) {
    const headers = { Accept: "application/json" };
    if (authToken !== null) {
      headers.Authorization = `Bearer ${authToken}`;
    }
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
    }
    const res = await fetch(`${hub.url}${apiPath}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      // non-JSON
    }
    return { status: res.status, json, text };
  }

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "safa-mesh-e2e-"));
    dbPath = path.join(tmpDir, "hub.db");
    configPath = path.join(tmpDir, "nonexistent-config.json");
    token = `e2e_${crypto.randomBytes(24).toString("hex")}`;

    // 1. Boot real mesh/bin/safa-hub on an ephemeral port with temp SQLite DB + random token
    hub = await startRealHub({ dbPath, token, configPath });

    // 2. Connect real WebSocket client using ?token= query authentication
    wsClient = await connectRealWs(`${hub.wsUrl}?token=${encodeURIComponent(token)}`);

    // 3. Create fake Herdr `hc` registries for User A's laptop and User B's laptop
    const hcUserA = createFakeHc(tmpDir, "userA", [
      {
        address: "t10",
        name: "api-architect",
        cwd: tmpDir,
        state: "live",
        labels: {
          "safa.mesh": "auth-refactor",
          "safa.role": "dev",
        },
      },
      {
        address: "t99",
        name: "private-worker",
        cwd: tmpDir,
        state: "live",
        labels: {
          "safa.role": "dev",
          // Intentionally NO safa.mesh label
        },
      },
      {
        address: "t30",
        name: "other-proj-dev",
        cwd: tmpDir,
        state: "live",
        labels: {
          "safa.mesh": "other-proj",
          "safa.role": "ops",
        },
      },
    ]);

    const hcUserB = createFakeHc(tmpDir, "userB", [
      {
        address: "t20",
        name: "ui-reviewer",
        cwd: tmpDir,
        state: "live",
        labels: {
          "safa.mesh": "auth-refactor",
          "safa.role": "review",
        },
      },
    ]);

    // 4. Spawn all 4 real mesh/bin/safa-mcp stdio servers concurrently
    [userA, userB, uninvited, otherProj] = await Promise.all([
      spawnRealMcp({
        url: hub.url,
        token,
        user: "safa",
        terminal: "t10",
        hcBin: hcUserA.hcBin,
        configPath,
      }),
      spawnRealMcp({
        url: hub.url,
        token,
        user: "partner",
        terminal: "t20",
        hcBin: hcUserB.hcBin,
        configPath,
      }),
      spawnRealMcp({
        url: hub.url,
        token,
        user: "safa",
        terminal: "t99",
        hcBin: hcUserA.hcBin,
        configPath,
      }),
      spawnRealMcp({
        url: hub.url,
        token,
        user: "safa",
        terminal: "t30",
        hcBin: hcUserA.hcBin,
        configPath,
      }),
    ]);
  });

  after(async () => {
    const clients = [userA, userB, uninvited, otherProj].filter(Boolean);
    await Promise.all(clients.map((c) => c.close()));

    for (const c of clients) {
      assert.equal(c.stderr, "", `Unexpected stderr from safa-mcp (${c.user}/${c.terminal})`);
    }

    if (wsClient) {
      await wsClient.close();
    }

    if (hub) {
      const exitCode = await hub.stop();
      assert.equal(exitCode, 0, `Expected safa-hub clean exit 0, got ${exitCode}`);
    }

    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("authenticates REST and WebSocket (?token=), receives hello, and handles ping/pong", async () => {
    // Public health check works without bearer token
    const health = await hubApi("GET", "/health", { authToken: null });
    assert.equal(health.status, 200);
    assert.deepEqual(health.json, { ok: true, version: "0.1" });

    // Protected endpoint rejects invalid/missing bearer token
    const unauth = await hubApi("GET", "/api/channels", { authToken: "wrong-token" });
    assert.equal(unauth.status, 401);

    // WebSocket with wrong ?token= must fail handshake
    await assert.rejects(
      () => connectRealWs(`${hub.wsUrl}?token=definitely-wrong-token`, { timeoutMs: 2500 }),
      /WebSocket/
    );

    // Authenticated ?token= WebSocket received hello frame on connect
    const hello = await wsClient.waitForEvent((e) => e.type === "hello", { since: 0 });
    assert.equal(hello.version, "0.1");
    assert.equal(typeof hello.ts, "number");

    // App-level ping -> pong
    const since = wsClient.mark();
    wsClient.sendJson({ type: "ping" });
    const pong = await wsClient.waitForEvent((e) => e.type === "pong", { since });
    assert.equal(typeof pong.ts, "number");
  });

  it("exposes all 8 MCP tools and resolves exact identities via mesh_status", async () => {
    const listResp = await userA.request("tools/list");
    const toolNames = listResp.result.tools.map((t) => t.name).sort();
    assert.deepEqual(toolNames, [
      "mesh_claim",
      "mesh_context_list",
      "mesh_context_read",
      "mesh_context_write",
      "mesh_inbox",
      "mesh_roster",
      "mesh_send",
      "mesh_status",
    ]);

    const [stA, stB, stUninvited, stOther] = await Promise.all([
      userA.callToolJson("mesh_status"),
      userB.callToolJson("mesh_status"),
      uninvited.callToolJson("mesh_status"),
      otherProj.callToolJson("mesh_status"),
    ]);

    assert.equal(stA.linked, true);
    assert.equal(stA.user, "safa");
    assert.equal(stA.terminal, "t10");
    assert.equal(stA.memberId, "safa/t10");
    assert.equal(stA.agentName, "api-architect");
    assert.equal(stA.role, "dev");
    assert.deepEqual(stA.channels, ["auth-refactor"]);
    assert.equal(stA.defaultChannel, "auth-refactor");
    assert.equal(stA.hubUrl, hub.url);
    assert.equal(stA.configured, true);

    assert.equal(stB.linked, true);
    assert.equal(stB.user, "partner");
    assert.equal(stB.terminal, "t20");
    assert.equal(stB.memberId, "partner/t20");
    assert.equal(stB.agentName, "ui-reviewer");
    assert.equal(stB.role, "review");
    assert.deepEqual(stB.channels, ["auth-refactor"]);
    assert.equal(stB.defaultChannel, "auth-refactor");

    assert.equal(stUninvited.linked, false);
    assert.equal(stUninvited.user, "safa");
    assert.equal(stUninvited.terminal, "t99");
    assert.equal(stUninvited.memberId, "safa/t99");
    assert.equal(stUninvited.agentName, "private-worker");
    assert.deepEqual(stUninvited.channels, []);
    assert.equal(stUninvited.defaultChannel, null);

    assert.equal(stOther.linked, true);
    assert.equal(stOther.user, "safa");
    assert.equal(stOther.terminal, "t30");
    assert.equal(stOther.memberId, "safa/t30");
    assert.equal(stOther.role, "ops");
    assert.deepEqual(stOther.channels, ["other-proj"]);
    assert.equal(stOther.defaultChannel, "other-proj");
  });

  it("creates channels and syncs two-user presence via REST -> WS broadcast -> MCP mesh_roster", async () => {
    // Create both channels via REST
    let since = wsClient.mark();
    const chAuth = await hubApi("POST", "/api/channels", {
      body: {
        id: "auth-refactor",
        title: "Auth Refactor",
        description: "OAuth2 PKCE migration across API and UI",
        created_by: "safa",
      },
    });
    assert.equal(chAuth.status, 201);
    assert.equal(chAuth.json.channel.id, "auth-refactor");
    const evChAuth = await wsClient.waitForEvent(
      (e) => e.type === "channel.updated" && e.channel_id === "auth-refactor",
      { since }
    );
    assert.equal(evChAuth.channel_id, "auth-refactor");

    since = wsClient.mark();
    const chOther = await hubApi("POST", "/api/channels", {
      body: {
        id: "other-proj",
        title: "Other Project",
        description: "Isolated project channel",
        created_by: "safa",
      },
    });
    assert.equal(chOther.status, 201);
    await wsClient.waitForEvent(
      (e) => e.type === "channel.updated" && e.channel_id === "other-proj",
      { since }
    );

    // User A SafaPanel syncs presence ONLY for linked terminals (t10, t30; NEVER uninvited t99)
    since = wsClient.mark();
    const presA = await hubApi("POST", "/api/presence", {
      body: {
        owner: "safa",
        agents: [
          {
            channel_id: "auth-refactor",
            terminal: "t10",
            name: "api-architect",
            role: "dev",
            status: "working",
            branch: "feat/oauth-pkce",
            doing: "Designing PKCE session exchange",
          },
          {
            channel_id: "other-proj",
            terminal: "t30",
            name: "other-proj-dev",
            role: "ops",
            status: "idle",
            branch: "main",
            doing: "Monitoring deploy",
          },
        ],
      },
    });
    assert.equal(presA.status, 200);
    assert.deepEqual(presA.json.channel_ids, ["auth-refactor", "other-proj"]);
    const evPresA = await wsClient.waitForEvent(
      (e) => e.type === "presence" && e.owner === "safa",
      { since }
    );
    assert.deepEqual(evPresA.channel_ids, ["auth-refactor", "other-proj"]);

    // User B SafaPanel syncs presence for partner/t20
    since = wsClient.mark();
    const presB = await hubApi("POST", "/api/presence", {
      body: {
        owner: "partner",
        agents: [
          {
            channel_id: "auth-refactor",
            terminal: "t20",
            name: "ui-reviewer",
            role: "review",
            status: "idle",
            branch: "feat/login-ui",
            doing: "Waiting on API contract",
          },
        ],
      },
    });
    assert.equal(presB.status, 200);
    assert.deepEqual(presB.json.channel_ids, ["auth-refactor"]);
    await wsClient.waitForEvent((e) => e.type === "presence" && e.owner === "partner", { since });

    // Both User A and User B see the exact same 2-member roster on auth-refactor via MCP
    const rosterA = await userA.callToolJson("mesh_roster");
    const rosterB = await userB.callToolJson("mesh_roster");
    assert.equal(rosterA.channel.id, "auth-refactor");
    assert.deepEqual(
      rosterA.members.map((m) => m.member_id).sort(),
      ["partner/t20", "safa/t10"]
    );
    assert.deepEqual(
      rosterB.members.map((m) => m.member_id).sort(),
      ["partner/t20", "safa/t10"]
    );

    const safaMember = rosterB.members.find((m) => m.member_id === "safa/t10");
    assert.equal(safaMember.branch, "feat/oauth-pkce");
    assert.equal(safaMember.doing, "Designing PKCE session exchange");

    // other-proj roster contains ONLY safa/t30
    const rosterOther = await otherProj.callToolJson("mesh_roster");
    assert.equal(rosterOther.channel.id, "other-proj");
    assert.deepEqual(
      rosterOther.members.map((m) => m.member_id),
      ["safa/t30"]
    );
  });

  it("User A writes shared context + revision + claim via MCP, and User B reads them via MCP", async () => {
    // 1. User A writes v1 of pinned note `api-contract`
    let since = wsClient.mark();
    const w1 = await userA.callToolJson("mesh_context_write", {
      key: "api-contract",
      title: "OAuth2 API Contract",
      content: "## Endpoints\n- POST /auth/token\n- POST /auth/revoke",
      tags: ["auth", "api"],
      pinned: true,
      summary: "Initial OAuth2 endpoints",
    });
    assert.equal(w1.channel, "auth-refactor");
    assert.equal(w1.entry.key, "api-contract");
    assert.equal(w1.entry.version, 1);
    assert.equal(w1.entry.pinned, true);
    assert.deepEqual(w1.entry.tags, ["auth", "api"]);
    assert.equal(w1.entry.updated_by, "safa/api-architect");

    const evCtx1 = await wsClient.waitForEvent(
      (e) =>
        e.type === "context.updated" &&
        e.channel_id === "auth-refactor" &&
        e.entry?.key === "api-contract" &&
        e.entry?.version === 1,
      { since }
    );
    assert.equal(evCtx1.entry.title, "OAuth2 API Contract");

    // 2. User A updates `api-contract` to v2 (omitting title/tags/pinned so hub preserves them)
    since = wsClient.mark();
    const w2 = await userA.callToolJson("mesh_context_write", {
      key: "api-contract",
      content:
        "## Endpoints\n- POST /auth/token (PKCE S256 required)\n- POST /auth/refresh (rotating)\n- POST /auth/revoke",
      summary: "Added PKCE S256 and rotating refresh tokens",
    });
    assert.equal(w2.entry.version, 2);
    assert.equal(w2.entry.title, "OAuth2 API Contract");
    assert.equal(w2.entry.pinned, true);
    assert.deepEqual(w2.entry.tags, ["auth", "api"]);

    await wsClient.waitForEvent(
      (e) =>
        e.type === "context.updated" &&
        e.channel_id === "auth-refactor" &&
        e.entry?.key === "api-contract" &&
        e.entry?.version === 2,
      { since }
    );

    // 3. User A writes a second unpinned note for list/tag/export coverage
    since = wsClient.mark();
    const wNote = await userA.callToolJson("mesh_context_write", {
      key: "rollout-checklist",
      title: "Rollout Checklist",
      content: "- Rotate signing keys\n- Smoke test Safari cookies",
      tags: ["ops"],
      pinned: false,
      summary: "Added deployment checklist",
    });
    assert.equal(wNote.entry.version, 1);
    await wsClient.waitForEvent(
      (e) => e.type === "context.updated" && e.entry?.key === "rollout-checklist",
      { since }
    );

    // 4. User A claims `src/auth/*` via MCP
    since = wsClient.mark();
    const claimRes = await userA.callToolJson("mesh_claim", {
      scope: "src/auth/*",
      note: "Implementing PKCE token exchange middleware",
    });
    assert.equal(claimRes.released, false);
    assert.equal(claimRes.claim.scope, "src/auth/*");
    assert.equal(claimRes.claim.owner, "safa");
    assert.equal(claimRes.claim.agent, "safa/t10");

    const evClaim = await wsClient.waitForEvent(
      (e) => e.type === "claim.updated" && e.claim?.scope === "src/auth/*",
      { since }
    );
    assert.equal(evClaim.claim.agent, "safa/t10");

    // 5. User B lists context (all + tag filter) via MCP
    const listAll = await userB.callToolJson("mesh_context_list");
    assert.equal(listAll.channel, "auth-refactor");
    assert.equal(listAll.entries.length, 2);
    // Pinned entry appears first
    assert.equal(listAll.entries[0].key, "api-contract");
    assert.equal(listAll.entries[0].version, 2);
    assert.equal(listAll.entries[0].pinned, true);
    assert.equal(listAll.entries[1].key, "rollout-checklist");

    const listByTag = await userB.callToolJson("mesh_context_list", { tag: "auth" });
    assert.equal(listByTag.entries.length, 1);
    assert.equal(listByTag.entries[0].key, "api-contract");

    // 6. User B reads `api-contract` with full revision history via MCP
    const readWithRev = await userB.callToolJson("mesh_context_read", {
      key: "api-contract",
      include_revisions: true,
    });
    assert.equal(readWithRev.channel, "auth-refactor");
    assert.equal(readWithRev.entry.version, 2);
    assert.match(readWithRev.entry.content, /PKCE S256 required/);
    assert.equal(readWithRev.revisions.length, 2);
    assert.equal(readWithRev.revisions[0].version, 2);
    assert.equal(
      readWithRev.revisions[0].summary,
      "Added PKCE S256 and rotating refresh tokens"
    );
    assert.equal(readWithRev.revisions[1].version, 1);
    assert.equal(readWithRev.revisions[1].summary, "Initial OAuth2 endpoints");
    assert.match(readWithRev.revisions[1].content, /POST \/auth\/token/);

    // 7. User B sees User A's active claim in `mesh_roster`
    const rosterB = await userB.callToolJson("mesh_roster");
    assert.equal(rosterB.claims.length, 1);
    assert.equal(rosterB.claims[0].scope, "src/auth/*");
    assert.equal(rosterB.claims[0].agent, "safa/t10");
    assert.equal(rosterB.claims[0].note, "Implementing PKCE token exchange middleware");
  });

  it("handles targeted messaging, WS message.created, mesh_inbox(mark_read), reply, and SafaPanel DELIVER PATCH", async () => {
    // 1. User A sends a targeted message to partner/t20 via MCP
    let since = wsClient.mark();
    const sent = await userA.callToolJson("mesh_send", {
      to: "partner/t20",
      message: "Updated api-contract to v2 with PKCE. Please verify login flow!",
    });
    assert.equal(sent.channel, "auth-refactor");
    const msg1 = sent.message;
    assert.match(msg1.id, /^msg_/);
    assert.equal(msg1.from_user, "safa");
    assert.equal(msg1.from_agent, "safa/t10");
    assert.equal(msg1.from_name, "api-architect");
    assert.equal(msg1.to_target, "partner/t20");
    assert.equal(msg1.state, "unread");

    // 2. Verify real WebSocket client receives `message.created`
    const evCreated = await wsClient.waitForEvent(
      (e) => e.type === "message.created" && e.message?.id === msg1.id,
      { since }
    );
    assert.equal(evCreated.channel_id, "auth-refactor");
    assert.equal(evCreated.message.to_target, "partner/t20");
    assert.equal(evCreated.message.body, msg1.body);

    // 3. User B checks mesh_inbox with mark_read: true
    since = wsClient.mark();
    const inboxB = await userB.callToolJson("mesh_inbox", { mark_read: true });
    assert.equal(inboxB.channel, "auth-refactor");
    assert.equal(inboxB.messages.length, 1);
    assert.equal(inboxB.messages[0].id, msg1.id);
    assert.equal(inboxB.messages[0].state, "read");
    assert.deepEqual(inboxB.marked_read, [msg1.id]);

    // WS receives `message.updated` transitioning msg1 -> read
    const evRead = await wsClient.waitForEvent(
      (e) =>
        e.type === "message.updated" &&
        e.message?.id === msg1.id &&
        e.message?.state === "read",
      { since }
    );
    assert.equal(evRead.channel_id, "auth-refactor");

    // Subsequent default mesh_inbox is empty, while include_read: true still shows msg1
    const inboxBAgain = await userB.callToolJson("mesh_inbox");
    assert.equal(inboxBAgain.messages.length, 0);
    const inboxBWithRead = await userB.callToolJson("mesh_inbox", { include_read: true });
    assert.equal(inboxBWithRead.messages.length, 1);
    assert.equal(inboxBWithRead.messages[0].id, msg1.id);

    // 4. User B replies to User A (safa/t10) referencing msg1.id
    since = wsClient.mark();
    const replyRes = await userB.callToolJson("mesh_send", {
      to: "safa/t10",
      reply_to: msg1.id,
      message: "PKCE contract looks solid! Wiring up the callback handler now.",
    });
    const replyMsg = replyRes.message;
    assert.equal(replyMsg.from_user, "partner");
    assert.equal(replyMsg.from_agent, "partner/t20");
    assert.equal(replyMsg.to_target, "safa/t10");
    assert.equal(replyMsg.reply_to, msg1.id);
    assert.equal(replyMsg.state, "unread");

    const evReplyCreated = await wsClient.waitForEvent(
      (e) => e.type === "message.created" && e.message?.id === replyMsg.id,
      { since }
    );
    assert.equal(evReplyCreated.message.reply_to, msg1.id);

    // 5. Simulate SafaPanel clicking DELIVER (PATCH message state -> 'delivered')
    since = wsClient.mark();
    const deliverRes = await hubApi(
      "PATCH",
      `/api/channels/auth-refactor/messages/${encodeURIComponent(replyMsg.id)}`,
      { body: { state: "delivered" } }
    );
    assert.equal(deliverRes.status, 200);
    assert.equal(deliverRes.json.message.id, replyMsg.id);
    assert.equal(deliverRes.json.message.state, "delivered");

    const evDelivered = await wsClient.waitForEvent(
      (e) =>
        e.type === "message.updated" &&
        e.message?.id === replyMsg.id &&
        e.message?.state === "delivered",
      { since }
    );
    assert.equal(evDelivered.channel_id, "auth-refactor");

    // Verify REST query filter reflects delivered state
    const deliveredList = await hubApi(
      "GET",
      "/api/channels/auth-refactor/messages?to=safa/t10&state=delivered"
    );
    assert.equal(deliveredList.status, 200);
    assert.equal(deliveredList.json.messages.length, 1);
    assert.equal(deliveredList.json.messages[0].id, replyMsg.id);

    // 6. User A checks mesh_inbox(mark_read: true) -> delivered message is returned and transitioned to read
    since = wsClient.mark();
    const inboxA = await userA.callToolJson("mesh_inbox", { mark_read: true });
    assert.equal(inboxA.messages.length, 1);
    assert.equal(inboxA.messages[0].id, replyMsg.id);
    assert.equal(inboxA.messages[0].reply_to, msg1.id);
    assert.equal(inboxA.messages[0].state, "read");
    assert.deepEqual(inboxA.marked_read, [replyMsg.id]);

    await wsClient.waitForEvent(
      (e) =>
        e.type === "message.updated" &&
        e.message?.id === replyMsg.id &&
        e.message?.state === "read",
      { since }
    );
  });

  it("exports formatted Markdown via REST, supports claim release, and persists to temp SQLite DB", async () => {
    // 1. Markdown export includes pinned context, shared context, and active claims
    const exp = await hubApi("GET", "/api/channels/auth-refactor/export");
    assert.equal(exp.status, 200);
    const md = exp.json.markdown;
    assert.equal(typeof md, "string");
    assert.match(md, /# Auth Refactor \(`auth-refactor`\)/);
    assert.match(md, /OAuth2 PKCE migration across API and UI/);
    assert.match(md, /## Pinned Context/);
    assert.match(md, /### OAuth2 API Contract \(`api-contract`\)/);
    assert.match(md, /v2 · updated by safa\/api-architect/);
    assert.match(md, /PKCE S256 required/);
    assert.match(md, /## Shared Context/);
    assert.match(md, /### Rollout Checklist \(`rollout-checklist`\)/);
    assert.match(md, /## Active Claims/);
    assert.match(md, /`src\/auth\/\*` \(safa\/t10\) — Implementing PKCE token exchange middleware/);

    // 2. Release claim via MCP and confirm WS claim.deleted + updated export
    const since = wsClient.mark();
    const releaseRes = await userA.callToolJson("mesh_claim", {
      scope: "src/auth/*",
      release: true,
    });
    assert.equal(releaseRes.released, true);
    assert.equal(releaseRes.ok, true);

    const evClaimDel = await wsClient.waitForEvent(
      (e) => e.type === "claim.deleted" && e.scope === "src/auth/*",
      { since }
    );
    assert.equal(evClaimDel.channel_id, "auth-refactor");

    const expAfterRelease = await hubApi("GET", "/api/channels/auth-refactor/export");
    assert.equal(expAfterRelease.status, 200);
    assert.doesNotMatch(expAfterRelease.json.markdown, /## Active Claims/);

    // 3. Verify SQLite file exists on disk and snapshot matches state
    assert.equal(fs.existsSync(dbPath), true);
    assert.ok(fs.statSync(dbPath).size > 0);

    const snap = await hubApi("GET", "/api/channels/auth-refactor/snapshot");
    assert.equal(snap.status, 200);
    assert.equal(snap.json.members.length, 2);
    assert.equal(snap.json.context.length, 2);
    assert.equal(snap.json.messages.length, 2);
    assert.equal(snap.json.claims.length, 0);
  });

  it("strictly denies uninvited agent safa/t99 on all tools except mesh_status", async () => {
    // mesh_status must succeed and report unlinked
    const status = await uninvited.callToolJson("mesh_status");
    assert.equal(status.linked, false);
    assert.equal(status.terminal, "t99");
    assert.deepEqual(status.channels, []);

    const snapBefore = (await hubApi("GET", "/api/channels/auth-refactor/snapshot")).json;
    const wsBefore = wsClient.mark();

    const deniedInvocations = [
      // Omitting channel
      ["mesh_roster", {}],
      ["mesh_context_list", {}],
      ["mesh_context_read", { key: "api-contract" }],
      ["mesh_context_write", { key: "sneaky", content: "unauthorized" }],
      ["mesh_send", { to: "all", message: "unauthorized" }],
      ["mesh_inbox", {}],
      ["mesh_claim", { scope: "src/auth/*" }],
      // Explicitly specifying an existing channel
      ["mesh_roster", { channel: "auth-refactor" }],
      ["mesh_context_list", { channel: "auth-refactor" }],
      ["mesh_context_read", { key: "api-contract", channel: "auth-refactor" }],
      ["mesh_context_write", { key: "sneaky", content: "unauthorized", channel: "auth-refactor" }],
      ["mesh_send", { to: "partner/t20", message: "unauthorized", channel: "auth-refactor" }],
      ["mesh_inbox", { channel: "auth-refactor", include_read: true }],
      ["mesh_claim", { scope: "src/auth/*", channel: "auth-refactor" }],
    ];

    for (const [toolName, args] of deniedInvocations) {
      const errText = await uninvited.callToolError(toolName, args);
      assert.equal(
        errText,
        UNLINKED_ERROR_MESSAGE,
        `Expected UNLINKED_ERROR_MESSAGE for t99 calling ${toolName}(${JSON.stringify(args)})`
      );
    }

    // Confirm zero mutations reached the hub or WebSocket stream
    const snapAfter = (await hubApi("GET", "/api/channels/auth-refactor/snapshot")).json;
    assert.deepEqual(snapAfter, snapBefore);
    assert.equal(wsClient.events.length, wsBefore);
  });

  it("strictly enforces cross-channel denial for other-proj agent (and isolates data both ways)", async () => {
    // 1. other-proj agent CAN use its own authorized channel `other-proj`
    const ownWrite = await otherProj.callToolJson("mesh_context_write", {
      key: "other-spec",
      title: "Other Project Spec",
      content: "Confidential notes for other-proj only",
      tags: ["other"],
    });
    assert.equal(ownWrite.channel, "other-proj");
    assert.equal(ownWrite.entry.version, 1);

    const ownClaim = await otherProj.callToolJson("mesh_claim", {
      scope: "infra/deploy/*",
      note: "Updating terraform",
    });
    assert.equal(ownClaim.channel, "other-proj");
    assert.equal(ownClaim.claim.agent, "safa/t30");

    // Default queries for other-proj see ONLY other-proj data, never auth-refactor data
    const ownList = await otherProj.callToolJson("mesh_context_list");
    assert.equal(ownList.channel, "other-proj");
    assert.deepEqual(
      ownList.entries.map((e) => e.key),
      ["other-spec"]
    );
    const ownInbox = await otherProj.callToolJson("mesh_inbox", { include_read: true });
    assert.equal(ownInbox.channel, "other-proj");
    assert.equal(ownInbox.messages.length, 0);

    // 2. other-proj agent is strictly DENIED on ALL 7 non-status tools targeting `auth-refactor`
    const snapBefore = (await hubApi("GET", "/api/channels/auth-refactor/snapshot")).json;
    const wsBefore = wsClient.mark();

    const crossChannelCalls = [
      ["mesh_roster", { channel: "auth-refactor" }],
      ["mesh_context_list", { channel: "auth-refactor" }],
      ["mesh_context_read", { key: "api-contract", channel: "auth-refactor" }],
      ["mesh_context_write", { key: "injected", content: "bad", channel: "auth-refactor" }],
      ["mesh_send", { to: "partner/t20", message: "cross-channel spoof", channel: "auth-refactor" }],
      ["mesh_inbox", { channel: "auth-refactor", include_read: true }],
      ["mesh_claim", { scope: "src/auth/*", channel: "auth-refactor" }],
    ];

    for (const [toolName, args] of crossChannelCalls) {
      const errText = await otherProj.callToolError(toolName, args);
      assert.match(
        errText,
        /Access denied/i,
        `Expected Access denied for other-proj calling ${toolName} on auth-refactor`
      );
      assert.match(errText, /auth-refactor/);
      assert.match(errText, /other-proj/);
    }

    // Confirm zero mutations reached auth-refactor
    const snapAfter = (await hubApi("GET", "/api/channels/auth-refactor/snapshot")).json;
    assert.deepEqual(snapAfter, snapBefore);
    assert.equal(wsClient.events.length, wsBefore);

    // 3. Reverse direction: auth-refactor agents (User A & User B) are strictly denied on `other-proj`
    for (const agent of [userA, userB]) {
      const errRead = await agent.callToolError("mesh_context_read", {
        key: "other-spec",
        channel: "other-proj",
      });
      assert.match(errRead, /Access denied/i);
      assert.match(errRead, /other-proj/);

      const errSend = await agent.callToolError("mesh_send", {
        to: "all",
        message: "nope",
        channel: "other-proj",
      });
      assert.match(errSend, /Access denied/i);
    }

    // 4. Exports stay strictly isolated per channel
    const expAuth = (await hubApi("GET", "/api/channels/auth-refactor/export")).json.markdown;
    const expOther = (await hubApi("GET", "/api/channels/other-proj/export")).json.markdown;
    assert.doesNotMatch(expAuth, /other-spec/);
    assert.doesNotMatch(expOther, /api-contract/);
    assert.match(expOther, /Confidential notes for other-proj only/);

    // 5. Presence unlink for User A removes safa/t10 from auth-refactor without affecting partner/t20
    const sinceUnlink = wsClient.mark();
    const unlinkRes = await hubApi("POST", "/api/presence", {
      body: {
        owner: "safa",
        agents: [
          {
            channel_id: "other-proj",
            terminal: "t30",
            name: "other-proj-dev",
            role: "ops",
            status: "idle",
          },
        ],
      },
    });
    assert.equal(unlinkRes.status, 200);
    await wsClient.waitForEvent(
      (e) => e.type === "presence" && e.owner === "safa" && e.channel_ids.includes("auth-refactor"),
      { since: sinceUnlink }
    );

    const rosterAfterUnlink = await userB.callToolJson("mesh_roster");
    assert.deepEqual(
      rosterAfterUnlink.members.map((m) => m.member_id),
      ["partner/t20"]
    );
  });
});

describe("Safa Mesh E2E: same-laptop agent-to-agent sharing (safa/t10 -> safa/t11)", () => {
  let tmpDir;
  let token;
  let hub;
  let hcSafa;
  let t10; // safa/t10 linked to team
  let t11; // safa/t11 linked to team
  let t12; // safa/t12 linked to side,team (multi-channel, `side` is its default)
  let partner; // partner/t20 on another laptop, linked to team

  const safaTerminals = (t11Labels) => [
    { address: "t10", name: "backend", cwd: "/", state: "live", labels: { "safa.mesh": "team" } },
    { address: "t11", name: "frontend", cwd: "/", state: "live", labels: t11Labels },
    { address: "t12", name: "infra", cwd: "/", state: "live", labels: { "safa.mesh": "side,team" } },
  ];

  async function hubApi(method, apiPath, body) {
    const res = await fetch(`${hub.url}${apiPath}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, json: await res.json() };
  }

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "safa-mesh-e2e-local-"));
    const configPath = path.join(tmpDir, "nonexistent-config.json");
    token = `e2e_${crypto.randomBytes(24).toString("hex")}`;
    hub = await startRealHub({ dbPath: path.join(tmpDir, "hub.db"), token, configPath });

    for (const id of ["team", "side"]) {
      const res = await hubApi("POST", "/api/channels", { id, title: id, created_by: "safa" });
      assert.equal(res.status, 201);
    }

    hcSafa = createFakeHc(tmpDir, "safa", safaTerminals({ "safa.mesh": "team" }));
    const hcPartner = createFakeHc(tmpDir, "partner", [
      { address: "t20", name: "reviewer", cwd: "/", state: "live", labels: { "safa.mesh": "team" } },
    ]);
    const common = { url: hub.url, token, configPath };
    [t10, t11, t12, partner] = await Promise.all([
      spawnRealMcp({ ...common, user: "safa", terminal: "t10", hcBin: hcSafa.hcBin }),
      spawnRealMcp({ ...common, user: "safa", terminal: "t11", hcBin: hcSafa.hcBin }),
      spawnRealMcp({ ...common, user: "safa", terminal: "t12", hcBin: hcSafa.hcBin }),
      spawnRealMcp({ ...common, user: "partner", terminal: "t20", hcBin: hcPartner.hcBin }),
    ]);
  });

  after(async () => {
    const clients = [t10, t11, t12, partner].filter(Boolean);
    await Promise.all(clients.map((c) => c.close()));
    for (const c of clients) {
      assert.equal(c.stderr, "", `Unexpected stderr from safa-mcp (${c.user}/${c.terminal})`);
    }
    if (hub) assert.equal(await hub.stop(), 0);
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("delivers a direct message between two agents of the same user, and only to the target", async () => {
    const sent = await t10.callToolJson("mesh_send", { to: "safa/t11", message: "API is ready on :8080" });
    assert.equal(sent.channel, "team");
    assert.equal(sent.message.from_user, "safa");
    assert.equal(sent.message.from_agent, "safa/t10");

    const inbox11 = await t11.callToolJson("mesh_inbox", { mark_read: true });
    assert.deepEqual(inbox11.messages.map((m) => m.body), ["API is ready on :8080"]);
    assert.deepEqual(inbox11.marked_read, [sent.message.id]);
    assert.equal(inbox11.messages[0].state, "read");

    // The sender does not see its own message; a sibling agent it wasn't addressed to doesn't either
    assert.deepEqual((await t10.callToolJson("mesh_inbox")).messages, []);
    assert.deepEqual((await t12.callToolJson("mesh_inbox", { channel: "team" })).messages, []);

    // t11 replies in-thread
    const reply = await t11.callToolJson("mesh_send", {
      to: "safa/t10",
      reply_to: sent.message.id,
      message: "Wiring the client now",
    });
    const inbox10 = await t10.callToolJson("mesh_inbox");
    assert.deepEqual(inbox10.messages.map((m) => m.id), [reply.message.id]);
    assert.equal(inbox10.messages[0].reply_to, sent.message.id);
  });

  it("shares broadcasts and context between same-user agents and with the partner laptop", async () => {
    const bc = await t10.callToolJson("mesh_send", { to: "all", message: "Deploy freeze at 5pm" });
    for (const agent of [t11, partner]) {
      const inbox = await agent.callToolJson("mesh_inbox");
      assert.ok(inbox.messages.some((m) => m.id === bc.message.id), `${agent.terminal} sees broadcast`);
    }
    const t12Team = await t12.callToolJson("mesh_inbox", { channel: "team" });
    assert.ok(t12Team.messages.some((m) => m.id === bc.message.id));
    assert.ok(!(await t10.callToolJson("mesh_inbox")).messages.some((m) => m.id === bc.message.id));
    // t12's default channel is `side`, which never sees team traffic
    assert.deepEqual((await t12.callToolJson("mesh_inbox")).messages, []);

    await t10.callToolJson("mesh_context_write", { key: "api-contract", content: "GET /v1/users" });
    const fromSibling = await t11.callToolJson("mesh_context_read", { key: "api-contract" });
    assert.equal(fromSibling.entry.content, "GET /v1/users");
    assert.equal(fromSibling.entry.updated_by, "safa/backend");
    const fromPartner = await partner.callToolJson("mesh_context_read", { key: "api-contract" });
    assert.equal(fromPartner.entry.content, "GET /v1/users");

    // Cross-laptop direct message lands with the right local agent only
    const dm = await partner.callToolJson("mesh_send", { to: "safa/t11", message: "LGTM from review" });
    assert.ok((await t11.callToolJson("mesh_inbox")).messages.some((m) => m.id === dm.message.id));
    assert.ok(!(await t10.callToolJson("mesh_inbox")).messages.some((m) => m.id === dm.message.id));
  });

  it("does not drop an old direct message buried under 100+ newer channel messages", async () => {
    const dm = await t10.callToolJson("mesh_send", { to: "safa/t11", message: "Buried but important" });
    for (let i = 0; i < 120; i++) {
      const res = await hubApi("POST", "/api/channels/team/messages", {
        from_user: "partner",
        from_agent: "partner/t20",
        to_target: "partner/t21",
        body: `chatter ${i}`,
      });
      assert.equal(res.status, 201);
    }
    const inbox = await t11.callToolJson("mesh_inbox");
    assert.ok(
      inbox.messages.some((m) => m.id === dm.message.id),
      "direct message must survive newer unrelated traffic"
    );
    assert.ok(inbox.messages.every((m) => !m.body.startsWith("chatter")));
  });

  it("enforces multi-channel opt-in and revokes access the moment a terminal is unlinked", async () => {
    const side = await t12.callToolJson("mesh_context_write", { key: "infra-plan", content: "side only" });
    assert.equal(side.channel, "side");
    const denied = await t11.callToolError("mesh_context_read", { key: "infra-plan", channel: "side" });
    assert.match(denied, /Access denied/);
    assert.equal(
      (await t11.callToolJson("mesh_context_list")).entries.some((e) => e.key === "infra-plan"),
      false
    );

    hcSafa.update(safaTerminals({}));
    const status = await t11.callToolJson("mesh_status");
    assert.equal(status.linked, false);
    assert.equal(await t11.callToolError("mesh_inbox"), UNLINKED_ERROR_MESSAGE);
    assert.equal(
      await t11.callToolError("mesh_send", { to: "safa/t10", message: "still here?" }),
      UNLINKED_ERROR_MESSAGE
    );
    // Siblings are unaffected
    assert.equal((await t10.callToolJson("mesh_status")).linked, true);
  });
});

describe("install.sh --mesh-mcp idempotency and file safety", () => {
  const REPO = path.resolve(__dirname, "..");
  let tmpDir;
  let home;
  let fakeBin;
  let codexLog;

  function runInstall(...args) {
    return execFileSync("sh", [path.join(REPO, "install.sh"), ...args], {
      env: {
        HOME: home,
        HERDR_APP_HOME: path.join(tmpDir, "herdr-app"),
        SAFA_BIN_DIR: path.join(tmpDir, "bin"),
        TMPDIR: tmpDir,
        // install.sh hands over to install.mjs, so node has to be found too.
        PATH: `${fakeBin}:${path.dirname(process.execPath)}:/usr/bin:/bin`,
      },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  }

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "safa-install-"));
    home = path.join(tmpDir, "home");
    fakeBin = path.join(tmpDir, "fakebin");
    codexLog = path.join(tmpDir, "codex.log");
    fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
    fs.mkdirSync(fakeBin);
    // Only jq and a fake codex on PATH: never touch the real agent CLIs' configs
    const jq = ["/usr/bin/jq", "/opt/homebrew/bin/jq", "/usr/local/bin/jq"].find((p) => fs.existsSync(p));
    assert.ok(jq, "jq is required for install.sh tests");
    fs.symlinkSync(jq, path.join(fakeBin, "jq"));
    const registered = path.join(tmpDir, "codex.registered");
    fs.writeFileSync(
      path.join(fakeBin, "codex"),
      `#!/bin/sh\necho "$*" >> "${codexLog}"\n` +
        `if [ "$2" = get ]; then [ -f "${registered}" ]; exit $?; fi\n` +
        `if [ "$2" = add ]; then touch "${registered}"; fi\n`,
      { mode: 0o755 }
    );
  });

  after(() => {
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("merges into ~/.claude.json keeping its mode, symlink, other keys and the user's env", () => {
    const dotfiles = path.join(tmpDir, "dotfiles");
    fs.mkdirSync(dotfiles);
    const real = path.join(dotfiles, "claude.json");
    fs.writeFileSync(
      real,
      JSON.stringify({
        oauthAccount: { emailAddress: "someone@example.com" },
        mcpServers: {
          other: { command: "other-mcp", args: [] },
          "safa-mesh": { command: "/old/safa-mcp", args: [], env: { SAFA_MESH_USER: "safa" } },
        },
      })
    );
    fs.chmodSync(real, 0o600);
    const link = path.join(home, ".claude.json");
    fs.symlinkSync(real, link);

    const out1 = runInstall("--mesh-mcp");
    assert.match(out1, /Registered safa-mesh MCP server in .*\.claude\.json/);
    assert.equal(fs.lstatSync(link).isSymbolicLink(), true, "symlink must be preserved");
    assert.equal(fs.statSync(real).mode & 0o777, 0o600, "mode must stay 0600");

    const cfg = JSON.parse(fs.readFileSync(real, "utf8"));
    assert.equal(cfg.oauthAccount.emailAddress, "someone@example.com");
    assert.deepEqual(cfg.mcpServers.other, { command: "other-mcp", args: [] });
    assert.deepEqual(cfg.mcpServers["safa-mesh"], {
      command: path.join(tmpDir, "bin", "safa-mcp"),
      args: [],
      env: { SAFA_MESH_USER: "safa" },
    });
    assert.equal(
      fs.readlinkSync(path.join(tmpDir, "bin", "safa-mcp")),
      path.join(REPO, "mesh", "bin", "safa-mcp")
    );

    // Second run: nothing to change, file untouched, Codex not re-added
    const before = fs.readFileSync(real, "utf8");
    const out2 = runInstall("--mesh-mcp");
    assert.match(out2, /already registered in .*\.claude\.json/);
    assert.match(out2, /already registered in Codex/);
    assert.equal(fs.readFileSync(real, "utf8"), before);
    const codexCalls = fs.readFileSync(codexLog, "utf8").trim().split("\n");
    assert.equal(codexCalls.filter((c) => c.startsWith("mcp add")).length, 1);
    assert.deepEqual(
      fs.readdirSync(tmpDir).filter((f) => f.startsWith("safa-mesh-mcp.")),
      [],
      "no temp files left behind"
    );
  });

  it("leaves an unparseable ~/.claude.json untouched and fails loudly", () => {
    const link = path.join(home, ".claude.json");
    fs.rmSync(link);
    fs.writeFileSync(link, "{ not json", { mode: 0o600 });
    assert.throws(() => runInstall("--mesh-mcp"), /Could not parse/);
    assert.equal(fs.readFileSync(link, "utf8"), "{ not json");
  });
});
