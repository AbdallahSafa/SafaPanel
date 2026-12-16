// Usage per agent CLI found on this machine, read from what each one keeps
// here, plus the plan limits a CLI reports. The most used CLI comes first.
import { div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { exec, checking, home, readTextFile } from "herdr";
import { G, MONO, card, heading, mono, pill, meter, spark, tokens, empty } from "./ui.js";

const DAYS = 14;
// Quotas cost agy a round trip to its server: ask at most this often unless asked.
const QUOTA_EVERY = 10 * 60e3;
// Where claude-limits.sh, a Claude Code status line, saves the limits it is told.
const CLAUDE_LIMITS = ".cache/safa-panel/claude-limits.json";

// Every CLI the tab knows, in the order they show when usage is level. One is
// here when its command is on PATH or it has left its logs in the home folder.
const PROVIDERS = [
  { id: "claude", title: "Claude Code", color: G.amber, logs: ".claude/projects" },
  { id: "agy", title: "Antigravity", color: G.violet, logs: ".gemini/antigravity-cli/brain" },
  { id: "codex", title: "Codex", color: G.pink, logs: ".codex/sessions" },
  { id: "grok", title: "Grok", color: G.cyan, logs: ".grok/sessions" },
];
const DETECT = PROVIDERS.map(p => `{ command -v ${p.id} >/dev/null 2>&1 || [ -d "$HOME/${p.logs}" ]; } && echo ${p.id}`).join("\n") + "\ntrue";

// Claude Code appends one line per content block to ~/.claude/projects/**/*.jsonl,
// each repeating its message's usage, so a message counts once however many
// lines it spans (the lines are consecutive). stats-cache.json counts every
// line and buckets by UTC day, so it isn't used. Hours are local.
const CLAUDE_JQ = `reduce (inputs | fromjson? | select(.type == "assistant" and .message.usage and .message.model != "<synthetic>")) as $r
  ({last: $last, h: {}};
    ($r.message.id + ":" + $r.requestId) as $k
    | if $k == .last then . else
        .last = $k
        | ($r.timestamp | sub("\\\\.[0-9]+"; "") | fromdate | strflocaltime("%Y-%m-%dT%H")) as $hr
        | $r.message.usage as $u
        | .h[$hr][$r.message.model] |= ((. // [0, 0, 0, 0, 0]) as $a
          | [$a[0] + $u.input_tokens, $a[1] + $u.output_tokens, $a[2] + ($u.cache_read_input_tokens // 0), $a[3] + ($u.cache_creation_input_tokens // 0), $a[4] + 1])
      end)
| {f: $f, size: $size, last, h}`;
const CLAUDE_LIST = `find "$HOME/.claude/projects" -name '*.jsonl' -mtime -${DAYS + 1} -exec wc -c {} +`;
// Transcripts only grow, so each refresh reads just the bytes added since the
// last one. Args: the jq program, then "offset size last-message path" per file.
// A file that doesn't end in a newline is mid-write and waits for the next refresh.
// The first read of a file goes through head alone: tail -c +1 is far slower.
const CLAUDE_READ = `prog=$1; shift
while [ $# -gt 0 ]; do
  off=$1 size=$2 last=$3 f=$4; shift 4
  tail -c +"$size" "$f" | head -c 1 | grep -q '^$' || continue
  if [ "$off" -eq 0 ]; then head -c "$size" "$f"; else tail -c +$((off + 1)) "$f" | head -c $((size - off)); fi |
    LC_ALL=C grep -F '"usage"' |
    jq -n -R -c --arg f "$f" --arg last "$last" --argjson size "$size" "$prog"
done`;

// Grok keeps per-turn totals in usage.json. A resumed or forked session repeats
// the turns it inherited, so a turn is keyed by when it ended and its size.
// costUsdTicks is 1e10 to the dollar (Grok's docs, "The grok usage Subcommand").
const GROK = `find "$HOME/.grok/sessions" -name usage.json -mtime -${DAYS + 1} -exec jq -c '.turns[]? | {
  k: (.endedAt + (.totalTokens | tostring)),
  h: (.endedAt[0:19] + "Z" | fromdate | strflocaltime("%Y-%m-%dT%H")),
  m: (.modelUsage | map_values([.inputTokens - .cachedReadTokens, .outputTokens, .cachedReadTokens, .cacheCreationTokens, .modelCalls, .costUsdTicks / 1e10]))}' {} +`;
// Antigravity logs every model step with its tokens in each conversation's transcript.
const AGY = `find "$HOME/.gemini/antigravity-cli/brain" -path '*/.system_generated/logs/transcript.jsonl' -mtime -${DAYS + 1} -exec jq -n -R -c '
  reduce (inputs | fromjson? | select(.input_tokens != null)) as $r ({h: {}, c: {}};
    ($r.created_at | sub("\\\\.[0-9]+"; "") | fromdate | strflocaltime("%Y-%m-%dT%H")) as $hr
    | .c[$hr[0:10]][input_filename] = 1
    | .h[$hr][$r.model // "unknown"] |= ((. // [0, 0, 0, 0]) as $a
      | [$a[0] + $r.input_tokens, $a[1] + $r.output_tokens, $a[2] + ($r.cache_read_tokens // 0), $a[3] + 1]))
  | .c |= map_values(keys)' {} +`;
// Codex logs a token_count after each model call: that call's tokens, the
// session's running total (a repeat of the last total is the same call again)
// and the plan's limits. The model is in the turn_context before it.
const CODEX_JQ = `reduce (inputs | fromjson? | select(.type == "turn_context" or (.type == "event_msg" and .payload.type == "token_count"))) as $r
  ({m: "unknown", t: -1, h: {}, q: null};
    if $r.type == "turn_context" then .m = ($r.payload.model // .m) else
      (if $r.payload.rate_limits.primary then .q = {at: $r.timestamp, limits: $r.payload.rate_limits} else . end)
      | $r.payload.info as $i
      | if $i == null or $i.total_token_usage.total_tokens == .t then . else
          .t = $i.total_token_usage.total_tokens
          | ($r.timestamp | sub("\\\\.[0-9]+"; "") | fromdate | strflocaltime("%Y-%m-%dT%H")) as $hr
          | $i.last_token_usage as $u | .m as $m
          | .h[$hr][$m] |= ((. // [0, 0, 0, 0, 0]) as $a
            | [$a[0] + $u.input_tokens - ($u.cached_input_tokens // 0), $a[1] + $u.output_tokens, $a[2] + ($u.cached_input_tokens // 0), $a[3] + ($u.cache_write_input_tokens // 0), $a[4] + 1])
        end
    end)
| {f: $f, h, q}`;
const CODEX_READ = `find "$HOME/.codex/sessions" -name '*.jsonl' -mtime -${DAYS + 1} -exec sh -c 'prog=$1; shift
for f; do LC_ALL=C grep -e token_count -e turn_context "$f" | jq -n -R -c --arg f "$f" "$prog"; done' sh "$1" {} +`;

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
function summarize(hours, active = {}) {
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
function reading(at, windows, plan) {
  const buckets = windows.map(([window, percent, resets]) => {
    const over = !resets || resets * 1000 <= Date.now();
    return { window, used: over ? 0 : percent / 100, reset: over ? null : new Date(resets * 1000).toISOString() };
  });
  return { groups: [{ name: `as of ${clock(at)}${plan ? ` · ${plan} plan` : ""}`, buckets }] };
}

function until(iso) {
  const m = Math.max(0, Math.round((Date.parse(iso) - Date.now()) / 60e3));
  if (m >= 1440) return `${Math.floor(m / 1440)}d ${Math.floor((m % 1440) / 60)}h`;
  return m >= 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${m}m`;
}

export class UsageTab {
  constructor() {
    // Claude transcripts read so far: path -> {size, last}, plus what they added up to.
    this.files = {};
    this.hours = {};
    this.sessions = {};
  }

  load(cx, force) {
    if (checking() || this.busy) return;
    cx.spawn(async (cx) => {
      this.busy = true;
      cx.notify();
      // If the look itself fails, read them all: each says what it couldn't find.
      const found = await exec("sh", ["-c", DETECT]).then(r => r.stdout.split("\n").filter(Boolean), () => PROVIDERS.map(p => p.id));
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
    });
  }

  async readClaude() {
    try {
      // `claude auth status` is local; keep only the plan name, never the account.
      this.plan ??= JSON.parse((await exec("claude", ["auth", "status", "--json"])).stdout).subscriptionType ?? "";
    } catch (e) {
      this.plan = "";
    }
    try {
      const listed = (await exec("sh", ["-c", CLAUDE_LIST])).stdout.split("\n")
        .map(l => l.match(/^\s*(\d+) (\/.*)$/)).filter(Boolean).map(m => ({ size: Number(m[1]), path: m[2] }));
      // A transcript that shrank was rewritten: count everything again.
      if (listed.some(f => f.size < (this.files[f.path]?.size ?? 0))) [this.files, this.hours, this.sessions] = [{}, {}, {}];
      const args = listed.filter(f => f.size > (this.files[f.path]?.size ?? 0))
        .flatMap(f => [String(this.files[f.path]?.size ?? 0), String(f.size), this.files[f.path]?.last ?? "", f.path]);
      if (args.length) {
        const r = await exec("sh", ["-c", CLAUDE_READ, "sh", CLAUDE_JQ, ...args], { timeout: 120000 });
        if (!r.stdout && r.stderr) throw new Error(r.stderr);
        for (const line of r.stdout.split("\n").filter(Boolean)) {
          const { f, size, last, h } = JSON.parse(line);
          this.files[f] = { size, last };
          for (const [hour, byModel] of Object.entries(h)) {
            for (const [model, [i, o, cr, cw, n]] of Object.entries(byModel)) put(this.hours, hour, model, [i, o, cr, cw, n, 0]);
            if (!f.includes("/subagents/")) (this.sessions[hour.slice(0, 10)] ??= new Set()).add(f);
          }
        }
      }
      return summarize(this.hours, this.sessions);
    } catch (e) {
      return { error: "couldn't read ~/.claude/projects (needs jq)" };
    }
  }

  async readGrok() {
    try {
      const r = await exec("sh", ["-c", GROK]);
      const hours = {}, seen = new Set();
      for (const line of r.stdout.split("\n").filter(Boolean)) {
        const { k, h, m } = JSON.parse(line);
        if (seen.has(k)) continue;
        seen.add(k);
        for (const [model, row] of Object.entries(m)) put(hours, h, model, row);
      }
      return summarize(hours);
    } catch (e) {
      return { error: "couldn't read ~/.grok/sessions (needs jq)" };
    }
  }

  async readAgy() {
    try {
      const r = await exec("sh", ["-c", AGY]);
      const hours = {}, active = {};
      for (const line of r.stdout.split("\n").filter(Boolean)) {
        const { h, c } = JSON.parse(line);
        for (const [hour, byModel] of Object.entries(h))
          for (const [model, [i, o, cr, n]] of Object.entries(byModel)) put(hours, hour, model, [i, o, cr, 0, n, 0]);
        for (const [day, files] of Object.entries(c)) for (const f of files) (active[day] ??= new Set()).add(f);
      }
      return summarize(hours, active);
    } catch (e) {
      return { error: "couldn't read Antigravity's transcripts (needs jq)" };
    }
  }

  // Usage, and with it the limits of the newest reply that carried them.
  async readCodex() {
    try {
      const r = await exec("sh", ["-c", CODEX_READ, "sh", CODEX_JQ], { timeout: 120000 });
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
      return { error: "couldn't read ~/.codex/sessions (needs jq)" };
    }
  }

  // The last limits a Claude Code session reported.
  async readClaudeQuota() {
    const text = await readTextFile(`${home()}/${CLAUDE_LIMITS}`).catch(() => null);
    if (!text) return { note: "No reading yet. Run ./install.sh --claude-limits once, then send a message in any Claude Code session." };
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
      const r = await exec("grok", ["usage"]);
      return r.code === 0 ? { text: r.stdout.trim() } : { note: r.stderr.replace(/^Error:\s*/, "").replaceAll("`", "").trim() };
    } catch (e) {
      return { note: "grok isn't installed here" };
    }
  }

  async readAgyQuota() {
    try {
      const r = await exec("agy", ["usage", "--json"], { timeout: 20000 });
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
      .children(g.buckets.map(b => {
        const hot = b.used >= 0.85 ? G.red : b.used >= 0.6 ? G.amber : G.phosphor;
        return v_flex().gap(2)
          .child(h_flex().gap(8)
            .child(div().flex_1().child(mono(b.window === "5h" ? "5-hour" : b.window, G.dim, 9.5)))
            .child(mono(`${Math.round(b.used * 100)}% used`, hot, 10))
            .child(mono(b.reset ? `resets in ${until(b.reset)} · ${clock(b.reset)}` : "not started", G.dim, 9.5)))
          .child(meter(b.used, hot));
      }))));
  }

  provider(title, data, color, right, body) {
    const c = card().child(heading(title, data?.error ? mono("offline", G.red, 10) : right));
    if (!data) return c.child(empty("reading…"));
    if (data.error) return c.child(empty(data.error));
    return body(c);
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
      .child(pill("use-refresh", this.busy ? "…" : "↻", G.muted, false).on_click((_e, cx) => this.load(cx, true)));
    if (!this.found) return v_flex().gap(10).child(top).child(empty("looking for agent CLIs…"));
    // Most used in the fortnight first; PROVIDERS' order settles a tie.
    const used = (p) => this[p.id]?.all ? total(this[p.id].all) : 0;
    const here = PROVIDERS.filter(p => this.found.includes(p.id)).sort((a, b) => used(b) - used(a) || PROVIDERS.indexOf(a) - PROVIDERS.indexOf(b));
    const missing = PROVIDERS.filter(p => !this.found.includes(p.id));
    return v_flex().gap(10)
      .child(top)
      .when(!here.length, el => el.child(empty("no agent CLI found on this machine")))
      .children(here.map(({ id, title, color }) => {
        const s = this[id], d = s && !s.error ? this.detail(id, s) : {};
        return this.provider(title, s, color, d.right, (c) => c
          .child(this.limits(d.quota))
          .child(this.readout(s, color, d.extra))
          .child(this.stats(d.stats))
          .child(this.mix(s.all, color))
          .child(this.models(s.models, color)));
      }))
      .when(missing.length > 0, el => el.child(mono(`not found here: ${missing.map(p => p.title).join(" · ")}`, G.dim, 10)));
  }
}
