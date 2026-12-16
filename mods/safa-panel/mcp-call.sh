#!/bin/sh
# A one-shot MCP client: starts a stdio server, sends it requests, prints the
# replies and stops it. The MCP tab's buttons (save, play) go through here.
# usage: mcp-call.sh <wait-seconds> <n> <request 1> ... <request n> <command> [args...]
# Requests are JSON-RPC lines with ids 1..n.
PATH="$PATH:/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin"
wait=$1; n=$2; shift 2
d=$(mktemp -d); trap 'rm -rf "$d"' EXIT; mkfifo "$d/in"
i=0; : > "$d/req"
while [ "$i" -lt "$n" ]; do printf '%s\n' "$1" >> "$d/req"; shift; i=$((i+1)); done
"$@" < "$d/in" > "$d/out" 2> "$d/err" & pid=$!
exec 3> "$d/in"
printf '%s\n' '{"jsonrpc":"2.0","id":0,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"safa-panel","version":"1"}}}' >&3 2>/dev/null
t=0
until grep -Eq '"id":[[:space:]]*0[,}]' "$d/out" || ! kill -0 "$pid" 2>/dev/null || [ $t -ge 200 ]; do
  sleep 0.1; t=$((t+1))
done
if grep -Eq '"id":[[:space:]]*0[,}]' "$d/out"; then
  printf '%s\n' '{"jsonrpc":"2.0","method":"notifications/initialized"}' >&3 2>/dev/null
  cat "$d/req" >&3 2>/dev/null
  t=0
  until [ "$(grep -Ec '"id":[[:space:]]*[1-9][0-9]*[,}]' "$d/out")" -ge "$n" ] || ! kill -0 "$pid" 2>/dev/null || [ $t -ge $((wait * 10)) ]; do
    sleep 0.1; t=$((t+1))
  done
fi
exec 3>&-; kill "$pid" 2>/dev/null; wait 2>/dev/null
if [ "$(grep -Ec '"id":[[:space:]]*[1-9][0-9]*[,}]' "$d/out")" -lt "$n" ] && [ -s "$d/err" ]; then
  tail -n 6 "$d/err" >&2
fi
grep -E '"id":[[:space:]]*[1-9][0-9]*[,}]' "$d/out" || true
