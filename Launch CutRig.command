#!/bin/zsh
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$SCRIPT_DIR" || exit 1
export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
open "http://127.0.0.1:${CUTRIG_PORT:-${SHORTCAP_PORT:-4173}}" &
exec node "$SCRIPT_DIR/server.mjs"
