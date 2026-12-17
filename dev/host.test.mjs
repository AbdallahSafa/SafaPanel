// host.mjs, the panel's machine side, on made-up files: the readers behind USAGE,
// SKILLS and MCP, and the Windows-only pieces that can't be run on a Mac.
//   node --test dev/host.test.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { claudeUsage, codexUsage, grokUsage, agyUsage, skills, calls, which, quoteWin, windowsScan, hourOf, psQuote, psEncoded, shotsScript, shotLines, SHOTS_CS } from "../mods/safa-panel/host.mjs";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "safa-host-"));
const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); return file; };
const jsonl = (rows) => rows.map(r => JSON.stringify(r)).join("\n") + "\n";
const TS = "2026-12-17T10:15:00.123Z", HOUR = hourOf(TS);

const turn = (id, usage, extra = {}) => ({ type: "assistant", requestId: `req-${id}`, timestamp: TS, message: { id, model: "fable", usage }, ...extra });

describe("claude-usage", () => {
  it("counts a message once, reads only what was added, and recounts a rewritten file", () => {
    const root = tmp(), cache = path.join(tmp(), "cache.json");
    const file = path.join(root, "proj", "s1.jsonl");
    const u = { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100 };
    write(file, jsonl([turn("m1", u), turn("m1", u), { type: "user", message: { usage: u } }, turn("m2", u, { message: { id: "m2", model: "<synthetic>", usage: u } })]));
    write(path.join(root, "proj", "s1", "subagents", "a.jsonl"), jsonl([turn("h1", { input_tokens: 1, output_tokens: 1 })]));

    let r = claudeUsage(root, cache);
    assert.deepEqual(r.hours[HOUR].fable, [11, 6, 100, 0, 2]);
    assert.equal(r.sessions[HOUR.slice(0, 10)].length, 1, "a helper's transcript is not a session");

    // Half a line arrives, then the rest with one more message.
    const next = JSON.stringify(turn("m3", u));
    fs.appendFileSync(file, next.slice(0, 20));
    assert.deepEqual(claudeUsage(root, cache).hours[HOUR].fable, [11, 6, 100, 0, 2]);
    fs.appendFileSync(file, `${next.slice(20)}\n`);
    assert.deepEqual(claudeUsage(root, cache).hours[HOUR].fable, [21, 11, 200, 0, 3]);
    assert.deepEqual(claudeUsage(root, cache).hours[HOUR].fable, [21, 11, 200, 0, 3], "an unchanged file adds nothing");

    write(file, jsonl([turn("m9", { input_tokens: 1, output_tokens: 1 })]));
    assert.deepEqual(claudeUsage(root, cache).hours[HOUR].fable, [2, 2, 0, 0, 2]);
  });

  it("reads lines longer than a megabyte across read chunks", () => {
    const root = tmp();
    const pad = "x".repeat(1 << 20);
    write(path.join(root, "p", "big.jsonl"), jsonl(Array.from({ length: 9 }, (_, i) => turn(`m${i}`, { input_tokens: 1, output_tokens: 1 }, { pad }))));
    assert.deepEqual(claudeUsage(root, path.join(tmp(), "c.json")).hours[HOUR].fable, [9, 9, 0, 0, 9]);
  });
});

describe("other CLIs' usage", () => {
  it("codex: a call's tokens once, under the turn's model, with the newest limits", () => {
    const root = tmp();
    const count = (total, last, limits) => ({ type: "event_msg", timestamp: TS, payload: { type: "token_count", info: { total_token_usage: { total_tokens: total }, last_token_usage: last }, rate_limits: limits } });
    const last = { input_tokens: 100, cached_input_tokens: 40, output_tokens: 7 };
    write(path.join(root, "2026", "s.jsonl"), jsonl([
      { type: "turn_context", payload: { model: "gpt-x" } },
      count(147, last, { primary: { used_percent: 12, window_minutes: 300, resets_at: 5 } }),
      count(147, last),
      { type: "event_msg", timestamp: TS, payload: { type: "token_count", info: null } },
    ]));
    const [s] = codexUsage(root);
    assert.deepEqual(s.h[HOUR]["gpt-x"], [60, 7, 40, 0, 1]);
    assert.equal(s.q.limits.primary.used_percent, 12);
    assert.ok(!s.f.includes("\\"));
  });

  it("grok and antigravity", () => {
    const g = tmp(), a = tmp();
    write(path.join(g, "s1", "usage.json"), JSON.stringify({ turns: [{ endedAt: "2026-12-17T10:15:00.5Z", totalTokens: 9, modelUsage: { "grok-9": { inputTokens: 10, cachedReadTokens: 4, outputTokens: 2, cacheCreationTokens: 1, modelCalls: 3, costUsdTicks: 2e10 } } }] }));
    assert.deepEqual(grokUsage(g), [{ k: "2026-12-17T10:15:00.5Z9", h: HOUR, m: { "grok-9": [6, 2, 4, 1, 3, 2] } }]);
    write(path.join(a, "c1", ".system_generated", "logs", "transcript.jsonl"), jsonl([{ created_at: TS, input_tokens: 5, output_tokens: 1 }, { created_at: TS, note: "no tokens" }]));
    write(path.join(a, "c1", "other", "transcript.jsonl"), jsonl([{ created_at: TS, input_tokens: 500, output_tokens: 1 }]));
    const [r] = agyUsage(a);
    assert.deepEqual(r.h[HOUR].unknown, [5, 1, 0, 1]);
    assert.equal(r.c[HOUR.slice(0, 10)].length, 1);
  });
});

