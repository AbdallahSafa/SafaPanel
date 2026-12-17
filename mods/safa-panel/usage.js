// Usage per agent CLI found on this machine, read from what each one keeps
// here, plus the plan limits a CLI reports. The most used CLI comes first.
import { div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { checking, home, readTextFile } from "herdr";
import { host, hostJson, cli } from "./host.js";
import { G, MONO, section, mono, pill, meter, spark, tokens, empty, hint } from "./ui.js";

const DAYS = 14;
// Quotas cost agy a round trip to its server: ask at most this often unless asked.
const QUOTA_EVERY = 10 * 60e3;
// Where claude-limits.mjs, a Claude Code status line, saves the limits it is told.
const CLAUDE_LIMITS = ".cache/safa-panel/claude-limits.json";

// With SHARE on, this machine's summary goes to the Safa Mesh hub this often,
// from readings no older than STALE; the team's is asked for this often while shown.
const SHARE_EVERY = 60e3;
const STALE = 2 * 60e3;
const TEAM_EVERY = 30e3;
const SHARE_TIP = "each CLI's name and plan, how much of its limits is used and when they reset, and its token totals. "
  + "Only those numbers: never prompts, replies, file names or accounts. The hub keeps them in memory for 15 minutes, never on disk.";

// Every CLI the tab knows, in the order they show when usage is level. One is
// here when its command is on PATH or it has left its logs in the home folder.
const PROVIDERS = [
  { id: "claude", title: "Claude Code", color: G.amber, logs: ".claude/projects" },
  { id: "agy", title: "Antigravity", color: G.violet, logs: ".gemini/antigravity-cli/brain" },
  { id: "codex", title: "Codex", color: G.pink, logs: ".codex/sessions" },
  { id: "grok", title: "Grok", color: G.cyan, logs: ".grok/sessions" },
];

// Each CLI's logs are read by host.mjs (claude-usage, grok-usage, agy-usage,
// codex-usage): usage by local hour and model, as rows like the one below.

// A usage row: fresh input, output, cache read, cache write, model calls, dollars.
const ROW = () => [0, 0, 0, 0, 0, 0];
const MIX = ["in", "out", "cache read", "cache write"];
const total = (r) => r[0] + r[1] + r[2] + r[3];
const addRow = (into, row) => { for (let i = 0; i < 6; i++) into[i] += row[i] ?? 0; return into; };
const put = (hours, hour, model, row) => addRow((hours[hour] ??= {})[model] ??= ROW(), row);

const ymd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

// Local calendar days, oldest first; built from the date so DST days count once.
function lastDays() {
  const now = new Date();
  return Array.from({ length: DAYS }, (_, i) => ymd(new Date(now.getFullYear(), now.getMonth(), now.getDate() - (DAYS - 1 - i))));
}

// What the cards show, from usage by local hour and model. `active` holds the
// sessions seen each day; one that spans days counts once in the fortnight.
export function summarize(hours, active = {}) {
  const days = lastDays(), today = days[DAYS - 1];
  const byDay = {}, byHour = Array(24).fill(0), models = {}, all = ROW(), now = ROW();
  for (const [hour, byModel] of Object.entries(hours)) {
    const day = hour.slice(0, 10);
    if (day < days[0]) continue;
    for (const [name, r] of Object.entries(byModel)) {
      byDay[day] = (byDay[day] ?? 0) + total(r);
      addRow(models[name] ??= ROW(), r);
      addRow(all, r);
      if (day === today) { addRow(now, r); byHour[Number(hour.slice(11))] += total(r); }
    }
  }
  return {
    series: days.map(d => byDay[d] ?? 0), byHour, all, today: now,
    models: Object.entries(models).map(([name, r]) => ({ name, r })).sort((a, b) => total(b.r) - total(a.r)),
    active: { today: active[today]?.size ?? 0, all: new Set(days.flatMap(d => [...(active[d] ?? [])])).size },
  };
}

const usd = (n) => `$${n.toFixed(2)}`;

// "14:30" today, "Mon 14:30" on another day, "Dec 03 14:30" a week or more away.
function clock(iso) {
  const d = new Date(iso), time = d.toTimeString().slice(0, 5);
  if (ymd(d) === ymd(new Date())) return time;
  return `${Math.abs(d - Date.now()) < 6 * 864e5 ? d.toDateString().slice(0, 3) : d.toDateString().slice(4, 10)} ${time}`;
}

// Plan limits as a CLI last reported them: `at` is when, each window is
// [name, percent used, reset time in epoch seconds]. A window whose reset
// time has passed is empty again, whatever the old reading says. `plan` is
// the plan that reading named, which may have lapsed since.
export function reading(at, windows, plan) {
  const buckets = windows.map(([window, percent, resets]) => {
    const over = !resets || resets * 1000 <= Date.now();
    return { window, used: over ? 0 : percent / 100, reset: over ? null : new Date(resets * 1000).toISOString() };
  });
  return { groups: [{ name: `as of ${clock(at)}${plan ? ` · ${plan} plan` : ""}`, at: new Date(at).getTime(), plan, buckets }] };
}

function until(iso) {
  const m = Math.max(0, Math.round((Date.parse(iso) - Date.now()) / 60e3));
  if (m >= 1440) return `${Math.floor(m / 1440)}d ${Math.floor((m % 1440) / 60)}h`;
  return m >= 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${m}m`;
}

function ago(ms) {
  const m = Math.floor(Math.max(0, ms) / 60e3);
  return m < 1 ? "just now" : m < 60 ? `${m}m ago` : `${Math.floor(m / 60)}h ago`;
}

export class UsageTab {
  // `mesh` is the PAIR tab: its hub connection carries what is shared here.
  constructor(mesh) {
    this.mesh = mesh;
    this.sharing = localStorage.getItem("usage.share") === "1";
    this.sharedAt = 0;
    this.team = null; // { list, now, at }: what the hub holds, its clock then, ours then
    this.teamAt = 0;
  }

  load(cx, force) {
    if (checking() || this.busy) return;
    cx.spawn(async (cx) => {
      this.busy = true;
      cx.notify();
      // If the look itself fails, read them all: each says what it couldn't find.
      const found = await hostJson("detect", PROVIDERS.map(p => `${p.id}=${p.logs}`)).catch(() => PROVIDERS.map(p => p.id));
      const has = (id) => found.includes(id);
      const quota = has("agy") && (force || !this.quotaAt || Date.now() - this.quotaAt > QUOTA_EVERY);
      [this.claude, this.agy, this.codex, this.grok, this.claudeQuota, this.grokPlan, this.agyQuota] = await Promise.all([
        has("claude") && this.readClaude(), has("agy") && this.readAgy(), has("codex") && this.readCodex(), has("grok") && this.readGrok(),
        has("claude") && this.readClaudeQuota(), has("grok") && this.readGrokPlan(),
        quota ? this.readAgyQuota() : this.agyQuota,
      ]);
      this.found = found;
      if (quota) this.quotaAt = Date.now();
      this.busy = false;
      this.at = new Date();
      cx.notify();
      this.publish(cx);
      this.fetchTeam(cx);
    });
  }

  // The hub is set up and was there when PAIR last asked.
  linked() {
    const m = this.mesh;
    return Boolean(m?.configured() && m.conn !== "disconnected" && m.conn !== "offline");
  }

  // Called every few seconds whatever tab is up; `shown` while this one is.
  meshTick(cx, shown) {
    if (checking() || !this.linked()) return;
    const now = Date.now();
    if (this.sharing && now - this.sharedAt >= SHARE_EVERY) {
      this.sharedAt = now;
      if (!this.at || now - this.at > STALE) this.load(cx); else this.publish(cx);
    }
    if (shown && now - this.teamAt >= TEAM_EVERY) this.fetchTeam(cx);
  }

  // What SHARE sends, and all of it: names, plans, percentages, reset times, token totals.
  summary() {
    const here = PROVIDERS.filter(p => this.found?.includes(p.id) && this[p.id] && !this[p.id].error);
    return here.map(({ id, title }) => {
      const s = this[id], groups = this.detail(id, s).quota?.groups ?? [];
      const plan = (id === "claude" && this.plan) || groups.find(g => g.plan)?.plan;
      return {
        id, name: title, plan: plan ? String(plan).slice(0, 48) : null,
        tokens_today: total(s.today), tokens_period: total(s.all),
        limits: groups.flatMap(g => g.buckets.map(b => ({
          group: g.at ? null : String(g.name ?? "").slice(0, 64) || null,
          window: String(b.window || "limit").slice(0, 48),
          used_percent: Math.min(100, Math.max(0, Math.round(b.used * 1000) / 10 || 0)),
          resets_at: (b.reset && Date.parse(b.reset)) || null,
          read_at: g.at || null,
        }))).slice(0, 8),
      };
    });
  }

  // Failures are quiet: an older hub has no /api/usage, and one that is away is PAIR's to report.
  publish(cx) {
    if (!this.sharing || !this.found || !this.linked()) return;
    this.sharedAt = Date.now();
    const path = `/api/usage/${encodeURIComponent(this.mesh.user)}`;
    cx.spawn(async () => { await this.mesh.api("PUT", path, { providers: this.summary() }).catch(() => {}); });
  }

  setSharing(on, cx) {
    this.sharing = on;
    try { localStorage.setItem("usage.share", on ? "1" : "0"); } catch { /* still on until a restart */ }
    cx.notify();
    if (on) {
      if (this.found) this.publish(cx); else this.load(cx);
    } else if (this.linked()) {
      const path = `/api/usage/${encodeURIComponent(this.mesh.user)}`;
      cx.spawn(async () => { await this.mesh.api("DELETE", path).catch(() => {}); });
    }
  }

  fetchTeam(cx) {
    if (!this.linked() || this.teamBusy) return;
    this.teamAt = Date.now();
    this.teamBusy = true;
    cx.spawn(async (cx) => {
      try {
        const r = await this.mesh.api("GET", "/api/usage");
        this.team = Array.isArray(r?.usage) ? { list: r.usage, now: r.now ?? Date.now(), at: Date.now() } : null;
      } catch (e) {
        this.team = null;
      }
      this.teamBusy = false;
      cx.notify();
    });
  }

  async readClaude() {
    try {
      // `claude auth status` is local; keep only the plan name, never the account.
      this.plan ??= JSON.parse((await cli("claude", ["auth", "status", "--json"])).stdout).subscriptionType ?? "";
    } catch (e) {
      this.plan = "";
    }
    try {
      // host.mjs remembers what each transcript added up to, and reads only what was added since.
      const { hours, sessions } = await hostJson("claude-usage", [], { timeout: 120000 });
      return summarize(hours, Object.fromEntries(Object.entries(sessions).map(([day, files]) => [day, new Set(files)])));
    } catch (e) {
      return { error: "couldn't read ~/.claude/projects (needs Node.js)" };
    }
  }

  async readGrok() {
    try {
      const r = await host("grok-usage");
      const hours = {}, seen = new Set();
      for (const line of r.stdout.split("\n").filter(Boolean)) {
        const { k, h, m } = JSON.parse(line);
        if (seen.has(k)) continue;
        seen.add(k);
        for (const [model, row] of Object.entries(m)) put(hours, h, model, row);
      }
      return summarize(hours);
    } catch (e) {
      return { error: "couldn't read ~/.grok/sessions (needs Node.js)" };
    }
  }

  async readAgy() {
    try {
      const r = await host("agy-usage");
      const hours = {}, active = {};
      for (const line of r.stdout.split("\n").filter(Boolean)) {
        const { h, c } = JSON.parse(line);
        for (const [hour, byModel] of Object.entries(h))
          for (const [model, [i, o, cr, n]] of Object.entries(byModel)) put(hours, hour, model, [i, o, cr, 0, n, 0]);
        for (const [day, files] of Object.entries(c)) for (const f of files) (active[day] ??= new Set()).add(f);
      }
      return summarize(hours, active);
    } catch (e) {
      return { error: "couldn't read Antigravity's transcripts (needs Node.js)" };
    }
  }

  // Usage, and with it the limits of the newest reply that carried them.
  async readCodex() {
    try {
      const r = await host("codex-usage", [], { timeout: 120000 });
      if (!r.stdout && r.stderr) throw new Error(r.stderr);
      const hours = {}, active = {};
      let newest = null;
      for (const line of r.stdout.split("\n").filter(Boolean)) {
        const { f, h, q } = JSON.parse(line);
        for (const [hour, byModel] of Object.entries(h)) {
          for (const [model, [i, o, cr, cw, n]] of Object.entries(byModel)) put(hours, hour, model, [i, o, cr, cw, n, 0]);
          (active[hour.slice(0, 10)] ??= new Set()).add(f);
        }
        if (q && (!newest || q.at > newest.at)) newest = q;
      }
      const name = (minutes) => minutes === 300 ? "5h" : minutes === 10080 ? "weekly" : minutes % 1440 ? `${Math.round(minutes / 60)}h` : `${minutes / 1440}-day`;
      this.codexQuota = newest
        ? reading(newest.at, [newest.limits.primary, newest.limits.secondary].filter(Boolean).map(w => [name(w.window_minutes), w.used_percent, w.resets_at]), newest.limits.plan_type)
        : { note: "No reading yet. Codex reports its limits with each reply." };
      return summarize(hours, active);
    } catch (e) {
      return { error: "couldn't read ~/.codex/sessions (needs Node.js)" };
    }
  }

  // The last limits a Claude Code session reported.
  async readClaudeQuota() {
    const text = await readTextFile(`${home()}/${CLAUDE_LIMITS}`).catch(() => null);
    if (!text) return { note: "No reading yet. Run the installer with --claude-limits once, then send a message in any Claude Code session." };
    try {
      const { at, rate_limits } = JSON.parse(text);
      return reading(at * 1000, [["5h", rate_limits.five_hour], ["weekly", rate_limits.seven_day]].filter(([, b]) => b).map(([w, b]) => [w, b.used_percentage, b.resets_at]));
    } catch (e) {
      return { note: "couldn't read the saved Claude limits" };
    }
  }

  // `grok usage` shows the plan's limit only through Grok's background service;
  // otherwise it says where to look, and that is what the card shows.
  async readGrokPlan() {
    try {
      const r = await cli("grok", ["usage"]);
      return r.code === 0 ? { text: r.stdout.trim() } : { note: r.stderr.replace(/^Error:\s*/, "").replaceAll("`", "").trim() };
    } catch (e) {
      return { note: "grok isn't installed here" };
    }
  }

  async readAgyQuota() {
    try {
      const r = await cli("agy", ["usage", "--json"], { timeout: 20000 });
      const groups = JSON.parse(r.stdout).command?.data?.groups;
      if (!groups) return { note: r.stderr.trim() || "agy usage reported no quota" };
      return { groups: groups.map(g => ({ name: g.name, buckets: g.buckets.map(b => ({ window: b.window, used: 1 - b.remaining_fraction, reset: b.reset_time })) })) };
    } catch (e) {
      return { note: "couldn't run agy usage" };
    }
  }

  // Today's figure big with the fortnight's sparkline beside it, then today by
  // hour underneath (hours still to come are dots). Stacked to fit a side panel.
  readout(s, color, extra) {
    const hour = new Date().getHours();
    const blocks = (text) => div().font_family(MONO).text_size(13).text_color(color).child(text);
    return v_flex().gap(6)
      .child(h_flex().items_end().gap(10)
        .child(v_flex().flex_1().min_w(0)
          .child(mono("TODAY", G.dim, 9))
          .child(h_flex().items_end().gap(6)
            .child(div().font_family(MONO).text_size(28).line_height("32px").text_color(color).child(tokens(total(s.today))))
            .child(div().pb(5).child(mono("tokens", G.muted, 10)))))
        .child(v_flex().items_end().gap(1)
          .child(blocks(spark(s.series)))
          .child(mono(`last ${DAYS} days`, G.dim, 9))))
      .child(mono(`${tokens(total(s.all))} in ${DAYS}d · ${tokens(Math.round(total(s.all) / DAYS))}/day${extra ?? ""}`, G.muted, 10))
      .child(h_flex().items_center().gap(8)
        .child(mono("by hour", G.dim, 9))
        .child(blocks(spark(s.byHour.slice(0, hour + 1)) + "·".repeat(23 - hour))));
  }

  // Where the fortnight's tokens went: a segmented glass bar and its legend.
  mix(r, color) {
    const shades = [`${color}b3`, color, `${color}40`, `${color}73`];
    const sum = total(r) || 1;
    return v_flex().gap(5)
      .child(h_flex().h(6).w_full().rounded_full().bg(G.track).overflow_hidden()
        .children(MIX.map((_, i) => r[i] > 0 && div().h(6).flex_grow((r[i] / sum) * 1000).bg(shades[i])).filter(Boolean)))
      .child(h_flex().flex_wrap().gap(10).children(MIX.map((name, i) => r[i] > 0 && h_flex().gap(4)
        .child(mono("■", shades[i], 10))
        .child(mono(name, G.dim, 9.5))
        .child(mono(`${tokens(r[i])} ${Math.round((r[i] / sum) * 100)}%`, G.ink, 9.5))).filter(Boolean)));
  }

  models(list, color) {
    const max = Math.max(...list.map(m => total(m.r)), 1);
    return v_flex().gap(7)
      .child(mono(`BY MODEL · ${DAYS} DAYS`, G.dim, 9))
      .children(list.map(({ name, r }) => v_flex().gap(3)
        .child(h_flex().gap(8)
          .child(div().flex_1().min_w(0).truncate().font_family(MONO).text_size(11).text_color(G.ink).child(name.replace(/^claude-/, "")))
          .child(mono(tokens(total(r)), color, 10.5)))
        .child(meter(total(r) / max, color))
        .child(mono([`${tokens(r[1])} out`, `${tokens(r[4])} calls`, r[5] > 0 && usd(r[5])].filter(Boolean).join(" · "), G.dim, 9.5))));
  }

  stats(pairs) {
    return h_flex().flex_wrap().gap(6).children(pairs.map(([k, v]) => h_flex().gap(5).px(8).h(22).items_center().rounded_full().bg(G.track)
      .child(mono(k, G.dim, 10)).child(mono(String(v), G.ink, 10.5))));
  }

  // Plan limits: real meters when the CLI reports them, otherwise a plain note.
  limits(q) {
    const box = v_flex().gap(6).p(8).rounded(10).border_1().border_color(G.line).bg(G.track).child(mono("PLAN LIMITS", G.dim, 9));
    if (!q) return box.child(mono("asking…", G.dim, 10));
    if (q.note) return box.child(mono(q.note, G.muted, 10));
    if (q.text) return box.child(mono(q.text, G.ink, 10));
    return box.children(q.groups.map(g => v_flex().gap(4)
      .child(mono(g.name, G.muted, 10))
      .children(g.buckets.map(b => this.bucket(b)))));
  }

  // One limit window: how much is used, when it resets, and a meter.
  bucket(b) {
    const hot = b.used >= 0.85 ? G.red : b.used >= 0.6 ? G.amber : G.phosphor;
    return v_flex().gap(2)
      .child(h_flex().gap(8)
        .child(div().flex_1().child(mono(b.window === "5h" ? "5-hour" : b.window, G.dim, 9.5)))
        .child(mono(`${Math.round(b.used * 100)}% used`, hot, 10))
        .child(mono(b.reset ? `resets in ${until(b.reset)} · ${clock(b.reset)}` : "not started", G.dim, 9.5)))
      .child(meter(b.used, hot));
  }

  // One CLI of a teammate, from the summary they shared: totals, then its limits
  // under the same headings as here. A window whose reset has passed is empty again.
  shared(p) {
    const color = PROVIDERS.find(x => x.id === p.id)?.color ?? G.cyan;
    const groups = [];
    for (const l of Array.isArray(p.limits) ? p.limits : []) {
      const name = l.read_at ? `as of ${clock(l.read_at)}` : l.group ?? "";
      const over = Boolean(l.resets_at) && l.resets_at <= Date.now();
      const b = { window: String(l.window ?? ""), used: over ? 0 : (Number(l.used_percent) || 0) / 100, reset: l.resets_at && !over ? new Date(l.resets_at).toISOString() : null };
      if (groups.at(-1)?.name === name) groups.at(-1).buckets.push(b); else groups.push({ name, buckets: [b] });
    }
    return v_flex().gap(6).p(8).rounded(10).border_1().border_color(G.line).bg(G.track)
      .child(h_flex().gap(8)
        .child(div().flex_1().min_w(0).truncate().font_family(MONO).text_size(11).text_color(color).child(String(p.name ?? p.id ?? "?")))
        .when(Boolean(p.plan), el => el.child(mono(`${p.plan} plan`, G.muted, 10)))
        .child(mono(`${tokens(p.tokens_today)} today`, G.ink, 10)))
      .when(p.tokens_period != null, el => el.child(mono(`${tokens(p.tokens_period)} in ${DAYS}d`, G.dim, 9.5)))
      .children(groups.map(g => v_flex().gap(4)
        .when(Boolean(g.name), el => el.child(mono(g.name, G.muted, 10)))
        .children(g.buckets.map(b => this.bucket(b)))));
  }

  // Everyone else sharing on the hub. Nothing at all when the hub isn't set up,
  // is away, or is an older one that doesn't keep usage.
  teamSection() {
    if (!this.team || !this.linked()) return null;
    const others = this.team.list.filter(u => u?.owner && u.owner !== this.mesh.user);
    return section("usage-team", "Team", mono(`${others.length} sharing`, G.dim, 10), (c) => {
      if (!others.length) return c.child(empty("no one else is sharing their usage"));
      return c.children(others.map(u => v_flex().gap(6)
        .child(h_flex().gap(8)
          .child(div().flex_1().min_w(0).truncate().font_family(MONO).text_size(11).text_color(G.ink).child(`@${u.owner}`))
          .child(mono(`as of ${ago(this.team.now - u.updated_at + Date.now() - this.team.at)}`, G.dim, 9.5)))
        .when(!u.providers?.length, el => el.child(mono("no agent CLI there", G.dim, 10)))
        .children((u.providers ?? []).map(p => this.shared(p)))));
    });
  }

  provider(id, title, data, right, body) {
    return section(`usage-${id}`, title, data?.error ? mono("offline", G.red, 10) : right, (c) => {
      if (!data) return c.child(empty("reading…"));
      if (data.error) return c.child(empty(data.error));
      return body(c);
    });
  }

  // What differs between the cards: the pill, the limits and the stat chips.
  detail(id, s) {
    const sessions = (calls, what) => [[`${calls} today`, tokens(s.today[4])], [`${what} today`, s.active.today], [`${what} ${DAYS}d`, s.active.all]];
    return {
      claude: () => ({ right: this.plan ? pill("use-plan", `${this.plan} plan`, G.amber, true) : null, quota: this.claudeQuota, stats: sessions("calls", "sessions") }),
      agy: () => ({ quota: this.agyQuota, stats: sessions("steps", "conversations") }),
      codex: () => ({ quota: this.codexQuota, stats: sessions("calls", "sessions") }),
      grok: () => ({
        quota: this.grokPlan, extra: ` · ${usd(s.all[5])}`,
        stats: [["cost today", usd(s.today[5])], [`cost ${DAYS}d`, usd(s.all[5])], ["calls today", tokens(s.today[4])]],
      }),
    }[id]();
  }

  render() {
    const top = h_flex().items_center().gap(6)
      .child(div().flex_1().child(mono(this.at ? `read ${this.at.toTimeString().slice(0, 5)} · local logs + CLI quotas` : "local logs + CLI quotas", G.dim, 10)))
      .when(Boolean(this.mesh?.configured()), el => el.child(pill("use-share", "SHARE", G.phosphor, this.sharing)
        .tooltip(hint(this.sharing
          ? `Sharing with everyone on your Safa Mesh hub, about once a minute: ${SHARE_TIP} Click to stop and take it down.`
          : `Share this machine's usage with everyone on your Safa Mesh hub: ${SHARE_TIP}`))
        .on_click((_e, cx) => this.setSharing(!this.sharing, cx))))
      .child(pill("use-refresh", this.busy ? "…" : "↻", G.muted, false).on_click((_e, cx) => this.load(cx, true)));
    const team = this.teamSection();
    if (!this.found) return v_flex().gap(10).child(top).child(empty("looking for agent CLIs…")).when(Boolean(team), el => el.child(team));
    // Most used in the fortnight first; PROVIDERS' order settles a tie.
    const used = (p) => this[p.id]?.all ? total(this[p.id].all) : 0;
    const here = PROVIDERS.filter(p => this.found.includes(p.id)).sort((a, b) => used(b) - used(a) || PROVIDERS.indexOf(a) - PROVIDERS.indexOf(b));
    const missing = PROVIDERS.filter(p => !this.found.includes(p.id));
    return v_flex().gap(10)
      .child(top)
      .when(!here.length, el => el.child(empty("no agent CLI found on this machine")))
      .children(here.map(({ id, title, color }) => {
        const s = this[id], d = s && !s.error ? this.detail(id, s) : {};
        return this.provider(id, title, s, d.right, (c) => c
          .child(this.limits(d.quota))
          .child(this.readout(s, color, d.extra))
          .child(this.stats(d.stats))
          .child(this.mix(s.all, color))
          .child(this.models(s.models, color)));
      }))
      .when(Boolean(team), el => el.child(team))
      .when(missing.length > 0, el => el.child(mono(`not found here: ${missing.map(p => p.title).join(" · ")}`, G.dim, 10)));
  }
}
