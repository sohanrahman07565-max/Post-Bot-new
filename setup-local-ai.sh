#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
name=dark-local-ai
model=qwen3:4b
command -v docker >/dev/null || { echo "Install Docker first."; exit 1; }
docker info >/dev/null
# Leave room for Telegram and the managed bot containers.
available=$(awk '/^MemAvailable:/ {print int($2/1024)}' /proc/meminfo)
if ! docker container inspect "$name" >/dev/null 2>&1; then
  if (( available < 7168 )); then
    echo "Only ${available} MiB available. This setup needs 7 GiB free. AI settings unchanged."
    exit 1
  fi
  docker run -d --name "$name" --restart unless-stopped \
    --label dark.local-ai=1 --memory=6g --memory-swap=6g --cpu-shares=256 \
    -p 127.0.0.1:11434:11434 -v dark-local-ai:/root/.ollama \
    -e OLLAMA_NO_CLOUD=1 -e OLLAMA_NUM_PARALLEL=1 -e OLLAMA_CONTEXT_LENGTH=32768 \
    -e OLLAMA_KV_CACHE_TYPE=q8_0 -e OLLAMA_FLASH_ATTENTION=1 ollama/ollama
else
  [[ $(docker inspect -f '{{index .Config.Labels "dark.local-ai"}}' "$name") == 1 ]] || {
    echo "Container name already in use. No changes made."; exit 1;
  }
  docker start "$name" >/dev/null
fi
for i in {1..30}; do
  if docker exec "$name" ollama list >/dev/null 2>&1; then break; fi
  sleep 1
done
docker exec "$name" ollama pull "$model"
echo "Checking a local model response before enabling it..."
node --input-type=module - "$model" <<'JS'
import fs from 'node:fs';
const model = process.argv[2];
const r = await fetch('http://127.0.0.1:11434/v1/chat/completions', {
  method:'POST', redirect:'error', headers:{'Content-Type':'application/json'},
  signal:AbortSignal.timeout(120000),
  body:JSON.stringify({model, messages:[{role:'user',content:'Reply only OK. /no_think'}],
    max_tokens:128, tools:[{type:'function',function:{name:'get_time',description:'Read time',
      parameters:{type:'object',properties:{}}}}]})
});
if (!r.ok || !(await r.json()).choices?.[0]?.message?.content?.trim())
  throw Error('Local inference failed. Check docker logs dark-local-ai. Settings unchanged.');
const old = fs.existsSync('.env') ? fs.readFileSync('.env','utf8') : '';
const next = old.replace(/^[ \t]*(?:export[ \t]+)?LOCAL_AI_MODEL[ \t]*=.*$/gm,'').trimEnd();
const tmp = '.env.local-ai-' + process.pid;
fs.writeFileSync(tmp, next + '\nLOCAL_AI_MODEL=' + model + '\n', {mode:0o600,flag:'wx'});
fs.renameSync(tmp,'.env');
console.log('Local AI ready. Restart the main bot.');
JS
