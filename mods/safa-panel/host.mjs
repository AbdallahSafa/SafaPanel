#!/usr/bin/env node
// What the panel asks of the machine, in one Node program so it is the same on
// macOS, Windows and Linux (no sh, jq, awk or ps pipelines):
//   node host.mjs <command> [args...]
// Each command prints JSON (or JSON lines) on stdout. See COMMANDS at the end.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HOME = os.homedir();
const WIN = process.platform === "win32";
const MAC = process.platform === "darwin";
const DAYS = 14;
const here = path.dirname(fileURLToPath(import.meta.url));

// Paths go back to the panel with forward slashes, whatever the machine uses.
const slash = (p) => p.replace(/\\/g, "/");
const pad = (n) => String(n).padStart(2, "0");

// "2026-12-17T09" in local time, as the cards bucket usage; null for a bad timestamp.
export function hourOf(ts) {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return null;
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}`;
}

// --- Programs ---

// Where a command is on PATH (PATHEXT too on Windows), or null.
export function which(cmd, env = process.env, win = WIN) {
  const exts = win ? (env.PATHEXT || ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean) : [""];
  const named = /[\\/]/.test(cmd);
  const dirs = named ? [""] : (env.PATH || env.Path || "").split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const ext of win && path.extname(cmd) ? ["", ...exts] : exts) {
      const file = named ? cmd + ext : path.join(dir, cmd + ext);
      try { if (fs.statSync(file).isFile()) return file; } catch { /* keep looking */ }
    }
  }
  return null;
}

// One argument for cmd.exe: quoted when it has anything but plain characters.
// Backslashes before a quote or the end are doubled, or they would escape the quote.
export const quoteWin = (a) => (/^[A-Za-z0-9_\-.:\\/=@+,]+$/.test(a) ? a : `"${String(a).replace(/(\\*)"/g, '$1$1""').replace(/(\\+)$/, "$1$1")}"`);

// Starts a program by name. Windows installs many CLIs as .cmd shims (npx,
// claude, codex), which only a shell can start.
export function launch(cmd, args = [], opts = {}) {
  if (!WIN) return spawn(cmd, args, opts);
  const file = which(cmd) ?? cmd;
  if (/\.(cmd|bat)$/i.test(file)) return spawn([file, ...args].map(quoteWin).join(" "), { ...opts, shell: true });
  return spawn(file, args, opts);
}

const run = (file, args, opts = {}) => execFileSync(file, args, { encoding: "utf8", maxBuffer: 64 << 20, stdio: ["ignore", "pipe", "ignore"], windowsHide: true, ...opts });

// --- Files ---

// Files under `dir` changed in the last DAYS + 1 days that `keep(name, path)` wants.
function recent(dir, keep) {
  const since = Date.now() - (DAYS + 1) * 864e5, out = [];
  const walk = (d) => {
    let list;
    try { list = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of list) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) { walk(p); continue; }
      if (!keep(e.name, p)) continue;
      try { const st = fs.statSync(p); if (st.isFile() && st.mtimeMs > since) out.push({ path: p, size: st.size }); } catch { /* gone */ }
    }
  };
  walk(dir);
  return out;
}

// Calls `each(line)` for every complete line in bytes [from, to) of a file and
// returns where the last complete line ended (a file mid-write ends mid-line).
function eachLine(file, from, to, each) {
  const fd = fs.openSync(file, "r");
  try {
    const buf = Buffer.allocUnsafe(4 << 20);
    let pos = from, done = from, carry = [];
    while (pos < to) {
      const n = fs.readSync(fd, buf, 0, Math.min(buf.length, to - pos), pos);
      if (n <= 0) break;
      const chunk = buf.subarray(0, n), nl = chunk.lastIndexOf(10);
      if (nl < 0) {
        carry.push(Buffer.from(chunk));
      } else {
        const lines = Buffer.concat([...carry, chunk.subarray(0, nl + 1)]).toString("utf8").split("\n");
        lines.pop();
        for (const line of lines) each(line);
        done = pos + nl + 1;
        carry = [Buffer.from(chunk.subarray(nl + 1))];
      }
      pos += n;
    }
    return done;
  } finally {
    fs.closeSync(fd);
  }
}

