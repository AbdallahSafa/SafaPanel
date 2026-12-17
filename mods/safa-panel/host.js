// The machine side of the panel: host.mjs, a Node program beside this file, does
// what needs files, processes or other programs, the same way on every system.
import { exec, appHome, writeTextFile } from "herdr";

const HOST = () => `${appHome()}/mods/safa-panel/host.mjs`;

// Runs one host.mjs command (see its COMMANDS).
export const host = (command, args = [], options) => exec("node", [HOST(), command, ...args], options);

// The JSON a host.mjs command printed; throws what it said when it failed.
export async function hostJson(command, args, options) {
  const r = await host(command, args, options);
  if (r.code !== 0) throw new Error(r.stderr?.trim() || `host.mjs ${command} exited ${r.code}`);
  return JSON.parse(r.stdout);
}

// Makes a folder and its parents. Through host.mjs, not fs/promises: Herdr only
// lets a mod's own mkdir write inside the folders its manifest grants, which
// on Windows left out the home folder's .config.
export async function makeDir(dir) { await hostJson("mkdir", [dir]); }

// writeTextFile, for the panel's own files under the home folder. Where Herdr
// refuses the folder (the same manifest rule, seen on Windows) host.mjs writes
// it instead; any other failure, a stale snapshot included, is the caller's.
export async function saveText(path, text, expected) {
  try { await writeTextFile(path, text, expected); }
  catch (e) {
    if (!/write root|capabilities/i.test(String(e?.message ?? e))) throw e;
    await hostJson("write", [path, text]);
  }
}

// A path under the home folder, with the slashes this system's home() uses.
export const inHome = (home, ...parts) => [home.replace(/[\\/]+$/, ""), ...parts].join(home.includes("\\") ? "\\" : "/");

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
