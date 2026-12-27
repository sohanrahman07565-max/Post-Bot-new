#!/usr/bin/env bash
# Run on the InstaBox Linux machine. No Telegram credentials required.
set -euo pipefail
command -v instabox-port >/dev/null || { echo 'Missing instabox-port. Install it via the InstaBox CLI first.'; exit 1; }
docker info >/dev/null
model=dark-box-ollama
gateway=dark-box-chat
start_owned() {
  local name=$1
  shift
  if docker container inspect "$name" >/dev/null 2>&1; then
    [[ $(docker inspect -f '{{index .Config.Labels "dark.box"}}' "$name") == 1 ]] || {
      echo "Unrelated container already named $name"; exit 1;
    }
    docker start "$name" >/dev/null
  else
    docker run -d --restart unless-stopped --label dark.box=1 --name "$name" "$@"
  fi
}
echo '1/3  Starting Ollama'
docker network inspect dark-box-net >/dev/null 2>&1 || docker network create dark-box-net
start_owned "$model" --network dark-box-net --memory 6g -v dark-box-data:/root/.ollama \
  -e OLLAMA_NO_CLOUD=1 -e OLLAMA_NUM_PARALLEL=1 -e OLLAMA_CONTEXT_LENGTH=24576 \
  -e OLLAMA_KV_CACHE_TYPE=q8_0 -e OLLAMA_FLASH_ATTENTION=1 ollama/ollama
for i in {1..40}; do
  if docker exec "$model" ollama list >/dev/null 2>&1; then break; fi
  sleep 1
done
echo '2/3  Preparing Qwen3 4B'
docker exec "$model" ollama pull qwen3:4b
echo '3/3  Enabling private chat access'
dir="$HOME/.config/dark-box"
mkdir -p "$dir"
cat > "$dir/chat.conf" <<'CONF'
server {
  listen 8080;
  access_log off;
  client_max_body_size 4m;
  location = /v1/chat/completions {
    limit_except POST { deny all; }
    resolver 127.0.0.11 valid=10s;
    set $backend dark-box-ollama;
    proxy_set_header Host localhost;
    proxy_set_header Authorization "";
    proxy_read_timeout 125s;
    proxy_pass http://$backend:11434/v1/chat/completions;
  }
  location / { return 404; }
}
CONF
start_owned "$gateway" --network dark-box-net -p 11435:8080 \
  -v "$dir/chat.conf:/etc/nginx/conf.d/default.conf:ro" nginx:alpine
echo 'Keep this private link secret. Paste it only into connect-instabox.sh on your VPS.'
instabox-port publish 11435 --private
