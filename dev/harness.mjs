// Helpers for driving a panel tab headlessly: a `cx`, and ways to read and click a render.
import { setTimeout as delay } from "node:timers/promises";

export function makeCx() {
  const cx = {
    notifies: 0,
    clipboard: null,
    notify() { cx.notifies++; },
    spawn(fn) { Promise.resolve().then(() => fn(cx)).catch((e) => { cx.lastError = e; }); },
    sleep: (ms) => delay(ms, undefined, { ref: false }),
    write_to_clipboard(text) { cx.clipboard = text; },
  };
  return cx;
}

// Waits until `fn()` is truthy; fails with `what` after `ms`.
export async function until(fn, what = "condition", ms = 3000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await delay(10);
  }
}

function walk(el, visit) {
  if (el == null || typeof el !== "object") return;
  const node = el.node ?? el;
  visit(node);
  for (const kid of node.kids ?? []) walk(kid, visit);
}

// Every string drawn under `el`, in order.
export function texts(el) {
  const out = [];
  const collect = (e) => {
    if (typeof e === "string" || typeof e === "number") { out.push(String(e)); return; }
    const node = e?.node ?? e;
    for (const kid of node?.kids ?? []) collect(kid);
  };
  collect(el);
  return out;
}

export function find(el, id) {
  let hit = null;
  walk(el, (node) => { if (!hit && node.id === id) hit = node; });
  return hit;
}

export function ids(el) {
  const out = [];
  walk(el, (node) => { if (node.id) out.push(node.id); });
  return out;
}

// Clicks the element with this id in a fresh render of `tab`.
export function click(tab, id, cx) {
  const node = find(tab.render(), id);
  if (!node?.click) throw new Error(`nothing clickable with id "${id}"; have: ${ids(tab.render()).join(", ")}`);
  return node.click({}, cx);
}
