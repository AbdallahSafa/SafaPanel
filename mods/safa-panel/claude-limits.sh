#!/bin/sh
# A Claude Code status line. Claude Code reports the plan's 5-hour and weekly
# limits nowhere else, so this saves them for the USAGE tab and prints them.
dir="$HOME/.cache/safa-panel"
mkdir -p "$dir"
input=$(cat)
printf '%s' "$input" | jq -c 'select(.rate_limits) | {at: (now | floor), rate_limits}' > "$dir/claude-limits.$$" 2>/dev/null
# Sessions that have no limits yet (or an API key) print nothing and keep the last reading.
if [ -s "$dir/claude-limits.$$" ]; then mv "$dir/claude-limits.$$" "$dir/claude-limits.json"; else rm -f "$dir/claude-limits.$$"; fi
printf '%s' "$input" | jq -r '.rate_limits // empty | [
  (.five_hour | select(.) | "5h \(.used_percentage | floor)%"),
  (.seven_day | select(.) | "wk \(.used_percentage | floor)%")] | join(" · ")' 2>/dev/null
