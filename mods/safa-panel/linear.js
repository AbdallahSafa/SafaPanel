// Linear issues for the team that goes with the shown space. A Linear API key
// opens one workspace, so each workspace has its own key, kept in the macOS
// keychain (on Windows and Linux, which have none, in secrets.js's file).
import { div } from "gpui-kit";
import { h_flex, v_flex, InputState, Input } from "gpui-base";
import { spaces, checking, run } from "herdr";
import { openUrl } from "./host.js";
import { CLI_NAME, agentClis, defaultCli, launchAgent } from "./launch.js";
import { readSecret, writeSecret, deleteSecret } from "./secrets.js";
import { G, MONO, section, mono, pill, empty, hint } from "./ui.js";

const SERVICE = "linear-api-key";
// The first workspace keeps the keychain account the single-key version used.
const FIRST = "safa-panel";
const API = "https://api.linear.app/graphql";
const STATES = [["started", "In progress"], ["unstarted", "Todo"], ["triage", "Triage"], ["backlog", "Backlog"]];
// Linear's priority: 1 urgent … 4 low, 0 none (sorted last).
const PRIORITY = { 1: ["!!!", G.red], 2: ["▲", G.amber], 3: ["■", G.muted], 4: ["▽", G.dim], 0: ["·", G.dim] };

const TEAMS = "query { organization { name urlKey } teams(first: 100) { nodes { id key name } } }";
// Filters stay inline so the query text alone can be checked against the schema.
const issuesQuery = (mine) => `query ($team: String!) { team(id: $team) {
  issues(first: 100, orderBy: updatedAt, filter: { state: { type: { in: ${JSON.stringify(STATES.map(([type]) => type))} } }${mine ? ", assignee: { isMe: { eq: true } }" : ""} }) {
    nodes { id identifier title url priority state { name type } assignee { displayName isMe } }
    pageInfo { hasNextPage } } } }`;

// One issue in full, for a row opened in the panel.
const ISSUE = `query ($id: String!) { issue(id: $id) {
  identifier title url description priorityLabel branchName updatedAt
  state { name } assignee { displayName } project { name } labels(first: 12) { nodes { name } }
  comments(first: 5) { nodes { body createdAt user { displayName } } } } }`;
// What a work channel's notes need of several issues at once.
const DETAILS = `query ($ids: [ID!]) { issues(first: 50, filter: { id: { in: $ids } }) {
  nodes { id identifier title url description priorityLabel state { name type } assignee { displayName }
    team { id states { nodes { id name type position } } } } } }`;
// The one change made to Linear: an issue START put an agent on goes to In Progress.
const MOVE = `mutation ($id: String!, $state: String!) { issueUpdate(id: $id, input: { stateId: $state }) {
  success issue { identifier state { name type } } } }`;
// States an issue is moved on from; one already under way or finished stays put.
const NOT_STARTED = ["triage", "backlog", "unstarted"];

// Lines of an opened issue's description shown before "… the rest in Linear".
const BODY_LINES = 60;

// One channel per set of issues, so starting the same set again finds it:
// "eng-412", "eng-412-415-rob-7" (a team's key is written once per run).
export function workChannelId(identifiers) {
  const parts = [...new Set(identifiers.map(i => i.toLowerCase()))].sort((a, b) => a.localeCompare(b, "en", { numeric: true })).map(i => i.split("-"));
  let id = "", team = null;
  for (const [key, ...num] of parts) {
    id += `${id ? "-" : ""}${key === team ? "" : `${key}-`}${num.join("-")}`;
    team = key;
  }
  id = id.replace(/[^a-z0-9_-]+/g, "");
  if (id.length <= 48) return id;
  // Too many to spell out: the start, and a mark that tells this set from others.
  let h = 0;
  for (const c of id) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return `${id.slice(0, 40).replace(/-+$/, "")}-${h.toString(36).slice(0, 6)}`;
}

// An issue as a pinned note: partners and agents without a Linear key read it there.
function note(i) {
  const facts = [i.state?.name, i.priorityLabel, i.assignee?.displayName && `assignee ${i.assignee.displayName}`].filter(Boolean).join(" · ");
  const body = (i.description ?? "").trim();
  return [i.url, facts, "", body ? (body.length > 12000 ? `${body.slice(0, 12000)}\n… (cut: the rest is in Linear)` : body) : "(no description)"].filter(l => l !== undefined && l !== null).join("\n");
}