const parse = (line) => { try { return JSON.parse(line); } catch { return null; } };
const add = (h, hour, model, row) => {
  const a = (h[hour] ??= {})[model] ??= row.map(() => 0);
  row.forEach((v, i) => { a[i] += v ?? 0; });
};

// --- Usage ---

// Claude Code appends one line per content block to ~/.claude/projects/**/*.jsonl,
// each repeating its message's usage, so a message counts once however many
// lines it spans (the lines are consecutive). Transcripts only grow, so each
// run reads just the bytes added since the last one; what each file added up
// to is kept in ~/.cache/safa-panel/claude-usage.json.
export function claudeUsage(root = path.join(HOME, ".claude", "projects"), cacheFile = path.join(HOME, ".cache", "safa-panel", "claude-usage.json")) {
  let cache = {};
  try { const c = JSON.parse(fs.readFileSync(cacheFile, "utf8")); if (c.v === 1) cache = c.files; } catch { /* first run */ }
  const files = {};
  let changed = false;
  for (const f of recent(root, (name) => name.endsWith(".jsonl"))) {
    // A transcript that shrank was rewritten: count it again.
    let seen = cache[f.path] && cache[f.path].size <= f.size ? cache[f.path] : { size: 0, last: "", h: {} };
    if (f.size > seen.size) {
      seen = { size: seen.size, last: seen.last, h: structuredClone(seen.h) };
      seen.size = eachLine(f.path, seen.size, f.size, (line) => {
        if (!line.includes('"usage"')) return;
        const r = parse(line), m = r?.message;
        if (r?.type !== "assistant" || !m?.usage || m.model === "<synthetic>") return;
        const k = `${m.id ?? ""}:${r.requestId ?? ""}`;
        if (k === seen.last) return;
        seen.last = k;
        const hour = hourOf(r.timestamp), u = m.usage;
        if (hour) add(seen.h, hour, m.model, [u.input_tokens, u.output_tokens, u.cache_read_input_tokens, u.cache_creation_input_tokens, 1]);
      });
      changed = true;
    }
    files[f.path] = seen;
  }
  if (changed || Object.keys(files).length !== Object.keys(cache).length) {
    // Only a shortcut for next time: Windows refuses the rename while another copy has the file open.
    const tmp = `${cacheFile}.${process.pid}`;
    try {
      fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
      fs.writeFileSync(tmp, JSON.stringify({ v: 1, files }));
      fs.renameSync(tmp, cacheFile);
    } catch {
      try { fs.rmSync(tmp, { force: true }); } catch { /* nothing to clean */ }
    }
  }
  // `sessions`: the transcripts seen each day, leaving out a session's helpers.
  const hours = {}, sessions = {};
  for (const [file, { h }] of Object.entries(files)) {
    for (const [hour, byModel] of Object.entries(h)) {
      for (const [model, row] of Object.entries(byModel)) add(hours, hour, model, row);
      if (!slash(file).includes("/subagents/")) (sessions[hour.slice(0, 10)] ??= []).push(slash(file));
    }
  }
  for (const day of Object.keys(sessions)) sessions[day] = [...new Set(sessions[day])];
  return { hours, sessions };
}

// Grok keeps per-turn totals in usage.json. A resumed or forked session repeats
// the turns it inherited, so a turn is keyed by when it ended and its size.
// costUsdTicks is 1e10 to the dollar (Grok's docs, "The grok usage Subcommand").
export function grokUsage(root = path.join(HOME, ".grok", "sessions")) {
  const out = [];
  for (const f of recent(root, (name) => name === "usage.json")) {
    for (const t of parse(fs.readFileSync(f.path, "utf8"))?.turns ?? []) {
      const m = {};
      for (const [model, u] of Object.entries(t.modelUsage ?? {})) {
        m[model] = [u.inputTokens - u.cachedReadTokens, u.outputTokens, u.cachedReadTokens, u.cacheCreationTokens, u.modelCalls, u.costUsdTicks / 1e10];
      }
      out.push({ k: `${t.endedAt}${t.totalTokens}`, h: hourOf(`${String(t.endedAt).slice(0, 19)}Z`), m });
    }
  }
  return out;
}

