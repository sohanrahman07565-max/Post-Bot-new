#!/usr/bin/env bash
set -euo pipefail
set +x
cd -P "$(dirname "$0")"
umask 077
export PATH="$HOME/.local/bin:$HOME/.node_video_bot_deps/node-runtime/node_modules/node/bin:$PATH"
key="$HOME/.config/dark-post-bot/recovery.key"
case "${1:-}" in
 setup|pair)
   if ! command -v rsync >/dev/null || ! command -v ssh >/dev/null; then
     apt-get update && apt-get install -y rsync openssh-client python3
   fi
   if ! command -v instabox >/dev/null; then
     npx --yes instabox@latest
   fi
   command -v instabox >/dev/null || { echo 'Install the InstaBox CLI and run setup again.'; exit 1; }
   mkdir -p "$HOME/.local/bin"
   if [[ ! -x "$HOME/.local/bin/instabox" ]]; then
     ln -s "$(command -v instabox)" "$HOME/.local/bin/instabox"
   fi
   python3 server/worker.py configure
   [[ $1 == pair ]] && exit 0
   if [[ ! -f "$key" ]]; then python3 server/workerBackup.py init; fi
   bash worker.sh save
   node - <<'JS'
const fs = require('fs');
let s = fs.existsSync('.env') ? fs.readFileSync('.env','utf8') : '';
s = s.replace(/^\s*(?:export\s+)?(?:USER_BOT_BACKEND|WORKER_BACKUPS)\s*=.*$/gm,'');
fs.writeFileSync('.env',s.trimEnd()+'\nUSER_BOT_BACKEND=instabox\nWORKER_BACKUPS=1\n',{mode:0o600});
JS
   echo "Save $key offline before restarting the main bot."
   ;;
 save|restore|list)
   exec node --input-type=module - "$@" <<'JS'
import 'dotenv/config';
import {spawnSync} from 'node:child_process';
const result=spawnSync('python3',['server/workerBackup.py',...process.argv.slice(2)],{stdio:'inherit'});
process.exit(result.status ?? 1);
JS
   ;;
 wake) exec python3 server/worker.py wake ;;
 *) echo 'Usage: bash worker.sh setup|pair|wake|save|list|restore FILENAME NEW_DIRECTORY'; exit 2 ;;
esac
