#!/usr/bin/env bash
set -euo pipefail
# Run once on the Linux VPS. Never send the bot source or .env as build context.
if ! command -v docker >/dev/null; then
  apt-get update
  apt-get install -y docker.io
fi
docker info >/dev/null 2>&1 || systemctl start docker
docker build -t dark-team-runner:1 - <<'IMAGE'
FROM node:24-bookworm
RUN apt-get update && apt-get install -y --no-install-recommends python3 python3-venv ffmpeg unzip zip && rm -rf /var/lib/apt/lists/* && python3 -m venv --system-site-packages /opt/python
ENV PATH="/project/.python/bin:/opt/python/bin:${PATH}" PYTHONUNBUFFERED=1 PIP_NO_COLOR=1 NO_COLOR=1 NPM_CONFIG_AUDIT=false NPM_CONFIG_FUND=false
IMAGE
docker run --rm --cpus=0.5 --memory=384m --memory-swap=384m --pids-limit=96 dark-team-runner:1 bash -ec 'node -v; python -V; pip -V'
cd -P "$(dirname "$0")"
if [[ -x "$HOME/.node_video_bot_deps/node-runtime/node_modules/node/bin/node" ]]; then
  export PATH="$HOME/.node_video_bot_deps/node-runtime/node_modules/node/bin:$PATH"
fi
TEST_DOCKER=1 node --test tests/sandbox.test.ts
echo "DARK TEAM PREMIUM BOT · Sandbox ready"
