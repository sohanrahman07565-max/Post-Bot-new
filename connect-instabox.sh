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
read -rsp 'Paste the private InstaBox link (hidden): ' link
echo
printf '%s' "$link" | node --input-type=module -e '
import {linkFile, boxModel, parsePrivateLink} from "./server/instabox.ts";
import fs from "node:fs";
import path from "node:path";
const link = fs.readFileSync(0,"utf8").trim();
try {
  const {endpoint,token} = parsePrivateLink(link);
  console.log("Checking private access and model response...");
  const probe = await fetch(endpoint,{method:"POST",redirect:"error",signal:AbortSignal.timeout(15000)});
  if (probe.status !== 401) throw Error();
  const r = await fetch(endpoint, {method:"POST",redirect:"error",signal:AbortSignal.timeout(120000),
    headers:{"Content-Type":"application/json",Authorization:"Bearer "+token},
    body:JSON.stringify({model:boxModel,stream:false,max_tokens:128,
      messages:[{role:"user",content:"Reply only OK. /no_think"}]})});
  if (!r.ok || !(await r.json()).choices?.[0]?.message?.content?.trim()) throw Error();
  fs.mkdirSync(path.dirname(linkFile),{recursive:true,mode:0o700});
  const tmp = linkFile+"."+process.pid;
  fs.writeFileSync(tmp,link,{flag:"wx",mode:0o600});
  fs.renameSync(tmp,linkFile);
  console.log("InstaBox connected. Restart the bot.");
} catch {
  console.error("Check the private port 11435 link, machine state and model. Settings unchanged.");
  process.exitCode=1;
}'
