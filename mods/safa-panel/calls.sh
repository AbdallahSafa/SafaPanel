#!/bin/sh
# The last call each running Claude Code session made to each MCP tool, from
# the end of its transcript: pid, time, tool name (tab-separated).
# ~/.claude/sessions/<pid>.json names the session a `claude` process is in.
for j in "$HOME"/.claude/sessions/*.json; do
  pid=$(basename "$j" .json); kill -0 "$pid" 2>/dev/null || continue
  s=$(sed -n 's/.*"sessionId":"\([^"]*\)".*/\1/p' "$j"); [ -n "$s" ] || continue
  for f in "$HOME"/.claude/projects/*/"$s".jsonl; do
    [ -f "$f" ] && tail -c 400000 "$f" | awk -v pid="$pid" '/"name":"mcp__/ {
      if (!match($0, /"timestamp":"[^"]*"/)) next
      ts = substr($0, RSTART + 13, RLENGTH - 14); rest = $0
      while (match(rest, /"type":"tool_use","id":"[^"]*","name":"mcp__[^"]*"/)) {
        hit = substr(rest, RSTART, RLENGTH); sub(/.*"name":"/, "", hit); sub(/"$/, "", hit)
        last[hit] = ts; rest = substr(rest, RSTART + RLENGTH)
      } }
      END { for (n in last) print pid "\t" last[n] "\t" n }'
  done
done
