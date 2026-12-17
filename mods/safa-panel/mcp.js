// The MCP servers each agent CLI is set up with, which of them are running
// now, who is calling them, and the desktop app each one drives. An app's row
// opens the app (or brings it to the front) and shows its window; its buttons
// (save, play) are the only thing here that changes anything.
import { div, image } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { exec, appHome, checking, home, notify, readTextFile, run, settings, terminals } from "herdr";
import { hostJson, cli, openUrl } from "./host.js";
import { G, card, section, mono, pill, empty, basename, hint } from "./ui.js";
import { ACTIONS, SHOTS, shots } from "./mcp-apps.js";

// Windows editors may save a file with a byte-order mark, which JSON.parse refuses.
const json = async (path) => JSON.parse((await readTextFile(path) ?? "{}").replace(/^\uFEFF/, ""));

// A `{name: {command, args} | {url}}` table, as most CLIs write it. Only what
// is shown is kept: a server's env can hold keys.
const entries = (servers, where) => Object.entries(servers ?? {}).map(([name, s]) => ({
  name, command: s.command, args: s.args ?? [], url: s.url ?? s.serverUrl, on: !s.disabled && s.enabled !== false, where,
}));

// Claude Code: ~/.claude.json holds the servers for every project and for
// each project; an enabled plugin brings its own in .mcp.json.
async function claude() {
  const cfg = await json(`${home()}/.claude.json`);
  const listed = await cli("claude", ["plugin", "list", "--json"]).then(r => JSON.parse(r.stdout)).catch(() => []);
  const plugins = await Promise.all(listed.filter(p => p.enabled).map(async p => {
    const m = await json(`${p.installPath}/.mcp.json`).catch(() => ({}));
    return entries(m.mcpServers ?? m, `plugin ${p.id.split("@")[0]}`);
  }));
  return [
    ...entries(cfg.mcpServers, "every project"),
    ...Object.entries(cfg.projects ?? {}).flatMap(([path, p]) => entries(p.mcpServers, basename(path))),
    ...plugins.flat(),
  ];
}

// The Claude desktop app keeps its config where each system keeps app data.
async function claudeApp() {
  // The Microsoft Store build keeps its own copy of Roaming.
  for (const dir of ["Library/Application Support", "AppData/Local/Packages/Claude_pzs8sxrjxfjjc/LocalCache/Roaming", "AppData/Roaming", ".config"]) {
    const text = await readTextFile(`${home()}/${dir}/Claude/claude_desktop_config.json`).catch(() => null);
    if (text) return entries(JSON.parse(text.replace(/^\uFEFF/, "")).mcpServers);
  }
  return [];
}

const CODEX = "/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex";

async function codex() {
  const list = (c) => exec(c, ["mcp", "list", "--json"], { cwd: home() });
  return JSON.parse((await list(CODEX).catch(() => cli("codex", ["mcp", "list", "--json"], { cwd: home() }))).stdout)
    .map(s => ({ name: s.name, command: s.transport.command, args: s.transport.args ?? [], url: s.transport.url, on: s.enabled }));
}

// Grok names a server's program but not its arguments, and also loads Claude Code's servers.
async function grok() {
  const all = JSON.parse((await cli("grok", ["inspect", "--json"], { cwd: home() })).stdout).mcpServers ?? [];
  return all.map(s => ({
    name: s.name, command: s.transport === "stdio" ? s.target : undefined, args: [], url: s.transport === "stdio" ? undefined : s.target,
    on: (s.compatibilityStatus ?? "enabled") === "enabled", where: s.vendor ? "borrowed from Claude Code" : undefined,
  }));
}

const antigravity = async () => entries((await json(`${home()}/.gemini/config/mcp_config.json`)).mcpServers);

const SOURCES = [["Claude Code", claude], ["Claude app", claudeApp], ["Codex", codex], ["Grok", grok], ["Antigravity", antigravity]];