// Antigravity logs every model step with its tokens in each conversation's transcript.
export function agyUsage(root = path.join(HOME, ".gemini", "antigravity-cli", "brain")) {
  const h = {}, c = {};
  for (const f of recent(root, (name, p) => name === "transcript.jsonl" && slash(p).endsWith("/.system_generated/logs/transcript.jsonl"))) {
    eachLine(f.path, 0, f.size, (line) => {
      const r = parse(line);
      if (r?.input_tokens == null) return;
      const hour = hourOf(r.created_at);
      if (!hour) return;
      ((c[hour.slice(0, 10)] ??= {})[slash(f.path)]) = 1;
      add(h, hour, r.model ?? "unknown", [r.input_tokens, r.output_tokens, r.cache_read_tokens, 1]);
    });
  }
  return [{ h, c: Object.fromEntries(Object.entries(c).map(([day, files]) => [day, Object.keys(files)])) }];
}

// Codex logs a token_count after each model call: that call's tokens, the
// session's running total (a repeat of the last total is the same call again)
// and the plan's limits. The model is in the turn_context before it.
export function codexUsage(root = path.join(HOME, ".codex", "sessions")) {
  const out = [];
  for (const f of recent(root, (name) => name.endsWith(".jsonl"))) {
    const s = { m: "unknown", t: -1, h: {}, q: null };
    eachLine(f.path, 0, f.size, (line) => {
      if (!line.includes("token_count") && !line.includes("turn_context")) return;
      const r = parse(line);
      if (r?.type === "turn_context") { s.m = r.payload?.model ?? s.m; return; }
      if (r?.type !== "event_msg" || r.payload?.type !== "token_count") return;
      if (r.payload.rate_limits?.primary) s.q = { at: r.timestamp, limits: r.payload.rate_limits };
      const i = r.payload.info;
      if (i == null || i.total_token_usage?.total_tokens === s.t) return;
      s.t = i.total_token_usage?.total_tokens;
      const hour = hourOf(r.timestamp), u = i.last_token_usage ?? {};
      if (hour) add(s.h, hour, s.m, [(u.input_tokens ?? 0) - (u.cached_input_tokens ?? 0), u.output_tokens, u.cached_input_tokens, u.cache_write_input_tokens, 1]);
    });
    out.push({ f: slash(f.path), h: s.h, q: s.q });
  }
  return out;
}

// The CLIs here: on PATH, or having left logs in the home folder.
function detect(pairs) {
  return pairs.map(p => p.split("=")).filter(([id, logs]) => which(id) || fs.existsSync(path.join(HOME, logs))).map(([id]) => id);
}

// --- Skills ---

// Each SKILL.md one level under the given folders (a trailing /* means every
// folder inside): its path and its front matter's lines.
export function skills(dirs) {
  const sub = (d) => { try { return fs.readdirSync(d).sort().map(n => path.join(d, n)); } catch { return []; } };
  const out = [];
  for (const dir of dirs.flatMap(d => (/[\\/]\*$/.test(d) ? sub(d.slice(0, -2)) : [d]))) {
    for (const folder of sub(dir)) {
      const file = path.join(folder, "SKILL.md");
      let text;
      try { text = fs.readFileSync(file, "utf8"); } catch { continue; }
      const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/), front = [];
      if (lines[0]?.startsWith("---")) for (const l of lines.slice(1)) { if (l.startsWith("---")) break; front.push(l); }
      out.push({ path: slash(file), front });
    }
  }
  return out;
}

