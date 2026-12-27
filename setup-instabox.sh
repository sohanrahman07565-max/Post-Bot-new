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
echo '1/3  Checking persistent storage and starting Ollama'
mountpoint -q /data || { echo 'Missing InstaBox /data disk. Check df -h / /data.'; exit 1; }
store=/data/dark-box-ollama
mkdir -p -m 700 "$store"
[[ ! -L "$store" ]] || { echo 'Unexpected model directory symlink'; exit 1; }
exec 9>"$store/.setup.lock"
flock -n 9 || { echo 'Setup already running'; exit 1; }
df -h / /data
ready() {
  for i in {1..40}; do
    if docker exec "$model" ollama list >/dev/null 2>&1; then return 0; fi
    sleep 1
  done
  echo 'Ollama did not start. Check docker logs dark-box-ollama.'
  return 1
}
check_space() {
  local free
  free=$(df -Pk "$store" | awk 'END {print $4}')
  if (( free < 3 * 1024 * 1024 )); then
    echo 'Need 3 GiB free on /data for a new Qwen3 4B download.'
    exit 1
  fi
}
if docker container inspect "$model" >/dev/null 2>&1; then
  start_owned "$model"
  ready
  mount=$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/root/.ollama"}}{{.Type}}:{{if eq .Type "volume"}}{{.Name}}{{else}}{{.Source}}{{end}}{{end}}{{end}}' "$model")
  case "$mount" in
    volume:dark-box-data)
      # Leave healthy legacy installations alone. Replace only the failed container.
      if ! docker exec "$model" ollama show qwen3:4b >/dev/null 2>&1; then
        check_space
        echo 'Moving future downloads to /data. Keeping the original Docker volume.'
        # Reclaim only the interrupted Qwen3 4B layer, never other models or volumes.
        docker exec "$model" sh -ec 'cd /root/.ollama/models/blobs || exit 0
          rm -f -- sha256-3e4cb1417446*-partial sha256-3e4cb1417446*-partial-[0-9]*'
        docker stop "$model" >/dev/null
        docker rm "$model" >/dev/null
      fi
      ;;
    "bind:$store") ;;
    *) echo 'Unexpected Ollama storage. Nothing removed.'; exit 1 ;;
  esac
else
  check_space
fi
docker network inspect dark-box-net >/dev/null 2>&1 || docker network create dark-box-net
start_owned "$model" --network dark-box-net --memory 6g --mount "type=bind,src=$store,dst=/root/.ollama" \
  -e OLLAMA_NO_CLOUD=1 -e OLLAMA_NUM_PARALLEL=1 -e OLLAMA_CONTEXT_LENGTH=24576 \
  -e OLLAMA_KV_CACHE_TYPE=q8_0 -e OLLAMA_FLASH_ATTENTION=1 ollama/ollama
ready
echo '2/3  Preparing Qwen3 4B'
if ! docker exec "$model" ollama show qwen3:4b >/dev/null 2>&1; then
  docker exec "$model" df -h /root/.ollama
  docker exec "$model" ollama pull qwen3:4b
fi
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
