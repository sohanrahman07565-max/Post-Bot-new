#!/usr/bin/env bash
set -euo pipefail
cd -P "$(dirname "$0")"
# On a clean phone or Linux host Node may not even be installed yet.
ready() {
  node -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>=24 || a===22 && b>=18 ? 0 : 1)' >/dev/null 2>&1
}
if [[ -n ${TERMUX_VERSION:-} || ${PREFIX:-} == *com.termux* ]]; then
  if ! ready || ! command -v npm >/dev/null; then
    echo '◇ DARK TEAM PREMIUM BOT · Installing Node.js and npm'
    pkg update -y
    if command -v node >/dev/null && dpkg-query -W nodejs >/dev/null 2>&1; then
      pkg install -y nodejs
    else
      pkg install -y nodejs-lts
    fi
    command -v npm >/dev/null || pkg install -y npm
  fi
else
  if ! command -v npm >/dev/null || ! command -v node >/dev/null; then
    echo '◇ DARK TEAM PREMIUM BOT · Installing Node.js and npm'
    elevate=()
    if (( EUID != 0 )); then elevate=(sudo); fi
    "${elevate[@]}" apt-get update
    "${elevate[@]}" apt-get install -y nodejs npm
  fi
  if ! ready; then
    runtime="$HOME/.node_video_bot_deps/node-runtime"
    export PATH="$runtime/node_modules/node/bin:$PATH"
    if ! ready; then
      echo '◇ DARK TEAM PREMIUM BOT · Installing Node.js 24'
      npm install --prefix "$runtime" --no-audit --no-fund node@24
    fi
  fi
fi
ready || { echo 'Node.js 22.18+ LTS or 24+ required.' >&2; exit 1; }
exec node server.ts "$@"
