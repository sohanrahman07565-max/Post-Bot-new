#!/usr/bin/env bash
# Explicitly replace a lost private link. This invalidates the previous token.
set -euo pipefail
set +x
if [[ ${1:-} != --rotate-token ]]; then
  echo 'Use bash instabox-pair.sh --rotate-token to replace the old private link.'
  exit 1
fi
command -v python3 >/dev/null
instabox-port publish 11435 --private --rotate-token | python3 -c '
import re, sys
output = re.sub(r"\x1b\[[0-9;]*m", "", sys.stdin.read())
m = re.search(r"https://11435-([a-zA-Z0-9-]+\.instabox\.(?:tech|sh))/?\?_token=(ibp_[a-zA-Z0-9_-]+)", output)
if not m:
    sys.exit("No private URL found. Verify that the port is private.")
print("Copy the full line below into connect-instabox.sh. Keep it secret.")
print("BOX:"+m[1]+":"+m[2])
'
