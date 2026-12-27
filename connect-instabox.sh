#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
if [[ "$@" == "--disconnect" ]]; then
  node --input-type=module -e "import {linkFile} from './server/instabox.ts'; import fs from 'node:fs'; fs.rmSync(linkFile,{force:true})"
  echo 'Previous AI settings will apply after restarting the bot.'
  exit
fi
if node --import dotenv/config -e "process.exit(process.env.BOT_AUTOMATION === '1' ? 0 : 1)"; then
  echo 'Set BOT_AUTOMATION=auto in .env before connecting.'
  exit 1
fi
link=""
IFS= read -rsp 'Paste the full private InstaBox link (hidden): ' link || true
# Consume any extra lines from the same paste without echoing the private token.
while IFS= read -rs -t 0.4 more || [[ -n "$more" ]]; do
  link+="$more"
  more=""
done
echo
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
