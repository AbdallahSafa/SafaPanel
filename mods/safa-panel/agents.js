// Agents grouped by what they're doing. A role comes from the terminal's
// `safa.role` label when set, else it is guessed from its name and title.
import { div } from "gpui-kit";
import { h_flex, v_flex, InputState, Input } from "gpui-base";
import { terminals, agents, run, hc, shared, checking } from "herdr";
import { G, MONO, section, mono, pill, empty, basename, hint } from "./ui.js";

const LABEL = "safa.role";
const MESH_LABEL = "safa.mesh";
const SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;

const parseChannels = (raw) => [...new Set(
  (raw ?? "").split(",").map(s => s.trim().toLowerCase()).filter(s => SLUG_RE.test(s)),
)];

function slugify(s) {
  return (s ?? "").toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/-+/g, "-").replace(/^[^a-z0-9]+|[-_]+$/g, "").slice(0, 48);
}

export const ROLES = [
  { id: "orchestrator", name: "Orchestrator", short: "ORCH", color: G.violet },
  { id: "dev", name: "Development", short: "DEV", color: G.cyan },
  { id: "review", name: "Review", short: "REVIEW", color: G.amber },
  { id: "design", name: "UI Design", short: "DESIGN", color: "#ff9ad5" },
  { id: "pm", name: "Product Management", short: "PM", color: G.phosphor },
];

const STATUS = { working: G.cyan, blocked: G.red, error: G.red, done: G.phosphor, idle: G.dim };
// Who needs you first, then who is busy.
const RANK = { blocked: 0, error: 0, working: 1, done: 2, idle: 3 };

// A terminal's channels: its own safa.mesh label, else its nearest ancestor's,
// so an agent's helpers are paired wherever it is. `from` is that ancestor's
// address (null for its own label). `byAddress` maps every live terminal.
export function meshOf(t, byAddress, own = t.labels?.[MESH_LABEL]) {
  const mine = parseChannels(own);
  if (mine.length) return { channels: mine, from: null };
  for (let p = byAddress.get(t.parent), hops = 0; p && hops < 16; p = byAddress.get(p.parent), hops++) {
    const channels = parseChannels(p.labels?.[MESH_LABEL]);
    if (channels.length) return { channels, from: p.address };
  }
  return { channels: [], from: null };
}

const clean = (s) => (s ?? "").replace(/^[^\p{L}\p{N}\p{Ps}\p{Pi}]+/u, "").trim();
const short = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

function guess(text, leads) {
  if (leads || /orchestrat|coordinat|\blead\b/.test(text)) return "orchestrator";
  if (/\breview|audit|critic|verif|\bqa\b/.test(text)) return "review";
  if (/\bui\b|\bux\b|design|layout|visual|mockup|figma|\bcss\b|\bhud\b|splash|style|theme|polish|\bpol-/.test(text)) return "design";
  if (/triage|roadmap|backlog|\bpm\b|\bproduct\b|\bprd\b|requirement|user stor|groom|priorit/.test(text)) return "pm";
  return "dev";
}