// --- JSON-RPC over a program's stdin/stdout ---

// Starts `cmd`, writes `lines`, and resolves with the replies whose ids are in
// `want` once they are all in (or `ms` passed, or the program ended).
function rpc(cmd, args, lines, want, ms, { cwd, after } = {}) {
  return new Promise((resolve) => {
    let child;
    try { child = launch(cmd, args, { cwd, stdio: ["pipe", "pipe", "pipe"], windowsHide: true }); } catch (e) { resolve({ replies: [], err: String(e.message ?? e) }); return; }
    const replies = [], waiting = new Set(want);
    let out = "", err = "", sent = false, finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      try { child.stdin.end(); } catch { /* already closed */ }
      // Through a .cmd shim the child is cmd.exe: end what it started too, and let go
      // of the pipes, or a server that ignores its closed stdin keeps this program alive.
      if (WIN && child.pid) spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true }).on("error", () => {});
      try { child.kill(); } catch { /* already gone */ }
      child.stdout.destroy();
      child.stderr.destroy();
      resolve({ replies, err });
    };
    const timer = setTimeout(finish, ms);
    child.on("error", (e) => { err += String(e.message ?? e); finish(); });
    child.on("close", finish);
    child.stdin.on("error", () => {});
    child.stderr.on("data", (d) => { err = (err + d).slice(-4000); });
    child.stdout.on("data", (d) => {
      out += d;
      let nl;
      while ((nl = out.indexOf("\n")) >= 0) {
        const msg = parse(out.slice(0, nl));
        out = out.slice(nl + 1);
        if (msg?.id === undefined || msg.method) continue;
        // The reply to `initialize` (id 0) lets the rest go out.
        if (msg.id === 0 && after && !sent) { sent = true; child.stdin.write(after.map(l => `${l}\n`).join("")); continue; }
        if (waiting.delete(msg.id)) replies.push(msg);
        if (!waiting.size) finish();
      }
    });
    child.stdin.write(lines.map(l => `${l}\n`).join(""));
  });
}

// A one-shot MCP client: starts a stdio server, sends it requests (JSON-RPC
// lines with ids 1..n), prints the replies and stops it.
async function mcpCall([wait, n, ...rest]) {
  const reqs = rest.slice(0, Number(n)), [cmd, ...args] = rest.slice(Number(n));
  const init = JSON.stringify({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "safa-panel", version: "1" } } });
  const env = { ...process.env, PATH: [process.env.PATH, ...(WIN ? [] : ["/opt/homebrew/bin", "/usr/local/bin", path.join(HOME, ".local", "bin")])].join(path.delimiter) };
  process.env.PATH = env.PATH;
  const { replies, err } = await rpc(cmd, args, [init], reqs.map((_r, i) => i + 1), (Number(wait) + 20) * 1000, {
    cwd: HOME, after: [JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }), ...reqs],
  });
  if (replies.length < reqs.length && err) process.stderr.write(`${err.trim().split("\n").slice(-6).join("\n")}\n`);
  return replies;
}

// Codex has no CLI command for skills; its app-server is the official way
// (the Codex app uses it). One request: start, ask, wait, stop.
async function codexRpc([request]) {
  const app = "/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex";
  const init = JSON.stringify({ jsonrpc: "2.0", id: 0, method: "initialize", params: { clientInfo: { name: "safa-panel", version: "1" } } });
  const { replies } = await rpc(MAC && fs.existsSync(app) ? app : "codex", ["app-server"], [init, JSON.stringify({ jsonrpc: "2.0", method: "initialized" }), request], [1], 15000, { cwd: HOME });
  return replies[0] ?? null;
}

// --- Processes and apps ---

