// Stand-in for the "herdr" module. Tests set up and inspect it through `fake`.
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import fsp from "node:fs/promises";

export const fake = {
  home: fs.mkdtempSync(path.join(os.tmpdir(), "safa-panel-dev-")),
  terminals: [],   // { address, state, name, title, status, labels, program }
  panes: [],       // { terminal, branch }
  keychain: new Map(), // "account/service" → secret
  noKeychain: false,   // true: `security` can't be run, as on Windows and Linux
  hcCalls: [],     // argv of every hc() call
  hcResult: () => ({ code: 0, stdout: "", stderr: "" }),
  runs: [],        // [command, args]
  notifications: [],
  shared: new Map(),
  reset() {
    this.terminals = [];
    this.spaces = [];
    this.panes = [];
    this.keychain.clear();
    this.noKeychain = false;
    this.hcCalls = [];
    this.hcResult = () => ({ code: 0, stdout: "", stderr: "" });
    this.runs = [];
    this.notifications = [];
    this.shared.clear();
  },
};

const flag = (args, name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };

// Only `security` (the macOS Keychain CLI) is emulated; nothing is really executed.
export async function exec(cmd, args = []) {
  if (cmd === "security" && fake.noKeychain) throw new Error("`herdr.exec`: cannot run security: program not found");
  // host.mjs's mkdir is the one host command that is really carried out.
  if (cmd === "node" && args[1] === "mkdir") { fs.mkdirSync(args[2], { recursive: true }); return { code: 0, stdout: "{}", stderr: "" }; }
  if (cmd !== "security") return { code: 127, stdout: "", stderr: `dev stub: ${cmd} not emulated` };
  const key = `${flag(args, "-a")}/${flag(args, "-s")}`;
  switch (args[0]) {
    case "find-generic-password":
      return fake.keychain.has(key)
        ? { code: 0, stdout: `${fake.keychain.get(key)}\n`, stderr: "" }
        : { code: 44, stdout: "", stderr: "The specified item could not be found in the keychain." };
    case "add-generic-password":
      fake.keychain.set(key, flag(args, "-w"));
      return { code: 0, stdout: "", stderr: "" };
    case "delete-generic-password":
      return fake.keychain.delete(key) ? { code: 0, stdout: "", stderr: "" } : { code: 44, stdout: "", stderr: "" };
    default:
      return { code: 1, stdout: "", stderr: "dev stub: unknown security command" };
  }
}

export async function hc(argv) {
  fake.hcCalls.push(argv);
  return fake.hcResult(argv);
}

export const terminals = () => fake.terminals;
export const agents = () => fake.terminals.filter(t => t.program?.agent || t.status);
export const panes = () => fake.panes;
export const spaces = () => fake.spaces ?? [];
export const window = () => ({ visible: true });
export const run = (command, args) => { fake.runs.push([command, args]); };
export const home = () => fake.home;
export const appHome = () => path.join(fake.home, ".config", "herdr-app");
export const checking = () => false;
export const notify = (n) => { fake.notifications.push(n); };
export const readTextFile = (file) => fsp.readFile(file, "utf8");
export const writeTextFile = (file, text) => fsp.writeFile(file, text);
export const setShared = (k, v) => { fake.shared.set(k, v); };
export const shared = (k) => fake.shared.get(k);
export const nextCommand = () => new Promise(() => {});
