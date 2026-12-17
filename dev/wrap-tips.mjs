// One-off/maintenance: wraps every `.tooltip(x)` in mods/safa-panel as
// `.tooltip(hint(x))` and adds the import. Safe to run again.
import { readFileSync, writeFileSync, readdirSync } from "node:fs";
const dir = new URL("../mods/safa-panel/", import.meta.url);
for (const name of readdirSync(dir).filter(n => n.endsWith(".js"))) {
  const file = new URL(name, dir);
  let src = readFileSync(file, "utf8"), out = "", at = 0, changed = 0;
  for (;;) {
    const i = src.indexOf(".tooltip(", at);
    if (i < 0) break;
    const open = i + ".tooltip(".length;
    let depth = 1, j = open, quote = null;
    const stack = [];   // template-literal nesting
    for (; depth > 0; j++) {
      const c = src[j];
      if (quote) {
        if (c === "\\") j++;
        else if (quote === "`" && c === "$" && src[j + 1] === "{") { stack.push(depth); quote = null; depth++; j++; }
        else if (c === quote) quote = null;
      } else if (c === '"' || c === "'" || c === "`") quote = c;
      else if (c === "(" || c === "{") depth++;
      else if (c === ")" || c === "}") { depth--; if (stack.length && stack.at(-1) === depth) { stack.pop(); quote = "`"; } }
    }
    const arg = src.slice(open, j - 1);
    const wrapped = arg.startsWith("hint(") ? arg : (changed++, `hint(${arg})`);
    out += src.slice(at, open) + wrapped + ")";
    at = j;
  }
  out += src.slice(at);
  if (!changed) continue;
  if (name !== "ui.js" && !/import \{[^}]*\bhint\b[^}]*\} from "\.\/ui\.js"/.test(out))
    out = out.replace(/import \{([^}]*)\} from "\.\/ui\.js";/, (_m, names) => `import {${names.replace(/\s*$/, "")}, hint } from "./ui.js";`);
  writeFileSync(file, out);
  console.log(name, changed);
}
