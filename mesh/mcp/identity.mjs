import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const CHANNEL_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;

export const UNLINKED_ERROR_MESSAGE =
  "This agent terminal is not linked to any Safa Mesh channel. Link it from SafaPanel (AGENTS -> +PAIR) first.";

const EXEC_TIMEOUT_MS = 3000;
const MAX_PPID_HOPS = 32;
const MAX_PARENT_HOPS = 16;

/**
 * Parse a comma-separated list (or array) of channel slugs.
 * Preserves order (first channel is the default) and removes invalid/duplicate entries.
 */
export function parseChannels(raw) {
  if (!raw) return [];
  const parts = Array.isArray(raw) ? raw : String(raw).split(",");
  const seen = new Set();
  const channels = [];
  for (const part of parts) {
    const slug = String(part ?? "").trim();
    if (!slug || !CHANNEL_SLUG_RE.test(slug) || seen.has(slug)) continue;
    seen.add(slug);
    channels.push(slug);
  }
  return channels;
}

/**
 * Clean leading symbols/emoji from a terminal title (matching SafaPanel agents.js).
 */
function cleanTitle(s) {
  return String(s ?? "")
    .replace(/^[^\p{L}\p{N}\p{Ps}\p{Pi}]+/u, "")
    .trim();
}

/**
 * Default execFileSync wrapper returning { ok, stdout, stderr }.
 */
function defaultExec(cmd, args, opts = {}) {
  try {
    const stdout = execFileSync(cmd, args, {
      encoding: "utf8",
      timeout: opts.timeout ?? EXEC_TIMEOUT_MS,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      ...opts,
    });
    return { ok: true, stdout: stdout ?? "", stderr: "" };
  } catch (err) {
    return {
      ok: false,
      stdout: err?.stdout ? String(err.stdout) : "",
      stderr: err?.stderr ? String(err.stderr) : String(err?.message ?? err),
    };
  }
}

/**
 * Resolve the path to the `hc` binary.
 */
export function findHcBinary(env = process.env) {
  if (env.HC_BIN && env.HC_BIN.trim()) {
    return env.HC_BIN.trim();
  }
  const home = process.platform === "win32" ? os.homedir() : env.HOME || os.homedir();
  const candidates = process.platform === "win32"
    ? [path.join(home, ".local", "bin", "hc.exe")]
    : [
        path.join(home, ".local", "bin", "hc"),
        "/opt/homebrew/bin/hc",
        "/usr/local/bin/hc",
      ];
  for (const candidate of candidates) {
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // keep trying
    }
  }
  return "hc";
}

/**
 * Read the Safa Mesh bearer token from macOS Keychain.
 */
export function readKeychainToken({ exec = defaultExec, platform = process.platform } = {}) {
  if (platform !== "darwin") return "";
  const res = exec("security", [
    "find-generic-password",
    "-a",
    "safa-panel",
    "-s",
    "safa-mesh-token",
    "-w",
  ]);
  if (!res.ok) return "";
  return res.stdout.trim();
}

/**
 * Load Safa Mesh configuration from:
 *   1. Env overrides (SAFA_MESH_URL, SAFA_MESH_TOKEN, SAFA_MESH_USER)
 *   2. Config JSON file (SAFA_MESH_CONFIG or ~/.config/safa-mesh/config.json)
 *   3. macOS Keychain (security find-generic-password -a safa-panel -s safa-mesh-token -w)
 */
