// What the MCP tab does with a desktop app beyond listing it: a thumbnail of
// its window, and one-click actions sent through the app's own MCP server.
import { appHome } from "herdr";
import { host } from "./host.js";
import { basename } from "./ui.js";

// Beside the mod, not in it: Herdr redraws an image saved under mods/, and
// install.sh's sync leaves this folder alone.
export const SHOTS = "mods/safa-panel-shots";

// A fresh picture of each app's main window: key -> {state, w, h, title},
// state "ok" (saved as <key>.jpg), "denied" (no picture came out) or "none" (no
// window). See shots.sh, and host.mjs's SHOTS_CS for Windows; Linux has none.
export async function shots(apps) {
  if (!apps.length) return new Map();
  // Windows compiles its side on each run, which can take a few seconds.
  const r = await host("shots", [`${appHome()}/${SHOTS}`, ...apps.map(a => `${a.key}=${a.pids.join(",")}`)], { timeout: 30000 });
  return new Map(r.stdout.split(/\r?\n/).filter(Boolean).map(l => {
    const [key, state, w, h, title] = l.split("\t");
    return [key, { state, w: Number(w), h: Number(h), title: title ?? "" }];
  }));
}

// Calls tools on a server's own copy, started for this and stopped after: the
// text each one answered. Throws what the server said when a call fails.
async function call(server, calls, wait = 30) {
  const reqs = calls.map(([name, args], i) => JSON.stringify({ jsonrpc: "2.0", id: i + 1, method: "tools/call", params: { name, arguments: args } }));
  const r = await host("mcp-call", [String(wait), String(reqs.length), ...reqs, server.command, ...server.args], { timeout: (wait + 30) * 1000 });
  const replies = r.stdout.split("\n").filter(Boolean).flatMap(l => { try { return [JSON.parse(l)]; } catch { return []; } });
  return calls.map((_c, i) => {
    const reply = replies.find(x => x.id === i + 1);
    if (!reply) throw new Error(r.stderr?.trim() || "The server didn't answer in time.");
    const text = (reply.result?.content ?? []).filter(c => c.type === "text").map(c => c.text).join("\n");
    if (reply.error || reply.result?.isError) throw new Error(reply.error?.message ?? text);
    return text;
  });
}

const studios = async (s) => {
  const open = JSON.parse((await call(s, [["list_roblox_studios", {}]]))[0]).studios ?? [];
  if (!open.length) throw new Error("No place is open in Studio.");
  return open;
};

// Saves the open file; a file that was never saved has no name to save under.
// Leading newlines keep the markers at line starts after mcp-for-blender's
// "Code executed successfully: " prefix.
const SAVE_BLEND = `import bpy
if bpy.data.filepath:
    res = bpy.ops.wm.save_mainfile()
    if "FINISHED" in res:
        print("\\nSAVED " + bpy.data.filepath)
    else:
        print("\\nFAILED " + str(res))
else:
    print("\\nUNNAMED")`;

// Buttons by app (its name in lowercase letters): `run` gets the server and
// resolves with what to tell the person.
export const ACTIONS = {
  robloxstudio: [
    {
      id: "save", label: "save", tip: "Save every place open in Studio",
      run: async (s) => {
        const open = await studios(s);
        await call(s, open.map(o => ["save_place", { studio_id: o.id }]), 90);
        return `Saved ${open.map(o => o.name.replace(/ \(placeId.*$/, "")).join(", ")}`;
      },
    },
    {
      id: "play", label: "▶ / ■", tip: "Start a play test, or stop the one running",
      run: async (s) => {
        const [o] = await studios(s);
        const start = o.mode === "Edit";
        await call(s, [["start_stop_play", { studio_id: o.id, is_start: start }]], 90);
        return start ? "Play test started" : "Play test stopped";
      },
    },
  ],
  blender: [
    {
      id: "save", label: "save", tip: "Save the open .blend file",
      run: async (s) => {
        const [out] = await call(s, [["execute_blender_code", { code: SAVE_BLEND }]], 90);
        const saved = /^SAVED (.+)$/m.exec(out);
        if (saved) return `Saved ${basename(saved[1].trim())}`;
        if (/^UNNAMED\b/m.test(out)) throw new Error("This file has never been saved: save it once in Blender to give it a name.");
        const failed = /^FAILED (.+)$/m.exec(out);
        if (failed) throw new Error(`Blender didn't finish saving (${failed[1].trim()}).`);
        throw new Error(out.replace(/^Error executing code:\s*/, "").trim() || "Blender didn't confirm the save.");
      },
    },
  ],
};
