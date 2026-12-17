# Safa Panel

A side panel for the [Herdr](https://herdr.dev) desktop app, plus **Safa Glass**,
a layout that gives the whole window a dark frosted-glass look with a retro
terminal feel: translucent cards, mono type, phosphor green, amber and cyan.

- `mods/safa-panel/`: the panel (a Herdr mod).
- `layouts/safa-glass.json`: Herdr's default layout, with the blurred glass
  look and the panel docked on the right.
- `mesh/`: **Safa Mesh** — a zero-dependency Node.js 22+ shared-context hub,
  MCP server, and agent skill for opt-in multiplayer agent collaboration over
  Tailscale.

## Install

Needs [Node.js](https://nodejs.org) 22 or newer: the installer, the mesh and
the panel's own readers (`mods/safa-panel/host.mjs`) all run on it. It works
the same on macOS, Windows and Linux.

```sh
node install.mjs                  # copy the mod, layout, and safa-hub / safa-mcp shims
node install.mjs --mesh           # also install the safa-mesh skill and register the MCP server
herdr-app do layout.switch --name safa-glass
```

`./install.sh` does the same on macOS and Linux.

### On Windows

Run the same commands from PowerShell, in the cloned folder. What differs:

- `safa-hub` and `safa-mcp` are installed as `.cmd` files in
  `%USERPROFILE%\.local\bin`; the installer says so if that folder isn't on
  your `PATH`.
- There is no macOS Keychain, so the mesh token is kept in
  `~/.config/safa-mesh/config.json` and Linear keys in
  `~/.config/safa-panel/secrets.json`, as plain text in your user folder.
- The MCP tab lists servers, who is using them, the save / play buttons and
  window thumbnails (taken by Windows PowerShell, no permission needed; a
  minimised window keeps its last picture), but can't bring an app to the
  front. A desktop app shows there only while it is open.

Your own layout is untouched. To go back: `herdr-app do layout.switch --name main`
(or `ctrl-shift-l` to cycle layouts).

The mod is copied, not linked, because Herdr doesn't hot-reload a symlinked
mod. While you work on it, `node install.mjs --watch` copies each saved change
across, and the panel reloads in place.

Show or hide the panel from the command palette: **Safa Panel: show or hide**.
**Safa Panel: open in a tab** opens it as a tab in any layout.

## The six tabs

- **AGENTS**: every agent terminal, grouped by role, with who needs you first.
  The pills at the top filter by role. Each agent also has a **`+PAIR` / `#channel`**
  pill to opt it in (or unlink it) from a Safa Mesh channel.
- **PAIR**: opt-in multiplayer shared context, live linked roster, soft claims,
  and human-in-the-loop agent messaging across laptops over Tailscale.
- **LINEAR**: issues for the Linear team linked to the space you're looking at.
- **USAGE**: Claude Code, Antigravity, Codex and Grok usage, read from what
  each CLI keeps on this machine, plus the plan limits a CLI reports itself.
  Only the CLIs found here get a card, and the most used one comes first.
  Claude Code reports its 5-hour and weekly limits only to a status line:
  `node install.mjs --claude-limits` adds one (`claude-limits.mjs`) to
  `~/.claude/settings.json`, unless you already have a status line.
  With a Safa Mesh hub set up in PAIR, the **SHARE** pill (off by default)
  sends this machine's summary to the hub about once a minute: each CLI's
  name and plan, how much of its limits is used and when they reset, and its
  token totals. Never prompts, replies, file names, accounts or costs. Everyone on the
  hub sees what the others share in a **TEAM** section; the hub keeps a
  summary in memory for 15 minutes, and switching SHARE off takes it down.
  Needs a hub from this version: against an older one TEAM simply isn't shown.
- **SKILLS**: the skills each agent CLI has installed.
- **MCP**: the MCP servers Claude Code, the Claude app, Codex, Grok and
  Antigravity are set up with, and which are running now. A server that drives
  a desktop app (Roblox Studio, Blender) shows as that app:
  - Click the row to open the app or bring it to the front.
  - The chips are the agents that called the server, latest first, with how
    long ago (click one to go to it). Every session starts its own copy of
    every server, so agents that only have it loaded are counted, not listed.
    Calls are read from Claude Code's transcripts; other CLIs only count as loaded.
  - `in use`: an agent called it in the last two minutes. `2 at once`: several
    did, and they share one scene. `app closed`: agents have the server but
    the app isn't open.
  - **save** saves the open place or `.blend`, and **▶ / ■** starts or stops a
    Studio play test. These go through the app's own MCP server.
  - **thumbs** shows a picture of each open app's window, taken every 10
    seconds while the tab shows. macOS allows this only once Herdr has the
    Screen Recording permission (System Settings › Privacy & Security), which
    then also covers the programs Herdr's terminals run. The pictures are kept
    in `~/.config/herdr-app/mods/safa-panel-shots/`.

## Safa Mesh (Multiplayer Agent Shared Context)

Safa Mesh lets explicitly linked local agents on your laptop and a partner's
laptop share live decisions, contracts, soft file claims, and messages — without
committing `CONTEXT.md` / `DECISIONS.md` files to git and without auto-injecting
unexpected prompts into running terminals.

### How it stays private & safe
- **Opt-in per Herdr terminal:** Unlinked agents cannot see or read any channel.
  Link a terminal from the **AGENTS** tab (`+PAIR`) or from a shell:
  ```sh
  hc label t7 safa.mesh=auth-refactor
  hc label t7 safa.mesh=                 # unlink immediately
  ```
- **No surprise auto-injection:** Agents pull context and inbox messages via MCP
  tools (`mesh_context_read`, `mesh_inbox`). Incoming messages push live to
  `SafaPanel` over WebSocket, where *you* choose **DELIVER** (runs `hc send`),
  **REPLY** (answer as human), or **DISMISS**.
- **AUTO (opt-in, per channel):** the Inbox's **AUTO** pill lets agents talk
  without you. New messages for your linked agents in that channel are typed
  straight into them: at most 6 a minute per agent, never into one that is
  waiting on you, and never a message addressed to you (`user:<you>`). What
  was already in the inbox stays for DELIVER. Anyone with the hub token can
  then prompt your agents, so use it with people you trust.
- **Helpers come along:** an agent's sub-agents are in its channels without a
  label of their own (`↳#channel` in AGENTS). Give one its own label to put
  it somewhere else; unlinking the parent unlinks them all.
- **SCREENS (opt-in, per channel):** the Linked Agents' **SCREENS** pill shares
  what is on each of your linked agents' terminals with the channel.
  Partners pin the last lines open in their roster with **PEEK**, and
  **EXPAND** there opens the whole screen in a large overlay (Esc closes it).
  The hub keeps a screen in memory for a minute, never on disk.
  Whatever is on screen is shared, so leave it off around secrets.
- **Zero dependencies:** Both `safa-hub` and `safa-mcp` run directly on Node.js 22+
  (`node:sqlite` + built-in HTTP + RFC 6455 WebSocket).

### Quickstart over Tailscale

1. **Host (one person, or an always-on Tailscale box):**
   ```sh
   node install.mjs --mesh
   safa-hub --init --host "$(tailscale ip -4)" --port 7474
   safa-hub --host "$(tailscale ip -4)" --port 7474
   ```
   Share the printed Tailscale URL (`http://100.x.y.z:7474`) and bearer token
   with your partner (and share the host node via Tailscale Node Sharing if you
   use separate Tailscale accounts).

2. **Both partners (in SafaPanel → PAIR tab):**
   - Paste the Hub URL, your handle (e.g. `safa`), and the bearer token.
   - The token is stored in the macOS Keychain (service `safa-mesh-token`,
     account `safa-panel`), and `~/.config/safa-mesh/config.json` stores the URL
     and handle for `safa-mcp`. On Windows and Linux there is no Keychain, so
     the token is kept in that config file too.
   - Create a channel (e.g. `auth-refactor`), then link only the specific agents
     you want participating from **AGENTS → `+PAIR`**.

3. **To remove the saved mesh token from Keychain:**
   ```sh
   security delete-generic-password -a safa-panel -s safa-mesh-token
   ```

4. **Run tests:**
   ```sh
   node --disable-warning=ExperimentalWarning --test mesh/hub/hub.test.mjs mesh/mcp/mcp.test.mjs mesh/e2e.test.mjs
   node --disable-warning=ExperimentalWarning --import ./dev/register.mjs --test dev/pair.test.mjs dev/host.test.mjs
   ```

Every section under a green `▾` heading folds when you click the heading, in
every tab, and stays folded across restarts.

## Working from Linear issues

- **Click an issue** to open it in the panel (description, labels, branch,
  latest comments); **↗** opens it in Linear.
- **Pick issues** with the box on each row, or Cmd-click (Ctrl-click on Windows
  and Linux) / Shift-click. A bar appears with:
  - **CHANNEL ONLY**: a PAIR channel named after the issues (`eng-412-415`),
    each issue pinned in its shared context so partners and agents without a
    Linear key can read it. The same issues always lead to the same channel;
    an archived one is restored.
  - **START WITH …**: the channel, plus a new tab running that agent as the
    channel's orchestrator. **▾** lists the agent CLIs found on this machine
    and sets the default. Without a hub the agent still starts, with the issues
    in its first message.
- **START WITH …** also moves the issues to their team's In Progress state in
  Linear (ones already under way or done are left alone). That is the only
  change the panel makes to Linear; CHANNEL ONLY and JOIN make none. A key
  without write access still starts the agent and says the move failed.
- Partners get a **JOIN** button for the channel in PAIR, and on the issue's own
  row in their LINEAR tab (a channel counts as an issue's when it is named like
  one and lists the issue in its description). JOIN opens the channel and asks
  which agent to put in it: a new one (the START WITH default first), or one
  already running on that machine that knows the work.

## Linear key

Paste a personal API key (Linear: Settings › Security & access) into the
LINEAR tab. It is stored in the macOS keychain (service `linear-api-key`,
account `safa-panel`), never in a file, and only sent to Linear (on Windows and
Linux: in `~/.config/safa-panel/secrets.json`). To remove it from the keychain:

```sh
security delete-generic-password -a safa-panel -s linear-api-key
```

## Roles

Each agent belongs to one role: Orchestrator, Development, Review, UI Design
or Product Management. The panel guesses the role from the agent's name and
title (an agent that leads helpers is an orchestrator); a guessed role shows
with a `?`, like `DEV?`. Click the pill to set the role yourself, or **AUTO**
to go back to guessing. A set role is stored as the terminal's `safa.role`
label in herdr-core, so it stays with the terminal, and you can also set it from
a shell:

```sh
hc label t7 safa.role=review
```