export function loadConfig(options = {}) {
  const env = options.env ?? process.env;
  const exec = options.exec ?? defaultExec;
  const platform = options.platform ?? process.platform;
  // On Windows the panel and the hub use the profile folder, whatever HOME a shell set.
  const home = platform === "win32" ? os.homedir() : env.HOME || os.homedir();

  const configPath =
    env.SAFA_MESH_CONFIG && env.SAFA_MESH_CONFIG.trim()
      ? env.SAFA_MESH_CONFIG.trim()
      : path.join(home, ".config", "safa-mesh", "config.json");

  let fileCfg = {};
  try {
    // Windows editors may add a byte-order mark, which JSON.parse refuses.
    const raw = fs.readFileSync(configPath, "utf8").replace(/^\uFEFF/, "");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      fileCfg = parsed;
    }
  } catch {
    // Missing or unreadable config file is fine; fall back to env/Keychain
  }

  let defaultUser = "unknown";
  try {
    defaultUser = os.userInfo().username || env.USER || "unknown";
  } catch {
    defaultUser = env.USER || "unknown";
  }

  const rawUrl = String(env.SAFA_MESH_URL ?? fileCfg.url ?? "").trim();
  const url = rawUrl.replace(/\/+$/, "");

  const user = String(env.SAFA_MESH_USER ?? fileCfg.user ?? defaultUser).trim() || defaultUser;

  let token = "";
  if (env.SAFA_MESH_TOKEN !== undefined && String(env.SAFA_MESH_TOKEN).trim() !== "") {
    token = String(env.SAFA_MESH_TOKEN).trim();
  } else if (typeof fileCfg.token === "string" && fileCfg.token.trim() !== "") {
    token = fileCfg.token.trim();
  } else if (env.SAFA_MESH_NO_KEYCHAIN !== "1") {
    token = readKeychainToken({ exec, platform });
  }

  return {
    url,
    user,
    token,
    configPath,
  };
}

/**
 * Every process's parent on Windows, which has no `ps`: one PowerShell listing
 * of "pid ppid" lines (PowerShell is slow to start, so not one call per hop).
 */
function windowsParents({ exec = defaultExec } = {}) {
  const res = exec(
    "powershell",
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId)" }',
    ],
    { timeout: 15000 }
  );
  const parents = new Map();
  if (!res.ok) return parents;
  for (const line of res.stdout.split(/\r?\n/)) {
    const m = /^(\d+) (\d+)$/.exec(line.trim());
    if (m) parents.set(Number(m[1]), Number(m[2]));
  }
  return parents;
}

/**
 * Walk parent PIDs starting from `startPid` using `ps -o ppid= -p <pid>`
 * (on Windows, a PowerShell process listing).
 * Returns an ordered array of ancestor PIDs (closest first).
 */
export function walkParentPids(
  startPid = process.pid,
  { exec = defaultExec, platform = process.platform } = {}
) {
  const ancestors = [];
  const seen = new Set();
  let cur = Number(startPid);

  if (platform === "win32") {
    const parents = windowsParents({ exec });
    for (let i = 0; i < MAX_PPID_HOPS; i++) {
      if (!Number.isInteger(cur) || cur <= 4 || seen.has(cur)) break;
      seen.add(cur);
      ancestors.push(cur);
      cur = parents.get(cur);
    }
    return ancestors;
  }

  for (let i = 0; i < MAX_PPID_HOPS; i++) {
    if (!Number.isInteger(cur) || cur <= 1 || seen.has(cur)) break;
    seen.add(cur);
    ancestors.push(cur);

    const res = exec("ps", ["-o", "ppid=", "-p", String(cur)]);
    if (!res.ok) break;
    const next = Number.parseInt(res.stdout.trim(), 10);
    if (!Number.isInteger(next) || next <= 1 || next === cur) break;
    cur = next;
  }

  return ancestors;
}

function runHcJson(args, { hcBin, exec }) {
  const res = exec(hcBin, args);
  if (!res.ok || !res.stdout.trim()) return null;
  try {
    return JSON.parse(res.stdout);
  } catch {
    return null;
  }
}

function listLiveTerminals({ hcBin, exec }) {
  const data = runHcJson(["ls", "--json"], { hcBin, exec });
  if (!data) return [];
  if (Array.isArray(data)) return data;
  if (Array.isArray(data.terminals)) return data.terminals;
  return [];
}