// The last call each running Claude Code session made to each MCP tool, from
// the end of its transcript: [pid, time, tool name].
// ~/.claude/sessions/<pid>.json names the session a `claude` process is in.
export function calls(root = path.join(HOME, ".claude")) {
  const out = [];
  let sessions = [], projects = [];
  try { sessions = fs.readdirSync(path.join(root, "sessions")).filter(n => n.endsWith(".json")); } catch { return out; }
  try { projects = fs.readdirSync(path.join(root, "projects")); } catch { return out; }
  for (const name of sessions) {
    const pid = name.slice(0, -5);
    try { process.kill(Number(pid), 0); } catch (e) { if (e.code !== "EPERM") continue; }
    let id;
    try { id = JSON.parse(fs.readFileSync(path.join(root, "sessions", name), "utf8")).sessionId; } catch { continue; }
    if (!id) continue;
    for (const project of projects) {
      const file = path.join(root, "projects", project, `${id}.jsonl`);
      let size;
      try { size = fs.statSync(file).size; } catch { continue; }
      const last = {};
      const from = Math.max(0, size - 400000), fd = fs.openSync(file, "r"), buf = Buffer.alloc(size - from);
      try { fs.readSync(fd, buf, 0, buf.length, from); } finally { fs.closeSync(fd); }
      for (const line of buf.toString("utf8").split("\n")) {
        if (!line.includes('"name":"mcp__')) continue;
        const ts = /"timestamp":"([^"]*)"/.exec(line)?.[1];
        if (!ts) continue;
        for (const m of line.matchAll(/"type":"tool_use","id":"[^"]*","name":"(mcp__[^"]*)"/g)) last[m[1]] = ts;
      }
      for (const [tool, ts] of Object.entries(last)) out.push([pid, ts, tool]);
    }
  }
  return out;
}

const POWERSHELL = `$ErrorActionPreference='SilentlyContinue'
[Console]::OutputEncoding = New-Object Text.UTF8Encoding $false
$p = Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,CommandLine,ExecutablePath
$w = Get-Process | Where-Object { $_.MainWindowTitle } | Select-Object Id,ProcessName,Path
@{ p = @($p); w = @($w) } | ConvertTo-Json -Compress -Depth 3`;

// What PowerShell listed, as the panel wants it. A windowed program stands in
// for macOS's app bundles: "RobloxStudioBeta.exe" is the app "RobloxStudio".
export function windowsScan(listed) {
  // Windows PowerShell 5.1 sometimes wraps an array as {value, Count}, or gives a lone item bare.
  const list = (x) => (Array.isArray(x) ? x : x?.value ?? (x ? [x] : []));
  const procs = list(listed.p).filter(p => p.ProcessId).map(p => [String(p.ProcessId), String(p.ParentProcessId ?? 0), slash(p.CommandLine || p.ExecutablePath || "")]);
  const apps = new Map();
  for (const w of list(listed.w)) {
    if (!w.Path) continue;
    const id = slash(w.Path), had = apps.get(id);
    apps.set(id, { id, name: String(w.ProcessName).replace(/(Beta|64|32)$/i, ""), open: true, named: true, pids: [...had?.pids ?? [], String(w.Id)] });
  }
  return { procs, terminal: [], apps: [...apps.values()] };
}

