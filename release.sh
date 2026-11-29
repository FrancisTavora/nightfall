#!/usr/bin/env bash
# Build a Mozilla-signed Nightfall .xpi you can install permanently in regular Firefox.
#
#   ./release.sh            bump the last version number (1.1.0 → 1.1.1), lint, sign
#   ./release.sh 1.2.0      use this version instead
#
# Needs AMO API keys in ~/.config/nightfall/amo.env (never in this folder):
#   AMO_JWT_ISSUER=user:12345:678
#   AMO_JWT_SECRET=abc...
# Get them at https://addons.mozilla.org/developers/addon/api/key/
# Signing is "unlisted": private, not published on the add-ons store.
set -euo pipefail
cd "$(dirname "$0")"

KEYS="$HOME/.config/nightfall/amo.env"
if [[ ! -f "$KEYS" ]]; then
  echo "Missing $KEYS (see the top of this script)." >&2
  exit 1
fi
set -a; source "$KEYS"; set +a
# web-ext reads these, so the secret never appears on a command line or in npx's output
export WEB_EXT_API_KEY="$AMO_JWT_ISSUER" WEB_EXT_API_SECRET="$AMO_JWT_SECRET"

current=$(python3 -c 'import json; print(json.load(open("manifest.json"))["version"])')
if [[ $# -ge 1 ]]; then
  next="$1"
else
  next=$(python3 -c "v='$current'.split('.'); v[-1]=str(int(v[-1])+1); print('.'.join(v))")
fi
python3 - "$next" <<'EOF'
import json, sys
m = json.load(open('manifest.json'))
m['version'] = sys.argv[1]
with open('manifest.json', 'w') as f:
    json.dump(m, f, indent=2)
    f.write('\n')
EOF
echo "Version $current → $next"

npx --yes web-ext@8 lint --ignore-files 'test/**' 'dist/**' 'release.sh' 'build-chrome.sh' --warnings-as-errors

npx --yes web-ext@8 sign --channel=unlisted \
  --ignore-files 'test/**' 'dist/**' 'release.sh' 'build-chrome.sh' \
  --artifacts-dir=dist

signed=$(ls -t dist/*.xpi | head -1)
cp "$signed" "dist/nightfall-$next.xpi"
echo
echo "Signed: $(pwd)/dist/nightfall-$next.xpi"
echo "Install/update: drag it into a Firefox window (or File > Open File) and click Add."