function getTerminalDetails(terminalId, { hcBin, exec }) {
  if (!terminalId) return null;
  const data = runHcJson(["get", terminalId, "--json"], { hcBin, exec });
  if (data && typeof data === "object" && !data.error) {
    return data;
  }
  return null;
}

/**
 * Match a Herdr terminal by walking parent PIDs and checking live terminals from `hc ls --json`.
 * If `hc ls --json` entries omit `pid`, inspects live terminals via `hc get <addr> --json`.
 */
function resolveTerminalByPpid({ pid = process.pid, hcBin, exec }) {
  const ancestors = walkParentPids(pid, { exec });
  if (ancestors.length === 0) return { terminal: null, details: null };

  const rankByPid = new Map();
  ancestors.forEach((p, idx) => rankByPid.set(p, idx));

  const live = listLiveTerminals({ hcBin, exec });
  if (live.length === 0) return { terminal: null, details: null };

  const matchPids = (entry) => {
    const candidates = [
      entry?.pid,
      entry?.shell_pid,
      entry?.foreground?.pid,
    ]
      .map((v) => Number(v))
      .filter((v) => Number.isInteger(v) && rankByPid.has(v));
    if (candidates.length === 0) return Infinity;
    return Math.min(...candidates.map((v) => rankByPid.get(v)));
  };

  let best = null;
  let bestRank = Infinity;
  let anyHasPid = false;

  for (const t of live) {
    if (t?.pid !== undefined || t?.shell_pid !== undefined || t?.foreground?.pid !== undefined) {
      anyHasPid = true;
    }
    const rank = matchPids(t);
    if (rank < bestRank) {
      bestRank = rank;
      best = t;
    }
  }

  if (best) {
    const addr = best.address || best.id || best.terminal || null;
    // Fetch full details if labels aren't already present on the ls entry
    const details = best.labels ? best : (addr ? getTerminalDetails(addr, { hcBin, exec }) ?? best : best);
    return { terminal: addr, details };
  }

  // `hc ls --json` on Herdr Core omits `pid` on summary rows; probe live terminals via `hc get`
  if (!anyHasPid) {
    for (const t of live) {
      if (t?.state && t.state !== "live") continue;
      const addr = t?.address || t?.id || t?.terminal;
      if (!addr) continue;
      const details = getTerminalDetails(addr, { hcBin, exec });
      if (!details) continue;
      const rank = matchPids(details);
      if (rank < bestRank) {
        bestRank = rank;
        best = details;
      }
    }
    if (best) {
      return {
        terminal: best.address || best.id || best.terminal || null,
        details: best,
      };
    }
  }

  return { terminal: null, details: null };
}

/**
 * A sub-agent without a link of its own works in its parent's channels: follow
 * `parent` in the hc details upwards to the nearest ancestor that is linked.
 * Read afresh on every call, so unlinking the ancestor revokes the sub-agents too.
 */
function inheritChannels(terminal, details, { hcBin, exec }) {
  const seen = new Set([terminal]);
  let parent = details?.parent;
  for (let i = 0; i < MAX_PARENT_HOPS; i++) {
    if (typeof parent !== "string" || !parent.trim() || seen.has(parent)) break;
    seen.add(parent);
    const parentDetails = getTerminalDetails(parent, { hcBin, exec });
    if (!parentDetails) break;
    const channels = parseChannels(parentDetails.labels?.["safa.mesh"]);
    if (channels.length > 0) return { channels, inheritedFrom: parent };
    parent = parentDetails.parent;
  }
  return { channels: [], inheritedFrom: null };
}

/**
 * Determine git branch for a directory, or "" if not a git repo.
 */
function detectGitBranch(cwd, { exec = defaultExec } = {}) {
  if (!cwd) return "";
  const res = exec("git", ["-C", cwd, "rev-parse", "--abbrev-ref", "HEAD"]);
  if (!res.ok) return "";
  const branch = res.stdout.trim();
  return branch === "HEAD" ? "" : branch;
}

/**
 * Resolve the full Herdr terminal identity for this MCP server invocation.
 * Always fails closed (channels = []) if unlinked or outside Herdr.
 */
