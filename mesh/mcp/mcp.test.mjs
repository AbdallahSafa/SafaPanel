import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  UNLINKED_ERROR_MESSAGE,
  loadConfig,
  parseChannels,
  resolveAuthorizedChannel,
  resolveIdentity,
} from "./identity.mjs";
import { createMcpHandler, displayHubUrl, redactSecrets } from "./server.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SAFA_MCP_BIN = path.resolve(__dirname, "..", "bin", "safa-mcp");

/**
 * In-memory mock Safa Mesh HTTP Hub implementing SPEC.md §5 endpoints.
 */
function createMockHub({ token = "test-secret-token" } = {}) {
  const state = {
    requests: [],
    channels: new Map(),
    members: new Map(),
    context: new Map(), // channelId -> Map<key, { entry, revisions }>
    messages: new Map(), // channelId -> Array<msg>
    claims: new Map(), // channelId -> Map<scope, claim>
  };

  function ensureChannel(id, title = id) {
    if (!state.channels.has(id)) {
      state.channels.set(id, {
        id,
        title,
        description: "",
        archived: 0,
        created_by: "safa",
        created_at: Date.now(),
      });
    }
    if (!state.members.has(id)) state.members.set(id, []);
    if (!state.context.has(id)) state.context.set(id, new Map());
    if (!state.messages.has(id)) state.messages.set(id, []);
    if (!state.claims.has(id)) state.claims.set(id, new Map());
  }

  ensureChannel("auth-refactor", "Auth Refactor");
  ensureChannel("sprint-14", "Sprint 14");
  ensureChannel("secret-channel", "Secret Channel");

  state.members.get("auth-refactor").push(
    {
      channel_id: "auth-refactor",
      member_id: "safa/t7",
      owner: "safa",
      terminal: "t7",
      name: "api-dev",
      role: "dev",
      status: "working",
      branch: "feat/oauth",
      doing: "Refactoring session store",
      last_seen: Date.now(),
    },
    {
      channel_id: "auth-refactor",
      member_id: "alex/t4",
      owner: "alex",
      terminal: "t4",
      name: "ui-dev",
      role: "design",
      status: "idle",
      branch: "feat/login-ui",
      doing: "",
      last_seen: Date.now(),
    }
  );

  let msgCounter = 1;

  function sendJson(res, status, data) {
    const body = JSON.stringify(data);
    res.writeHead(status, {
      "Content-Type": "application/json",
      "Content-Length": Buffer.byteLength(body),
    });
    res.end(body);
  }

  function readBody(req) {
    return new Promise((resolve, reject) => {
      let data = "";
      req.on("data", (chunk) => {
        data += chunk;
      });
      req.on("end", () => {
        if (!data) return resolve({});
        try {
          resolve(JSON.parse(data));
        } catch (err) {
          reject(err);
        }
      });
      req.on("error", reject);
    });
  }

  const server = http.createServer(async (req, res) => {
    const urlObj = new URL(req.url, "http://127.0.0.1");
    const pathname = urlObj.pathname;

    state.requests.push({
      method: req.method,
      path: pathname,
      query: urlObj.search,
      auth: req.headers.authorization || "",
    });

    if (req.method === "GET" && pathname === "/health") {
      return sendJson(res, 200, { ok: true, version: "0.1" });
    }

    if (req.headers.authorization !== `Bearer ${token}`) {
      return sendJson(res, 401, {
        error: { code: "unauthorized", message: "Invalid or missing bearer token" },
      });
    }

    const body =
      req.method === "POST" || req.method === "PUT" || req.method === "PATCH"
        ? await readBody(req)
        : null;

    // GET /api/channels/:id/snapshot
    let m = pathname.match(/^\/api\/channels\/([^/]+)\/snapshot$/);
    if (m && req.method === "GET") {
      const ch = decodeURIComponent(m[1]);
      if (!state.channels.has(ch)) {
        return sendJson(res, 404, { error: { code: "not_found", message: "Channel not found" } });
      }
      return sendJson(res, 200, {
        channel: state.channels.get(ch),
        members: state.members.get(ch),
        context: [...state.context.get(ch).values()].map((v) => v.entry),
        messages: state.messages.get(ch),
        claims: [...state.claims.get(ch).values()],
      });
    }

    // GET /api/channels/:id/context
    m = pathname.match(/^\/api\/channels\/([^/]+)\/context$/);
    if (m && req.method === "GET") {
      const ch = decodeURIComponent(m[1]);
      ensureChannel(ch);
      return sendJson(res, 200, {
        entries: [...state.context.get(ch).values()].map((v) => v.entry),
      });
    }

    // GET / PUT /api/channels/:id/context/:key
    m = pathname.match(/^\/api\/channels\/([^/]+)\/context\/([^/]+)$/);
    if (m) {
      const ch = decodeURIComponent(m[1]);
      const key = decodeURIComponent(m[2]);
      ensureChannel(ch);
      const map = state.context.get(ch);

      if (req.method === "GET") {
        const rec = map.get(key);
        if (!rec) {
          return sendJson(res, 404, {
            error: { code: "not_found", message: `Context note '${key}' not found` },
          });
        }
        return sendJson(res, 200, {
          entry: rec.entry,
          revisions: rec.revisions,
        });
      }

      if (req.method === "PUT") {
        const existing = map.get(key);
        const now = Date.now();
        const version = existing ? existing.entry.version + 1 : 1;
        const entry = {
          channel_id: ch,
          key,
          title: body.title ?? existing?.entry.title ?? key,
          content: body.content,
          tags: body.tags ?? existing?.entry.tags ?? [],
          pinned: body.pinned !== undefined ? (body.pinned ? 1 : 0) : (existing?.entry.pinned ?? 0),
          version,
          updated_by: body.updated_by,
          updated_at: now,
        };
        const revisions = existing ? [...existing.revisions] : [];
        revisions.push({
          id: revisions.length + 1,
          channel_id: ch,
          key,
          version,
          content: body.content,
          summary: body.summary ?? "",
          updated_by: body.updated_by,
          updated_at: now,
        });
        map.set(key, { entry, revisions });
        return sendJson(res, 200, { entry });
      }
    }

    // GET / POST /api/channels/:id/messages
    m = pathname.match(/^\/api\/channels\/([^/]+)\/messages$/);
    if (m) {
      const ch = decodeURIComponent(m[1]);
      ensureChannel(ch);
      const list = state.messages.get(ch);

      if (req.method === "GET") {
        const to = urlObj.searchParams.get("to");
        const st = urlObj.searchParams.get("state");
        const limit = Number(urlObj.searchParams.get("limit") || 50);
        const targets = to ? new Set(to.split(",")) : null;
        const states = st ? new Set(st.split(",")) : null;
        const filtered = list
          .filter((msg) => (!targets || targets.has(msg.to_target)) && (!states || states.has(msg.state)))
          .slice(-limit);
        return sendJson(res, 200, { messages: filtered });
      }

      if (req.method === "POST") {
        const now = Date.now();
        const message = {
          id: `msg_${msgCounter++}`,
          channel_id: ch,
          from_user: body.from_user,
          from_agent: body.from_agent,
          from_name: body.from_name,
          to_target: body.to_target,
          body: body.body,
          reply_to: body.reply_to ?? null,
          state: "unread",
          created_at: now,
          updated_at: now,
        };
        list.push(message);
        return sendJson(res, 201, { message });
      }
    }

    // PATCH /api/channels/:id/messages/:msgId
    m = pathname.match(/^\/api\/channels\/([^/]+)\/messages\/([^/]+)$/);
    if (m && req.method === "PATCH") {
      const ch = decodeURIComponent(m[1]);
      const msgId = decodeURIComponent(m[2]);
      ensureChannel(ch);
      const list = state.messages.get(ch);
      const msg = list.find((item) => item.id === msgId);
      if (!msg) {
        return sendJson(res, 404, { error: { code: "not_found", message: "Message not found" } });
      }
      msg.state = body.state;
      msg.updated_at = Date.now();
      return sendJson(res, 200, { message: msg });
    }

    // PUT / DELETE /api/channels/:id/claims
    m = pathname.match(/^\/api\/channels\/([^/]+)\/claims$/);
    if (m) {
      const ch = decodeURIComponent(m[1]);
      ensureChannel(ch);
      const claims = state.claims.get(ch);

      if (req.method === "PUT") {
        const claim = {
          channel_id: ch,
          scope: body.scope,
          owner: body.owner,
          agent: body.agent,
          note: body.note ?? "",
          updated_at: Date.now(),
        };
        claims.set(body.scope, claim);
        return sendJson(res, 200, { claim });
      }

      if (req.method === "DELETE") {
        const scope = urlObj.searchParams.get("scope") || "";
        claims.delete(scope);
        return sendJson(res, 200, { ok: true });
      }
    }

    return sendJson(res, 404, { error: { code: "not_found", message: `Unknown route ${pathname}` } });
  });

  return {
    state,
    ensureChannel,
    async start() {
      await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
      const addr = server.address();
      return `http://127.0.0.1:${addr.port}`;
    },
    async close() {
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

/**
 * Helper to spawn `mesh/bin/safa-mcp` and exchange newline-delimited JSON-RPC 2.0 frames.
 */
function spawnMcpClient(envOverrides = {}) {
  // Build a clean env that does not accidentally inherit HC_TERMINAL_ID or SAFA_MESH_* from parent
  const cleanEnv = { ...process.env };
  for (const key of Object.keys(cleanEnv)) {
    if (key.startsWith("SAFA_MESH_") || key.startsWith("HC_")) {
      delete cleanEnv[key];
    }
  }
  const env = {
    ...cleanEnv,
    SAFA_MESH_NO_KEYCHAIN: "1",
    ...envOverrides,
  };

  const child = spawn(SAFA_MCP_BIN, [], {
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });

  let stdoutBuf = "";
  let stderrText = "";
  const waiters = [];
  const rawLines = [];

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    stdoutBuf += chunk;
    let idx;
    while ((idx = stdoutBuf.indexOf("\n")) !== -1) {
      const line = stdoutBuf.slice(0, idx);
      stdoutBuf = stdoutBuf.slice(idx + 1);
      rawLines.push(line);
      const parsed = JSON.parse(line); // Fails immediately if non-JSON ever hits stdout!
      if (waiters.length > 0) {
        const resolve = waiters.shift();
        resolve(parsed);
      }
    }
  });

  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderrText += chunk;
  });

  let nextId = 1;

  function sendRaw(line) {
    child.stdin.write(`${line}\n`);
  }

  function nextResponse(timeoutMs = 5000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`Timed out waiting for MCP response. stderr=${stderrText}`));
      }, timeoutMs);
      waiters.push((msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
    });
  }

  async function request(method, params) {
    const id = nextId++;
    const payload = { jsonrpc: "2.0", id, method };
    if (params !== undefined) payload.params = params;
    const p = nextResponse();
    sendRaw(JSON.stringify(payload));
    const resp = await p;
    assert.equal(resp.jsonrpc, "2.0");
    assert.equal(resp.id, id);
    return resp;
  }

  function notify(method, params) {
    const payload = { jsonrpc: "2.0", method };
    if (params !== undefined) payload.params = params;
    sendRaw(JSON.stringify(payload));
  }

  async function callTool(name, args = {}) {
    const resp = await request("tools/call", { name, arguments: args });
    assert.equal(resp.error, undefined, `Unexpected JSON-RPC error: ${JSON.stringify(resp.error)}`);
    return resp.result;
  }

  async function close() {
    child.stdin.end();
    await new Promise((resolve) => {
      child.once("exit", resolve);
      setTimeout(() => {
        child.kill("SIGTERM");
        resolve();
      }, 1500);
    });
  }

  return {
    child,
    request,
    notify,
    sendRaw,
    nextResponse,
    callTool,
    close,
    get stderr() {
      return stderrText;
    },
    get rawLines() {
      return rawLines;
    },
  };
}

