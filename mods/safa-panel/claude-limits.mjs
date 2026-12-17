#!/usr/bin/env node
// A Claude Code status line. Claude Code reports the plan's 5-hour and weekly
// limits nowhere else, so this saves them for the USAGE tab and prints them.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

let input = "";
for await (const chunk of process.stdin) input += chunk;
let limits = null;
try { limits = JSON.parse(input).rate_limits ?? null; } catch { /* not JSON: print nothing */ }

// Sessions that have no limits yet (or an API key) print nothing and keep the last reading.
if (limits) {
  const dir = path.join(os.homedir(), ".cache", "safa-panel"), tmp = path.join(dir, `claude-limits.${process.pid}`);
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify({ at: Math.floor(Date.now() / 1000), rate_limits: limits }));
    fs.renameSync(tmp, path.join(dir, "claude-limits.json"));
  } catch {
    // The status line still prints; Windows refuses the rename while the file is open elsewhere.
    try { fs.rmSync(tmp, { force: true }); } catch { /* nothing to clean */ }
  }
  const part = (name, w) => (w ? [`${name} ${Math.floor(w.used_percentage)}%`] : []);
  process.stdout.write([...part("5h", limits.five_hour), ...part("wk", limits.seven_day)].join(" · "));
}