describe("skills and calls", () => {
  it("reads front matter, CRLF files too, one level under each folder or under folder/*", () => {
    const root = tmp();
    write(path.join(root, "mine", "alpha", "SKILL.md"), "---\r\nname: alpha\r\ndescription: >-\r\n  does things\r\n---\r\nbody\r\n");
    write(path.join(root, "mine", "plain", "SKILL.md"), "no front matter\n");
    write(path.join(root, "synced", "acct", "beta", "SKILL.md"), "---\nname: beta\n---\n");
    const found = skills([path.join(root, "mine"), path.join(root, "missing"), `${path.join(root, "synced")}/*`]);
    assert.deepEqual(found.map(s => s.path.split("/").at(-2)), ["alpha", "plain", "beta"]);
    assert.deepEqual(found[0].front, ["name: alpha", "description: >-", "  does things"]);
    assert.deepEqual(found[1].front, []);
  });

  it("finds a running session's last call to each MCP tool", () => {
    const root = tmp(), use = (name) => ({ type: "tool_use", id: "x", name });
    write(path.join(root, "sessions", `${process.pid}.json`), JSON.stringify({ sessionId: "abc" }));
    write(path.join(root, "sessions", "999999999.json"), JSON.stringify({ sessionId: "dead" }));
    const line = (ts, ...names) => JSON.stringify({ message: { content: names.map(use) }, timestamp: ts });
    write(path.join(root, "projects", "p", "abc.jsonl"), [line("T1", "mcp__a__x"), line("T2", "mcp__a__x", "mcp__b__y"), line("T3", "Bash")].join("\n"));
    write(path.join(root, "projects", "p", "dead.jsonl"), line("T1", "mcp__a__x"));
    assert.deepEqual(calls(root).sort(), [[String(process.pid), "T2", "mcp__a__x"], [String(process.pid), "T2", "mcp__b__y"]]);
  });
});

describe("Windows pieces", () => {
  it("finds a program through PATHEXT", () => {
    const dir = tmp();
    write(path.join(dir, "claude.cmd"), "@echo off\r\n");
    write(path.join(dir, "node.exe"), "");
    const env = { PATH: dir, PATHEXT: ".COM;.EXE;.BAT;.CMD" };
    // The extension comes back as PATHEXT spells it; Windows file names ignore case.
    assert.equal(which("claude", env, true).toLowerCase(), path.join(dir, "claude.cmd").toLowerCase());
    assert.equal(which("node", env, true).toLowerCase(), path.join(dir, "node.exe").toLowerCase());
    assert.equal(which("node.exe", env, true), path.join(dir, "node.exe"));
    assert.equal(which("grok", env, true), null);
    assert.equal(which("claude", env, false), null, "no extension guessing elsewhere");
  });

  it("quotes only what cmd.exe needs quoted", () => {
    assert.equal(quoteWin("C:\\tools\\npx.cmd"), "C:\\tools\\npx.cmd");
    assert.equal(quoteWin("C:\\Program Files\\nodejs\\npx.cmd"), '"C:\\Program Files\\nodejs\\npx.cmd"');
    assert.equal(quoteWin('say "hi"'), '"say ""hi"""');
    assert.equal(quoteWin("C:\\My Docs\\"), '"C:\\My Docs\\\\"', "a trailing backslash must not escape the closing quote");
  });

  it("turns PowerShell's process list into processes and open apps", () => {
    const r = windowsScan({
      p: [
        { ProcessId: 10, ParentProcessId: 4, CommandLine: '"C:\\Program Files\\nodejs\\node.exe" C:\\x\\server.mjs', ExecutablePath: "C:\\Program Files\\nodejs\\node.exe" },
        { ProcessId: 11, ParentProcessId: 10, CommandLine: null, ExecutablePath: null },
      ],
      w: [
        { Id: 20, ProcessName: "RobloxStudioBeta", Path: "C:\\Users\\a\\AppData\\Local\\Roblox\\RobloxStudioBeta.exe" },
        { Id: 21, ProcessName: "RobloxStudioBeta", Path: "C:\\Users\\a\\AppData\\Local\\Roblox\\RobloxStudioBeta.exe" },
        { Id: 22, ProcessName: "explorer", Path: null },
      ],
    });
    assert.deepEqual(r.procs, [["10", "4", '"C:/Program Files/nodejs/node.exe" C:/x/server.mjs'], ["11", "10", ""]]);
    assert.deepEqual(r.apps, [{ id: "C:/Users/a/AppData/Local/Roblox/RobloxStudioBeta.exe", name: "RobloxStudio", open: true, named: true, pids: ["20", "21"] }]);
    assert.deepEqual(windowsScan({}), { procs: [], terminal: [], apps: [] });
    // PowerShell 5.1's other shapes: a wrapped array, and a lone item.
    assert.equal(windowsScan({ p: { value: [{ ProcessId: 1, ParentProcessId: 0 }], Count: 1 } }).procs.length, 1);
    assert.equal(windowsScan({ p: { ProcessId: 1, ParentProcessId: 0 } }).procs.length, 1);
  });

  it("gives an app every process of its program, the ones with a window first", () => {
    const exe = "C:\\Apps\\Blender\\blender.exe";
    const r = windowsScan({
      p: [{ ProcessId: 31, ParentProcessId: 30, ExecutablePath: exe }, { ProcessId: 30, ParentProcessId: 4, ExecutablePath: exe }, { ProcessId: 40, ParentProcessId: 4, ExecutablePath: "C:\\other.exe" }],
      w: { Id: 30, ProcessName: "blender", Path: exe },
    });
    assert.deepEqual(r.apps.map(a => a.pids), [["30", "31"]]);
  });
});