// The orchestrator's first message.
function task(issues, channel) {
  const list = issues.map(i => `- ${i.identifier} ${i.title} (${i.url})`).join("\n");
  if (channel) {
    return `You are the orchestrator for this work in Safa Mesh channel #${channel}.\n\nLinear issues:\n${list}\n\n`
      + `Each issue's full text is pinned in the channel's shared context (mesh_context_list, then mesh_context_read with the issue id as key, e.g. "${issues[0].identifier.toLowerCase()}"). `
      + "Read them, then plan: split the work into tasks, write the plan to shared context (mesh_context_write), see who is linked (mesh_roster), hand tasks out with mesh_send, and have each agent mesh_claim what it works on. "
      + "Other people's agents may join this channel: check mesh_inbox and the roster as you go. The panel has moved the issues to In Progress; leave Linear itself alone. Start by summarising the issues and your proposed split.";
  }
  const full = issues.map(i => `## ${i.identifier} ${i.title}\n${i.url}\n\n${(i.description ?? "").trim().slice(0, 4000) || "(no description)"}`).join("\n\n");
  return `You are the orchestrator for these Linear issues. Read them, propose how to split the work, then start on it. The panel has moved them to In Progress; leave Linear itself alone.\n\n${full}`;
}

// What a channel made by START is called: a team key, then issue numbers.
const WORK_ID = /^[a-z][a-z0-9]*-\d/;

const when = (iso) => { const d = new Date(iso); return Number.isNaN(d.getTime()) ? "" : d.toLocaleDateString(undefined, { month: "short", day: "numeric" }); };

const norm = (s) => (s ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");

function stored(key, fallback) {
  try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; }
}
const store = (key, value) => localStorage.setItem(key, JSON.stringify(value));

// What went wrong, in words, and whether the key itself is the problem.
function failure(status, body) {
  const e = body?.errors?.[0];
  const code = e?.extensions?.code;
  if (status === 401 || code === "AUTHENTICATION_ERROR") return { auth: true, text: "Linear rejected the key: it was revoked, expired or mistyped." };
  if (status === 429 || code === "RATELIMITED") return { text: "Linear's rate limit is hit. Try again in a minute." };
  if (code === "FORBIDDEN") return { text: `No access: ${e.extensions.userPresentableMessage ?? e.message}` };
  if (e) return { text: `Linear: ${e.extensions?.userPresentableMessage ?? e.message}` };
  return { text: `Linear answered HTTP ${status}.` };
}

// One workspace's session: key undefined is not read yet, null is none saved.
const session = (key) => ({ key, org: null, teams: null, issues: {}, error: null });

export class LinearTab {
  // `pair`: the PAIR tab, whose hub connection START's channel is made through.
  constructor(pair) {
    this.pair = pair;
    // Picked issues by identifier (each with its workspace's account), the row
    // opened in the panel, and what Linear said about each opened one.
    this.selected = new Map();
    this.expanded = null;
    this.details = {};
    // Agent CLIs on PATH (null: not looked yet).
    this.clis = null;
    // {account, name, slug}: the keychain account, and the workspace it opened last time.
    this.workspaces = stored("linear.workspaces", [{ account: FIRST }]);
    this.sessions = {};
    this.mine = localStorage.getItem("linear.mine") === "1";
    this.input = InputState.new({ placeholder: "lin_api_…" });
    this.input.set_masked(true);
    this.input.on("submit", (_e, cx) => this.saveKey(cx));
    this.search = InputState.new({ placeholder: "filter teams" });
    this.search.on("change", (_e, cx) => cx.notify());
  }

  space() { return spaces().find(s => s.active) ?? null; }
  where() { const s = this.space(); return s ? s.folder || s.name : ""; }

  // The workspace picked for this space's folder, else one named like the
  // space, else the one used last.
  account() {
    const has = (account) => this.workspaces.some(w => w.account === account);
    const picked = stored("linear.spaces", {})[this.where()];
    if (has(picked)) return picked;
    const name = norm(this.space()?.name);
    const like = name.length >= 3 && this.workspaces.find(w => norm(w.name).length >= 3 && (norm(w.name).includes(name) || name.includes(norm(w.name))));
    if (like) return like.account;
    const last = localStorage.getItem("linear.workspace");
    return has(last) ? last : this.workspaces[0].account;
  }

  session(account = this.account()) { return this.sessions[account] ??= session(undefined); }

  load(cx) {
    if (checking()) return;
    const account = this.account(), ws = this.session(account);
    if (!this.clis) {
      this.clis = [];
      cx.spawn(async (cx) => {
        this.clis = await agentClis();
        cx.notify();
      });
    }
    cx.spawn(async (cx) => {
      this.busy = true;
      cx.notify();
      if (ws.key === undefined) {
        try {
          const saved = await readSecret(SERVICE, account);
          ws.key = saved.value;
          this.inFile = saved.inFile;
        } catch (e) {
          ws.key = null;
          ws.error = { text: String(e.message ?? e) };
        }
      }
      if (ws.key && !ws.teams) await this.query(ws, TEAMS, {}, (d) => this.opened(account, ws, d));
      const team = this.match(ws)?.team;
      if (ws.key && team) await this.query(ws, issuesQuery(this.mine), { team: team.id }, (d) => { ws.issues[this.cacheKey(team)] = d.team.issues; });
      this.busy = false;
      cx.notify();
    });
  }

