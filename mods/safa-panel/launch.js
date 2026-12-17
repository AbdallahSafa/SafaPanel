// Starting an agent CLI in a new tab, for LINEAR's START and PAIR's JOIN.
import { terminals, run } from "herdr";
import { hostJson } from "./host.js";

// The agent CLIs that can be started, when they are on this machine's PATH.
export const CLIS = [["claude", "Claude Code"], ["codex", "Codex"], ["agy", "Antigravity"], ["grok", "Grok"], ["gemini", "Gemini"], ["opencode", "opencode"], ["pi", "pi"]];
export const CLI_NAME = new Map(CLIS);

// Those found here. A logs folder that can't exist: only what is on PATH counts.
export const agentClis = () => hostJson("detect", CLIS.map(([id]) => `${id}=.safa-panel/none`)).catch(() => []);

// The CLI to start: the one saved as the default while it is still installed.
export const defaultCli = (clis) => {
  const saved = localStorage.getItem("linear.agent");
  return clis?.includes(saved) ? saved : clis?.[0] ?? null;
};

// A new tab running `cli` in `folder` with `task` as its first message. With a
// `channel`, its terminal is linked there (as `role`) once it shows up.
export async function launchAgent({ cli, name, folder, task, channel, role, pair }, cx) {
  const before = new Set(terminals().map(t => t.address));
  run("tab.new", { name, ...(folder ? { folder } : {}), argv: [cli], task });
  if (!channel) return;
  for (let n = 0; n < 40; n++) {
    await cx.sleep(250);
    const t = terminals().find(x => !before.has(x.address) && x.state === "live");
    if (!t) continue;
    await pair.linkTerminal(t.address, channel, role);
    return;
  }
  throw new Error(`The agent started, but its terminal didn't show up to be linked: use +PAIR in AGENTS to put it in #${channel}.`);
}
