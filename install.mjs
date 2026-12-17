#!/usr/bin/env node
// Install Safa Panel into the Herdr app: copy the mod and the Safa Glass layout,
// and install Safa Mesh CLI shims (safa-hub, safa-mcp) into ~/.local/bin.
// One Node program so it is the same on macOS, Windows and Linux (no sh, rsync or jq):
//   node install.mjs [--claude-limits] [--mesh | --mesh-skill | --mesh-mcp] [--watch]
// The mod is copied, not linked: Herdr's file watcher doesn't follow symlinks,
// so a linked mod never hot-reloads. `--watch` keeps syncing the mod's edits
// into Herdr (only changed files are copied, so only edits reload).
// The layout is copied once: Herdr may write saved clicks into it.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { which, quoteWin } from "./mods/safa-panel/host.mjs";

const HOME = os.homedir();
const WIN = process.platform === "win32";
const repo = path.dirname(fileURLToPath(import.meta.url));
const home = path.resolve(process.env.HERDR_APP_HOME || path.join(HOME, ".config", "herdr-app"));
const mod = path.join(home, "mods", "safa-panel");
const binDir = path.resolve(process.env.SAFA_BIN_DIR || path.join(HOME, ".local", "bin"));
const NODE_FLAG = "--disable-warning=ExperimentalWarning";
const USAGE = `Usage: ${WIN ? "node install.mjs" : "./install.sh"} [--claude-limits] [--mesh | --mesh-skill | --mesh-mcp] [--watch]`;

const slash = (p) => p.replace(/\\/g, "/");
const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const fail = (message) => { console.error(message); process.exit(1); };

// --- Mod ---

// Herdr writes jsconfig.json and the .d.ts files itself: leave them out.
const herdrs = (name) => name === "jsconfig.json" || name.endsWith(".d.ts");

// Makes `dst` hold what `src` holds: only changed files are copied, and what
// `src` no longer has is deleted. Herdr's own files are left as they are.
export function syncDir(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  const want = new Map(fs.readdirSync(src, { withFileTypes: true }).filter(e => !herdrs(e.name)).map(e => [e.name, e]));
  for (const e of fs.readdirSync(dst, { withFileTypes: true })) {
    if (herdrs(e.name)) continue;
    const w = want.get(e.name);
    if (!w || e.isSymbolicLink() || w.isDirectory() !== e.isDirectory()) fs.rmSync(path.join(dst, e.name), { recursive: true, force: true });
  }
  for (const [name, e] of want) {
    const from = path.join(src, name), to = path.join(dst, name);
    if (e.isDirectory()) { syncDir(from, to); continue; }
    const st = fs.statSync(from);
    let had = null;
    try { had = fs.statSync(to); } catch { /* new file */ }
    if (!had || had.size !== st.size || !fs.readFileSync(from).equals(fs.readFileSync(to))) fs.copyFileSync(from, to);
    else if (!WIN && (had.mode & 0o777) !== (st.mode & 0o777)) fs.chmodSync(to, st.mode & 0o777);
  }
}

// safa-tabs is Herdr's tab bar (sheet-tabs) plus the panel's button;
// safa-screen is the overlay PAIR's EXPAND opens.
function syncMod() {
  for (const name of ["safa-panel", "safa-tabs", "safa-screen"]) {
    const dst = path.join(home, "mods", name);
    // A mod linked by an older install becomes a real folder.
    try { if (fs.lstatSync(dst).isSymbolicLink()) fs.rmSync(dst); } catch { /* not there yet */ }
    syncDir(path.join(repo, "mods", name), dst);
  }
}

// --- Safa Mesh shims ---

// A .cmd that runs a Node script with the arguments it was given.
export const cmdShim = (script) => `@echo off\r\nnode ${NODE_FLAG} "${script.replace(/%/g, "%%")}" %*\r\n`;