  async query(ws, query, variables, done) {
    let r, body;
    try {
      r = await fetch(API, { method: "POST", headers: { "Content-Type": "application/json", Authorization: ws.key }, body: JSON.stringify({ query, variables }) });
    } catch (e) {
      ws.error = { text: `Can't reach api.linear.app (${String(e.message ?? e)}). Check the network, then ↻.` };
      return;
    }
    try { body = JSON.parse(await r.text()); } catch { body = null; }
    if (!r.ok || !body?.data || body.errors?.length) { ws.error = failure(r.status, body); return; }
    ws.error = null;
    done(body.data);
  }

  // A key answered: keep its teams, and remember which workspace the account opens.
  opened(account, ws, d) {
    ws.org = d.organization.name;
    ws.teams = d.teams.nodes;
    const entry = this.workspaces.find(w => w.account === account);
    if (entry && (entry.name !== ws.org || entry.slug !== d.organization.urlKey)) {
      Object.assign(entry, { name: ws.org, slug: d.organization.urlKey });
      store("linear.workspaces", this.workspaces);
    }
  }

  cacheKey(team) { return `${team.id}:${this.mine}`; }

  // The key says which workspace it opens, so ask Linear before storing it.
  // A key for a workspace already listed replaces that one's; so does any key
  // pasted where the shown workspace has none or a rejected one.
  saveKey(cx) {
    const key = this.input.value().trim();
    if (!key) return;
    const here = this.account(), shown = this.session(here);
    cx.spawn(async (cx) => {
      const ws = session(key);
      let slug;
      await this.query(ws, TEAMS, {}, (d) => { slug = d.organization.urlKey; ws.org = d.organization.name; ws.teams = d.teams.nodes; });
      if (!ws.teams) { this.keyError = ws.error.text; cx.notify(); return; }
      const account = this.workspaces.find(w => w.slug === slug)?.account
        ?? (!shown.key || shown.error?.auth ? here : `${FIRST}:${slug}`);
      try { this.inFile = (await writeSecret(SERVICE, account, key)).inFile; }
      catch (e) { this.keyError = String(e.message ?? e); cx.notify(); return; }
      this.workspaces = [...this.workspaces.filter(w => w.account !== account), { account, name: ws.org, slug }];
      store("linear.workspaces", this.workspaces);
      this.sessions[account] = ws;
      this.input.set_value("");
      this.use(account, cx);
    });
  }

  // Shows a workspace, and remembers it for this space's folder.
  use(account, cx) {
    store("linear.spaces", { ...stored("linear.spaces", {}), [this.where()]: account });
    localStorage.setItem("linear.workspace", account);
    this.switching = this.adding = this.choosing = false;
    this.keyError = null;
    this.load(cx);
  }

  forget(account, cx) {
    cx.spawn(async (cx) => {
      await deleteSecret(SERVICE, account).catch(() => null);
      const rest = this.workspaces.filter(w => w.account !== account);
      this.workspaces = rest.length ? rest : [{ account: FIRST }];
      store("linear.workspaces", this.workspaces);
      delete this.sessions[account];
      this.load(cx);
    });
  }

  // The team picked for this space's folder, else one named like the space or
  // its branch (rob-186 → ROB), with the reason shown beside it.
  match(ws) {
    const space = this.space();
    if (!space || !ws.teams?.length) return null;
    const picked = ws.teams.find(t => t.id === stored("linear.teams", {})[this.where()]);
    if (picked) return { team: picked, why: "picked for this folder", picked: true };
    const name = norm(space.name), prefix = /^([a-z]+)-?\d+/i.exec(space.branch ?? "")?.[1];
    const exact = ws.teams.find(t => norm(t.name) === name || norm(t.key) === name);
    if (exact) return { team: exact, why: "named like the space" };
    const branch = prefix && ws.teams.find(t => norm(t.key) === norm(prefix));
    if (branch) return { team: branch, why: `branch ${space.branch}` };
    // Short names would match nearly anything.
    const near = name.length >= 3 && ws.teams.find(t => norm(t.name).length >= 3 && (name.includes(norm(t.name)) || norm(t.name).includes(name)));
    if (near) return { team: near, why: "close to the space name" };
    if (ws.teams.length === 1) return { team: ws.teams[0], why: "the only team" };
    return null;
  }

