// Stand-ins for gpui-kit / gpui-base: elements record their id, children and click
// handler so a test can read what a render produced and click it (see ../harness.mjs).
function el(tag) {
  const node = { tag, id: null, kids: [], click: null, tooltip: null, state: null };
  const proxy = new Proxy(node, {
    get(target, key) {
      if (key === "node") return target;
      if (typeof key === "symbol" || key === "then") return undefined;
      switch (key) {
        case "id": return (v) => { target.id = v; return proxy; };
        case "child": return (c) => { if (c != null) target.kids.push(c); return proxy; };
        case "children": return (list) => { for (const c of list ?? []) if (c != null) target.kids.push(c); return proxy; };
        case "when": return (cond, fn) => (cond ? fn(proxy) ?? proxy : proxy);
        case "on_click": return (fn) => { target.click = fn; return proxy; };
        case "tooltip": return (t) => { target.tooltip = t; return proxy; };
        default: return () => proxy;
      }
    },
  });
  return proxy;
}

export const div = () => el("div");
export const h_flex = () => el("h_flex");
export const v_flex = () => el("v_flex");

class State {
  constructor(opts = {}) {
    this.text = opts.value ?? "";
    this.placeholder = opts.placeholder ?? "";
    this.handlers = {};
  }
  static new(opts) { return new this(opts); }
  value() { return this.text; }
  set_value(v) { this.text = String(v ?? ""); }
  on(name, fn) { this.handlers[name] = fn; }
  // Test helper: press Enter in the field.
  submit(cx) { return this.handlers.submit?.({}, cx); }
  set_masked() {}
  set_auto_grow() {}
  set_soft_wrap() {}
  focus() {}
  blur() {}
  release() {}
}

export class InputState extends State {}
export class TextareaState extends State {}
export class EditorState extends State {}

const widget = (tag) => ({ new: (state) => { const e = el(tag); e.node.state = state; return e; } });
export const Input = widget("input");
export const Textarea = widget("textarea");

export class View {}