// Every process, the Herdr terminal each one runs in (only the id is taken
// from its environment), and the desktop apps: {id, name, open, named, pids}.
function processes() {
  if (WIN) {
    // A machine that won't run PowerShell still lists its servers, with nothing running.
    try { return windowsScan(JSON.parse(run("powershell", ["-NoProfile", "-NonInteractive", "-Command", POWERSHELL]).replace(/^\uFEFF/, ""))); }
    catch { return { procs: [], terminal: [], apps: [] }; }
  }
  const rows = (text) => text.split("\n").filter(Boolean);
  const procs = rows(run("ps", ["-axo", "pid=,ppid=,command="])).map(l => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(l)).filter(Boolean).map(m => [m[1], m[2], m[3]]);
  let terminal = [];
  try {
    terminal = rows(run("ps", ["eww", "-axo", "pid=,command="])).map(l => /^ *(\d+) .* HC_TERMINAL_ID=([^ ]*)/.exec(l)).filter(Boolean).map(m => [m[1], m[2]]);
  } catch { /* this ps can't show environments */ }
  if (!MAC) return { procs, terminal, apps: [] };
  let open = [];
  try { open = [...run("lsappinfo", ["list"]).matchAll(/bundle path="(.*\.app)"/g)].map(m => m[1]); } catch { /* none */ }
  const installed = ["/Applications", path.join(HOME, "Applications")].flatMap(d => {
    try { return fs.readdirSync(d).filter(n => n.endsWith(".app")).map(n => path.join(d, n)); } catch { return []; }
  });
  // `named`: an app a server can be matched to by name (one in an Applications folder).
  const apps = [...new Set([...installed, ...open])].map(id => ({
    id, name: path.basename(id, ".app"), open: open.includes(id), named: installed.includes(id),
    pids: procs.filter(p => p[2].startsWith(`${id}/Contents/MacOS/`)).map(p => p[0]),
  }));
  return { procs, terminal, apps };
}

// --- Things only one system has ---

// Thumbnails of app windows (shots.sh): macOS only, nothing elsewhere.
function shots(args) {
  if (!MAC) return "";
  try { return run("sh", [path.join(here, "shots.sh"), ...args]); } catch (e) { return e.stdout ?? ""; }
}

// Opens a web address, or an app (macOS: its bundle, which also brings an open
// one to the front; elsewhere apps are only known while open, and Node can't raise a window).
function open([target, kind]) {
  if (kind === "app" && !MAC) return { ok: false, why: "Bringing a window to the front only works on macOS." };
  const start = (cmd, args) => spawn(cmd, args, { detached: true, stdio: "ignore", windowsHide: true }).on("error", () => {}).unref();
  if (MAC) start("open", kind === "app" ? ["-a", target] : [target]);
  else if (WIN) start("rundll32", ["url.dll,FileProtocolHandler", target]);
  else start("xdg-open", [target]);
  return { ok: true };
}

// Runs a CLI by name and passes its output through; 127 when it isn't installed.
function passthrough([cmd, ...args]) {
  if (!which(cmd)) { process.exitCode = 127; return undefined; }
  return new Promise((resolve) => {
    const child = launch(cmd, args, { stdio: ["ignore", "inherit", "inherit"], windowsHide: true });
    child.on("error", () => { process.exitCode = 127; resolve(undefined); });
    child.on("exit", (code) => { process.exitCode = code ?? 1; resolve(undefined); });
  });
}

const lines = (list) => list.map(x => JSON.stringify(x)).join("\n");

const COMMANDS = {
  detect: (args) => detect(args),                 // id=logs-folder... → the ids found
  "claude-usage": () => claudeUsage(),            // {hours, sessions}
  "grok-usage": () => lines(grokUsage()),         // {k, h, m} per turn
  "agy-usage": () => lines(agyUsage()),           // {h, c}
  "codex-usage": () => lines(codexUsage()),       // {f, h, q} per session
  skills: (args) => skills(args),                 // [{path, front}]
  "codex-rpc": codexRpc,                          // the reply to one app-server request
  "mcp-call": async (args) => lines(await mcpCall(args)),
  scan: () => ({ platform: process.platform, ...processes(), calls: calls() }),
  shots,                                          // shots.sh's lines
  open,                                           // <url> | <app> app
  run: passthrough,                               // <cli> [args...]
};

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [name, ...args] = process.argv.slice(2);
  const command = COMMANDS[name];
  if (!command) {
    process.stderr.write(`host.mjs: unknown command "${name}". Commands: ${Object.keys(COMMANDS).join(", ")}\n`);
    process.exit(2);
  }
  try {
    const out = await command(args);
    if (out !== undefined) process.stdout.write(typeof out === "string" ? out : JSON.stringify(out));
  } catch (e) {
    process.stderr.write(`host.mjs ${name}: ${e?.message ?? e}\n`);
    process.exit(1);
  }
}