/**
 * Create a fake `hc` executable backed by a JSON state file so tests can exercise
 * real `hc get <id> --json` and `hc ls --json` lookups and live link/unlink updates.
 */
function createFakeHcScript(tmpDir, initialState) {
  const statePath = path.join(tmpDir, "hc-state.json");
  const scriptPath = path.join(tmpDir, "fake-hc");
  fs.writeFileSync(statePath, JSON.stringify(initialState, null, 2));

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
    updateState(nextState) {
      fs.writeFileSync(statePath, JSON.stringify(nextState, null, 2));
    },
  };
}

describe("identity.mjs unit tests", () => {
  it("parseChannels parses comma-separated slugs, preserves order, deduplicates, and filters invalid slugs", () => {
    assert.deepEqual(
      parseChannels(" auth-refactor , sprint-14, auth-refactor, INVALID!, -bad, ok_2 "),
      ["auth-refactor", "sprint-14", "ok_2"]
    );
    assert.deepEqual(parseChannels(""), []);
    assert.deepEqual(parseChannels(null), []);
  });

  it("loadConfig respects precedence: env overrides -> config.json -> macOS Keychain", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "safa-mcp-cfg-"));
    const cfgPath = path.join(tmpDir, "config.json");
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        url: "http://100.1.2.3:7474/",
        user: "file-user",
        token: "file-token",
      })
    );

    const keychainCalls = [];
    const fakeExec = (cmd, args) => {
      keychainCalls.push([cmd, args]);
      return { ok: true, stdout: "keychain-token\n", stderr: "" };
    };

    // 1. Env overrides everything
    const cfgEnv = loadConfig({
      env: {
        SAFA_MESH_CONFIG: cfgPath,
        SAFA_MESH_URL: "http://127.0.0.1:9999/",
        SAFA_MESH_USER: "env-user",
        SAFA_MESH_TOKEN: "env-token",
      },
      exec: fakeExec,
      platform: "darwin",
    });
    assert.equal(cfgEnv.url, "http://127.0.0.1:9999");
    assert.equal(cfgEnv.user, "env-user");
    assert.equal(cfgEnv.token, "env-token");
    assert.equal(keychainCalls.length, 0);

    // 2. Config file used when env overrides absent
    const cfgFile = loadConfig({
      env: { SAFA_MESH_CONFIG: cfgPath },
      exec: fakeExec,
      platform: "darwin",
    });
    assert.equal(cfgFile.url, "http://100.1.2.3:7474");
    assert.equal(cfgFile.user, "file-user");
    assert.equal(cfgFile.token, "file-token");
    assert.equal(keychainCalls.length, 0);

    // 3. Keychain used when token absent from env and config.json
    fs.writeFileSync(cfgPath, JSON.stringify({ url: "http://100.1.2.3:7474", user: "safa" }));
    const cfgKeychain = loadConfig({
      env: { SAFA_MESH_CONFIG: cfgPath },
      exec: fakeExec,
      platform: "darwin",
    });
    assert.equal(cfgKeychain.token, "keychain-token");
    assert.equal(keychainCalls.length, 1);
    assert.deepEqual(keychainCalls[0], [
      "security",
      ["find-generic-password", "-a", "safa-panel", "-s", "safa-mesh-token", "-w"],
    ]);

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("resolveIdentity walks ppids and resolves terminal via hc ls --json + hc get --json", () => {
    const ppidMap = new Map([
      [5000, 4000],
      [4000, 3000],
      [3000, 1],
    ]);

    const fakeExec = (cmd, args) => {
      if (cmd === "ps") {
        const pid = Number(args[args.indexOf("-p") + 1]);
        const ppid = ppidMap.get(pid);
        return ppid ? { ok: true, stdout: `${ppid}\n`, stderr: "" } : { ok: false, stdout: "", stderr: "" };
      }
      if (cmd === "/mock/hc" && args[0] === "ls") {
        // Real Herdr Core omits pid on ls summary rows
        return {
          ok: true,
          stdout: JSON.stringify({
            terminals: [
              { address: "t1", state: "live" },
              { address: "t7", state: "live" },
            ],
          }),
          stderr: "",
        };
      }
      if (cmd === "/mock/hc" && args[0] === "get" && args[1] === "t1") {
        return {
          ok: true,
          stdout: JSON.stringify({ address: "t1", pid: 9999, labels: {} }),
          stderr: "",
        };
      }
      if (cmd === "/mock/hc" && args[0] === "get" && args[1] === "t7") {
        return {
          ok: true,
          stdout: JSON.stringify({
            address: "t7",
            pid: 3000,
            name: "api-dev",
            cwd: "/tmp/repo",
            labels: {
              "safa.mesh": "auth-refactor,sprint-14",
              "safa.role": "dev",
            },
          }),
          stderr: "",
        };
      }
      if (cmd === "git") {
        return { ok: true, stdout: "feat/oauth\n", stderr: "" };
      }
      return { ok: false, stdout: "", stderr: "unexpected" };
    };

    const identity = resolveIdentity({
      env: { SAFA_MESH_USER: "safa", SAFA_MESH_URL: "http://127.0.0.1:7474", SAFA_MESH_TOKEN: "tok" },
      pid: 5000,
      hcBin: "/mock/hc",
      exec: fakeExec,
    });

    assert.equal(identity.linked, true);
    assert.equal(identity.terminal, "t7");
    assert.equal(identity.agentName, "api-dev");
    assert.equal(identity.role, "dev");
    assert.equal(identity.branch, "feat/oauth");
    assert.deepEqual(identity.channels, ["auth-refactor", "sprint-14"]);
    assert.equal(identity.defaultChannel, "auth-refactor");
    assert.equal(identity.memberId, "safa/t7");
  });

  it("resolveIdentity fails closed when outside Herdr or when hc is unavailable", () => {
    const failingExec = () => ({ ok: false, stdout: "", stderr: "hc not found" });
    const identity = resolveIdentity({
      env: { SAFA_MESH_USER: "safa", SAFA_MESH_URL: "http://127.0.0.1:7474", SAFA_MESH_TOKEN: "tok" },
      pid: 99999,
      hcBin: "/nonexistent/hc",
      exec: failingExec,
    });
    assert.equal(identity.linked, false);
    assert.equal(identity.terminal, null);
    assert.deepEqual(identity.channels, []);
    assert.equal(identity.memberId, null);
  });

  it("resolveAuthorizedChannel denies unlinked terminals and cross-channel access", () => {
    const unlinked = { linked: false, terminal: "t9", channels: [] };
    const r1 = resolveAuthorizedChannel(unlinked, undefined);
    assert.equal(r1.ok, false);
    assert.equal(r1.message, UNLINKED_ERROR_MESSAGE);

    const linked = { linked: true, terminal: "t7", channels: ["auth-refactor", "sprint-14"] };
    assert.deepEqual(resolveAuthorizedChannel(linked, undefined), {
      ok: true,
      channel: "auth-refactor",
    });
    assert.deepEqual(resolveAuthorizedChannel(linked, "sprint-14"), {
      ok: true,
      channel: "sprint-14",
    });

    const denied = resolveAuthorizedChannel(linked, "other-channel");
    assert.equal(denied.ok, false);
    assert.match(denied.message, /Access denied/i);
  });

  it("resolveIdentity reuses a cached terminalHint instead of re-walking parent PIDs", () => {
    const calls = [];
    const exec = (cmd, args) => {
      calls.push([cmd, ...args].join(" "));
      if (cmd === "/mock/hc" && args[0] === "get" && args[1] === "t7") {
        return {
          ok: true,
          stdout: JSON.stringify({ address: "t7", name: "api-dev", labels: { "safa.mesh": "auth-refactor" } }),
          stderr: "",
        };
      }
      return { ok: false, stdout: "", stderr: "unexpected" };
    };
    const identity = resolveIdentity({
      env: { SAFA_MESH_USER: "safa", SAFA_MESH_TOKEN: "tok" },
      pid: 5000,
      hcBin: "/mock/hc",
      exec,
      terminalHint: "t7",
    });
    assert.equal(identity.terminal, "t7");
    assert.deepEqual(identity.channels, ["auth-refactor"]);
    assert.equal(calls.some((c) => c.startsWith("ps ")), false);
    assert.deepEqual(calls, ["/mock/hc get t7 --json"]);
  });

  it("createMcpHandler walks PIDs once, then re-reads labels each call (unlink still revokes)", async () => {
    let labels = { "safa.mesh": "auth-refactor" };
    let psCalls = 0;
    const exec = (cmd, args) => {
      if (cmd === "ps") {
        psCalls++;
        const pid = Number(args[args.indexOf("-p") + 1]);
        return pid === process.pid ? { ok: true, stdout: "4242\n", stderr: "" } : { ok: false, stdout: "", stderr: "" };
      }
      if (cmd === "/mock/hc" && args[0] === "ls") {
        return { ok: true, stdout: JSON.stringify({ terminals: [{ address: "t11", state: "live" }] }), stderr: "" };
      }
      if (cmd === "/mock/hc" && args[0] === "get" && args[1] === "t11") {
        return { ok: true, stdout: JSON.stringify({ address: "t11", pid: 4242, labels }), stderr: "" };
      }
      return { ok: false, stdout: "", stderr: "" };
    };
    const { callTool } = createMcpHandler({
      env: { SAFA_MESH_NO_KEYCHAIN: "1" },
      exec,
      hcBin: "/mock/hc",
      loadConfig: () => ({ url: "http://hub.invalid", user: "safa", token: "tok" }),
      hubRequest: async () => ({ entries: [] }),
    });
    const first = JSON.parse((await callTool("mesh_status")).content[0].text);
    assert.equal(first.terminal, "t11");
    assert.equal(first.linked, true);
    const walks = psCalls;
    assert.ok(walks > 0);

    const second = await callTool("mesh_context_list");
    assert.equal(second.isError, undefined);
    assert.equal(psCalls, walks, "terminal should come from the cache");

    labels = {};
    const revoked = await callTool("mesh_context_list");
    assert.equal(revoked.isError, true);
    assert.equal(revoked.content[0].text, UNLINKED_ERROR_MESSAGE);
  });

  // Fake `hc get <addr> --json` over a map of terminals; records every lookup.
  function fakeHcTree(terminals) {
    const gets = [];
    const exec = (cmd, args) => {
      if (cmd === "/mock/hc" && args[0] === "get") {
        gets.push(args[1]);
        const found = terminals[args[1]];
        return found
          ? { ok: true, stdout: JSON.stringify({ address: args[1], ...found }), stderr: "" }
          : { ok: false, stdout: "", stderr: "not found" };
      }
      return { ok: false, stdout: "", stderr: "unexpected" };
    };
    const resolve = (terminal, env = {}) =>
      resolveIdentity({
        env: { SAFA_MESH_USER: "safa", SAFA_MESH_TOKEN: "tok", HC_TERMINAL_ID: terminal, ...env },
        hcBin: "/mock/hc",
        exec,
      });
    return { exec, gets, resolve };
  }

  it("resolveIdentity: a terminal's own safa.mesh label wins over its parent's", () => {
    const hc = fakeHcTree({
      t1: { labels: { "safa.mesh": "parent-chan" } },
      t2: { parent: "t1", labels: { "safa.mesh": "own-chan" } },
    });
    const identity = hc.resolve("t2");
    assert.deepEqual(identity.channels, ["own-chan"]);
    assert.equal(identity.inheritedFrom, null);
    assert.deepEqual(hc.gets, ["t2"], "a linked terminal never looks at its ancestors");
  });

  it("resolveIdentity: an unlinked sub-agent inherits its parent's channels", () => {
    const hc = fakeHcTree({
      t1: { labels: { "safa.mesh": "auth-refactor,sprint-14", "safa.role": "lead" } },
      t2: { parent: "t1", name: "helper", labels: {} },
    });
    const identity = hc.resolve("t2");
    assert.equal(identity.linked, true);
    assert.deepEqual(identity.channels, ["auth-refactor", "sprint-14"]);
    assert.equal(identity.defaultChannel, "auth-refactor");
    assert.equal(identity.inheritedFrom, "t1");
    // Only the channels are inherited; the sub-agent keeps its own identity.
    assert.equal(identity.terminal, "t2");
    assert.equal(identity.memberId, "safa/t2");
    assert.equal(identity.agentName, "helper");
    assert.equal(identity.role, "dev");
    assert.deepEqual(resolveAuthorizedChannel(identity, "sprint-14"), { ok: true, channel: "sprint-14" });
    assert.equal(resolveAuthorizedChannel(identity, "other").ok, false);
  });

  it("resolveIdentity: an own label with no valid channel falls back to the parent", () => {
    const hc = fakeHcTree({
      t1: { labels: { "safa.mesh": "parent-chan" } },
      t2: { parent: "t1", labels: { "safa.mesh": "NOT VALID, ," } },
    });
    const identity = hc.resolve("t2");
    assert.deepEqual(identity.channels, ["parent-chan"]);
    assert.equal(identity.inheritedFrom, "t1");
  });

  it("resolveIdentity: inherits from the nearest linked ancestor (grandparent)", () => {
    const hc = fakeHcTree({
      t0: { labels: { "safa.mesh": "far-chan" } },
      t1: { parent: "t0", labels: { "safa.mesh": "near-chan" } },
      t2: { parent: "t1", labels: { "safa.mesh": "" } },
      t3: { parent: "t2", labels: {} },
    });
    const identity = hc.resolve("t3");
    assert.deepEqual(identity.channels, ["near-chan"]);
    assert.equal(identity.inheritedFrom, "t1");
    assert.deepEqual(hc.gets, ["t3", "t2", "t1"]);
  });

  it("resolveIdentity: stops on a parent cycle, a missing parent, and after 16 hops", () => {
    const cycle = fakeHcTree({
      t1: { parent: "t3", labels: {} },
      t2: { parent: "t1", labels: {} },
      t3: { parent: "t2", labels: {} },
    });
    const looped = cycle.resolve("t3");
    assert.equal(looped.linked, false);
    assert.deepEqual(looped.channels, []);
    assert.equal(looped.inheritedFrom, null);
    assert.deepEqual(cycle.gets, ["t3", "t2", "t1"], "each terminal is read once");

    const selfParent = fakeHcTree({ t1: { parent: "t1", labels: {} } });
    assert.equal(selfParent.resolve("t1").linked, false);
    assert.deepEqual(selfParent.gets, ["t1"]);

    // t2's parent no longer exists, so the linked t0 beyond it is out of reach.
    const missing = fakeHcTree({
      t0: { labels: { "safa.mesh": "chan" } },
      t2: { parent: "gone", labels: {} },
    });
    const orphan = missing.resolve("t2");
    assert.equal(orphan.linked, false);
    assert.equal(orphan.inheritedFrom, null);
    assert.deepEqual(missing.gets, ["t2", "gone"]);

    // A chain c0 <- c1 <- ... <- c20 with only the root linked.
    const chain = { c0: { labels: { "safa.mesh": "root-chan" } } };
    for (let i = 1; i <= 20; i++) chain[`c${i}`] = { parent: `c${i - 1}`, labels: {} };
    const near = fakeHcTree(chain);
    const within = near.resolve("c16");
    assert.deepEqual(within.channels, ["root-chan"], "the 16th ancestor is still reached");
    assert.equal(within.inheritedFrom, "c0");
    const far = fakeHcTree(chain);
    const beyond = far.resolve("c17");
    assert.equal(beyond.linked, false);
    assert.equal(beyond.inheritedFrom, null);
    assert.equal(far.gets.length, 17, "itself plus 16 ancestors");
  });

  it("resolveIdentity: an unlinked parent leaves the sub-agent unlinked", () => {
    const hc = fakeHcTree({
      t1: { labels: { "safa.role": "lead" } },
      t2: { parent: "t1", labels: {} },
    });
    const identity = hc.resolve("t2");
    assert.equal(identity.linked, false);
    assert.deepEqual(identity.channels, []);
    assert.equal(identity.inheritedFrom, null);
    assert.equal(resolveAuthorizedChannel(identity, undefined).message, UNLINKED_ERROR_MESSAGE);
  });

  it("resolveIdentity: SAFA_MESH_CHANNELS override is used as is and never inherits", () => {
    const hc = fakeHcTree({
      t1: { labels: { "safa.mesh": "parent-chan" } },
      t2: { parent: "t1", labels: {} },
    });
    const overridden = hc.resolve("t2", { SAFA_MESH_CHANNELS: "env-chan" });
    assert.deepEqual(overridden.channels, ["env-chan"]);
    assert.equal(overridden.inheritedFrom, null);

    // An empty override means "unlinked", not "ask the parent".
    const empty = hc.resolve("t2", { SAFA_MESH_CHANNELS: "" });
    assert.equal(empty.linked, false);
    assert.equal(empty.inheritedFrom, null);
    assert.ok(!hc.gets.includes("t1"));
  });

  it("createMcpHandler reports inherited_from and re-reads the ancestor's label on every call", async () => {
    const terminals = {
      t1: { labels: { "safa.mesh": "auth-refactor" } },
      t2: { parent: "t1", labels: {} },
    };
    const hc = fakeHcTree(terminals);
    const paths = [];
    const { callTool } = createMcpHandler({
      env: { SAFA_MESH_NO_KEYCHAIN: "1", HC_TERMINAL_ID: "t2" },
      exec: hc.exec,
      hcBin: "/mock/hc",
      loadConfig: () => ({ url: "http://hub.invalid", user: "safa", token: "tok" }),
      hubRequest: async (_config, _method, pathname) => {
        paths.push(pathname);
        return { entries: [] };
      },
    });

    const status = JSON.parse((await callTool("mesh_status")).content[0].text);
    assert.equal(status.linked, true);
    assert.deepEqual(status.channels, ["auth-refactor"]);
    assert.equal(status.inherited_from, "t1");
    assert.equal(status.memberId, "safa/t2");

    assert.equal((await callTool("mesh_context_list")).isError, undefined);
    assert.deepEqual(paths, ["/api/channels/auth-refactor/context"]);

    // The human moves the parent to another channel, then unlinks it.
    terminals.t1.labels = { "safa.mesh": "sprint-14" };
    await callTool("mesh_context_list");
    assert.equal(paths.at(-1), "/api/channels/sprint-14/context");

    terminals.t1.labels = {};
    const revoked = await callTool("mesh_context_list");
    assert.equal(revoked.isError, true);
    assert.equal(revoked.content[0].text, UNLINKED_ERROR_MESSAGE);
    assert.equal(paths.length, 2, "nothing reaches the hub once the parent is unlinked");
    const after = JSON.parse((await callTool("mesh_status")).content[0].text);
    assert.equal(after.linked, false);
    assert.equal(after.inherited_from, null);

    // Linking the sub-agent itself: its own label wins and nothing is inherited.
    terminals.t1.labels = { "safa.mesh": "auth-refactor" };
    terminals.t2.labels = { "safa.mesh": "own-chan" };
    const own = JSON.parse((await callTool("mesh_status")).content[0].text);
    assert.deepEqual(own.channels, ["own-chan"]);
    assert.equal(own.inherited_from, null);
  });

  it("redactSecrets and displayHubUrl never surface the bearer token", () => {
    const token = "s3cr3t-token-value";
    assert.equal(
      redactSecrets(`echo: Authorization: Bearer ${token} and raw ${token}`, token),
      "echo: Authorization: Bearer [REDACTED] and raw [REDACTED]"
    );
    assert.equal(
      displayHubUrl(`http://user:${token}@100.64.0.1:7474/?token=${token}`),
      "http://100.64.0.1:7474"
    );
    assert.equal(displayHubUrl("http://127.0.0.1:7474"), "http://127.0.0.1:7474");
  });
});

