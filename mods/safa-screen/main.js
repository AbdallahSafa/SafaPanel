// A partner agent's whole shared screen, large: the PAIR tab's EXPAND opens
// this as an overlay and keeps shared "mesh.screen" ({id, name, where, text, at})
// current while it is open. Esc or CLOSE shuts it.
import { View, div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { shared, setShared, props, closeOverlay } from "herdr";

const MONO = "JetBrains Mono";
const INK = "#eaf2ff", MUTED = "#a3b2c9", DIM = "#7f8ba1", VIOLET = "#b79bff", LINE = "#ffffff26";

function ago(at) {
  const s = Math.max(0, Math.round((Date.now() - at) / 1000));
  return s < 5 ? "now" : s < 90 ? `${s}s ago` : `${Math.round(s / 60)}m ago`;
}

export default class SafaScreen extends View {
  init(_props, cx) {
    // The "as of" age moves on while the screen itself stands still.
    cx.timer.every(5000, (cx) => cx.notify());
  }

  // PAIR reads this to know the overlay is gone.
  close() { setShared("mesh.screen", null); }

  render() {
    const s = shared("mesh.screen");
    const lines = (s?.text ?? "its screen is no longer shared").split("\n");
    return v_flex().size_full().overflow_hidden().gap(8).p(14).bg("#0b111d").text_color(INK)
      .child(h_flex().flex_none().items_center().gap(10)
        .child(div().flex_none().text_size(13).child(s?.name ?? "Agent screen"))
        .child(div().flex_1().min_w_0().truncate().font_family(MONO).text_size(10).text_color(MUTED)
          .child([s?.id, s?.where].filter(Boolean).join(" · ")))
        .child(div().flex_none().font_family(MONO).text_size(9.5).text_color(DIM).child(s?.at ? `as of ${ago(s.at)}` : ""))
        .child(h_flex().id("screen-close").flex_none().h(22).px(9).items_center().rounded_full()
          .border_1().border_color(LINE).font_family(MONO).text_size(10).text_color(MUTED)
          .cursor_pointer().hover(st => st.text_color(INK)).child("✕ CLOSE")
          .on_click(() => { closeOverlay(props().overlay); })))
      .child(v_flex().id("screen-body").flex_1().min_h(0).min_w_0().w_full().p(10).rounded(8).bg("#05080f")
        .border_1().border_color(`${VIOLET}55`).overflow_scrollbar()
        .children(lines.map(line => div().flex_none().whitespace_nowrap()
          .font_family(MONO).text_size(11.5).text_color(INK).child(line || " "))));
  }
}
