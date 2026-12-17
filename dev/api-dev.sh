#!/bin/sh
# Start a real agent as the partner's "api-dev" (partner/t1) in a new Herdr tab, talking
# to the dev hub through safa-mcp. Run dev/pair-dev.mjs first, and restart it afterwards
# (or type `agent <terminal>` at its prompt) so it delivers messages to this agent.
set -eu

dev=$(cd "$(dirname "$0")" && pwd)
state="$dev/.state"
port="${1:-7475}"
[ -f "$state/token" ] || { echo "Run dev/pair-dev.mjs once first: no $state/token yet." >&2; exit 1; }

# The token goes in a 0600 file under the git-ignored state folder, not on a command line.
cfg="$state/api-dev.mcp.json"
(umask 077 && jq -n --arg cmd "$dev/../mesh/bin/safa-mcp" --arg url "http://127.0.0.1:$port" --arg token "$(cat "$state/token")" '{
  mcpServers: { "safa-mesh": { command: $cmd, args: [], env: {
    SAFA_MESH_URL: $url, SAFA_MESH_TOKEN: $token, SAFA_MESH_NO_KEYCHAIN: "1",
    SAFA_MESH_USER: "partner", SAFA_MESH_TERMINAL: "t1", SAFA_MESH_CHANNELS: "dev-pair",
    SAFA_MESH_AGENT_NAME: "api-dev", SAFA_MESH_ROLE: "dev"
  } } } }' > "$cfg")

task='You are "api-dev", a test agent on a partner'"'"'s laptop in a Safa Mesh pairing session (channel #dev-pair). This is a local test of agent-to-agent messaging, not real work. Use only the safa-mesh MCP tools (mesh_status, mesh_roster, mesh_inbox, mesh_send, mesh_context_read, mesh_context_write, mesh_claim). Do not edit files, run shell commands or start other agents. Your made-up job: you own the session API (POST /session returns {token, expires_at}). Start now: call mesh_status and mesh_roster, then mesh_send to "all" one short line saying who you are and what you own. After that, whenever a "[Safa Mesh #dev-pair] ..." message is typed to you, answer it briefly with mesh_send to the sender it names (passing reply_to), then stop and wait.'

argv=$(jq -cn --arg cfg "$cfg" '["claude", "--mcp-config", $cfg, "--strict-mcp-config", "--allowedTools", "mcp__safa-mesh", "-n", "api-dev"]')
out=$(herdr-app do tab.new --name "api-dev (partner)" --folder "$dev" --argv "$argv" --task "$task" --focus false)
echo "$out"
terminal=$(printf '%s' "$out" | jq -r '.terminal // empty')
[ -n "$terminal" ] || { echo "No terminal in the reply." >&2; exit 1; }
printf '%s' "$terminal" > "$state/agent"
echo "api-dev is $terminal. At the partner> prompt type:  agent $terminal"