  // team null: back to matching by name and branch.
  pick(team, cx) {
    const teams = stored("linear.teams", {}), where = this.where();
    if (team) teams[where] = team.id; else delete teams[where];
    store("linear.teams", teams);
    this.choosing = false;
    this.search.set_value("");
    this.load(cx);
  }

  keyForm(fold, title, text, error) {
    return section(fold, title, null, c => c
      .child(div().text_size(12).text_color(G.muted).child(text))
      .child(Input.new(this.input).h(34).px(10).rounded(10).border_1().border_color(G.lineHi).bg(G.track).font_family(MONO).text_size(11.5).text_color(G.ink))
      .child(h_flex().gap(6)
        .child(pill("lin-save", "SAVE KEY", G.phosphor, true).on_click((_e, cx) => this.saveKey(cx)))
        .child(pill("lin-open", "CREATE A KEY ↗", G.cyan, false).on_click(() => { openUrl("https://linear.app/settings/account/security"); })))
      .when(Boolean(error), el => el.child(mono(error, G.red))));
  }

  // Every saved workspace, and the way to add another.
  switcher(account) {
    return section("linear-workspace", `Workspace for ${this.space()?.name ?? "this space"}`, null, c => c
      .child(v_flex().children(this.workspaces.map(w => h_flex().items_center().gap(6)
        .child(h_flex().id(`ws-${w.account}`).flex_1().min_w_0().gap(8).px(8).py(5).rounded(10).cursor_pointer()
          .hover(s => s.bg(G.glassHi)).on_click((_e, cx) => this.use(w.account, cx))
          .child(div().flex_1().truncate().text_size(12).text_color(w.account === account ? G.phosphor : G.ink).child(w.name ?? "not connected"))
          .when(w.account === account, el => el.child(mono("✓", G.phosphor))))
        .child(pill(`ws-rm-${w.account}`, "✕", G.red, false).tooltip(hint("Remove this workspace's key from the keychain"))
          .on_click((_e, cx) => this.forget(w.account, cx))))))
      .child(h_flex().child(pill("ws-add", this.adding ? "CANCEL" : "ADD A WORKSPACE", G.cyan, false)
        .on_click((_e, cx) => { this.adding = !this.adding; this.keyError = null; cx.notify(); }))));
  }

  chooser(ws, space, match) {
    const q = norm(this.search.value());
    const teams = ws.teams.filter(t => !q || norm(t.key).includes(q) || norm(t.name).includes(q));
    const why = match ? `Now: ${match.team.key}, ${match.why}.` : `No team matched “${space.name}”${space.branch ? ` or branch ${space.branch}` : ""}.`;
    return section("linear-team", `Team for ${space.name}`, null, c => c
      .child(div().text_size(11.5).text_color(match ? G.muted : G.amber).child(`${why} Your pick is remembered for ${this.where() || "this space"}.`))
      .when(ws.teams.length > 8, el => el.child(Input.new(this.search).h(28).px(10).rounded(10).border_1().border_color(G.line).bg(G.track).font_family(MONO).text_size(11).text_color(G.ink)))
      .child(v_flex()
        .children(teams.map(t => h_flex().id(`team-${t.id}`).gap(8).px(8).py(5).rounded(10).cursor_pointer()
          .hover(s => s.bg(G.glassHi)).on_click((_e, cx) => this.pick(t, cx))
          .child(div().w(52).flex_none().font_family(MONO).text_size(11).text_color(G.cyan).child(t.key))
          .child(div().flex_1().truncate().text_size(12).text_color(t.id === match?.team.id ? G.phosphor : G.ink).child(t.name))
          .when(t.id === match?.team.id, el => el.child(mono("✓", G.phosphor)))))
        .when(!teams.length, el => el.child(empty("no team matches the filter"))))
      .when(Boolean(match?.picked), el => el.child(h_flex()
        .child(pill("team-auto", "MATCH AUTOMATICALLY", G.muted, false).tooltip(hint("Forget the pick: match by space name or branch"))
          .on_click((_e, cx) => this.pick(null, cx))))));
  }

  // Opens a row in the panel, and asks Linear for the rest of it once.
  toggleOpen(i, ws, cx) {
    this.expanded = this.expanded === i.identifier ? null : i.identifier;
    cx.notify();
    if (!this.expanded || this.details[i.identifier]?.issue || checking()) return;
    this.details[i.identifier] = { loading: true };
    cx.spawn(async (cx) => {
      const scratch = { key: ws.key, error: null };
      let issue = null;
      await this.query(scratch, ISSUE, { id: i.identifier }, (d) => { issue = d.issue; });
      this.details[i.identifier] = issue ? { issue } : { error: scratch.error?.text ?? "Linear has no such issue." };
      cx.notify();
    });
  }

