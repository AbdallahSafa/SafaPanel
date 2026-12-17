// The machine side of the panel: host.mjs, a Node program beside this file, does
// what needs files, processes or other programs, the same way on every system.
import { exec, appHome } from "herdr";

const HOST = () => `${appHome()}/mods/safa-panel/host.mjs`;

// Runs one host.mjs command (see its COMMANDS).
export const host = (command, args = [], options) => exec("node", [HOST(), command, ...args], options);

// The JSON a host.mjs command printed; throws what it said when it failed.
export async function hostJson(command, args, options) {
  const r = await host(command, args, options);
  if (r.code !== 0) throw new Error(r.stderr?.trim() || `host.mjs ${command} exited ${r.code}`);
  return JSON.parse(r.stdout);
}

// A CLI by name. Windows installs many as .cmd shims that only a shell can
// start, so when it can't be run directly host.mjs tries. Rejects when it
// isn't installed, as exec does.
export const cli = (command, args = [], options) => exec(command, args, options).catch(async () => {
  const r = await host("run", [command, ...args], options);
  if (r.code === 127) throw new Error(`${command} isn't installed`);
  return r;
});

// Opens a web address in the browser.
export const openUrl = (url) => host("open", [url]).catch(() => {});
