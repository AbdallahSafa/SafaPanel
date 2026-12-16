// Linear issues for the team that goes with the shown space. A Linear API key
// opens one workspace, so each workspace has its own key, kept in the macOS
// keychain and never in a file.
import { div } from "gpui-kit";
import { h_flex, v_flex, InputState, Input } from "gpui-base";
import { exec, spaces, checking } from "herdr";
import { G, MONO, card, heading, mono, pill, empty } from "./ui.js";

const SERVICE = "linear-api-key";
// The first workspace keeps the keychain account the single-key version used.
const FIRST = "safa-panel";
const keychain = (account) => ["-a", account, "-s", SERVICE];
const API = "https://api.linear.app/graphql";
const STATES = [["started", "In progress"], ["unstarted", "Todo"], ["triage", "Triage"], ["backlog", "Backlog"]];
// Linear's priority: 1 urgent … 4 low, 0 none (sorted last).
const PRIORITY = { 1: ["!!!", G.red], 2: ["▲", G.amber], 3: ["■", G.muted], 4: ["▽", G.dim], 0: ["·", G.dim] };

const TEAMS = "query { organization { name urlKey } teams(first: 100) { nodes { id key name } } }";
// Filters stay inline so the query text alone can be checked against the schema.
const issuesQuery = (mine) => `query ($team: String!) { team(id: $team) {
  issues(first: 100, orderBy: updatedAt, filter: { state: { type: { in: ${JSON.stringify(STATES.map(([type]) => type))} } }${mine ? ", assignee: { isMe: { eq: true } }" : ""} }) {
    nodes { identifier title url priority state { name type } assignee { displayName isMe } }
    pageInfo { hasNextPage } } } }`;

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
  constructor() {
    // {account, name, slug}: the keychain account, and the workspace it opened last time.
    this.workspaces = stored("linear.workspaces", [{ account: FIRST }]);
    this.sessions = {};
    this.mine = localStorage.getItem("linear.mine") === "1";
    this.folded = stored("linear.folded", {});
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
    cx.spawn(async (cx) => {
      this.busy = true;
      cx.notify();
      if (ws.key === undefined) {
        // Exit 44: no such item. Anything else is the keychain refusing.
        const r = await exec("security", ["find-generic-password", ...keychain(account), "-w"]).catch((e) => ({ code: -1, stderr: String(e) }));
        ws.key = r.code === 0 && r.stdout.trim() ? r.stdout.trim() : null;
        if (r.code !== 0 && r.code !== 44) ws.error = { text: `Keychain: ${r.stderr.trim() || `exit ${r.code}`}` };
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
      const r = await exec("security", ["add-generic-password", "-U", ...keychain(account), "-w", key]).catch((e) => ({ code: 1, stderr: String(e) }));
      if (r.code !== 0) { this.keyError = `Keychain: ${r.stderr.trim()}`; cx.notify(); return; }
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
      await exec("security", ["delete-generic-password", ...keychain(account)]).catch(() => null);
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

  keyForm(title, text, error) {
    return card()
      .child(heading(title))
      .child(div().text_size(12).text_color(G.muted).child(text))
      .child(Input.new(this.input).h(34).px(10).rounded(10).border_1().border_color(G.lineHi).bg(G.track).font_family(MONO).text_size(11.5).text_color(G.ink))
      .child(h_flex().gap(6)
        .child(pill("lin-save", "SAVE KEY", G.phosphor, true).on_click((_e, cx) => this.saveKey(cx)))
        .child(pill("lin-open", "CREATE A KEY ↗", G.cyan, false).on_click(() => { exec("open", ["https://linear.app/settings/account/security"]); })))
      .when(Boolean(error), el => el.child(mono(error, G.red)));
  }

  // Every saved workspace, and the way to add another.
  switcher(account) {
    return card()
      .child(heading(`Workspace for ${this.space()?.name ?? "this space"}`))
      .child(v_flex().children(this.workspaces.map(w => h_flex().items_center().gap(6)
        .child(h_flex().id(`ws-${w.account}`).flex_1().min_w_0().gap(8).px(8).py(5).rounded(10).cursor_pointer()
          .hover(s => s.bg(G.glassHi)).on_click((_e, cx) => this.use(w.account, cx))
          .child(div().flex_1().truncate().text_size(12).text_color(w.account === account ? G.phosphor : G.ink).child(w.name ?? "not connected"))
          .when(w.account === account, el => el.child(mono("✓", G.phosphor))))
        .child(pill(`ws-rm-${w.account}`, "✕", G.red, false).tooltip("Remove this workspace's key from the keychain")
          .on_click((_e, cx) => this.forget(w.account, cx))))))
      .child(h_flex().child(pill("ws-add", this.adding ? "CANCEL" : "ADD A WORKSPACE", G.cyan, false)
        .on_click((_e, cx) => { this.adding = !this.adding; this.keyError = null; cx.notify(); })));
  }

  chooser(ws, space, match) {
    const q = norm(this.search.value());
    const teams = ws.teams.filter(t => !q || norm(t.key).includes(q) || norm(t.name).includes(q));
    const why = match ? `Now: ${match.team.key}, ${match.why}.` : `No team matched “${space.name}”${space.branch ? ` or branch ${space.branch}` : ""}.`;
    return card()
      .child(heading(`Team for ${space.name}`))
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
        .child(pill("team-auto", "MATCH AUTOMATICALLY", G.muted, false).tooltip("Forget the pick: match by space name or branch")
          .on_click((_e, cx) => this.pick(null, cx)))));
  }

  issue(i) {
    const [glyph, color] = PRIORITY[i.priority] ?? PRIORITY[0];
    return h_flex().id(`iss-${i.identifier}`).items_center().gap(8).px(8).py(5).rounded(10).cursor_pointer()
      .hover(s => s.bg(G.glassHi)).on_click(() => { exec("open", [i.url]); })
      .child(div().w(22).flex_none().text_center().font_family(MONO).text_size(10).text_color(color).child(glyph))
      .child(div().w(62).flex_none().font_family(MONO).text_size(10.5).text_color(G.cyan).child(i.identifier))
      .child(div().flex_1().min_w_0().truncate().text_size(12).text_color(G.ink).child(i.title))
      .when(!this.mine, el => el.child(div().flex_none().max_w(80).truncate().text_size(10.5).text_color(i.assignee?.isMe ? G.phosphor : G.dim).child(i.assignee?.displayName ?? "—")));
  }

  // One state's issues under a heading that folds them away.
  group(type, title, list) {
    const folded = Boolean(this.folded[type]);
    return card()
      .child(div().id(`fold-${type}`).cursor_pointer()
        // Read when clicked, not when drawn: the handler can outlive this render.
        .on_click((_e, cx) => { this.folded = { ...this.folded, [type]: !this.folded[type] }; store("linear.folded", this.folded); cx.notify(); })
        .child(heading(title, mono(`${list.length} ${folded ? "▸" : "▾"}`, G.muted, 10.5))))
      .when(!folded, el => el.child(v_flex().children(list.map(i => this.issue(i)))));
  }

  // What the shown workspace has to say: a key form, a problem, or its issues.
  body(ws, space) {
    if (ws.key === undefined) return [empty("reading keychain…")];
    if (!ws.key) return [this.keyForm("Connect Linear", "Paste a personal API key (Settings › Security & access). It is stored in your macOS keychain.", this.keyError)];
    if (ws.error?.auth) return [this.keyForm("Linear key rejected", "Paste a new personal API key to replace it.", this.keyError ?? ws.error.text)];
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
          .tooltip(team ? `${match.why}. Click to change.` : "No team matched this space")
          .on_click((_e, cx) => { this.choosing = !this.choosing; cx.notify(); }))
        .child(pill("lin-mine", this.mine ? "MINE" : "EVERYONE", G.phosphor, this.mine)
          .on_click((_e, cx) => { this.mine = !this.mine; localStorage.setItem("linear.mine", this.mine ? "1" : "0"); this.load(cx); })),
      ws.error && mono(ws.error.text, G.red),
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
          .child(pill("lin-ws", `${name ?? "not connected"} ▾`, G.violet, this.switching).tooltip("Switch or add a Linear workspace")
            .on_click((_e, cx) => { this.switching = !this.switching; this.adding = false; cx.notify(); }))
          .child(div().flex_1().min_w_0().truncate().font_family(MONO).text_size(10).text_color(G.dim).child(`// ${space.name}${space.branch ? ` @ ${space.branch}` : ""}`))
          .child(pill("lin-refresh", this.busy ? "…" : "↻", G.muted, false).on_click((_e, cx) => this.load(cx))))
        .when(this.switching, el => el.child(this.switcher(account)))
        .when(this.switching && this.adding, el => el.child(this.keyForm("Add a workspace",
          "Each Linear workspace needs its own key: a key only opens the workspace it was created in. Switch to the other workspace in Linear, create a key there, and paste it here.", this.keyError))))
      .children(this.switching && this.adding ? [] : this.body(ws, space));
  }
}