export function resolveIdentity(options = {}) {
  const env = options.env ?? process.env;
  const exec = options.exec ?? defaultExec;
  const pid = options.pid ?? process.pid;
  const config = options.config ?? loadConfig({ env, exec, platform: options.platform });
  const hcBin = options.hcBin ?? findHcBinary(env);

  // terminalHint: a terminal this process already resolved by PID walk (the
  // MCP server caches it so later calls skip the walk).
  let terminal =
    String(env.SAFA_MESH_TERMINAL || env.HC_TERMINAL_ID || options.terminalHint || "").trim() ||
    null;
  let details = null;

  const hasChannelsOverride =
    Object.prototype.hasOwnProperty.call(env, "SAFA_MESH_CHANNELS") &&
    env.SAFA_MESH_CHANNELS !== undefined;

  if (terminal) {
    details = getTerminalDetails(terminal, { hcBin, exec });
    if (!details && !hasChannelsOverride) {
      // Fallback: check hc ls --json in case mock/older hc only supports ls
      const live = listLiveTerminals({ hcBin, exec });
      details =
        live.find((t) => (t.address || t.id || t.terminal) === terminal) ?? null;
    }
  } else {
    const resolved = resolveTerminalByPpid({ pid, hcBin, exec });
    terminal = resolved.terminal;
    details = resolved.details;
  }

  const labels = details?.labels && typeof details.labels === "object" ? details.labels : {};

  let channels;
  let inheritedFrom = null;
  if (hasChannelsOverride) {
    channels = parseChannels(env.SAFA_MESH_CHANNELS);
  } else if (terminal) {
    // The terminal's own label always wins; only without one ask its ancestors.
    channels = parseChannels(labels["safa.mesh"]);
    if (channels.length === 0) {
      ({ channels, inheritedFrom } = inheritChannels(terminal, details, { hcBin, exec }));
    }
  } else {
    channels = [];
  }

  const role =
    String(env.SAFA_MESH_ROLE || labels["safa.role"] || "dev").trim() || "dev";

  const agentName =
    String(
      env.SAFA_MESH_AGENT_NAME ||
        details?.name ||
        cleanTitle(details?.title) ||
        details?.template ||
        details?.status?.app ||
        details?.agent ||
        details?.foreground?.name ||
        terminal ||
        "unknown"
    ).trim() || "unknown";

  const cwd = details?.foreground?.cwd || details?.cwd || "";
  const branch = cwd ? detectGitBranch(cwd, { exec }) : "";

  const memberId = terminal ? `${config.user}/${terminal}` : null;

  return {
    linked: channels.length > 0,
    user: config.user,
    terminal,
    agentName,
    role,
    branch,
    channels,
    defaultChannel: channels[0] ?? null,
    inheritedFrom,
    memberId,
    hubUrl: config.url,
  };
}

/**
 * Enforce strict opt-in & channel membership for any non-status MCP tool.
 * Returns { ok: true, channel } or { ok: false, message }.
 */
export function resolveAuthorizedChannel(identity, requestedChannel) {
  if (!identity || !Array.isArray(identity.channels) || identity.channels.length === 0) {
    return { ok: false, message: UNLINKED_ERROR_MESSAGE };
  }

  if (requestedChannel !== undefined && requestedChannel !== null && String(requestedChannel).trim() !== "") {
    const target = String(requestedChannel).trim();
    if (!CHANNEL_SLUG_RE.test(target)) {
      return {
        ok: false,
        message: `Invalid channel ID "${target}". Channel IDs must match ${CHANNEL_SLUG_RE}.`,
      };
    }
    if (!identity.channels.includes(target)) {
      return {
        ok: false,
        message: `Access denied: terminal ${identity.terminal ?? "unknown"} is not linked to channel "${target}". Linked channels: ${identity.channels.join(", ")}.`,
      };
    }
    return { ok: true, channel: target };
  }

  return { ok: true, channel: identity.channels[0] };
}
