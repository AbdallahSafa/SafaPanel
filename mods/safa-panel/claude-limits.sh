#!/bin/sh
# Kept for status lines set up before claude-limits.mjs: it does the work now.
exec node "$(dirname "$0")/claude-limits.mjs"