function duration(ms) {
  const m = Math.floor(ms / 60000);
  if (m < 1) return "<1m";
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h` : `${Math.floor(h / 24)}d`;
}

// hc prints errors as {error: {message}} JSON on stderr.
function hcError(r) {
  try { return JSON.parse(r.stderr).error.message; } catch { return r.stderr?.trim() || "failed"; }
}

export class AgentsTab {
  constructor(onMeshChange = null) {
    this.onMeshChange = onMeshChange;
    this.filter = null;
    this.project = null;
    this.editing = null;
    this.linking = null;
    this.linkingAgent = null;
    // Agents whose own agents are shown.
    this.open = new Set();
    // Shown at once after a click, until the label arrives in terminals().
    this.pending = {};
    this.pendingMesh = {};
    this.channelInput = InputState.new({ placeholder: "channel-slug" });
    this.channelInput.on("submit", (_e, cx) => {
      if (this.linkingAgent) this.linkTypedChannel(this.linkingAgent, cx);
    });
  }

  // main.js's refresh timer: durations move on even when no agent reports.
  load(cx) { cx.notify(); }

  list() {
    const panes = new Map(agents().map(a => [a.address, a]));
    const every = terminals().filter(t => t.state === "live");
    const byAddress = new Map(every.map(t => [t.address, t]));
    const all = every.filter(t => t.program?.agent || t.status);
    const leads = new Set(all.map(t => t.parent).filter(Boolean));
    // A sub-agent without a pane works in the space of the nearest one with a pane.
    const project = (t) => {
      for (let p = t, hops = 0; p && hops < 16; p = byAddress.get(p.parent), hops++)
        if (panes.has(p.address)) return panes.get(p.address).space_name;
      return basename(t.foreground?.cwd ?? t.cwd);
    };
    return all.map(t => {
      const title = clean(t.title);
      const label = t.labels?.[LABEL] ?? "";
      if (this.pending[t.address] === label) delete this.pending[t.address];
      const manual = this.pending[t.address] ?? label;
      const known = ROLES.some(r => r.id === manual);
      const meshLabel = t.labels?.[MESH_LABEL] ?? "";
      if (this.pendingMesh[t.address] === meshLabel) delete this.pendingMesh[t.address];
      const meshRaw = this.pendingMesh[t.address] ?? meshLabel;
      // Its own channels, else the ones it has through the agent that started it.
      const mesh = meshOf(t, byAddress, meshRaw);
      const meshFrom = byAddress.get(mesh.from);
      const parent = byAddress.get(t.parent);
      return {
        address: t.address,
        parent: t.parent,
        parentName: parent ? parent.name || clean(parent.title) || parent.address : null,
        name: t.name || title || t.template || t.program?.name || t.address,
        doing: t.report?.msg || (t.name ? title : ""),
        project: project(t),
        status: t.status ?? "idle",
        since: t.status_ms ?? panes.get(t.address)?.since ?? null,
        role: known ? manual : guess(`${t.name ?? ""} ${t.template ?? ""} ${title}`.toLowerCase(), leads.has(t.address)),
        manual: known,
        meshChannels: mesh.channels,
        ownChannels: mesh.from ? [] : mesh.channels,
        meshFrom: meshFrom ? meshFrom.name || clean(meshFrom.title) || meshFrom.address : null,
        meshRaw,
      };
    }).sort((a, b) => (RANK[a.status] ?? 3) - (RANK[b.status] ?? 3) || (b.since ?? 0) - (a.since ?? 0));
  }

  setRole(agent, role, cx) {
    if (checking()) return;
    this.pending[agent.address] = role ?? "";
    this.editing = null;
    this.error = null;
    cx.spawn(async (cx) => {
      const r = await hc(["label", agent.address, `${LABEL}=${role ?? ""}`]).catch((e) => ({ code: 1, stderr: String(e) }));
      if (r.code !== 0) {
        delete this.pending[agent.address];
        this.error = `Couldn't set the role of ${agent.name}: ${hcError(r)}`;
      } else if (agent.meshChannels?.length) {
        this.onMeshChange?.(cx);
      }
      cx.notify();
    });
    cx.notify();
  }

  knownChannels(agent) {
    const map = new Map();
    const add = (item) => {
      const id = typeof item === "string" ? item : item?.id;
      if (!id || !SLUG_RE.test(id)) return;
      if (!map.has(id)) map.set(id, { id, title: typeof item === "object" ? item.title || id : id, archived: Boolean(item?.archived) });
    };
    const fromShared = shared("mesh.channels");
    if (Array.isArray(fromShared)) fromShared.forEach(add);
    try {
      const fromStore = JSON.parse(localStorage.getItem("mesh.channels") || "[]");
      if (Array.isArray(fromStore)) fromStore.forEach(add);
    } catch { /* ignore */ }
    const last = localStorage.getItem("mesh.channel");
    if (last) add(last);
    for (const t of terminals()) {
      if (t.state === "live") parseChannels(t.labels?.[MESH_LABEL]).forEach(add);
    }
    const linked = new Set(agent?.ownChannels ?? []);
    return [...map.values()].filter(c => !c.archived || linked.has(c.id));
  }

  setMesh(agent, channels, cx) {
    if (checking()) return;
    const list = Array.isArray(channels) ? channels.filter(c => SLUG_RE.test(c)) : parseChannels(channels);
    const value = [...new Set(list)].join(",");
    this.pendingMesh[agent.address] = value;
    this.linking = null;
    this.linkingAgent = null;
    this.channelInput.set_value("");
    this.error = null;
    cx.spawn(async (cx) => {
      const r = await hc(["label", agent.address, `${MESH_LABEL}=${value}`]).catch((e) => ({ code: 1, stderr: String(e) }));
      if (r.code !== 0) {
        delete this.pendingMesh[agent.address];
        this.error = `Couldn't update Safa Mesh link for ${agent.name}: ${hcError(r)}`;
      } else {
        this.onMeshChange?.(cx);
      }
      cx.notify();
    });
    cx.notify();
  }

  linkTypedChannel(agent, cx) {
    const slug = slugify(this.channelInput.value().trim());
    if (!SLUG_RE.test(slug)) {
      this.error = "Channel slug must start with a-z/0-9 (letters, digits, - or _).";
      cx.notify();
      return;
    }
    this.setMesh(agent, [slug], cx);
  }

  // "working 12m": how long it has been in its current state.
  clock(agent) {
    const color = STATUS[agent.status] ?? G.dim;
    const text = agent.since ? `${agent.status} ${duration(Date.now() - agent.since)}` : agent.status;
    return div().flex_none().font_family(MONO).text_size(10).text_color(color).child(text);
  }

  dot(agent) {
    return div().w(8).h(8).flex_none().rounded_full().bg(STATUS[agent.status] ?? G.dim)
      .when(agent.status === "working", el => el.loop("opacity", { from: 0.35, to: 1, period: 1200 }));
  }

  rolePill(agent, key) {
    const role = ROLES.find(r => r.id === agent.role);
    return pill(`role-${key}`, role.short, role.color, agent.manual)
      .tooltip(hint(agent.manual ? `Set by the ${LABEL} label. Click to change.` : "Guessed from its name and title. Click to set."))
      .on_click((_e, cx) => {
        this.editing = this.editing === key ? null : key;
        this.linking = null;
        this.linkingAgent = null;
        cx.notify();
      });
  }

  meshPill(agent, key) {
    const chs = agent.meshChannels ?? [];
    const linked = chs.length > 0;
    const inherited = Boolean(agent.meshFrom);
    const label = linked ? `${inherited ? "↳" : ""}#${short(chs[0], 10)}${chs.length > 1 ? `+${chs.length - 1}` : ""}` : "+PAIR";
    const tip = inherited
      ? `In ${chs.map(c => `#${c}`).join(", ")} through ${agent.meshFrom}: an agent's helpers are paired with it. Click to give this one channels of its own.`
      : linked
        ? `Linked to ${chs.map(c => `#${c}`).join(", ")} (${MESH_LABEL}), and so are the agents it starts. Click to change or unlink.`
        : "Private (not linked to Safa Mesh). Click to link to a channel.";
    return pill(`mesh-${key}`, label, inherited ? G.cyan : linked ? G.phosphor : G.muted, linked)
      .px(7).text_size(9.5).tooltip(hint(tip))
      .on_click((_e, cx) => {
        if (this.linking === key) {
          this.linking = null;
          this.linkingAgent = null;
        } else {
          this.linking = key;
          this.linkingAgent = agent;
          this.editing = null;
          this.channelInput.set_value("");
        }
        cx.notify();
      });
  }

  // Every role, plus AUTO to drop the label and guess again.
  editor(agent, key) {
    return h_flex().flex_wrap().gap(5).pl(25).pb(4)
      .children(ROLES.map(r => pill(`set-${key}-${r.id}`, r.short, r.color, agent.manual && agent.role === r.id)
        .on_click((_e, cx) => this.setRole(agent, r.id, cx))))
      .child(pill(`set-${key}-auto`, "AUTO", G.muted, !agent.manual).tooltip(hint("Remove the label: guess from its name"))
        .on_click((_e, cx) => this.setRole(agent, null, cx)));
  }

  // Inline channel picker for safa.mesh (plus custom slug + UNLINK).
  meshEditor(agent, key) {
    const known = this.knownChannels(agent);
    const linked = agent.ownChannels ?? [];
    return v_flex().gap(5).pl(25).pr(8).pb(5)
      .child(h_flex().flex_wrap().items_center().gap(5)
        .children(known.map(ch => {
          const isOn = linked.includes(ch.id);
          return pill(`link-${key}-${ch.id}`, `#${short(ch.id, 22)}`, G.cyan, isOn)
            .text_size(9.5).px(7)
            .tooltip(hint(`#${ch.id}${ch.title !== ch.id ? ` · ${ch.title}` : ""} — click to link only here, Shift-click to add/remove`))
            .on_click((e, cx) => {
              if (e?.modifiers?.shift) {
                const next = isOn ? linked.filter(c => c !== ch.id) : [...linked, ch.id];
                this.setMesh(agent, next, cx);
              } else {
                this.setMesh(agent, [ch.id], cx);
              }
            });
        }))
        .when(linked.length > 0, el => el.child(
          pill(`unlink-${key}`, "UNLINK", G.red, false).text_size(9.5).px(7)
            .tooltip(hint(`Clear ${MESH_LABEL} so this agent becomes private again`))
            .on_click((_e, cx) => this.setMesh(agent, [], cx)))))
      .child(h_flex().items_center().gap(5)
        .child(div().flex_1().min_w_0().child(
          Input.new(this.channelInput).h(26).px(8).rounded(8)
            .border_1().border_color(G.line).bg(G.track)
            .font_family(MONO).text_size(10).text_color(G.ink)))
        .child(pill(`link-custom-${key}`, "LINK", G.phosphor, false).text_size(9.5).px(7)
          .on_click((_e, cx) => this.linkTypedChannel(agent, cx))));
  }

  // "▸ 4": shows or hides the agents this one manages, however deep.
  expander(agent, key, below) {
    const open = this.open.has(agent.address);
    return pill(`open-${key}`, `${open ? "▾" : "▸"} ${below}`, G.violet, open)
      .tooltip(hint(open ? "Hide its agents" : `Show the ${below} it manages`))
      // Read when clicked, not when drawn: the handler can outlive this render.
      .on_click((_e, cx) => { if (!this.open.delete(agent.address)) this.open.add(agent.address); cx.notify(); });
  }

  // A full row: what it says it's doing, where, and for whom.
  row(agent, ctx, extra) {
    const key = `${ctx}-${agent.address}`;
    const meta = [agent.project, agent.parentName && `↳ ${agent.parentName}`, agent.address].filter(Boolean).join(" · ");
    return v_flex()
      .child(h_flex().items_center().gap(8).px(8).py(6).rounded(10).hover(s => s.bg(G.glassHi))
        .child(h_flex().id(`ag-${key}`).flex_1().min_w_0().items_start().gap(9).cursor_pointer()
          .on_click(() => run("agent.focus", { terminal: agent.address }))
          .child(div().pt(5).child(this.dot(agent)))
          .child(v_flex().flex_1().min_w_0().gap(1)
            .child(h_flex().gap(8).items_center()
              .child(div().flex_1().min_w_0().truncate().text_size(12.5).text_color(G.ink).child(agent.name))
              .child(this.clock(agent)))
            .when(Boolean(agent.doing), el => el.child(div().truncate().text_size(11).text_color(G.muted).child(agent.doing)))
            .child(div().truncate().font_family(MONO).text_size(10).text_color(G.dim).child(meta))))
        .when(Boolean(extra), el => el.child(extra))
        .child(this.meshPill(agent, key))
        .child(this.rolePill(agent, key)))
      .when(this.editing === key, el => el.child(this.editor(agent, key)))
      .when(this.linking === key, el => el.child(this.meshEditor(agent, key)));
  }

  // One line under an orchestrator: tree lines, then who and what state.
  sub(agent, lines, ctx, extra) {
    const key = `${ctx}-${agent.address}`;
    return v_flex()
      .child(h_flex().items_center().gap(6).pl(8).pr(8).py(3).rounded(8).hover(s => s.bg(G.glassHi))
        .child(h_flex().id(`ag-${key}`).flex_1().min_w_0().items_center().gap(7).cursor_pointer()
          .tooltip(hint(agent.doing || agent.address))
          .on_click(() => run("agent.focus", { terminal: agent.address }))
          .child(div().flex_none().font_family(MONO).text_size(11).text_color(G.dim).child(lines))
          .child(this.dot(agent))
          .child(div().flex_1().min_w_0().truncate().text_size(12).text_color(G.ink).child(agent.name))
          .child(this.clock(agent)))
        .when(Boolean(extra), el => el.child(extra))
        .child(this.meshPill(agent, key))
        .child(this.rolePill(agent, key)))
      .when(this.editing === key, el => el.child(this.editor(agent, key)))
      .when(this.linking === key, el => el.child(this.meshEditor(agent, key)));
  }

  // An orchestrator, folded until opened; then its agents as a tree, where one
  // that manages agents of its own opens the same way.
  team(lead, list) {
    const ctx = `team-${lead.address}`;
    const kids = (address) => list.filter(a => a.parent === address);
    const below = (address) => kids(address).reduce((n, k) => n + 1 + below(k.address), 0);
    const more = (a) => below(a.address) ? this.expander(a, `${ctx}-${a.address}`, below(a.address)) : null;
    const walk = (address, prefix) => {
      if (!this.open.has(address)) return [];
      const under = kids(address);
      return under.flatMap((k, i) => {
        const last = i === under.length - 1;
        return [this.sub(k, `${prefix}${last ? "└─" : "├─"}`, ctx, more(k)), ...walk(k.address, `${prefix}${last ? "  " : "│ "}`)];
      });
    };
    return v_flex().child(this.row(lead, ctx, more(lead))).children(walk(lead.address, ""));
  }

  render() {
    const all = this.list();
    const projects = [...new Set(all.map(a => a.project))];
    if (this.project && !projects.includes(this.project)) this.project = null;
    const list = all.filter(a => !this.project || a.project === this.project);
    const count = (id) => list.filter(a => a.role === id).length;
    const working = list.filter(a => a.status === "working").length;
    const blocked = list.filter(a => a.status === "blocked" || a.status === "error").length;
    const summary = [`${list.length} agents`, `${working} working`, blocked && `${blocked} need you`].filter(Boolean).join(" · ");

    const chips = h_flex().flex_wrap().gap(6)
      .child(pill("flt-all", `ALL ${list.length}`, G.ink, !this.filter)
        .on_click((_e, cx) => { this.filter = null; cx.notify(); }))
      .children(ROLES.map(r => pill(`flt-${r.id}`, `${r.short} ${count(r.id)}`, r.color, this.filter === r.id)
        .on_click((_e, cx) => { this.filter = this.filter === r.id ? null : r.id; cx.notify(); })));
    const places = h_flex().flex_wrap().gap(6)
      .children(projects.map(p => pill(`prj-${p}`, `${p} ${all.filter(a => a.project === p).length}`, G.muted, this.project === p)
        .tooltip(hint(this.project === p ? "Show every project" : "Only this project"))
        .on_click((_e, cx) => { this.project = this.project === p ? null : p; cx.notify(); })));

    const groups = ROLES.filter(r => this.filter ? this.filter === r.id : count(r.id)).map(r => {
      const members = list.filter(a => a.role === r.id);
      const busy = members.filter(a => a.status === "working").length;
      // Every orchestrator gets its own line, also one another orchestrator manages.
      const body = r.id === "orchestrator"
        ? members.map(a => this.team(a, list))
        : members.map(a => this.row(a, r.id));
      return section(`agents-${r.id}`, r.name, mono(busy ? `${busy} working / ${members.length}` : String(members.length), r.color, 10.5),
        c => c.child(members.length ? v_flex().children(body) : empty("no agents")));
    });

    return v_flex().gap(10)
      .child(mono(summary, G.dim, 10))
      .child(chips)
      .when(projects.length > 1, el => el.child(places))
      .when(Boolean(this.error), el => el.child(mono(this.error, G.red)))
      .when(!list.length, el => el.child(empty("no agents running")))
      .children(groups);
  }
}
