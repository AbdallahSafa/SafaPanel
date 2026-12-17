#!/bin/sh
# Install Safa Panel into the Herdr app. The work is in install.mjs, which is
# the same on macOS, Linux and Windows (there: node install.mjs); this passes
# every option on to it:
#   ./install.sh [--claude-limits] [--mesh | --mesh-skill | --mesh-mcp] [--watch]
set -eu

repo=$(cd "$(dirname "$0")" && pwd)
exec node "$repo/install.mjs" "$@"
