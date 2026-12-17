// Safa Panel: agents by role, multiplayer PAIR mesh, Linear issues, model usage, skills and MCP servers.
import { View, div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { window, spaces, nextCommand } from "herdr";
import { G, MONO, setTipWidth } from "./ui.js";
import { AgentsTab } from "./agents.js";
import { PairTab } from "./pair.js";
import { LinearTab } from "./linear.js";
import { UsageTab } from "./usage.js";
import { SkillsTab } from "./skills.js";
import { McpTab } from "./mcp.js";

const TABS = [
  ["agents", "AGENTS"],
  ["pair", "PAIR"],
  ["linear", "LINEAR"],
  ["usage", "USAGE"],
  ["skills", "SKILLS"],
  ["mcp", "MCP"],
];
const REFRESH = 120000;
// For what changes by the second and is cheap to read (a tab's `tick`).
const TICK = 5000;

export default class SafaPanel extends View {
  init(_props, cx) {
    const pair = new PairTab();
    this.tabs = {
      agents: new AgentsTab((cx) => pair.syncPresence(cx, true)),
      pair,
      linear: new LinearTab(pair),
      usage: new UsageTab(pair),
      skills: new SkillsTab(),
      mcp: new McpTab(),
    };
    this.tab = TABS.some(([id]) => id === localStorage.getItem("tab")) ? localStorage.getItem("tab") : "agents";
    pair.start(cx);
    this.load(cx);
    cx.timer.every(REFRESH, (cx) => { if (window()?.visible) this.load(cx); });
    cx.timer.every(TICK, (cx) => {
      const visible = Boolean(window()?.visible);
      if (visible) this.tabs[this.tab].tick?.(cx);
      // PAIR keeps presence and message polling going whenever its own tick didn't run,
      // including while the window is hidden on the PAIR tab.
      if (this.tab !== "pair" || !visible) this.tabs.pair.backgroundTick(cx, false);
      // USAGE shares this machine's summary (when switched on) whatever tab is up.
      this.tabs.usage.meshTick(cx, visible && this.tab === "usage");
    });
    // "safa-panel:usage" in keys.json (or `herdr-app do safa-panel.usage`) shows that tab.
    cx.spawn(async (cx) => {
      for (;;) {
        const tab = await nextCommand();
        if (this.tabs[tab]) this.show(tab, cx);
      }
    });
  }

  close() { this.tabs?.pair?.close?.(); }

  load(cx) { this.tabs[this.tab].load?.(cx); }

  show(tab, cx) {
    this.tab = tab;
    localStorage.setItem("tab", tab);
    this.load(cx);
    cx.notify();
  }

  render(cx) {
    // Linear follows the shown space: fetch its team's issues when it changes.
    const space = spaces().find(s => s.active)?.id;
    if (space !== this.space) {
      this.space = space;
      if (this.tab === "linear") this.load(cx);
    }
    const unread = this.tabs.pair.unreadCount();
    const pairLive = this.tabs.pair.conn === "live";
    const tab = ([id, name]) => h_flex().id(`tab-${id}`).flex_1().min_w_0().h(26).px(3).gap(3).items_center().justify_center().rounded_full()
      .font_family(MONO).text_size(9.5).cursor_pointer()
      .text_color(this.tab === id ? G.ink : G.muted)
      .when(this.tab === id, el => el.bg(G.glassHi).border_1().border_color(G.lineHi))
      .hover(s => s.text_color(G.ink))
      .on_click((_e, cx) => this.show(id, cx))
      .child(name)
      .when(id === "pair" && unread > 0, el => el
        .child(div().w(5).h(5).flex_none().rounded_full().bg(G.amber))
        .child(div().flex_none().text_size(8.5).text_color(G.amber).child(unread > 99 ? "99+" : String(unread))))
      .when(id === "pair" && unread === 0 && pairLive, el => el
        .child(div().w(4).h(4).flex_none().rounded_full().bg(G.phosphor)));
    return v_flex().size_full().rounded(18).border_1().border_color(G.rim).bg(G.base).text_color(G.ink)
      .child(h_flex().px(14).pt(12).pb(8).items_center().gap(6).font_family(MONO).text_size(11)
        .child(div().text_color(G.phosphor).child("safa@panel"))
        .child(div().text_color(G.dim).child(":~$"))
        .child(div().text_color(G.phosphor).frames(["█", " "], 600)))
      .child(h_flex().mx(12).p(3).gap(2).rounded_full().border_1().border_color(G.line).bg(G.glass).children(TABS.map(tab)))
      .child(div().id("body").flex_1().min_h(0).p(12).overflow_y_scrollbar().child(this.tabs[this.tab].render(this.width)))
      .on_size_change((size, cx) => { if (size.width !== this.width) { this.width = size.width; setTipWidth(size.width); cx.notify(); } });
  }
}