  toggleSelect(i, cx) {
    if (!this.selected.delete(i.identifier)) this.selected.set(i.identifier, { ...i, account: this.account() });
    this.startError = null;
    cx.notify();
  }

  issue(i, ws) {
    const [glyph, color] = PRIORITY[i.priority] ?? PRIORITY[0];
    const picked = this.selected.has(i.identifier), open = this.expanded === i.identifier;
    // A channel someone started for it: JOIN until one of this machine's agents is in.
    const ch = this.channelOf(i), inIt = ch && this.pair.localAgentsInChannel(ch.id).length > 0;
    return v_flex().rounded(10).when(picked, el => el.bg(`${G.cyan}14`)).when(open, el => el.border_1().border_color(G.line))
      .child(h_flex().items_center().gap(6).px(6).py(5)
        .child(div().id(`iss-sel-${i.identifier}`).w(14).h(14).flex_none().rounded(4).border_1().border_color(picked ? G.cyan : G.lineHi).bg(picked ? `${G.cyan}40` : G.track)
          .cursor_pointer().text_center().font_family(MONO).text_size(9).text_color(G.cyan).child(picked ? "✓" : " ")
          .tooltip(hint("Pick issues to start a channel or an agent on them"))
          .on_click((_e, cx) => this.toggleSelect(i, cx)))
        // Click opens it here; with Cmd (Ctrl on Windows and Linux) or Shift it is picked instead.
        .child(h_flex().id(`iss-${i.identifier}`).flex_1().min_w_0().items_center().gap(8).rounded(8).cursor_pointer()
          .hover(s => s.bg(G.glassHi))
          .on_click((e, cx) => {
            const m = e?.modifiers;
            if (m?.platform || m?.control || m?.shift) this.toggleSelect(i, cx); else this.toggleOpen(i, ws, cx);
          })
          .child(div().w(18).flex_none().text_center().font_family(MONO).text_size(10).text_color(color).child(glyph))
          .child(div().w(62).flex_none().font_family(MONO).text_size(10.5).text_color(G.cyan).child(i.identifier))
          .child(div().flex_1().min_w_0().truncate().text_size(12).text_color(G.ink).child(i.title))
          .when(!this.mine, el => el.child(div().flex_none().max_w(80).truncate().text_size(10.5).text_color(i.assignee?.isMe ? G.phosphor : G.dim).child(i.assignee?.displayName ?? "—"))))
        .when(Boolean(ch), el => el.child(pill(`iss-join-${i.identifier}`, inIt ? `#${ch.id.length > 12 ? `${ch.id.slice(0, 11)}…` : ch.id}` : "JOIN", inIt ? G.cyan : G.amber, !inIt).text_size(9).px(6).flex_none()
          .tooltip(hint(inIt ? `Open #${ch.id} in PAIR` : `@${ch.created_by} has #${ch.id} going for this issue. Join it with a new agent or one you already have running.`))
          .on_click((_e, cx) => {
            if (inIt) this.pair.selectChannel(ch.id, cx); else this.pair.joinChannel(ch.id, cx);
            run("safa-panel.pair");
          })))
        .child(div().id(`iss-open-${i.identifier}`).flex_none().px(5).rounded(6).cursor_pointer().font_family(MONO).text_size(11).text_color(G.muted)
          .hover(s => s.text_color(G.ink)).tooltip(hint("Open in Linear")).child("↗")
          .on_click(() => { openUrl(i.url); })))
      .when(open, el => el.child(this.detail(i)));
  }