describe("safa-mcp stdio JSON-RPC 2.0 integration tests", () => {
  let hub;
  let hubUrl;
  let tmpDir;

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "safa-mcp-test-"));
    hub = createMockHub({ token: "test-secret-token" });
    hubUrl = await hub.start();
  });

  after(async () => {
    await hub.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("handles initialize (2024-11-05 & 2025-03-26), notifications/initialized, ping, errors, and tools/list", async () => {
    const client = spawnMcpClient({
      SAFA_MESH_URL: hubUrl,
      SAFA_MESH_TOKEN: "test-secret-token",
      SAFA_MESH_USER: "safa",
      SAFA_MESH_TERMINAL: "t7",
      SAFA_MESH_CHANNELS: "auth-refactor",
    });

    try {
      const init1 = await client.request("initialize", {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "test-client", version: "1.0" },
      });
      assert.equal(init1.result.protocolVersion, "2024-11-05");
      assert.equal(init1.result.serverInfo.name, "safa-mesh");
      assert.ok(init1.result.capabilities.tools);

      const init2 = await client.request("initialize", {
        protocolVersion: "2025-03-26",
      });
      assert.equal(init2.result.protocolVersion, "2025-03-26");

      const init3 = await client.request("initialize", { protocolVersion: "2025-06-18" });
      assert.equal(init3.result.protocolVersion, "2025-06-18");
      const initUnknown = await client.request("initialize", { protocolVersion: "1999-01-01" });
      assert.equal(initUnknown.result.protocolVersion, "2024-11-05");

      // Notification must NOT produce any response
      client.notify("notifications/initialized");

      const ping = await client.request("ping");
      assert.deepEqual(ping.result, {});

      const list = await client.request("tools/list");
      const names = list.result.tools.map((t) => t.name).sort();
      assert.deepEqual(names, [
        "mesh_claim",
        "mesh_context_list",
        "mesh_context_read",
        "mesh_context_write",
        "mesh_inbox",
        "mesh_roster",
        "mesh_send",
        "mesh_status",
      ]);

      // Invalid JSON -> -32700
      const parseErrP = client.nextResponse();
      client.sendRaw("{not-valid-json");
      const parseErr = await parseErrP;
      assert.equal(parseErr.error.code, -32700);

      // Unknown method -> -32601
      const methodErr = await client.request("nonexistent/method");
      assert.equal(methodErr.error.code, -32601);

      // Unknown tool -> -32602
      const toolErr = await client.request("tools/call", { name: "mesh_nonexistent", arguments: {} });
      assert.equal(toolErr.error.code, -32602);
    } finally {
      await client.close();
    }
  });

  it("strictly denies unlinked terminals on all tools except mesh_status without hitting the hub", async () => {
    const fakeHc = createFakeHcScript(tmpDir, {
      terminals: [
        {
          address: "t99",
          name: "private-agent",
          cwd: tmpDir,
          state: "live",
          labels: { "safa.role": "dev" }, // NO safa.mesh label
        },
      ],
    });

    const reqCountBefore = hub.state.requests.length;
    const client = spawnMcpClient({
      HC_BIN: fakeHc.hcBin,
      HC_TERMINAL_ID: "t99",
      SAFA_MESH_URL: hubUrl,
      SAFA_MESH_TOKEN: "test-secret-token",
      SAFA_MESH_USER: "safa",
    });

    try {
      // mesh_status MUST work when unlinked
      const statusRes = await client.callTool("mesh_status");
      assert.ok(!statusRes.isError);
      const status = JSON.parse(statusRes.content[0].text);
      assert.equal(status.linked, false);
      assert.equal(status.terminal, "t99");
      assert.equal(status.agentName, "private-agent");
      assert.deepEqual(status.channels, []);

      // All 7 other tools MUST be denied with UNLINKED_ERROR_MESSAGE
      const deniedCalls = [
        ["mesh_roster", {}],
        ["mesh_context_list", {}],
        ["mesh_context_read", { key: "api-contract" }],
        ["mesh_context_write", { key: "api-contract", content: "hi" }],
        ["mesh_send", { to: "all", message: "hello" }],
        ["mesh_inbox", {}],
        ["mesh_claim", { scope: "src/*" }],
      ];

      for (const [toolName, args] of deniedCalls) {
        const res = await client.callTool(toolName, args);
        assert.equal(res.isError, true, `${toolName} should fail when unlinked`);
        assert.equal(res.content[0].text, UNLINKED_ERROR_MESSAGE);
      }

      // Confirm ZERO HTTP requests reached the hub
      assert.equal(hub.state.requests.length, reqCountBefore);

      // Now link t99 dynamically while the MCP server is STILL running!
      fakeHc.updateState({
        terminals: [
          {
            address: "t99",
            name: "private-agent",
            cwd: tmpDir,
            state: "live",
            labels: { "safa.mesh": "auth-refactor", "safa.role": "review" },
          },
        ],
      });

      const statusAfter = JSON.parse((await client.callTool("mesh_status")).content[0].text);
      assert.equal(statusAfter.linked, true);
      assert.equal(statusAfter.role, "review");
      assert.deepEqual(statusAfter.channels, ["auth-refactor"]);

      const rosterAfter = await client.callTool("mesh_roster");
      assert.ok(!rosterAfter.isError);
    } finally {
      await client.close();
    }
  });

  it("enforces cross-channel denial and supports multi-channel selection", async () => {
    const fakeHc = createFakeHcScript(tmpDir, {
      terminals: [
        {
          address: "t7",
          name: "api-dev",
          cwd: tmpDir,
          state: "live",
          labels: {
            "safa.mesh": "auth-refactor, sprint-14",
            "safa.role": "dev",
          },
        },
      ],
    });

    const client = spawnMcpClient({
      HC_BIN: fakeHc.hcBin,
      HC_TERMINAL_ID: "t7",
      SAFA_MESH_URL: hubUrl,
      SAFA_MESH_TOKEN: "test-secret-token",
      SAFA_MESH_USER: "safa",
    });

    try {
      // Default channel (omitted) -> first listed: auth-refactor
      const defaultRoster = JSON.parse((await client.callTool("mesh_roster")).content[0].text);
      assert.equal(defaultRoster.channel.id, "auth-refactor");

      // Second linked channel -> allowed
      const secondRoster = JSON.parse(
        (await client.callTool("mesh_roster", { channel: "sprint-14" })).content[0].text
      );
      assert.equal(secondRoster.channel.id, "sprint-14");

      // Unlinked channel -> strictly denied without contacting hub
      const reqCountBefore = hub.state.requests.length;
      const crossCalls = [
        ["mesh_roster", { channel: "secret-channel" }],
        ["mesh_context_list", { channel: "secret-channel" }],
        ["mesh_context_read", { key: "secrets", channel: "secret-channel" }],
        ["mesh_context_write", { key: "x", content: "y", channel: "secret-channel" }],
        ["mesh_send", { to: "all", message: "spy", channel: "secret-channel" }],
        ["mesh_inbox", { channel: "secret-channel" }],
        ["mesh_claim", { scope: "secret/*", channel: "secret-channel" }],
      ];

      for (const [toolName, args] of crossCalls) {
        const res = await client.callTool(toolName, args);
        assert.equal(res.isError, true, `${toolName} should deny cross-channel access`);
        assert.match(res.content[0].text, /Access denied/i);
      }
      assert.equal(hub.state.requests.length, reqCountBefore);
    } finally {
      await client.close();
    }
  });

  it("exercises all 8 tools end-to-end against the mock hub", async () => {
    const fakeHc = createFakeHcScript(tmpDir, {
      terminals: [
        {
          address: "t7",
          name: "api-dev",
          cwd: tmpDir,
          state: "live",
          labels: {
            "safa.mesh": "auth-refactor",
            "safa.role": "dev",
          },
        },
      ],
    });

    const client = spawnMcpClient({
      HC_BIN: fakeHc.hcBin,
      HC_TERMINAL_ID: "t7",
      SAFA_MESH_URL: hubUrl,
      SAFA_MESH_TOKEN: "test-secret-token",
      SAFA_MESH_USER: "safa",
    });

    try {
      // 1. mesh_status
      const status = JSON.parse((await client.callTool("mesh_status")).content[0].text);
      assert.equal(status.linked, true);
      assert.equal(status.user, "safa");
      assert.equal(status.terminal, "t7");
      assert.equal(status.agentName, "api-dev");
      assert.equal(status.role, "dev");
      assert.deepEqual(status.channels, ["auth-refactor"]);
      assert.equal(status.hubUrl, hubUrl);
      assert.equal(status.configured, true);

      // 2. mesh_context_write (create v1 + update v2 + second note with different tag)
      const write1 = JSON.parse(
        (
          await client.callTool("mesh_context_write", {
            key: "api-contract",
            title: "Auth API Contract",
            content: "# v1\nPOST /login",
            tags: ["api", "auth"],
            pinned: true,
            summary: "Initial contract",
          })
        ).content[0].text
      );
      assert.equal(write1.entry.key, "api-contract");
      assert.equal(write1.entry.version, 1);
      assert.equal(write1.entry.pinned, true);
      assert.equal(write1.entry.updated_by, "safa/api-dev");

      const write2 = JSON.parse(
        (
          await client.callTool("mesh_context_write", {
            key: "api-contract",
            content: "# v2\nPOST /login + POST /refresh",
            summary: "Added refresh endpoint",
          })
        ).content[0].text
      );
      assert.equal(write2.entry.version, 2);

      await client.callTool("mesh_context_write", {
        key: "ui-notes",
        title: "Login Screen Notes",
        content: "Use glass card",
        tags: ["ui"],
      });

      // 3. mesh_context_list (all + tag filter)
      const listAll = JSON.parse((await client.callTool("mesh_context_list")).content[0].text);
      assert.equal(listAll.entries.length, 2);
      assert.equal(listAll.entries[0].content, undefined, "list should omit full content");

      const listTagged = JSON.parse(
        (await client.callTool("mesh_context_list", { tag: "API" })).content[0].text
      );
      assert.equal(listTagged.entries.length, 1);
      assert.equal(listTagged.entries[0].key, "api-contract");

      // 4. mesh_context_read (without and with revisions, plus 404 handling)
      const readBasic = JSON.parse(
        (await client.callTool("mesh_context_read", { key: "api-contract" })).content[0].text
      );
      assert.match(readBasic.entry.content, /POST \/refresh/);
      assert.equal(readBasic.revisions, undefined);

      const readWithRev = JSON.parse(
        (
          await client.callTool("mesh_context_read", {
            key: "api-contract",
            include_revisions: true,
          })
        ).content[0].text
      );
      assert.equal(readWithRev.revisions.length, 2);
      assert.equal(readWithRev.revisions[1].summary, "Added refresh endpoint");

      const readMissing = await client.callTool("mesh_context_read", { key: "does-not-exist" });
      assert.equal(readMissing.isError, true);
      assert.match(readMissing.content[0].text, /HTTP 404/);

      // 5. mesh_claim (set -> visible in mesh_roster -> release -> gone from mesh_roster)
      const claimSet = JSON.parse(
        (
          await client.callTool("mesh_claim", {
            scope: "src/auth/*",
            note: "Implementing refresh tokens",
          })
        ).content[0].text
      );
      assert.equal(claimSet.released, false);
      assert.equal(claimSet.claim.agent, "safa/t7");

      // 6. mesh_roster
      const roster1 = JSON.parse((await client.callTool("mesh_roster")).content[0].text);
      assert.equal(roster1.members.length, 2);
      assert.equal(roster1.claims.length, 1);
      assert.equal(roster1.claims[0].scope, "src/auth/*");

      const claimRel = JSON.parse(
        (await client.callTool("mesh_claim", { scope: "src/auth/*", release: true })).content[0].text
      );
      assert.equal(claimRel.released, true);
      assert.equal(claimRel.ok, true);

      const roster2 = JSON.parse((await client.callTool("mesh_roster")).content[0].text);
      assert.equal(roster2.claims.length, 0);

      // 7. mesh_send
      const sent = JSON.parse(
        (
          await client.callTool("mesh_send", {
            to: "alex/t4",
            message: "Ready for login UI integration",
          })
        ).content[0].text
      );
      assert.equal(sent.message.from_user, "safa");
      assert.equal(sent.message.from_agent, "safa/t7");
      assert.equal(sent.message.from_name, "api-dev");
      assert.equal(sent.message.to_target, "alex/t4");

      // Seed partner messages into the hub for inbox testing
      hub.state.messages.get("auth-refactor").push(
        {
          id: "msg_direct_unread",
          channel_id: "auth-refactor",
          from_user: "alex",
          from_agent: "alex/t4",
          from_name: "ui-dev",
          to_target: "safa/t7",
          body: "Can you add CORS headers?",
          reply_to: null,
          state: "unread",
          created_at: Date.now(),
          updated_at: Date.now(),
        },
        {
          id: "msg_user_delivered",
          channel_id: "auth-refactor",
          from_user: "alex",
          from_agent: "human",
          from_name: "alex",
          to_target: "user:safa",
          body: "FYI deploying staging at 5pm",
          reply_to: null,
          state: "delivered",
          created_at: Date.now(),
          updated_at: Date.now(),
        },
        {
          id: "msg_broadcast",
          channel_id: "auth-refactor",
          from_user: "alex",
          from_agent: "alex/t4",
          from_name: "ui-dev",
          to_target: "all",
          body: "UI branch rebased",
          reply_to: null,
          state: "unread",
          created_at: Date.now(),
          updated_at: Date.now(),
        },
        {
          id: "msg_other_agent",
          channel_id: "auth-refactor",
          from_user: "alex",
          from_agent: "human",
          from_name: "alex",
          to_target: "alex/t4",
          body: "Private note to alex's agent",
          reply_to: null,
          state: "unread",
          created_at: Date.now(),
          updated_at: Date.now(),
        },
        {
          id: "msg_already_read",
          channel_id: "auth-refactor",
          from_user: "alex",
          from_agent: "alex/t4",
          from_name: "ui-dev",
          to_target: "safa/t7",
          body: "Old read message",
          reply_to: null,
          state: "read",
          created_at: Date.now(),
          updated_at: Date.now(),
        },
        {
          id: "msg_self_broadcast",
          channel_id: "auth-refactor",
          from_user: "safa",
          from_agent: "safa/t7",
          from_name: "api-dev",
          to_target: "all",
          body: "My own broadcast",
          reply_to: null,
          state: "unread",
          created_at: Date.now(),
          updated_at: Date.now(),
        },
        {
          id: "msg_dismissed",
          channel_id: "auth-refactor",
          from_user: "alex",
          from_agent: "alex/t4",
          from_name: "ui-dev",
          to_target: "safa/t7",
          body: "Dismissed alert",
          reply_to: null,
          state: "dismissed",
          created_at: Date.now(),
          updated_at: Date.now(),
        }
      );

      // 8. mesh_inbox (default: unread/delivered for me, user:me, all; excludes self, other, read, dismissed)
      const inbox1 = JSON.parse((await client.callTool("mesh_inbox")).content[0].text);
      assert.deepEqual(
        inbox1.messages.map((m) => m.id),
        ["msg_direct_unread", "msg_user_delivered", "msg_broadcast"]
      );
      assert.deepEqual(inbox1.marked_read, []);

      // mesh_inbox with mark_read: true -> marks ONLY direct-to-this-agent message as read
      const inbox2 = JSON.parse(
        (await client.callTool("mesh_inbox", { mark_read: true })).content[0].text
      );
      assert.deepEqual(inbox2.marked_read, ["msg_direct_unread"]);
      assert.equal(
        inbox2.messages.find((m) => m.id === "msg_direct_unread").state,
        "read"
      );
      assert.equal(
        inbox2.messages.find((m) => m.id === "msg_broadcast").state,
        "unread"
      );

      // Subsequent mesh_inbox (default) no longer returns msg_direct_unread
      const inbox3 = JSON.parse((await client.callTool("mesh_inbox")).content[0].text);
      assert.deepEqual(
        inbox3.messages.map((m) => m.id),
        ["msg_user_delivered", "msg_broadcast"]
      );

      // mesh_inbox with include_read: true returns previously read messages too (still excludes dismissed)
      const inbox4 = JSON.parse(
        (await client.callTool("mesh_inbox", { include_read: true })).content[0].text
      );
      assert.deepEqual(
        inbox4.messages.map((m) => m.id),
        ["msg_direct_unread", "msg_user_delivered", "msg_broadcast", "msg_already_read"]
      );

      // mesh_inbox with include_self: true includes self-sent broadcast
      const inboxSelf = JSON.parse(
        (await client.callTool("mesh_inbox", { include_self: true })).content[0].text
      );
      assert.ok(inboxSelf.messages.some((m) => m.id === "msg_self_broadcast"));

      // Reply to a message using reply_to
      const reply = JSON.parse(
        (
          await client.callTool("mesh_send", {
            to: "alex/t4",
            message: "CORS headers added!",
            reply_to: "msg_direct_unread",
          })
        ).content[0].text
      );
      assert.equal(reply.message.reply_to, "msg_direct_unread");
    } finally {
      await client.close();
    }
  });

  it("returns clean MCP tool errors on hub authentication failure (401)", async () => {
    const client = spawnMcpClient({
      SAFA_MESH_URL: hubUrl,
      SAFA_MESH_TOKEN: "wrong-token",
      SAFA_MESH_USER: "safa",
      SAFA_MESH_TERMINAL: "t7",
      SAFA_MESH_CHANNELS: "auth-refactor",
    });

    try {
      const res = await client.callTool("mesh_roster");
      assert.equal(res.isError, true);
      assert.match(res.content[0].text, /HTTP 401/);
    } finally {
      await client.close();
    }
  });

  it("rejects dot-segment context keys before they reach a hub URL", async () => {
    const client = spawnMcpClient({
      SAFA_MESH_URL: hubUrl,
      SAFA_MESH_TOKEN: "test-secret-token",
      SAFA_MESH_USER: "safa",
      SAFA_MESH_TERMINAL: "t7",
      SAFA_MESH_CHANNELS: "auth-refactor",
    });
    try {
      const before = hub.state.requests.length;
      for (const key of [".", "..", "../secret-channel", " "]) {
        const read = await client.callTool("mesh_context_read", { key });
        assert.equal(read.isError, true, `read ${JSON.stringify(key)}`);
        const write = await client.callTool("mesh_context_write", { key, content: "x" });
        assert.equal(write.isError, true, `write ${JSON.stringify(key)}`);
      }
      assert.equal(hub.state.requests.length, before, "no request may reach the hub");
    } finally {
      await client.close();
    }
  });

  it("mesh_inbox asks the hub for this agent's targets and states only", async () => {
    const client = spawnMcpClient({
      SAFA_MESH_URL: hubUrl,
      SAFA_MESH_TOKEN: "test-secret-token",
      SAFA_MESH_USER: "safa",
      SAFA_MESH_TERMINAL: "t11",
      SAFA_MESH_CHANNELS: "sprint-14",
    });
    try {
      await client.callTool("mesh_inbox");
      await client.callTool("mesh_inbox", { include_read: true });
      const queries = hub.state.requests
        .filter((r) => r.method === "GET" && r.path === "/api/channels/sprint-14/messages")
        .slice(-2)
        .map((r) => new URLSearchParams(r.query));
      assert.equal(queries.length, 2);
      assert.deepEqual(queries[0].get("to").split(","), ["safa/t11", "user:safa", "all"]);
      assert.equal(queries[0].get("state"), "unread,delivered");
      assert.equal(queries[1].get("state"), "unread,delivered,read");
    } finally {
      await client.close();
    }
  });

  it("redacts the bearer token from hub errors and mesh_status", async () => {
    const token = "leaky-token-0123456789";
    const echo = http.createServer((req, res) => {
      // A misconfigured proxy that echoes request headers back in its error body
      res.writeHead(502, { "Content-Type": "text/plain" });
      res.end(`bad gateway; you sent authorization=${req.headers.authorization}`);
    });
    await new Promise((resolve) => echo.listen(0, "127.0.0.1", resolve));
    const plainUrl = `http://127.0.0.1:${echo.address().port}`;
    const credUrl = `http://u:${token}@127.0.0.1:${echo.address().port}`;
    let url = plainUrl;
    try {
      const { callTool } = createMcpHandler({
        loadConfig: () => ({ url, user: "safa", token }),
        resolveIdentity: (config) => ({
          linked: true,
          user: "safa",
          terminal: "t7",
          agentName: "api-dev",
          role: "dev",
          branch: "",
          channels: ["auth-refactor"],
          defaultChannel: "auth-refactor",
          memberId: "safa/t7",
          hubUrl: config.url,
        }),
      });
      const res = await callTool("mesh_roster");
      assert.equal(res.isError, true);
      assert.match(res.content[0].text, /HTTP 502/);
      assert.match(res.content[0].text, /\[REDACTED\]/);
      assert.doesNotMatch(res.content[0].text, new RegExp(token));

      // fetch refuses credentialed URLs and quotes the full URL in its error
      url = credUrl;
      const credRes = await callTool("mesh_roster");
      assert.equal(credRes.isError, true);
      assert.match(credRes.content[0].text, /Failed to reach Safa Mesh hub/);
      assert.doesNotMatch(credRes.content[0].text, new RegExp(token));

      const status = await callTool("mesh_status");
      assert.doesNotMatch(status.content[0].text, new RegExp(token));
      assert.equal(JSON.parse(status.content[0].text).hubUrl, plainUrl);
    } finally {
      await new Promise((resolve) => echo.close(resolve));
    }
  });
});