const norm = (s) => (s ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");

// One server per name, with every CLI that has it.
function merge(found) {
  const servers = new Map();
  for (const [cli, list] of found) for (const e of list) {
    const key = norm(e.name);
    const s = servers.get(key) ?? { key, name: e.name, args: [], clis: [] };
    servers.set(key, s);
    // The fullest description wins (Grok's has no arguments).
    if (e.command && (!s.command || e.args.length > s.args.length)) { s.command = e.command; s.args = e.args; }
    s.url ??= e.url;
    const c = s.clis.find(c => c.cli === cli) ?? s.clis[s.clis.push({ cli, on: false, where: [] }) - 1];
    c.on ||= e.on;
    if (e.where) c.where.push(e.where);
  }
  return [...servers.values()];
}

// "npx" for npx, /usr/bin/npx and C:\...\npx.cmd alike.
const program = (command) => basename(command).replace(/\.(exe|cmd|bat|com)$/i, "");

const LAUNCHERS = new Set(["npx", "npm", "pnpm", "bunx", "bun", "deno", "node", "uvx", "uv", "python", "python3", "docker", "sh", "bash", "cmd", "powershell", "pwsh"]);
const VERBS = new Set(["tool", "run", "exec", "x", "dlx", "uvx"]);

// The text that picks the server's process out of `ps`: its program, or what
// a launcher (npx, uvx, ...) was asked to run.
function needle(s) {
  if (!s.command) return null;
  if (!LAUNCHERS.has(program(s.command))) return s.command;
  // Windows configs often wrap a launcher in another: cmd /c npx -y <package>.
  return s.args.find(a => !a.startsWith("-") && !/^\/[a-z]$/i.test(a) && !VERBS.has(a) && !LAUNCHERS.has(program(a))) ?? null;
}

// The apps the last scan found, by id, and whether this is a Mac (the only
// system where an app can be opened or raised from here; Windows pictures them too).
const APPS = new Map();
let MAC = true;
const appName = (id) => APPS.get(id)?.name ?? basename(id).replace(/\.app$/, "");

// The desktop app a server works in: the bundle its program ships in, else an
// installed app it is named after ("mcp-for-blender" and Blender.app).
function appOf(s, installed) {
  const inside = [s.command, ...s.args].map(a => /^(.*?\.app)\//.exec(a ?? "")?.[1]).find(Boolean);
  if (inside) return inside;
  const words = [s.name, ...s.args.filter(a => !a.startsWith("-")).map(basename)];
  if (s.command && !LAUNCHERS.has(program(s.command))) words.push(program(s.command));
  const hay = norm(words.join(" "));
  // On Windows any program with a window is an app ("Code", "chrome"), so there the
  // whole name has to match; an installed macOS app only has to be mentioned.
  const whole = new Set(words.map(norm));
  const named = installed.filter(a => norm(appName(a)).length >= 4 && (MAC ? hay.includes(norm(appName(a))) : whole.has(norm(appName(a)))));
  return named.sort((a, b) => b.length - a.length)[0] ?? null;
}

// What host.mjs's scan found: every process, the Herdr terminal each one runs
// in, the desktop apps ({id, name, open, named, pids}; on macOS an app's id is
// its bundle) and each Claude Code session's last MCP calls.
async function scan() {
  const found = await hostJson("scan", [], { timeout: 20000 });
  const procs = new Map(found.procs.map(([pid, ppid, cmd]) => [pid, { pid, ppid, cmd }]));
  // "mcp__Roblox_Studio__save_place" (a plugin's: "mcp__plugin_<plugin>_<server>__<tool>").
  const calls = new Map();
  for (const [pid, at, name] of found.calls) {
    const cut = name.lastIndexOf("__");
    calls.set(pid, [...calls.get(pid) ?? [], { server: norm(name.slice(5, cut)), tool: name.slice(cut + 2), at: Date.parse(at) }]);
  }
  // Where a process's environment can't be read (Windows), a terminal is known by its own process.
  const terminal = new Map([...terminals().filter(t => t.pid).map(t => [String(t.pid), t.address]), ...found.terminal]);
  MAC = found.platform === "darwin";
  APPS.clear();
  for (const app of found.apps) APPS.set(app.id, app);
  return { procs, terminal, open: new Set(found.apps.filter(a => a.open).map(a => a.id)), installed: found.apps.filter(a => a.named).map(a => a.id), calls };
}

// Who started a server: the Herdr terminal it runs in, else the app above it.
function user(p, live) {
  for (let q = p, hops = 0; q && hops < 16; q = live.procs.get(q.ppid), hops++) {
    const terminal = live.terminal.get(q.pid);
    if (terminal) return { terminal };
    const app = q === p ? null : /\/([^/]+)\.app\/Contents\/MacOS\//.exec(q.cmd)?.[1];
    if (app) return { app };
  }
  return { app: "another program" };
}

// One per running copy (a launcher and the program it started count once),
// with the last call its CLI made to this server, when the CLI records that.
function sessions(s, live) {
  // Command lines come with forward slashes; a Windows config has backslashes.
  const n = needle(s)?.replace(/\\/g, "/");
  if (!n) return [];
  const hit = (p) => Boolean(p?.cmd.includes(n));
  return [...live.procs.values()].filter(p => hit(p) && !hit(live.procs.get(p.ppid))).map(p => {
    const mine = (live.calls.get(p.ppid) ?? []).filter(c => c.server.endsWith(s.key));
    return { ...user(p, live), last: mine.sort((a, b) => b.at - a.at)[0] ?? null };
  });
}

// One per agent (or outside app) that has copies running, latest caller first.
function users(s, live) {
  const by = new Map();
  for (const u of sessions(s, live)) {
    const k = u.terminal ?? `app ${u.app}`, had = by.get(k);
    by.set(k, { ...u, key: k, n: (had?.n ?? 0) + 1, last: (had?.last?.at ?? 0) > (u.last?.at ?? 0) ? had.last : u.last });
  }
  return [...by.values()].sort((a, b) => (b.last?.at ?? 0) - (a.last?.at ?? 0));
}

function rows(servers, live) {
  return servers.map(s => {
    const app = appOf(s, live.installed);
    return { ...s, app, open: Boolean(app) && live.open.has(app), users: users(s, live) };
  }).sort((a, b) => b.users.length - a.users.length || Number(b.open) - Number(a.open) || a.name.localeCompare(b.name));
}

const host = (url) => (url ?? "").replace(/^\w+:\/\//, "").split("/")[0];

// An agent that called a server this recently is working in its app now.
const DRIVING = 120000;
const driving = (u) => Boolean(u.last) && Date.now() - u.last.at < DRIVING;

function ago(ms) {
  const m = Math.floor((Date.now() - ms) / 60000);
  if (m < 1) return "now";
  if (m < 60) return `${m}m`;
  return m < 1440 ? `${Math.floor(m / 60)}h` : `${Math.floor(m / 1440)}d`;
}

const clean = (s) => (s ?? "").replace(/^[^\p{L}\p{N}\p{Ps}\p{Pi}]+/u, "").trim();
const short = (s) => s.length > 22 ? `${s.slice(0, 21)}…` : s;

const dot = (color, pulse) => div().w(8).h(8).flex_none().rounded_full().bg(color)
  .when(pulse, el => el.loop("opacity", { from: 0.35, to: 1, period: 1200 }));

const SCREEN_RECORDING = "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture";

export class McpTab {
  constructor() {
    this.servers = null;
    this.rows = [];
    this.failed = [];
    this.acting = new Set();
    // Window thumbnails: each app's last good picture ({w, h, title, at}).
    // A capture also fails while the screen is locked or asleep, so a miss
    // keeps the old picture; only never having had one points at the
    // permission (macOS) or at windows that can't be pictured (Windows).
    this.thumbs = localStorage.getItem("mcpThumbs") !== "off";
    try { this.shot = new Map(JSON.parse(localStorage.getItem("mcpShots") ?? "[]")); } catch { this.shot = new Map(); }
    this.ticks = 0;
  }

  // What each CLI is set up with: slow (it asks the CLIs), so on main.js's refresh.
  load(cx) {
    if (checking() || this.busy) return;
    this.busy = true;
    cx.spawn(async (cx) => {
      const failed = [];
      const found = await Promise.all(SOURCES.map(([cli, read]) => read().then(list => [cli, list], () => (failed.push(cli), [cli, []]))));
      this.servers = merge(found);
      this.failed = failed;
      await this.look(true);
      this.busy = false;
      cx.notify();
    });
  }

  // What is running: quick, so on main.js's short timer.
  tick(cx) {
    // A scan can take seconds on Windows (PowerShell): never two at once.
    if (checking() || this.busy || this.looking || !this.servers) return;
    this.looking = true;
    cx.spawn(async (cx) => {
      try { await this.look(++this.ticks % 2 === 0); } finally { this.looking = false; }
      cx.notify();
    });
  }

  async look(pictures) {
    const live = await scan().catch(() => null);
    if (!live) return;
    this.rows = rows(this.servers, live);
    if (!pictures || !this.thumbs) return;
    const apps = [...new Set(this.rows.filter(r => r.open).map(r => r.app))].map(app => ({
      key: norm(appName(app)),
      pids: APPS.get(app)?.pids ?? [],
    }));
    const taken = await shots(apps).catch(() => new Map());
    for (const [key, shot] of taken) if (shot.state === "ok") this.shot.set(key, { ...shot, at: Date.now() });
    this.denied = !this.shot.size && [...taken.values()].some(s => s.state === "denied");
    if ([...taken.values()].some(s => s.state === "ok")) localStorage.setItem("mcpShots", JSON.stringify([...this.shot]));
  }

  open(bundle, cx) {
    if (!MAC) return;
    cx.spawn(async () => {
      const said = await hostJson("open", [bundle, "app"]).catch(e => ({ ok: false, why: String(e.message ?? e) }));
      if (!said.ok) notify({ title: `Couldn't open ${appName(bundle)}`, body: said.why ?? "", level: "error" });
    });
  }

  // A button: through the app's own MCP server, then say what happened.
  act(r, action, cx) {
    const key = `${r.key}:${action.id}`;
    if (this.acting.has(key)) return;
    this.acting.add(key);
    cx.notify();
    cx.spawn(async (cx) => {
      try { notify({ title: await action.run(r), level: "success" }); }
      catch (e) { notify({ title: `${appName(r.app)}: ${action.id} didn't work`, body: String(e.message ?? e), level: "error" }); }
      this.acting.delete(key);
      cx.notify();
    });
  }

  // `width`: the panel's in window pixels, for the thumbnails; sizes here are
  // in the person's zoom.
  render(width) {
    if (!this.servers) return empty("reading MCP servers…");
    const apps = this.rows.filter(r => r.app), rest = this.rows.filter(r => !r.app);
    const summary = [
      `${this.rows.length} servers`,
      `${this.rows.filter(r => r.users.length).length} running`,
      `${new Set(apps.filter(r => r.open).map(r => r.app)).size} open`,
    ].join(" · ");
    return v_flex().gap(10)
      .child(h_flex().gap(6).items_center()
        .child(mono(summary, G.dim, 10).flex_1())
        .child(pill("mcp-thumbs", "thumbs", G.cyan, this.thumbs)
          .tooltip(hint(`Thumbnails ${this.thumbs ? "on" : "off"}: a picture of each open app's window, every 10 seconds while this tab shows`))
          .on_click((_e, cx) => {
            this.thumbs = !this.thumbs;
            localStorage.setItem("mcpThumbs", this.thumbs ? "on" : "off");
            this.load(cx);
            cx.notify();
          }))
        .child(pill("mcp-refresh", this.busy ? "…" : "↻", G.muted, false).tooltip(hint("Read every CLI's servers again"))
          .on_click((_e, cx) => this.load(cx))))
      .when(!this.rows.length, el => el.child(empty("no MCP servers set up")))
      .when(this.thumbs && this.denied && MAC, el => el.child(card().gap(6)
        .child(mono("Thumbnails need the Screen Recording permission: allow Herdr, restart it, then ↻.", G.amber, 10.5))
        .child(h_flex().child(pill("mcp-allow", "open settings", G.amber, true)
          .on_click(() => { openUrl(SCREEN_RECORDING); })))))
      // Windows asks no permission: the window itself gave no picture.
      .when(this.thumbs && this.denied && !MAC, el => el.child(card()
        .child(mono("Windows gave no picture of these apps' windows (a locked screen, or an app that blocks capture). The next try is in a few seconds.", G.amber, 10.5))))
      .when(apps.length > 0, el => el.child(section("mcp-apps", "desktop apps", MAC ? mono("click to open", G.dim, 10) : null,
        c => c.children(apps.map(r => this.appRow(r, (width ?? 340) / (Number(settings().zoom) || 1) - 50)))).gap(4)))
      .when(rest.length > 0, el => el.child(section("mcp-rest", "other servers", mono(String(rest.length), G.muted, 10.5),
        c => c.children(rest.map(r => this.row(r)))).gap(4)))
      .when(this.failed.length > 0, el => el.child(mono(`not read: ${this.failed.join(", ")}`, G.dim, 10)));
  }

  // "Claude Code · Codex (off)", and where each has it for the tooltip.
  clis(r) { return r.clis.map(c => c.on ? c.cli : `${c.cli} (off)`).join(" · "); }
  where(r) { return r.clis.map(c => `${c.cli}${c.where.length ? `: ${[...new Set(c.where)].join(", ")}` : ""}${c.on ? "" : " (off)"}`).join("\n"); }

  // The app, whether an agent can reach it and who is in it now, its window,
  // its buttons, and the server that drives it.
  appRow(r, width) {
    const n = r.users.length, name = appName(r.app), key = norm(name);
    const drivers = r.users.filter(u => u.terminal && driving(u)).length;
    const [color, state] = n && !r.open ? [G.amber, "app closed"]
      : drivers > 1 ? [G.amber, `${drivers} at once`]
      : drivers ? [G.phosphor, "in use"]
      : n ? [G.phosphor, "loaded"]
      : r.open ? [G.cyan, "app open"] : [G.dim, "idle"];
    const shot = this.thumbs && r.open ? this.shot.get(key) : null;
    const actions = r.open && r.command ? ACTIONS[key] ?? [] : [];
    const open = (_e, cx) => this.open(r.app, cx);
    return v_flex().gap(4).pt(4).border_t_1().border_color(G.track)
      .child(h_flex().id(`mcp-${r.key}`).gap(9).items_start().px(6).py(5).rounded(10).cursor_pointer().hover(s => s.bg(G.glassHi))
        .tooltip(hint(`${MAC ? `${r.open ? `Bring ${name} to the front` : `Open ${name}`}\n\n` : ""}${[r.command, ...r.args].join(" ")}\n${this.where(r)}`))
        .on_click(open)
        .child(div().pt(5).child(dot(color, drivers > 0 && r.open)))
        .child(v_flex().flex_1().min_w_0().gap(1)
          .child(h_flex().gap(8).items_center()
            .child(div().flex_1().min_w_0().truncate().text_size(12.5).text_color(G.ink).child(name))
            .child(mono(state, color, 10).flex_none()))
          .when(Boolean(shot?.title), el => el.child(mono(shot?.title ?? "", G.muted, 10).truncate()))
          .child(mono(`${r.name} · ${this.clis(r)}`, G.dim, 10).truncate())))
      .when(Boolean(shot) && shot.w > 0, el => el.child(v_flex().id(`mcp-${r.key}-shot`).px(6).gap(2).when(MAC, el => el.cursor_pointer()).on_click(open)
        .child(image(`${SHOTS}/${key}.jpg`).w(width - 12).h(Math.round((width - 12) * shot.h / shot.w)).rounded(8))
        // Older than a few captures: the window couldn't be pictured since.
        .when(Date.now() - shot.at > 45000, el => el.child(mono(`as of ${ago(shot.at)} ago`, G.dim, 10)))))
      .when(actions.length > 0, el => el.child(h_flex().gap(5).pl(23).children(actions.map(a => {
        const busy = this.acting.has(`${r.key}:${a.id}`);
        return pill(`mcp-${r.key}-do-${a.id}`, busy ? "…" : a.label, G.phosphor, busy).tooltip(hint(a.tip))
          .on_click((_e, cx) => this.act(r, a, cx));
      }))))
      .when(drivers > 1, el => el.child(mono(`⚠ ${drivers} agents are working in ${name} at the same time`, G.amber, 10).pl(23)))
      .when(n > 0, el => el.child(this.users(r)));
  }

  row(r) {
    const n = r.users.length;
    const what = r.command ? basename(needle(r) ?? r.command) : host(r.url);
    return v_flex().gap(3).pt(4).border_t_1().border_color(G.track)
      .child(h_flex().id(`mcp-${r.key}`).gap(9).items_start().px(6).py(5).rounded(10).hover(s => s.bg(G.glass))
        .tooltip(hint(`${r.command ? [r.command, ...r.args].join(" ") : r.url}\n${this.where(r)}`))
        .child(div().pt(5).child(dot(n ? G.phosphor : G.dim, r.users.some(driving))))
        .child(v_flex().flex_1().min_w_0().gap(1)
          .child(h_flex().gap(8).items_center()
            .child(div().flex_1().min_w_0().truncate().text_size(12.5).text_color(G.ink).child(r.name))
            .child(mono(n ? "running" : r.command ? "idle" : "remote", n ? G.phosphor : G.dim, 10).flex_none()))
          .child(mono([what, this.clis(r)].filter(Boolean).join(" · "), G.dim, 10).truncate())))
      .when(n > 0, el => el.child(this.users(r)));
  }

  // Who called the server and when (click to go to that agent). Having a copy
  // running says little, every session starts one: those are only counted.
  users(r) {
    const byAddress = new Map(terminals().map(t => [t.address, t]));
    const name = (u) => {
      const t = byAddress.get(u.terminal);
      return u.terminal ? t?.name || short(clean(t?.title)) || u.terminal : u.app;
    };
    const called = r.users.filter(u => u.last), quiet = r.users.filter(u => !u.last);
    return h_flex().flex_wrap().items_center().gap(5).pl(23).pb(2)
      .children(called.map(u => pill(`mcp-${r.key}-${u.key}`, `${name(u)} · ${ago(u.last.at)}`, driving(u) ? G.phosphor : G.cyan, driving(u))
        .tooltip(hint(`Last call: ${u.last.tool}, ${new Date(u.last.at).toLocaleTimeString()}\nClick to go to this agent (${u.terminal}).`))
        .on_click(() => run("agent.focus", { terminal: u.terminal }))))
      .when(quiet.length > 0, el => el.child(div().id(`mcp-${r.key}-quiet`)
        .tooltip(hint(`Have it loaded, with no call seen lately (calls are read from Claude Code's transcripts only):\n${quiet.map(u => `${name(u)}${u.n > 1 ? ` ×${u.n}` : ""}`).join("\n")}`))
        .child(mono(`${called.length ? "+" : ""}${quiet.length} loaded, not calling`, G.dim, 10))));
  }
}