// Whether a folder is one of PATH's.
export function onPath(dir, env = process.env, win = WIN) {
  const norm = (p) => { const s = (win ? p.replace(/\//g, "\\").toLowerCase() : p).replace(/[\\/]+$/, ""); return s || p; };
  return (env.PATH || env.Path || "").split(win ? ";" : ":").filter(Boolean).some(p => norm(p) === norm(dir));
}

function installMeshBins() {
  if (!fs.existsSync(path.join(repo, "mesh", "bin"))) return;
  fs.mkdirSync(binDir, { recursive: true });
  for (const [name, folder] of [["safa-hub", "hub"], ["safa-mcp", "mcp"]]) {
    if (WIN) {
      // Windows has no symlinks without admin rights, and can't run the sh launchers.
      const file = path.join(binDir, `${name}.cmd`), text = cmdShim(path.join(repo, "mesh", folder, "server.mjs"));
      let had = null;
      try { had = fs.readFileSync(file, "utf8"); } catch { /* new file */ }
      if (had !== text) fs.writeFileSync(file, text);
      continue;
    }
    const target = path.join(repo, "mesh", "bin", name), at = path.join(binDir, name);
    try { if (fs.readlinkSync(at) === target) continue; } catch { /* not this link yet */ }
    fs.rmSync(at, { force: true });
    fs.symlinkSync(target, at);
  }
  if (WIN && !onPath(binDir)) console.log(`${binDir} is not on your PATH: add it to run safa-hub and safa-mcp by name.`);
}

// --- Safa Mesh skill ---

function installMeshSkill() {
  const src = path.join(repo, "mesh", "skill", "SKILL.md");
  if (!fs.existsSync(src)) fail(`Missing ${src}`);
  const bases = [path.join(HOME, ".claude"), path.join(HOME, ".codex"), path.join(HOME, ".gemini", "antigravity")];
  const found = bases.filter(base => { try { return fs.statSync(base).isDirectory(); } catch { return false; } });
  for (const base of found.length ? found : [bases[0]]) {
    const dst = path.join(base, "skills", "safa-mesh", "SKILL.md");
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
    console.log(`Installed safa-mesh skill -> ${dst}`);
  }
}

// --- Safa Mesh MCP server ---

// How an agent CLI starts safa-mcp. Windows can't start the sh launcher, and
// a .cmd needs a shell, so there it is Node on the server itself.
export function mcpEntry(win = WIN) {
  if (win) return { command: "node", args: [NODE_FLAG, path.join(repo, "mesh", "mcp", "server.mjs")] };
  return { command: path.join(binDir, "safa-mcp"), args: [] };
}

// Merge (not replace) the safa-mesh entry so a user's own `env` overrides
// survive re-runs, and only touch the file when something actually changes.
// ~/.claude.json is 0600 and may be a dotfiles symlink: write through it in
// place so its mode, owner and link are kept.
export function registerMcpJson(file, entry) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (!fs.existsSync(file)) fs.writeFileSync(file, '{"mcpServers":{}}\n', { mode: 0o600 });
  let doc;
  try { doc = JSON.parse(fs.readFileSync(file, "utf8").replace(/^﻿/, "")); } catch { /* reported below */ }
  if (!isObject(doc) || (doc.mcpServers != null && !isObject(doc.mcpServers))) {
    console.error(`Could not parse ${file} as JSON: left it unchanged.`);
    return false;
  }
  const had = doc.mcpServers?.["safa-mesh"];
  const next = { ...(isObject(had) ? had : {}), ...entry };
  if (JSON.stringify(had) === JSON.stringify(next)) {
    console.log(`safa-mesh MCP server already registered in ${file}`);
    return true;
  }
  doc.mcpServers = { ...doc.mcpServers, "safa-mesh": next };
  const backup = `${file}.safa-mesh.bak`;
  fs.copyFileSync(file, backup);
  if (!WIN) fs.chmodSync(backup, 0o600);
  fs.writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`);
  console.log(`Registered safa-mesh MCP server in ${file} (backup: ${backup})`);
  return true;
}

// Runs a CLI quietly and says whether it succeeded. Windows installs many CLIs
// as .cmd shims (agy, codex), which only a shell can start.
function succeeds(cmd, args) {
  const file = which(cmd) ?? cmd, opts = { stdio: "ignore", windowsHide: true };
  const shim = WIN && /\.(cmd|bat)$/i.test(file);
  return (shim ? spawnSync([file, ...args].map(quoteWin).join(" "), { ...opts, shell: true }) : spawnSync(file, args, opts)).status === 0;
}

function installMeshMcp() {
  const entry = mcpEntry(), words = [entry.command, ...entry.args];
  const register = (file) => { if (!registerMcpJson(file, entry)) process.exit(1); };
  const gemini = path.join(HOME, ".gemini", "config", "mcp_config.json");
  // Grok reads Claude's skills and MCP servers by default, so it needs no entry of its own.
  if (fs.existsSync(path.join(HOME, ".claude")) || fs.existsSync(path.join(HOME, ".claude.json"))) register(path.join(HOME, ".claude.json"));
  // `agy mcp add` is add-or-update, so re-running is safe. Arguments that begin with - go after --.
  if (which("agy")) {
    if (succeeds("agy", ["mcp", "add", "safa-mesh", ...(entry.args.length ? ["--"] : []), ...words])) console.log("Registered safa-mesh MCP server in Antigravity (agy)");
    else register(gemini);
  } else if (fs.existsSync(path.join(HOME, ".gemini"))) {
    register(gemini);
  }
  // Codex strips HC_TERMINAL_ID from MCP envs; safa-mcp then finds its terminal by PID.
  if (which("codex")) {
    if (succeeds("codex", ["mcp", "get", "safa-mesh"])) console.log("safa-mesh MCP server already registered in Codex");
    else if (succeeds("codex", ["mcp", "add", "safa-mesh", "--", ...words])) console.log("Registered safa-mesh MCP server in Codex");
    else console.error(`Could not register safa-mesh in Codex; run: codex mcp add safa-mesh -- ${words.join(" ")}`);
  }
}

// --- Claude Code limits ---

// Claude Code runs its statusLine command after each reply; claude-limits.mjs
// passes the limits it is given on to the USAGE tab.
function installClaudeLimits() {
  const settings = path.join(HOME, ".claude", "settings.json");
  const command = `node "${slash(path.join(mod, "claude-limits.mjs"))}"`;
  let doc = {};
  try { doc = JSON.parse(fs.readFileSync(settings, "utf8").replace(/^﻿/, "")); } catch (e) { if (e.code !== "ENOENT") doc = null; }
  if (!isObject(doc)) fail(`Could not parse ${settings} as JSON: left it unchanged.`);
  if (doc.statusLine?.command === command) {
    console.log("Claude Code already reports its limits to the USAGE tab.");
    return;
  }
  // The statusLine an older install.sh set is ours to replace.
  if (doc.statusLine && doc.statusLine.command !== `sh ${mod}/claude-limits.sh`) fail(`${settings} already has a statusLine: left alone.`);
  doc.statusLine = { type: "command", command };
  fs.mkdirSync(path.dirname(settings), { recursive: true });
  fs.writeFileSync(settings, `${JSON.stringify(doc, null, 2)}\n`);
  console.log("Claude Code now reports its limits to the USAGE tab (after its next reply).");
}

// --- Watch ---

function watch() {
  console.log("Syncing edits every second; ctrl-c to stop.");
  // A file caught mid-save is picked up by the next pass.
  setInterval(() => { try { syncMod(); } catch (e) { console.error(`sync: ${e?.message ?? e}`); } }, 1000);
  return new Promise(() => {});
}

// Opt-in extras, run in the order given:
const OPTIONS = {
  "--claude-limits": installClaudeLimits,                      // add Claude Code statusLine for the USAGE tab
  "--mesh-skill": installMeshSkill,                            // install the safa-mesh SKILL.md into detected agent CLIs
  "--mesh-mcp": installMeshMcp,                                // register safa-mesh stdio MCP server in Claude/Antigravity/Codex
  "--mesh": () => { installMeshSkill(); installMeshMcp(); },   // both --mesh-skill and --mesh-mcp
  "--watch": watch,                                            // continuously sync mod edits into Herdr
};

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    fs.mkdirSync(path.join(home, "mods"), { recursive: true });
    fs.mkdirSync(path.join(home, "layouts"), { recursive: true });
    syncMod();
    installMeshBins();
    for (const name of ["safa-glass.json", "safa-glass.svg"]) fs.copyFileSync(path.join(repo, "layouts", name), path.join(home, "layouts", name));
    console.log("Installed. Switch with:  herdr-app do layout.switch --name safa-glass");
    console.log("Back to your layout:     herdr-app do layout.switch --name main");
    for (const arg of process.argv.slice(2)) {
      const option = OPTIONS[arg];
      if (!option) fail(`Unknown option: ${arg}\n${USAGE}`);
      await option();
    }
  } catch (e) {
    fail(`install: ${e?.message ?? e}`);
  }
}
