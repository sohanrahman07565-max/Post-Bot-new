#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
if [[ "${1:-}" == "--disconnect" ]]; then
  node --input-type=module -e "import {linkFile} from './server/instabox.ts'; import fs from 'node:fs'; fs.rmSync(linkFile,{force:true})"
  echo 'Previous AI settings will apply after restarting the bot.'
  exit
fi
if node --import dotenv/config -e "process.exit(process.env.BOT_AUTOMATION === '1' ? 0 : 1)"; then
  echo 'Set BOT_AUTOMATION=auto in .env before connecting.'
  exit 1
fi
# Keep both inputs out of the command line, logs and environment.
set +x
read_hidden() {
  local part=""
  REPLY=""
  IFS= read -rsp "$1" REPLY || true
  while IFS= read -rs -t 0.4 part || [[ -n "$part" ]]; do
    if [[ "$part" == ibp_* && "$REPLY" != *"?"* && "$REPLY" != BOX:* ]]; then
      REPLY+="?_token="
    fi
    REPLY+="$part"
    part=""
  done
  echo
}
if [[ "${1:-}" == "--api" ]]; then
  echo 'This may start the selected machine and replaces its private port 11435 token.'
  read_hidden 'Paste InstaBox API key (ibk_, hidden): '
  printf '%s' "$REPLY" | node --input-type=module -e '
    import {configureMachine} from "./server/instabox.ts";
    import fs from "node:fs";
    try { await configureMachine(fs.readFileSync(0,"utf8"),process.argv[1] || ""); }
    catch (err) { console.error(err.message); process.exitCode=1; }
  ' -- "${2:-}"
  exit
fi
read_hidden 'Paste full private link or BOX code once (hidden): '
link="$REPLY"
# A mobile terminal can wrap at ?_ or copy just the clickable origin.
# Only prompt for a separate secret for a recognized InstaBox origin.
flat=$(printf '%s' "$link" | tr -d '[:space:]')
if [[ "$flat" =~ ^(https://11435-[a-zA-Z0-9-]+\.instabox\.(tech|sh))/?(\?[a-zA-Z_=]*)?$ && "$flat" != *ibp_* ]]; then
  origin="${BASH_REMATCH[1]}"
  read_hidden 'Paste the private port token starting with ibp_ (hidden): '
  key=$(printf '%s' "$REPLY" | tr -d '[:space:]')
  case "$key" in
    ibp_*|_token=ibp_*|\?_token=ibp_*|token=ibp_*) ;;
    *) echo 'Expected the port token beginning with ibp_. Settings unchanged.'; exit 1 ;;
  esac
  link="$origin/?_token=${key#*=}"

fi
unset REPLY key flat
printf '%s' "$link" | node --input-type=module -e '
import {linkFile, boxModel, parsePrivateLink} from "./server/instabox.ts";
import fs from "node:fs";
import path from "node:path";
const link = fs.readFileSync(0,"utf8").trim();
let stage = "Link";
let reason = "";
try {
  const {endpoint,token} = parsePrivateLink(link);
  stage = "Private access";
  console.log("Checking private access and model response...");
  const probe = await fetch(endpoint,{method:"POST",redirect:"error",signal:AbortSignal.timeout(15000)});
  if (probe.status !== 401) {
    reason = "HTTP "+probe.status+". Check that machine is running and port 11435 is private.";
    throw Error();
  }
  stage = "Model";
  console.log("Private port verified. Testing Qwen3 4B...");
  const r = await fetch(endpoint, {method:"POST",redirect:"error",signal:AbortSignal.timeout(120000),
    headers:{"Content-Type":"application/json",Authorization:"Bearer "+token},
    body:JSON.stringify({model:boxModel,stream:false,max_tokens:128,
      messages:[{role:"user",content:"Reply only OK. /no_think"}]})});
  if (!r.ok) {
    reason = "HTTP "+r.status+". "+([401,403].includes(r.status)
      ? "Use the latest full private link. Previous tokens expire after rotation."
      : "Check docker ps and docker exec dark-box-ollama ollama list on InstaBox.");
    throw Error();
  }
  reason = "No usable reply from Qwen3. Check docker logs dark-box-ollama on InstaBox.";
  if (!(await r.json()).choices?.[0]?.message?.content?.trim()) throw Error();
  stage = "Saving";
  reason = "Check permissions and free space in your VPS home directory.";
  fs.mkdirSync(path.dirname(linkFile),{recursive:true,mode:0o700});
  const tmp = linkFile+"."+process.pid;
  fs.writeFileSync(tmp,new URL(endpoint).origin+"/?_token="+token,{flag:"wx",mode:0o600});
  fs.renameSync(tmp,linkFile);
  console.log("InstaBox connected. Restart the bot.");
} catch (err) {
  if (stage === "Link") reason = err.message;
  if (!reason) reason = err.name === "TimeoutError" ? "Timed out. Check the machine and retry."
    : "Connection failed. Check DNS, HTTPS and the machine state.";
  console.error(stage + " failed. " + reason + " Settings unchanged.");
  process.exitCode=1;
}'
