#!/usr/bin/env bash
set -euo pipefail
set +x
cd "$(dirname "$0")"
if [[ ${1:-} == --disable ]]; then
  node --input-type=module -e 'import fs from "node:fs"; import {geminiFile} from "./server/adminGemini.ts"; fs.rmSync(geminiFile,{force:true})'
  echo 'Restart the bot to restore your previous AI provider.'
  exit
fi
if node --import dotenv/config -e "process.exit(process.env.BOT_AUTOMATION === '1' ? 0 : 1)"; then
  echo 'Set BOT_AUTOMATION=auto before enabling Gemini.'
  exit 1
fi
echo 'Use a Google AI Studio Free Tier project without billing. Quotas apply.'
echo 'Google may use /ai prompts, voice and tool results for product improvement. Do not submit sensitive data.'
echo 'Business inbox settings stay unchanged. Press Ctrl+C to cancel.'
IFS= read -rsp 'Paste the Gemini API key (hidden): ' key
echo
printf '%s' "$key" | node --input-type=module -e '
  import fs from "node:fs";
  import {enableAdminGemini} from "./server/adminGemini.ts";
  try {
    const model=await enableAdminGemini(fs.readFileSync(0,"utf8"));
    console.log("Bengali tool check passed.",model,"enabled for /ai. Restart the bot.");
  } catch (err) {
    const status=Number(err.status);
    console.error("Setup failed. Previous settings kept.",status === 429 ? "Check free quota." :
      status === 403 ? "Check key permissions and region." : status ? "HTTP "+status : "Check key, network and model availability.");
    process.exitCode=1;
  }'
