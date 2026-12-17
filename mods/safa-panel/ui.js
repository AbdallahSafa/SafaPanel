// Shared look: dark glass cards with retro-terminal type.
import { div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";

export const MONO = "JetBrains Mono";

// The panel brings its own palette: the glass look is the point, so it
// doesn't follow the theme.
export const G = {
  ink: "#eaf2ff",
  muted: "#a3b2c9",
  dim: "#7f8ba1",
  base: "#0c122047",
  rim: "#ffffff30",
  glass: "#ffffff0f",
  glassHi: "#ffffff1f",
  line: "#ffffff26",
  lineHi: "#ffffff4d",
  track: "#ffffff14",
  phosphor: "#7dffb0",
  amber: "#ffc46b",
  cyan: "#7ad7ff",
  red: "#ff7a8a",
  violet: "#b79bff",
  pink: "#ff9ed8",
};

export const card = () => v_flex().p(12).gap(8).rounded(16).border_1().border_color(G.line).bg(G.glass);

// Hover labels are drawn by the window on one line each, as wide as the text:
// a sentence would run out of the panel and across the terminals. hint() breaks
// it into lines that fit the panel's width (main.js keeps that current).
let tipChars = 40;
export const setTipWidth = (width) => { tipChars = Math.max(22, Math.min(56, Math.floor((width - 90) / 8.6))); };
export const hint = (text) => String(text ?? "").split("\n").flatMap(line => {
  const out = [];
  let row = "";
  for (let word of line.split(" ")) {
    // A path or command longer than a row is cut where the row ends.
    while (word.length > tipChars) {
      if (row) { out.push(row); row = ""; }
      out.push(word.slice(0, tipChars));
      word = word.slice(tipChars);
    }
    if (row && row.length + 1 + word.length > tipChars) { out.push(row); row = word; }
    else row = row ? `${row} ${word}` : word;
  }
  out.push(row);
  return out;
}).join("\n");

// Which sections are folded away, by id: kept across restarts.
let folds = {};
try { folds = JSON.parse(localStorage.getItem("folds")) ?? {}; } catch { folds = {}; }
export const folded = (id) => Boolean(folds[id]);
export function setFolded(id, shut) {
  folds = { ...folds, [id]: shut };
  if (!shut) delete folds[id];
  try { localStorage.setItem("folds", JSON.stringify(folds)); } catch { /* still folds until a restart */ }
}

// "▾ SECTION" in phosphor mono, with an optional element on the right. With a
// `fold` id the arrow and title are a button that folds the section ("▸" when
// shut); what is on the right keeps its own clicks.
export const heading = (text, right, fold) => {
  const shut = fold ? folded(fold) : false;
  return h_flex().items_center().gap(6)
    .font_family(MONO).text_size(10.5).text_color(G.phosphor)
    .child(h_flex().id(`fold-${fold ?? text}`).flex_1().min_w_0().items_center().gap(6)
      .when(Boolean(fold), el => el.cursor_pointer().hover(s => s.text_color(G.ink))
        .tooltip(hint(shut ? "Show this section" : "Hide this section"))
        .on_click((_e, cx) => { setFolded(fold, !shut); cx.notify(); }))
      .child(div().child(fold && !shut ? "▾" : "▸"))
      .child(div().flex_1().truncate().child(text.toUpperCase())))
    .when(Boolean(right), el => el.child(right));
};

// A card under a heading that folds: `body(card)` adds what is under the
// heading and returns the card, and is only called while the section is open.
export const section = (fold, text, right, body) => {
  const c = card().child(heading(text, right, fold));
  return folded(fold) ? c : body(c) ?? c;
};

export const mono = (text, color = G.muted, size = 11) =>
  div().font_family(MONO).text_size(size).text_color(color).child(text);

export const pill = (id, text, color, on) => h_flex().id(id).h(22).px(9).items_center().rounded_full()
  .border_1().border_color(on ? color : G.line).bg(on ? `${color}26` : G.glass)
  .font_family(MONO).text_size(10.5).text_color(on ? color : G.muted)
  .cursor_pointer().hover(s => s.bg(G.glassHi)).child(text);

// A glass track with a glowing fill, `frac` in 0..1.
export const meter = (frac, color) => {
  const f = Math.max(0.005, Math.min(1, frac || 0));
  return h_flex().h(6).w_full().rounded_full().bg(G.track).overflow_hidden()
    .child(div().h(6).flex_grow(f * 1000).rounded_full().bg(color))
    .child(div().h(6).flex_grow((1 - f) * 1000));
};

const BLOCKS = "▁▂▃▄▅▆▇█";
export const spark = (values) => {
  const max = Math.max(...values, 1);
  return values.map(v => BLOCKS[Math.min(7, Math.floor((v / max) * 7.999))]).join("");
};

export const tokens = (n) => {
  if (!n) return "0";
  for (const [unit, size] of [["B", 1e9], ["M", 1e6], ["K", 1e3]])
    if (n >= size) return `${(n / size).toFixed(n >= size * 100 ? 0 : 1)}${unit}`;
  return String(n);
};

export const empty = (text) => div().py(18).text_center().font_family(MONO).text_size(11).text_color(G.dim).child(text);

// Windows paths come with either slash.
export const basename = (path) => (path ?? "").replace(/[\\/]+$/, "").split(/[\\/]/).pop() || "~";
