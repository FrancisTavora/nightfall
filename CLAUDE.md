# CLAUDE.md

Nightfall: a dark-mode browser extension (Firefox first, also Chromium browsers 111+) that only
darkens what is really light, keeps text above a contrast target (4.5:1 default), and recolors
Google Docs/Sheets/Slides canvas drawing calls. Public repo; README.md is the user guide.

## Layout

- `manifest.json`: Firefox manifest (MV2, `browser_action`); the single source of the version
- `src/`: `content.js` (page recoloring), `color.js`/`palette.js` (color math), `cssindex.js`
  (indexes page CSS so only affected elements are re-checked), `canvas-main.js` +
  `main-shadow.js` (page-world hooks), `background.js`
- `popup/`: settings popup; `icons/`: `icon.svg` (PNGs are generated for Chrome)
- `test/`: real-browser tests (Node, WebDriver BiDi, no geckodriver) and fixture pages

## Build, test, release

No package.json and no dependencies to install; tests need Node and Firefox (and Chromium for
the Chrome ones).

```bash
node test/hover-test.mjs; node test/settings-test.mjs; node test/frames-test.mjs; node test/css-change-test.mjs; node test/native-dark-test.mjs
node test/toggle-test.mjs; node test/canvas-toggle-test.mjs; node test/docs-live-test.mjs   # last one needs internet
node test/contrast-audit.mjs                  # text contrast/light backgrounds after heavy.html activity
node test/bench.mjs both --runs=3             # speed on a Gmail-sized page (heavy.html), on vs off
node test/profile.mjs storm                   # Chromium CPU profile of one bench phase
node test/firefox-run.mjs <url> out.png       # screenshot a page with the extension (--off to compare)
./build-chrome.sh                             # dist/chrome/ + dist/nightfall-chrome-<version>.zip (needs rsvg-convert, zip)
node test/chrome-smoke.mjs                    # Chromium checks, after build-chrome.sh
npx web-ext lint --ignore-files 'test/**' 'dist/**' 'release.sh' 'build-chrome.sh' --warnings-as-errors
./release.sh                                  # bumps version, lints, signs an unlisted .xpi via AMO
```

## Notes

- Chrome build = same code, MV3 manifest generated from `manifest.json` by `build-chrome.sh`;
  page-world copies of the color helpers get their own file names there.
- `release.sh` reads AMO keys from `~/.config/nightfall/amo.env` (outside the repo). Never commit
  keys; `dist/`, `*.xpi` and `.amo-upload-uuid` are git-ignored.
- Speed: most cost is forced style recalculation. When only an ancestor's backdrop changed,
  `derive()` recolors descendants from their stored snapshot (no attribute strip, no style
  read); `cssindex.js` `ctxClasses`/`ctxAttrs` mark classes/attributes whose change can
  restyle descendants, which forces real re-reads. Read computed styles by property name
  (`cs.color`), never by dynamic key (`cs[k]`): much slower in Chromium.
- Alt+Shift+D: pages with their own shortcuts (Gmail, Docs) can swallow it before Firefox
  hands it to the add-on, so content.js also catches it (capture phase) and asks background.js;
  `toggleSite()` ignores a second request within 500 ms.
- Docs canvas: `canvas-main.js` logs each canvas's drawing calls since its last full clear and
  replays them when `data-nf-canvas` changes, so toggling repaints without a reload.
