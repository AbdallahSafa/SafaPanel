// The skills each agent CLI loads, grouped by CLI, with on/off switches only
// where the CLI has its own reversible setting for it. Nothing is deleted.
import { div } from "gpui-kit";
import { h_flex, v_flex, InputState, Input } from "gpui-base";
import { exec, checking, home, notify, readTextFile, writeTextFile } from "herdr";
import { G, MONO, card, heading, mono, pill, empty } from "./ui.js";

// Each SKILL.md one level under the given folders (globs allowed): its path,
// then its front matter. IFS is a newline so only globs split a folder.
const FRONT = `IFS='\n'; for d in "$@"; do for f in $d/*/SKILL.md; do [ -f "$f" ] || continue; echo "@@ $f"; awk 'NR==1&&/^---/{f=1;next} f&&/^---/{exit} f' "$f"; done; done`;

async function skillFiles(dirs) {
  const r = await exec("sh", ["-c", FRONT, "scan", ...dirs]);
  return r.stdout.split(/^@@ /m).slice(1).map(chunk => {
    const [path, ...lines] = chunk.split("\n");
    return { path, name: field(lines, "name") || path.split("/").at(-2), about: field(lines, "description") };
  });
}

// One front-matter value; folded ones (`>-`, `|`) go on in indented lines.
function field(lines, key) {
  const i = lines.findIndex(l => l.startsWith(`${key}:`));
  if (i < 0) return "";
  let v = lines[i].slice(key.length + 1).trim();
  if (v === "" || /^[>|][-+]?$/.test(v)) {
    const more = [];
    for (const l of lines.slice(i + 1)) { if (!/^\s/.test(l)) break; more.push(l.trim()); }
    v = more.join(" ");
  }
  return v.replace(/^(["'])(.*)\1$/, "$2");
}

// Rewrites a JSON settings file as the CLIs format it (two spaces). The write
// fails, rather than clobbering, if the file changed since it was read.
async function editJson(path, change) {
  const text = await readTextFile(path);
  const data = text ? JSON.parse(text) : {};
  change(data);
  await writeTextFile(path, JSON.stringify(data, null, 2) + (text && !text.endsWith("\n") ? "" : "\n"), text);
}

// Claude Code: `"skillOverrides": {"<name>": "off"}` in ~/.claude/settings.json
// hides a skill from ~/.claude/skills; no entry means on.
const claudeSkill = (name, on) => editJson(`${home()}/.claude/settings.json`, s => {
  const o = { ...s.skillOverrides };
  if (on) delete o[name]; else o[name] = "off";
  if (Object.keys(o).length) s.skillOverrides = o; else delete s.skillOverrides;
});

// What `claude plugin enable|disable --scope user` writes, minus the CLI's
// habit of moving `enabledPlugins` to the top of the file.
const claudePlugin = (id, on) => editJson(`${home()}/.claude/settings.json`, s => {
  s.enabledPlugins = { ...s.enabledPlugins, [id]: on };
});

const SYNCED = "Synced from your claude.ai account: turn it off there.";

async function claude() {
  const h = home();
  const settings = JSON.parse(await readTextFile(`${h}/.claude/settings.json`) ?? "{}");
  const off = settings.skillOverrides ?? {};
  const listed = await exec("claude", ["plugin", "list", "--json"]).then(r => JSON.parse(r.stdout), () => []);
  const plugins = await Promise.all(listed.map(async p => ({ ...p, skills: await skillFiles([`${p.installPath}/skills`]) })));
  const [mine, synced] = await Promise.all([skillFiles([`${h}/.claude/skills`]), skillFiles([`${h}/.claude/skills/synced/*`])]);
  return [
    { title: "Your skills", where: "~/.claude/skills", skills: mine.map(s => ({ ...s, on: off[s.name] !== "off", flip: on => claudeSkill(s.name, on) })) },
    ...plugins.map(p => {
      const name = p.id.split("@")[0];
      return {
        title: `Plugin · ${name}`, id: p.id, name, on: p.enabled,
        flip: p.scope === "user" ? on => claudePlugin(p.id, on) : null,
        lock: p.scope === "synced" ? SYNCED : p.scope === "user" ? null : `Installed for one project (${p.scope} scope).`,
        note: p.skills.length ? null : "Adds hooks or tools, no skills.",
        skills: p.skills.map(s => ({ ...s, id: `${name}:${s.name}`, on: p.enabled })),
      };
    }),
    { title: "Synced from claude.ai", lock: SYNCED, skills: synced.map(s => ({ ...s, on: off[s.name] !== "off" })) },
  ];
}

// Codex has no CLI command for skills; its app-server is the official way
// (the Codex app uses it). One request over a pipe: start, ask, wait, stop.
const CODEX = `c=/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex; [ -x "$c" ] || c=codex
d=$(mktemp -d); trap 'rm -rf "$d"' EXIT; mkfifo "$d/in"
"$c" app-server < "$d/in" > "$d/out" 2>/dev/null & exec 3> "$d/in"
printf '%s\\n' '{"jsonrpc":"2.0","id":0,"method":"initialize","params":{"clientInfo":{"name":"safa-panel","version":"1"}}}' '{"jsonrpc":"2.0","method":"initialized"}' "$1" >&3
i=0; until grep -q '^{"id":1,' "$d/out" || [ $i -ge 150 ]; do sleep 0.1; i=$((i+1)); done
exec 3>&-; wait; grep '^{"id":1,' "$d/out"`;

async function codexRpc(method, params) {
  const r = await exec("sh", ["-c", CODEX, "codex", JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })], { cwd: home() });
  const reply = JSON.parse(r.stdout || "null");
  if (!reply?.result) throw new Error(reply?.error?.message ?? "Codex didn't answer (is the Codex app installed?)");
  return reply.result;
}

// `skills/config/write` adds `[[skills.config]] path, enabled = false` to
// ~/.codex/config.toml, and removes it again when turned back on.
async function codexSkill(path, on) {
  const r = await codexRpc("skills/config/write", { path, enabled: on });
  if (r.effectiveEnabled !== on) throw new Error(`Codex keeps it ${r.effectiveEnabled ? "on" : "off"} (another setting wins).`);
}

async function codex() {
  const all = (await codexRpc("skills/list", {})).data.flatMap(d => d.skills)
    .map(s => ({ path: s.path, id: s.name, name: s.name.split(":").at(-1), about: s.description, on: s.enabled, scope: s.scope, plugin: s.pluginId }));
  const plugins = [...new Set(all.map(s => s.plugin).filter(Boolean))];
  return [
    { title: "Your skills", where: "~/.codex/skills", skills: all.filter(s => s.scope === "user" && !s.plugin).map(s => ({ ...s, flip: on => codexSkill(s.path, on) })) },
    ...plugins.map(p => ({ title: `Plugin · ${p.split("@")[0]}`, lock: "Installed and kept up to date by the Codex app.", skills: all.filter(s => s.plugin === p) })),
    { title: "Built into Codex", lock: "Ships with Codex.", skills: all.filter(s => s.scope === "system") },
    { title: "Other", lock: "Set by a project or an admin.", skills: all.filter(s => !s.plugin && s.scope !== "user" && s.scope !== "system") },
  ];
}

// Grok: `[skills] disabled = ["<name>"]` in ~/.grok/config.toml. Off adds
// the name (and the table if needed); on removes exactly what off added.
function grokDisabled(text, name, on) {
  if (/^\s*skills\s*\./m.test(text)) throw new Error("~/.grok/config.toml sets skills.* as dotted keys; edit it by hand.");
  const q = JSON.stringify(name), lines = text.split("\n");
  const head = lines.findIndex(l => /^\s*\[skills\]\s*(#.*)?$/.test(l));
  const next = lines.findIndex((l, i) => i > head && /^\s*\[/.test(l));
  const end = head < 0 ? -1 : next < 0 ? lines.length : next;
  const at = lines.findIndex((l, i) => i > head && i < end && /^\s*disabled\s*=/.test(l));
  if (at >= 0 && !/\]\s*(#.*)?$/.test(lines[at])) throw new Error("~/.grok/config.toml spreads `disabled` over lines; edit it by hand.");
  if (!on) {
    if (at >= 0 && lines[at].includes(q)) return text;
    if (head < 0) return `${text}${text && !text.endsWith("\n") ? "\n" : ""}${text ? "\n" : ""}[skills]\ndisabled = [${q}]\n`;
    if (at < 0) lines.splice(head + 1, 0, `disabled = [${q}]`);
    else {
      const line = lines[at], close = line.lastIndexOf("]"), last = line.lastIndexOf('"', close);
      lines[at] = last < line.indexOf("[") ? `${line.slice(0, close)}${q}${line.slice(close)}` : `${line.slice(0, last + 1)}, ${q}${line.slice(last + 1)}`;
    }
    return lines.join("\n");
  }
  if (at < 0 || !lines[at].includes(q)) return text;
  const line = lines[at];
  lines[at] = line.includes(`, ${q}`) ? line.replace(`, ${q}`, "") : line.includes(`${q}, `) ? line.replace(`${q}, `, "") : line.replace(q, "");
  if (/\[\s*\]/.test(lines[at])) {
    lines.splice(at, 1);
    if (lines.slice(head + 1, end - 1).every(l => !l.trim())) lines.splice(head > 0 && !lines[head - 1].trim() ? head - 1 : head, head > 0 && !lines[head - 1].trim() ? 2 : 1);
  }
  return lines.join("\n");
}

async function grokSkill(name, on) {
  const path = `${home()}/.grok/config.toml`, text = await readTextFile(path);
  const changed = grokDisabled(text ?? "", name, on);
  if (changed !== (text ?? "")) await writeTextFile(path, changed, text);
}

async function grok() {
  const all = JSON.parse((await exec("grok", ["inspect", "--json"], { cwd: home() })).stdout).skills
    .map(s => ({ path: s.source.path, name: s.name, about: s.description, on: !s.disabled, type: s.source.type, plugin: s.source.plugin_name, vendor: s.vendor }));
  const plugins = [...new Set(all.filter(s => s.type === "plugin" && !s.vendor).map(s => s.plugin))];
  return [
    { title: "Your skills", where: "~/.grok/skills", skills: all.filter(s => s.type === "user" && !s.vendor).map(s => ({ ...s, flip: on => grokSkill(s.name, on) })) },
    { title: "Borrowed from Claude Code", lock: "Grok also loads Claude Code's skills; they're managed in Claude Code.", skills: all.filter(s => s.vendor) },
    ...plugins.map(p => ({ title: `Plugin · ${p}`, lock: `Part of a Grok plugin: \`grok plugin disable ${p}\` turns it off.`, skills: all.filter(s => !s.vendor && s.plugin === p) })),
    { title: "Built into Grok", lock: "Ships with Grok.", skills: all.filter(s => s.type === "bundled") },
    { title: "Other", lock: "Added by your Grok config or workspace.", skills: all.filter(s => !s.vendor && !["user", "plugin", "bundled"].includes(s.type)) },
  ];
}

// Antigravity can turn whole plugins off, but has no setting for one skill.
async function antigravity() {
  const h = home();
  const [mine, builtin] = await Promise.all([skillFiles([`${h}/.gemini/config/skills`]), skillFiles([`${h}/.gemini/antigravity-cli/builtin/skills`])]);
  return [
    { title: "Your skills", where: "~/.gemini/config/skills", lock: mine.length ? "Antigravity has no switch for a single skill." : null, skills: mine.map(s => ({ ...s, on: true })) },
    { title: "Built into Antigravity", lock: "Ships with Antigravity.", skills: builtin.map(s => ({ ...s, on: true })) },
  ];
}

const CLIS = [["claude", "Claude Code", claude], ["codex", "Codex", codex], ["grok", "Grok", grok], ["antigravity", "Antigravity", antigravity]];

// A skill reachable two ways shows once: where the CLI looks first wins.
function dedupe(sections) {
  const seen = new Set();
  for (const s of sections) s.skills = s.skills.filter(k => !seen.has(k.id ?? k.name) && seen.add(k.id ?? k.name));
  return sections.filter(s => s.skills.length || s.where || s.flip);
}

// iOS-style glass switch: the knob slides right and glows when on, and pulses
// while the change is being written. Without `click` it is only a picture.
const toggle = (id, on, busy, click) => div().id(id).relative().flex_none().w(34).h(20).rounded_full().border_1()
  .border_color(on ? `${G.phosphor}99` : G.line).bg(on ? `${G.phosphor}38` : G.track)
  .when(Boolean(click), el => el.cursor_pointer().hover(s => s.border_color(G.lineHi)).on_click(click))
  .child(div().id(`${id}-knob`).absolute().top(2).left(on ? 16 : 2).size(14).rounded_full()
    .bg(on ? G.phosphor : G.muted).transition("left", 160)
    .when(busy, el => el.loop("opacity", { from: 0.3, to: 1, period: 700 })));

const dot = (on) => mono(on ? "●" : "○", on ? G.phosphor : G.dim, 9).flex_none();

export class SkillsTab {
  constructor() {
    this.groups = {};
    this.open = {};
    this.pending = new Map();
    this.query = "";
    this.intro = localStorage.getItem("skillsIntro") !== "hidden";
    this.input = InputState.new({ placeholder: "search skills…" });
    this.input.on("change", (_e, cx) => { this.query = this.input.value().trim().toLowerCase(); cx.notify(); });
  }

  async read([id, , scan]) {
    try { this.groups[id] = { sections: dedupe(await scan()) }; }
    catch (e) { this.groups[id] = { error: `couldn't read: ${e.message ?? e}` }; }
  }

  load(cx) {
    if (checking() || this.busy) return;
    this.busy = true;
    cx.spawn(async (cx) => {
      await Promise.all(CLIS.map(c => this.read(c).then(() => cx.notify())));
      this.busy = false;
      cx.notify();
    });
  }

  // Write the change, then read the CLI back so the switch shows what it really did.
  flip(cli, item, cx) {
    const key = `${cli[0]}:${item.id ?? item.name}`;
    if (this.pending.has(key)) return;
    const on = !item.on;
    this.pending.set(key, on);
    cx.notify();
    cx.spawn(async (cx) => {
      try { await item.flip(on); }
      catch (e) { notify({ title: `Couldn't turn ${item.name} ${on ? "on" : "off"}`, body: String(e.message ?? e), level: "error" }); }
      await this.read(cli);
      this.pending.delete(key);
      cx.notify();
    });
  }

  render() {
    const shown = CLIS.map(c => this.cli(c)).filter(Boolean);
    return v_flex().gap(10)
      .when(this.intro, el => el.child(card().gap(6)
        .child(heading("what are skills?", pill("sk-intro", "got it", G.muted, false).on_click((_e, cx) => {
          this.intro = false;
          localStorage.setItem("skillsIntro", "hidden");
          cx.notify();
        })))
        .child(div().text_size(11.5).text_color(G.muted).child("A skill is a set of instructions an agent reads when a task calls for it, like a recipe card. Switch one off and the agent stops seeing it; nothing is deleted, and you can switch it back. Changes apply to new sessions."))
        .child(h_flex().gap(8).items_center().flex_wrap()
          .child(toggle("sk-legend", true, false)).child(mono("you can switch it", G.dim, 10.5))
          .child(mono("🔒 managed by the app or your account", G.dim, 10.5)))))
      .child(h_flex().gap(6).items_center()
        .child(Input.new(this.input).flex_1().h(26).px(10).rounded_full().border_1().border_color(G.line).bg(G.glass)
          .font_family(MONO).text_size(11).text_color(G.ink))
        .child(pill("sk-refresh", this.busy ? "…" : "↻", G.muted, false).on_click((_e, cx) => this.load(cx))))
      .children(shown.length ? shown : [empty(`no skill matches “${this.query}”`)]);
  }

  cli(cli) {
    const [id, title] = cli, g = this.groups[id], q = this.query;
    if (!g) return card().child(heading(title, mono("…", G.muted, 10.5))).child(empty("scanning skills…"));
    if (g.error) return q ? null : card().child(heading(title)).child(mono(g.error, G.red, 10.5));
    const sections = g.sections.map(s => this.section(cli, s)).filter(Boolean);
    if (q && !sections.length) return null;
    const skills = g.sections.flatMap(s => s.skills);
    const off = skills.filter(k => !k.on).length;
    const open = q || (this.open[id] ?? true);
    return card()
      .child(h_flex().id(`sk-${id}`).cursor_pointer().on_click((_e, cx) => { this.open[id] = !(this.open[id] ?? true); cx.notify(); })
        .child(div().flex_1().child(heading(title, mono(`${skills.length} skills${off ? ` · ${off} off` : ""} ${open ? "▾" : "▸"}`, G.muted, 10.5)))))
      .when(open, el => el.children(sections));
  }

  section(cli, s) {
    const q = this.query, key = `${cli[0]}:${s.title}`;
    const skills = q ? s.skills.filter(k => `${k.name} ${k.about}`.toLowerCase().includes(q)) : s.skills;
    if (q && !skills.length) return null;
    const canSwitch = Boolean(s.flip || s.skills.some(k => k.flip));
    const open = q || (this.open[key] ?? (canSwitch || !s.skills.length));
    const skey = `${cli[0]}:${s.id ?? s.name}`, busy = this.pending.has(skey);
    return v_flex().gap(2).pt(4).border_t_1().border_color(G.track)
      .child(h_flex().gap(8).items_center()
        .child(h_flex().id(`sk-${key}`).flex_1().min_w(0).gap(6).items_center().cursor_pointer()
          .on_click((_e, cx) => { this.open[key] = !(this.open[key] ?? (canSwitch || !s.skills.length)); cx.notify(); })
          .child(mono(open ? "▾" : "▸", G.dim, 10))
          .child(mono(s.title, s.flip ? G.cyan : G.ink, 11).truncate())
          .child(mono(String(s.skills.length), G.dim, 10)))
        .when(Boolean(s.flip), el => el.child(toggle(`sk-${key}-sw`, busy ? this.pending.get(skey) : s.on, busy, (_e, cx) => this.flip(cli, s, cx)))))
      .when(open && Boolean(s.lock), el => el.child(mono(`🔒 ${s.lock}`, G.dim, 10).pl(16)))
      .when(open && Boolean(s.flip) && s.skills.length > 0, el => el.child(mono(`One switch for all ${s.skills.length} skills in this plugin.`, G.dim, 10).pl(16)))
      .when(open && Boolean(s.note), el => el.child(mono(s.note, G.dim, 10).pl(16)))
      .when(open && !s.skills.length && Boolean(s.where), el => el.child(mono(`None yet. Skills you add to ${s.where} show here.`, G.dim, 10).pl(16)))
      .when(open, el => el.children(skills.map(k => this.row(cli, k))));
  }

  row(cli, k) {
    const key = `${cli[0]}:${k.id ?? k.name}`, busy = this.pending.has(key), on = busy ? this.pending.get(key) : k.on;
    return h_flex().id(`sk-row-${key}`).gap(10).items_center().pl(16).pr(4).py(4).rounded(10)
      .hover(s => s.bg(G.glass)).tooltip(`${k.about || k.name}\n\n${k.path}`)
      .child(v_flex().flex_1().min_w(0)
        .child(mono(k.name, on ? G.ink : G.dim, 11.5).truncate())
        .when(Boolean(k.about), el => el.child(div().truncate().text_size(10.5).text_color(G.dim).child(k.about))))
      .child(k.flip ? toggle(`sk-sw-${key}`, on, busy, (_e, cx) => this.flip(cli, k, cx)) : dot(on));
  }
}