  // An opened issue: who and what, its description, and the latest comments.
  detail(i) {
    const d = this.details[i.identifier];
    if (!d || d.loading) return div().px(10).pb(8).child(mono("loading…", G.dim, 10));
    if (d.error) return div().px(10).pb(8).child(mono(d.error, G.red, 10));
    const x = d.issue;
    const facts = [x.state?.name, x.priorityLabel && x.priorityLabel !== "No priority" && x.priorityLabel, x.assignee?.displayName, x.project?.name, x.updatedAt && `updated ${when(x.updatedAt)}`].filter(Boolean);
    const lines = (x.description ?? "").replace(/\r\n?/g, "\n").trim().split("\n");
    const comments = [...(x.comments?.nodes ?? [])].sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
    return v_flex().gap(6).px(10).pb(9)
      .child(div().text_size(12.5).text_color(G.ink).child(x.title))
      .child(mono(facts.join(" · "), G.muted, 9.5))
      .when((x.labels?.nodes ?? []).length > 0, el => el.child(h_flex().flex_wrap().gap(4)
        .children(x.labels.nodes.map(l => div().px(6).py(1).rounded_full().border_1().border_color(G.line).font_family(MONO).text_size(9).text_color(G.muted).child(l.name)))))
      .when(Boolean(x.branchName), el => el.child(mono(`⎇ ${x.branchName}`, G.cyan, 9.5)))
      .child(v_flex().p(8).rounded(8).bg(G.base).border_1().border_color(G.line)
        .children(x.description?.trim()
          ? lines.slice(0, BODY_LINES).map(l => div().text_size(11.5).text_color(G.muted).child(l || " "))
          : [mono("no description", G.dim, 10)])
        .when(lines.length > BODY_LINES, el => el.child(mono(`… ${lines.length - BODY_LINES} more lines in Linear`, G.dim, 9.5).pt(4))))
      .when(comments.length > 0, el => el.child(v_flex().gap(5)
        .child(mono(`latest comments`, G.dim, 9.5))
        .children(comments.map(c => v_flex().gap(1).pl(8).border_l_1().border_color(G.line)
          .child(mono(`${c.user?.displayName ?? "integration"} · ${when(c.createdAt)}`, G.violet, 9.5))
          .child(div().text_size(11).text_color(G.muted).child(c.body.length > 600 ? `${c.body.slice(0, 599)}…` : c.body))))))
      .child(h_flex().gap(6)
        .child(pill(`iss-pick-${i.identifier}`, this.selected.has(i.identifier) ? "✓ PICKED" : "PICK", G.cyan, this.selected.has(i.identifier)).text_size(9.5).px(8)
          .on_click((_e, cx) => this.toggleSelect(i, cx)))
        .child(pill(`iss-web-${i.identifier}`, "OPEN IN LINEAR ↗", G.muted, false).text_size(9.5).px(8)
          .on_click(() => { openUrl(i.url); })));
  }

  // --- Starting work on picked issues ---

  // The CLI START launches: the saved default while it is still installed.
  defaultAgent() { return defaultCli(this.clis); }

  setDefaultAgent(id, cx) {
    localStorage.setItem("linear.agent", id);
    cx.notify();
  }

  // Moves the issues an agent was just started on to their team's In Progress
  // (its first "started" state). Returns what couldn't be moved, in words.
  async moveToStarted(issues) {
    const failed = [];
    for (const i of issues) {
      if (!NOT_STARTED.includes(i.state?.type)) continue;
      const to = (i.team?.states?.nodes ?? []).filter(s => s.type === "started").sort((a, b) => a.position - b.position)[0];
      if (!to) { failed.push(`${i.identifier}: its team has no In Progress state`); continue; }
      const ws = this.session(i.account), scratch = { key: ws.key, error: null };
      let moved = null;
      await this.query(scratch, MOVE, { id: i.id, state: to.id }, (d) => { moved = d.issueUpdate?.success && d.issueUpdate.issue; });
      if (!moved) { failed.push(`${i.identifier}: ${scratch.error?.text ?? "Linear didn't move it"}`); continue; }
      // The lists already read show it where it now is.
      for (const cached of Object.values(ws.issues)) for (const n of cached.nodes) if (n.identifier === i.identifier) n.state = moved.state;
    }
    return failed;
  }

  // The channel made for an issue, if there is one: named after issues the way
  // START names them, with this issue listed in its description.
  channelOf(i) {
    if (!this.pair?.configured?.()) return null;
    const word = new RegExp(`(^|[^A-Za-z0-9])${i.identifier.replace(/[^A-Za-z0-9-]/g, "")}([^A-Za-z0-9]|$)`, "i");
    return (this.pair.channels ?? []).find(c => !c.archived && WORK_ID.test(c.id) && word.test(c.description ?? "")) ?? null;
  }

  // The picked issues with their descriptions, in identifier order.
  async picked() {
    const list = [...this.selected.values()].sort((a, b) => a.identifier.localeCompare(b.identifier, "en", { numeric: true }));
    for (const account of new Set(list.map(i => i.account))) {
      const scratch = { key: this.session(account).key, error: null };
      await this.query(scratch, DETAILS, { ids: list.filter(i => i.account === account).map(i => i.id) }, (d) => {
        for (const n of d.issues.nodes) Object.assign(list.find(i => i.identifier === n.identifier) ?? {}, n);
      });
      if (scratch.error) throw new Error(scratch.error.text);
    }
    return list;
  }

