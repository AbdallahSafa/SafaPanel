# Handoff: MCP tab window thumbnails

**Update: fixed.** `screencapture` could not write a dot-named file and still exited 0; `shots.sh` now captures to a temp folder and only reports `ok` when the image exists. Real pictures of the Studio and Blender windows are written to `mods/safa-panel-shots/`.

Captures also fail while the Mac's screen is locked or asleep (seen 03:30, `CGSSessionScreenIsLocked`), so the tab keeps the last good picture, marks it "as of Nm ago" and keeps retrying; the permission hint shows only when no picture has ever been taken.

Still to do: look at the panel once with the screen unlocked to confirm the picture shows and refreshes; step 4 below (save / play buttons untested). Studio's viewport is dark in a capture while its window is covered: Studio stops drawing then.

The notes below describe the state before the fix.

Repo: `~/herdrMods/SafaPanel` (uncommitted). Installed copy: `~/.config/herdr-app/mods/safa-panel`
(sync with `rsync -a --delete --exclude jsconfig.json --exclude '*.d.ts' mods/safa-panel/ ~/.config/herdr-app/mods/safa-panel/`;
do NOT run `./install.sh`, it overwrites the layout's saved clicks). Read `herdr-app --skill` first.
After each change: `herdr-app check ~/.config/herdr-app/mods/safa-panel`, `herdr-app status`, `herdr-app shot <file>.png` and look.

## What works (verified in the running window)

- MCP tab (`mods/safa-panel/mcp.js`, wired in `main.js`): servers per CLI, desktop-app rows, click opens the app.
- Caller chips with ages, read from Claude Code transcripts (`calls.sh`), "N at once" busy warning.
- Thumbnail layout: with a stand-in jpg in `~/.config/herdr-app/mods/safa-panel-shots/<key>.jpg`
  the image renders at the right size (`image()` in `appRow`, keys `robloxstudio`, `blender`).
- Window titles appear in the panel ("Survive A Horde [RELEASE] - Roblox Studio"), so `windows.js` runs from the mod.

## What is broken

Thumbnails are blank: the row reserves the image's space (so `shots.sh` reported `ok`
for the app) but `mods/safa-panel-shots/` is empty. The folder's mtime keeps changing,
so files are created and then vanish, or never survive.

## Facts

- `shots.sh <out-dir> <key>=<pids>` = `osascript windows.js` → `screencapture -x -o -t jpg -l <windowid>` → `sips -Z 720` → `mv`.
- Run from a Herdr terminal it prints `denied` and no titles: terminals belong to
  "Herdr Core.app", which has no Screen Recording permission. The mod's `exec` runs
  under Herdr.app, which evidently behaves differently (titles show). So it can only
  be debugged from inside the mod, not from a shell.
- The MCP route was rejected: Studio's `screen_capture` tool timed out (15 s) while the
  Studio window was covered, and its error says a capture can replace another caller's,
  which would break agents' own screenshots.

## Next steps

1. Log what the mod's run of `shots.sh` really does: temporarily add
   `exec 2>>/tmp/safa-shots.log; set -x` to the installed copy and read the log after ~12 s.
   Check `screencapture`'s exit code and whether the jpg exists after `mv`.
2. If the file is written and then removed, something else deletes it: try another folder
   (e.g. `mods/safa-panel/shots/`, add `--exclude shots` to install.sh's rsync) or unique file names.
3. If `screencapture` writes a black/empty image or the Herdr window itself, check
   System Settings › Privacy & Security › Screen & System Audio Recording for Herdr
   (restart Herdr after granting), and that the window id comes from the app's pid.
4. Not yet tested by anyone: the **save** and **▶ / ■** buttons (`mcp-apps.js`, via `mcp-call.sh`).
   The Blender MCP addon is currently not connected (server says: start it in Blender's
   sidebar, and the addon is outdated: `uvx mcp-for-blender install-addon`), so Blender save will fail until then.
