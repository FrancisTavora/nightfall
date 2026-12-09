#!/usr/bin/env bash
# Build Nightfall for Chrome, Chromium, Edge, Brave and other Chromium browsers.
#
#   ./build-chrome.sh       → dist/chrome/ (load it unpacked) and dist/nightfall-chrome-<version>.zip
#
# The code is the same as the Firefox add-on; only the manifest (Manifest V3, made from
# manifest.json so the version stays in step) and PNG icons differ.
set -euo pipefail
cd "$(dirname "$0")"

out=dist/chrome
rm -rf "$out"
mkdir -p "$out/icons"
cp icons/icon.svg "$out/icons/"   # the popup header shows it
cp -r src popup "$out/"
rm -f "$out"/src/zz-*.js "$out"/src/.Rhistory

for n in 16 32 48 128; do
  rsvg-convert -w $n -h $n icons/icon.svg -o "$out/icons/icon-$n.png"
done

cat > "$out/src/sw.js" <<'JS'
// Chrome runs the background as a service worker.
importScripts('color.js', 'background.js');
JS

# Chrome injects a given file only once per frame, so the page-world copies of the color
# helpers (Google Docs) need their own file names.
cp src/color.js "$out/src/main-color.js"
cp src/palette.js "$out/src/main-palette.js"

python3 - "$out/manifest.json" <<'PY'
import json, sys
m = json.load(open('manifest.json'))
for cs in m['content_scripts']:
    if cs.get('world') == 'MAIN':
        cs['js'] = [{'src/color.js': 'src/main-color.js', 'src/palette.js': 'src/main-palette.js'}.get(j, j) for j in cs['js']]
icons = {str(n): f'icons/icon-{n}.png' for n in (16, 32, 48, 128)}
perms = [p for p in m['permissions'] if p != '<all_urls>']
c = {
  'manifest_version': 3,
  'name': m['name'],
  'version': m['version'],
  'description': m['description'],
  'icons': icons,
  'permissions': perms,
  'host_permissions': ['<all_urls>'],
  'background': {'service_worker': 'src/sw.js'},
  'content_scripts': m['content_scripts'],
  'action': {'default_icon': icons, 'default_title': m['browser_action']['default_title'],
             'default_popup': m['browser_action']['default_popup']},
  'commands': m['commands'],
  'minimum_chrome_version': '111',
}
json.dump(c, open(sys.argv[1], 'w'), indent=2)
PY

ver=$(python3 -c 'import json; print(json.load(open("manifest.json"))["version"])')
zip="dist/nightfall-chrome-$ver.zip"
rm -f "$zip"
(cd "$out" && zip -qr "../nightfall-chrome-$ver.zip" .)
echo "Built $out and $zip"