describe("Windows thumbnails", () => {
  it("quotes PowerShell strings and encodes a script for -EncodedCommand", () => {
    assert.equal(psQuote("C:\\Users\\a b\\x"), "'C:\\Users\\a b\\x'");
    assert.equal(psQuote("it's $(calc) `n"), "'it''s $(calc) `n'");
    assert.equal(psQuote("O\u2019Neil"), "'O\u2019\u2019Neil'", "a curly quote ends a PowerShell string too");
    assert.equal(Buffer.from(psEncoded("Write-Output 'é'"), "base64").toString("utf16le"), "Write-Output 'é'");
  });

  it("builds one script for every app, leaving out what isn't key=pids", () => {
    const script = shotsScript("C:\\Temp\\safa-panel-shots.cs", ["C:\\Users\\O'Neil\\herdr/mods/safa-panel-shots", "blender=12,13", "robloxstudio=", "bad/key=1", "..\\up=1", "x=1;calc", "x=$(calc)", "nopids"]);
    const lines = script.split("\n");
    assert.equal(lines.length, 4);
    assert.equal(lines[2], "Add-Type -IgnoreWarnings -ReferencedAssemblies System.Drawing -LiteralPath 'C:\\Temp\\safa-panel-shots.cs'");
    assert.equal(lines[3], "[Console]::Out.Write([SafaShots]::Run('C:\\Users\\O''Neil\\herdr/mods/safa-panel-shots', [string[]]@('blender=12,13', 'robloxstudio=')))");
    assert.ok(shotsScript("s.cs", ["out"]).endsWith("[string[]]@()))"), "no apps is an empty list");
    // Chrome-sized: many apps with many processes still fit on a Windows command line (32767).
    const many = Array.from({ length: 20 }, (_, i) => `app${i}=${Array.from({ length: 60 }, (_, j) => 10000 + j).join(",")}`);
    assert.ok(psEncoded(shotsScript("C:\\Temp\\safa-panel-shots.cs", ["C:\\out", ...many])).length < 30000);
  });

  it("keeps the C# to what Windows PowerShell 5.1 compiles", () => {
    assert.ok(!/[^\x00-\x7F]/.test(SHOTS_CS), "plain ASCII, whatever encoding the compiler assumes");
    for (const newer of [/\$"/, /\?\./, /=>/, /\bout var\b/, /\bnameof\(/, /\busing System\.Linq\b/, /\bHashSet</]) assert.ok(!newer.test(SHOTS_CS), String(newer));
    for (const [open, close] of ["{}", "()", "[]"]) assert.equal(SHOTS_CS.split(open).length, SHOTS_CS.split(close).length, `${open}${close} balance`);
    for (const call of ["EnumWindows", "GetWindowThreadProcessId", "IsIconic", "PrintWindow(hwnd, hdc, 2)", "MoveFileEx(part, file, 1)", "720"]) assert.ok(SHOTS_CS.includes(call), call);
  });

  it("passes on whole lines only, with plain newlines", () => {
    const said = "\uFEFFblender\tok\t1280\t720\tscene.blend - Blender\r\nrobloxstudio\tnone\r\ncode\tdenied\t800\t600\t\r\nAdd-Type : error\r\nhalf\to";
    assert.equal(shotLines(said), "blender\tok\t1280\t720\tscene.blend - Blender\nrobloxstudio\tnone\ncode\tdenied\t800\t600\t\n");
    assert.equal(shotLines(undefined), "");
  });
});