  // A channel for the picked issues (the same set finds the same channel), each
  // issue pinned in its shared context; with `cli`, an orchestrator on them too.
  // Without a hub the agent still starts, with the issues in its first message.
  start(cli, cx) {
    if (checking() || this.starting || !this.selected.size) return;
    this.starting = cli ?? "channel";
    this.startError = null;
    this.pickingAgent = false;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const issues = await this.picked();
        const ids = issues.map(i => i.identifier);
        const meshed = this.pair?.configured?.();
        let channel = null;
        if (meshed) {
          const first = issues[0];
          channel = (await this.pair.openWork({
            id: workChannelId(ids),
            title: issues.length === 1 ? `${first.identifier} ${first.title}`.slice(0, 120) : `${ids.slice(0, 3).join(", ")}${ids.length > 3 ? ` +${ids.length - 3}` : ""}`,
            // Every identifier first: it is how a partner's LINEAR tab knows which issues the channel is for.
            description: `Linear: ${ids.join(", ")} — ${issues.map(i => i.title).join(" · ")}`.slice(0, 600),
            notes: issues.map(i => ({ key: i.identifier.toLowerCase(), title: `${i.identifier} ${i.title}`.slice(0, 160), tags: ["linear"], content: note(i) })),
            announce: `Started from Linear: ${issues.map(i => `${i.identifier} ${i.title}`).join("; ").slice(0, 600)}. The issues are pinned in this channel's shared context — JOIN in PAIR and link an agent to work on them.`,
          }, cx)).id;
        } else if (!cli) throw new Error("Connect the PAIR tab to a hub first: a channel lives there.");
        if (cli) {
          await launchAgent({
            cli, name: `orch ${ids.slice(0, 2).join(" ")}${ids.length > 2 ? "…" : ""}`, folder: this.space()?.folder,
            task: task(issues, channel), channel, role: "orchestrator", pair: this.pair,
          }, cx);
          const stuck = await this.moveToStarted(issues);
          if (stuck.length) this.startError = `Started, but not moved to In Progress — ${stuck.join("; ")}`;
        }
        this.selected.clear();
        if (channel) run("safa-panel.pair");
      } catch (e) {
        this.startError = String(e.message ?? e);
      }
      this.starting = null;
      cx.notify();
    });
  }

  // "3 picked", and what to do with them.
  startBar() {
    const n = this.selected.size, meshed = this.pair?.configured?.();
    const cli = this.defaultAgent(), busy = Boolean(this.starting);
    const id = workChannelId([...this.selected.keys()]);
    const exists = meshed && (this.pair.channels ?? []).some(c => c.id === id);
    return v_flex().gap(6).p(10).rounded(14).border_1().border_color(`${G.cyan}66`).bg(`${G.cyan}12`)
      .child(h_flex().flex_wrap().items_center().gap(6)
        .child(mono(`${n} picked`, G.cyan, 10.5))
        .child(div().flex_1().min_w_0().truncate().font_family(MONO).text_size(9.5).text_color(G.dim).child(meshed ? `#${id}${exists ? " (exists)" : ""}` : "no hub: agent only"))
        .child(pill("lin-clear", "CLEAR", G.muted, false).text_size(9.5).px(8)
          .on_click((_e, cx) => { this.selected.clear(); this.pickingAgent = false; this.startError = null; cx.notify(); })))
      .child(h_flex().flex_wrap().items_center().gap(6)
        .when(meshed, el => el.child(pill("lin-channel", this.starting === "channel" ? "…" : exists ? "OPEN CHANNEL" : "CHANNEL ONLY", G.cyan, false).text_size(9.5).px(8)
          .tooltip(hint(exists ? `Open #${id} in PAIR` : `Create #${id} with these issues pinned in its shared context; partners get a JOIN button`))
          .on_click((_e, cx) => this.start(null, cx))))
        .when(Boolean(cli), el => el
          .child(pill("lin-start", busy && this.starting !== "channel" ? "STARTING…" : `START WITH ${CLI_NAME.get(cli).toUpperCase()}`, G.phosphor, true).text_size(9.5).px(8)
            .tooltip(hint(`${meshed ? `${exists ? "Open" : "Create"} #${id}, then start` : "Start"} ${CLI_NAME.get(cli)} in a new tab as the orchestrator for these issues, and move them to In Progress in Linear`))
            .on_click((_e, cx) => this.start(cli, cx)))
          .child(pill("lin-agent", this.pickingAgent ? "▴" : "▾", G.phosphor, this.pickingAgent).text_size(9.5).px(7)
            .tooltip(hint("Start with another agent, or change the default"))
            .on_click((_e, cx) => { this.pickingAgent = !this.pickingAgent; cx.notify(); })))
        .when(!cli, el => el.child(mono(this.clis ? "no agent CLI found on PATH" : "looking for agents…", G.dim, 9.5))))
      .when(this.pickingAgent, el => el.child(v_flex().gap(2).children((this.clis ?? []).map(c => h_flex().items_center().gap(6)
        .child(h_flex().id(`lin-with-${c}`).flex_1().min_w_0().px(8).py(4).rounded(8).cursor_pointer().hover(s => s.bg(G.glassHi))
          .on_click((_e, cx) => this.start(c, cx))
          .child(div().flex_1().truncate().text_size(12).text_color(G.ink).child(`Start with ${CLI_NAME.get(c)}`)))
        .child(pill(`lin-default-${c}`, c === cli ? "★ DEFAULT" : "☆ MAKE DEFAULT", G.amber, c === cli).text_size(9).px(7)
          .on_click((_e, cx) => this.setDefaultAgent(c, cx)))))))
      .when(Boolean(this.startError), el => el.child(mono(this.startError, G.red, 10)));
  }

  // One state's issues under a heading that folds them away.
  group(type, title, list) {
    return section(`linear-${type}`, title, mono(String(list.length), G.muted, 10.5),
      c => c.child(v_flex().gap(1).children(list.map(i => this.issue(i, this.session())))));
  }

  // What the shown workspace has to say: a key form, a problem, or its issues.
  body(ws, space) {
    if (ws.key === undefined) return [empty("reading keychain…")];
    if (!ws.key) return [this.keyForm("linear-connect", "Connect Linear", `Paste a personal API key (Settings › Security & access). It is stored in ${this.inFile ? "~/.config/safa-panel/secrets.json (this machine has no macOS keychain)" : "your macOS keychain"}.`, this.keyError)];
    if (ws.error?.auth) return [this.keyForm("linear-rejected", "Linear key rejected", "Paste a new personal API key to replace it.", this.keyError ?? ws.error.text)];
    if (!ws.teams) return [ws.error ? mono(ws.error.text, G.red) : empty("loading teams…")];
    if (!ws.teams.length) return [mono("This Linear workspace has no teams your key can see.", G.red)];
    const match = this.match(ws), team = match?.team;
    const data = team ? ws.issues[this.cacheKey(team)] : null;
    const all = data?.nodes ?? [];
    const rank = (p) => p || 5;
    const groups = STATES.map(([type, title]) => [type, title, all.filter(i => i.state.type === type).sort((a, b) => rank(a.priority) - rank(b.priority))])
      .filter(([, , list]) => list.length)
      .map(([type, title, list]) => this.group(type, title, list));
    return [
      h_flex().flex_wrap().items_center().gap(6)
        .child(pill("lin-team", team ? `${team.key} · ${team.name} ▾` : "PICK A TEAM ▾", G.cyan, Boolean(team))
          .tooltip(hint(team ? `${match.why}. Click to change.` : "No team matched this space"))
          .on_click((_e, cx) => { this.choosing = !this.choosing; cx.notify(); }))
        .child(pill("lin-mine", this.mine ? "MINE" : "EVERYONE", G.phosphor, this.mine)
          .on_click((_e, cx) => { this.mine = !this.mine; localStorage.setItem("linear.mine", this.mine ? "1" : "0"); this.load(cx); })),
      ws.error && mono(ws.error.text, G.red),
      this.selected.size > 0 && this.startBar(),
      (this.choosing || !team) && this.chooser(ws, space, match),
      team && !data && !ws.error && empty("loading issues…"),
      data && !all.length && empty(this.mine ? "nothing open assigned to you" : "no open issues"),
      ...groups,
      data?.pageInfo.hasNextPage && mono("showing the 100 most recently updated", G.dim, 10),
    ].filter(Boolean);
  }

  render() {
    const space = this.space();
    if (!space) return empty("no space shown");
    const account = this.account(), ws = this.session(account);
    const name = ws.org ?? this.workspaces.find(w => w.account === account)?.name;
    // Nothing to switch between or refresh until there is a key.
    const connected = Boolean(ws.key) || this.workspaces.some(w => w.name);
    return v_flex().gap(10)
      .when(connected, el => el
        .child(h_flex().items_center().gap(6)
          .child(pill("lin-ws", `${name ?? "not connected"} ▾`, G.violet, this.switching).tooltip(hint("Switch or add a Linear workspace"))
            .on_click((_e, cx) => { this.switching = !this.switching; this.adding = false; cx.notify(); }))
          .child(div().flex_1().min_w_0().truncate().font_family(MONO).text_size(10).text_color(G.dim).child(`// ${space.name}${space.branch ? ` @ ${space.branch}` : ""}`))
          .child(pill("lin-refresh", this.busy ? "…" : "↻", G.muted, false).on_click((_e, cx) => this.load(cx))))
        .when(this.switching, el => el.child(this.switcher(account)))
        .when(this.switching && this.adding, el => el.child(this.keyForm("linear-add", "Add a workspace",
          "Each Linear workspace needs its own key: a key only opens the workspace it was created in. Switch to the other workspace in Linear, create a key there, and paste it here.", this.keyError))))
      .children(this.switching && this.adding ? [] : this.body(ws, space));
  }
}
