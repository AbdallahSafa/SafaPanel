#!/bin/sh
# Install Safa Panel into the Herdr app: copy the mod and the Safa Glass layout,
# and install Safa Mesh CLI shims (safa-hub, safa-mcp) into ~/.local/bin.
# The mod is copied, not linked: Herdr's file watcher doesn't follow symlinks,
# so a linked mod never hot-reloads. `./install.sh --watch` keeps syncing the
# mod's edits into Herdr (only changed files are copied, so only edits reload).
# The layout is copied once: Herdr may write saved clicks into it.
set -eu

repo=$(cd "$(dirname "$0")" && pwd)
home="${HERDR_APP_HOME:-$HOME/.config/herdr-app}"
mod="$home/mods/safa-panel"
bin_dir="${SAFA_BIN_DIR:-$HOME/.local/bin}"

sync_mod() {
  # Herdr writes jsconfig.json and the .d.ts files itself: leave them out.
  # safa-tabs is Herdr's tab bar (sheet-tabs) plus the panel's button.
  for name in safa-panel safa-tabs; do
    rsync -a --delete --exclude jsconfig.json --exclude '*.d.ts' "$repo/mods/$name/" "$home/mods/$name/"
  done
}

install_mesh_bins() {
  if [ -d "$repo/mesh/bin" ]; then
    mkdir -p "$bin_dir"
    ln -sf "$repo/mesh/bin/safa-hub" "$bin_dir/safa-hub"
    ln -sf "$repo/mesh/bin/safa-mcp" "$bin_dir/safa-mcp"
  fi
}

install_mesh_skill() {
  src="$repo/mesh/skill/SKILL.md"
  if [ ! -f "$src" ]; then
    echo "Missing $src" >&2
    exit 1
  fi
  installed=0
  for base in "$HOME/.claude" "$HOME/.codex" "$HOME/.gemini/antigravity"; do
    if [ -d "$base" ]; then
      dst="$base/skills/safa-mesh"
      mkdir -p "$dst"
      cp "$src" "$dst/SKILL.md"
      echo "Installed safa-mesh skill -> $dst/SKILL.md"
      installed=$((installed + 1))
    fi
  done
  if [ "$installed" -eq 0 ]; then
    dst="$HOME/.claude/skills/safa-mesh"
    mkdir -p "$dst"
    cp "$src" "$dst/SKILL.md"
    echo "Installed safa-mesh skill -> $dst/SKILL.md"
  fi
}

register_mcp_json() {
  # Merge (not replace) the safa-mesh entry so a user's own `env` overrides
  # survive re-runs, and only touch the file when something actually changes.
  # ~/.claude.json is 0600 and may be a dotfiles symlink: write through it in
  # place so its mode, owner and link are kept.
  file="$1"
  cmd="$2"
  mkdir -p "$(dirname "$file")"
  if [ ! -f "$file" ]; then
    (umask 077 && printf '{"mcpServers":{}}\n' > "$file")
  fi
  tmp=$(mktemp "${TMPDIR:-/tmp}/safa-mesh-mcp.XXXXXX")
  if ! jq --arg cmd "$cmd" '.mcpServers = (.mcpServers // {})
      | .mcpServers["safa-mesh"] = ((.mcpServers["safa-mesh"] // {}) + { command: $cmd, args: [] })' \
      "$file" > "$tmp"; then
    rm -f "$tmp"
    echo "Could not parse $file as JSON: left it unchanged." >&2
    return 1
  fi
  if cmp -s "$tmp" "$file"; then
    rm -f "$tmp"
    echo "safa-mesh MCP server already registered in $file"
    return 0
  fi
  cp "$file" "$file.safa-mesh.bak"
  chmod 600 "$file.safa-mesh.bak"
  cat "$tmp" > "$file"
  rm -f "$tmp"
  echo "Registered safa-mesh MCP server in $file (backup: $file.safa-mesh.bak)"
}

install_mesh_mcp() {
  if ! command -v jq >/dev/null 2>&1; then
    echo "jq is required for --mesh-mcp." >&2
    exit 1
  fi
  install_mesh_bins
  mcp_cmd="$bin_dir/safa-mcp"
  # Grok reads Claude's skills and MCP servers by default, so it needs no entry of its own.
  if [ -d "$HOME/.claude" ] || [ -f "$HOME/.claude.json" ]; then
    register_mcp_json "$HOME/.claude.json" "$mcp_cmd"
  fi
  # `agy mcp add` is add-or-update, so re-running is safe.
  if command -v agy >/dev/null 2>&1; then
    if agy mcp add safa-mesh "$mcp_cmd" >/dev/null 2>&1; then
      echo "Registered safa-mesh MCP server in Antigravity (agy)"
    else
      register_mcp_json "$HOME/.gemini/config/mcp_config.json" "$mcp_cmd"
    fi
  elif [ -d "$HOME/.gemini" ]; then
    register_mcp_json "$HOME/.gemini/config/mcp_config.json" "$mcp_cmd"
  fi
  # Codex strips HC_TERMINAL_ID from MCP envs; safa-mcp then finds its terminal by PID.
  if command -v codex >/dev/null 2>&1; then
    if codex mcp get safa-mesh >/dev/null 2>&1; then
      echo "safa-mesh MCP server already registered in Codex"
    elif codex mcp add safa-mesh -- "$mcp_cmd" >/dev/null 2>&1; then
      echo "Registered safa-mesh MCP server in Codex"
    else
      echo "Could not register safa-mesh in Codex; run: codex mcp add safa-mesh -- $mcp_cmd" >&2
    fi
  fi
}

mkdir -p "$home/mods" "$home/layouts"
[ -L "$mod" ] && rm "$mod"
sync_mod
install_mesh_bins
cp "$repo/layouts/safa-glass.json" "$repo/layouts/safa-glass.svg" "$home/layouts/"
echo "Installed. Switch with:  herdr-app do layout.switch --name safa-glass"
echo "Back to your layout:     herdr-app do layout.switch --name main"

# Opt-in extras:
#   --claude-limits  add Claude Code statusLine for the USAGE tab
#   --mesh-skill     install the safa-mesh SKILL.md into detected agent CLIs
#   --mesh-mcp       register safa-mesh stdio MCP server in Claude/Antigravity/Codex
#   --mesh           run both --mesh-skill and --mesh-mcp
#   --watch          continuously sync mod edits into Herdr
for arg in "$@"; do
  case "$arg" in
    --claude-limits)
      settings="$HOME/.claude/settings.json"
      if [ "$(jq -r '.statusLine // empty' "$settings")" ]; then
        echo "$settings already has a statusLine: left alone." >&2
        exit 1
      fi
      jq --arg c "sh $mod/claude-limits.sh" '.statusLine = {type: "command", command: $c}' "$settings" > "$settings.safa-panel"
      mv "$settings.safa-panel" "$settings"
      echo "Claude Code now reports its limits to the USAGE tab (after its next reply)."
      ;;
    --mesh-skill)
      install_mesh_skill
      ;;
    --mesh-mcp)
      install_mesh_mcp
      ;;
    --mesh)
      install_mesh_skill
      install_mesh_mcp
      ;;
    --watch)
      echo "Syncing edits every second; ctrl-c to stop."
      while sleep 1; do sync_mod; done
      ;;
    *)
      echo "Unknown option: $arg" >&2
      echo "Usage: ./install.sh [--claude-limits] [--mesh | --mesh-skill | --mesh-mcp] [--watch]" >&2
      exit 1
      ;;
  esac
done
