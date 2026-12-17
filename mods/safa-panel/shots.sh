#!/bin/sh
# Thumbnails of app windows for the MCP tab.
# usage: shots.sh <out-dir> <key>=<pid>[,<pid>...]...
# Prints one line per key: key, ok | denied | none, then the window's width,
# height and title. "denied": no picture came out, which is what happens while
# the screen is locked or asleep, and always
# until Herdr has the Screen Recording permission.
out=$1; shift
mkdir -p "$out"
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
tab=$(printf '\t')
wins=$(osascript -l JavaScript "$(dirname "$0")/windows.js") || exit 1
for arg in "$@"; do
  key=${arg%%=*}
  # The app's biggest window, one on screen first.
  line=$(printf '%s\n' "$wins" | awk -F'\t' -v pids=",${arg#*=}," 'index(pids, "," $1 ",")' | sort -t"$tab" -k3,3nr -k4,4nr | head -1)
  if [ -z "$line" ]; then printf '%s\tnone\n' "$key"; continue; fi
  # screencapture can fail and still exit 0: only a file that is there counts.
  rm -f "$tmp/$key.jpg"
  screencapture -x -o -t jpg -l "$(printf '%s' "$line" | cut -f2)" "$tmp/$key.jpg" 2>/dev/null
  if [ -s "$tmp/$key.jpg" ] && sips -Z 720 "$tmp/$key.jpg" >/dev/null 2>&1 && mv "$tmp/$key.jpg" "$out/$key.jpg"; then
    state=ok
  else
    state=denied
  fi
  printf '%s\t%s\t%s\n' "$key" "$state" "$(printf '%s' "$line" | cut -f5-7)"
done
