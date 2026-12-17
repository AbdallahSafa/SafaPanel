// Where the panel keeps an API key: the macOS Keychain, or, on systems without
// one (Windows, Linux), ~/.config/safa-panel/secrets.json.
import { exec, home, readTextFile } from "herdr";
import { makeDir, inHome, saveText } from "./host.js";

const dir = () => inHome(home(), ".config", "safa-panel");
const file = () => inHome(home(), ".config", "safa-panel", "secrets.json");
const slot = (service, account) => `${service}/${account}`;

// `missing`: the `security` program can't be run here.
const keychain = (args) => exec("security", args).catch(e => ({ code: -1, stdout: "", stderr: String(e), missing: true }));

async function readFile() {
  const raw = await readTextFile(file()).catch(() => null);
  let all = {};
  if (raw) { try { all = JSON.parse(raw.replace(/^\uFEFF/, "")) ?? {}; } catch { all = {}; } }
  return { raw, all };
}

async function editFile(change) {
  const { raw, all } = await readFile();
  change(all);
  await makeDir(dir());
  await saveText(file(), `${JSON.stringify(all, null, 2)}\n`, raw);
}

// {value, inFile}: value is null when nothing is saved. Throws when the Keychain refuses.
export async function readSecret(service, account) {
  const r = await keychain(["find-generic-password", "-a", account, "-s", service, "-w"]);
  if (r.missing) return { value: (await readFile()).all[slot(service, account)] ?? null, inFile: true };
  // Exit 44: no such item. Anything else is the keychain refusing.
  if (r.code !== 0 && r.code !== 44) throw new Error(`Keychain: ${r.stderr?.trim() || `exit ${r.code}`}`);
  return { value: r.code === 0 && r.stdout.trim() ? r.stdout.trim() : null, inFile: false };
}

export async function writeSecret(service, account, value) {
  const r = await keychain(["add-generic-password", "-U", "-a", account, "-s", service, "-w", value]);
  if (r.missing) { await editFile(all => { all[slot(service, account)] = value; }); return { inFile: true }; }
  if (r.code !== 0) throw new Error(`Keychain: ${r.stderr?.trim() || `exit ${r.code}`}`);
  return { inFile: false };
}

export async function deleteSecret(service, account) {
  const r = await keychain(["delete-generic-password", "-a", account, "-s", service]);
  if (r.missing) await editFile(all => { delete all[slot(service, account)]; }).catch(() => {});
}
