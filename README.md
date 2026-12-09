# Nightfall

A dark-mode extension for Firefox and Chrome/Chromium (also Brave, Edge, Vivaldi, Opera),
built to fix what Dark Reader gets wrong:

- **Only darkens what is really light.** It reads the color each element actually renders
  with, so dark navbars, photos and bright buttons are left alone.
- **Boxes stay visible.** Light shades keep their spacing when darkened (white, #f8f9fa and
  #e8eaed end up as three different darks), borders and ring shadows stay as visible as
  they were, and white cards lifted by a shadow get a slightly lighter surface.
- **Text is always readable.** Text, links, SVG icons and placeholders are checked against
  the background they now sit on and brightened until they pass the contrast you set
  (4.5:1 by default).
- **Google Docs / Sheets / Slides.** These draw each page onto a canvas, which is where
  Dark Reader leaves white pages with invisible text. Nightfall recolors the drawing calls
  themselves: the page and cell shading go dark, text goes light, table borders stay
  visible, and pictures keep their real colors. Turning it on/off or changing a setting
  repaints an open Doc at once.
- Other canvases are sampled: dark ink on a now-dark page, or a mostly white canvas, gets
  inverted.
- Hover/focus colors, shadow DOM, content added later, iframes, `oklch()` colors.
- Sites that are already dark are detected and skipped (pick **On** to force).
- **Invert** mode per site as a fallback for anything that still looks wrong.
- **All sites, or only the ones you pick** (like Dark Reader's site list).
- **Light on the page.** Nightfall indexes the page's own CSS, so a hover, a class change
  or newly loaded CSS only re-checks the elements that rule can actually recolor. It waits
  for render-blocking stylesheets instead of reading every element twice, and a late
  stylesheet is compared with/without itself so only the elements it changed are re-read.

## Install in Firefox

Needs Firefox 140 or newer (Firefox for Android 142).

Temporary (removed when Firefox restarts):

1. Open `about:debugging#/runtime/this-firefox`
2. **Load Temporary Add-on…** → pick `manifest.json` (or `nightfall.xpi`)

Permanent: regular Firefox only installs add-ons signed by Mozilla (free, private,
"unlisted"). One-time: get an API key at https://addons.mozilla.org/developers/addon/api/key/
and save it in `~/.config/nightfall/amo.env`:

```
AMO_JWT_ISSUER=user:…
AMO_JWT_SECRET=…
```

Then for every new version run `./release.sh` (bumps the version, lints, signs) and drag
`dist/nightfall-<version>.xpi` into Firefox. It updates in place and keeps your settings.

## Chrome, Chromium, Brave, Edge, Vivaldi, Opera

Works in any Chromium-based browser, version 111 or newer. The code is the same as the
Firefox version, so everything under [Use](#use) works the same way.

### Install

Chrome only installs add-ons from its own store with one click. Nightfall isn't on the
store, so you load it as an unpacked folder instead. It stays installed when the browser
restarts.

1. Download `nightfall-chrome-<version>.zip` from the
   [releases page](https://github.com/FrancisTavora/nightfall/releases).
2. Unzip it somewhere it can stay, for example `~/Apps/nightfall`. **Don't delete or move
   this folder afterwards**: the browser runs Nightfall from it.
3. Open the extensions page: `chrome://extensions` (Brave: `brave://extensions`, Edge:
   `edge://extensions`, Vivaldi: `vivaldi://extensions`, Opera: `opera://extensions`).
4. Turn on **Developer mode** (a switch in the top right; in Edge it's in the left
   sidebar).
5. Click **Load unpacked** and pick the unzipped folder (the one with `manifest.json`
   directly inside it).

Nightfall starts at once on new and reloaded tabs. Tabs that were already open need a
reload.

### Put the icon on the toolbar

New extensions are hidden behind the puzzle-piece icon. Click the puzzle piece, then the
pin next to Nightfall. Click the moon icon to open the settings (see [Use](#use)).

### Keyboard shortcut

`Alt+Shift+D` turns Nightfall on/off for the current site. If it doesn't work, the
browser or another extension may already use that key. Set another one at
`chrome://extensions/shortcuts` (Brave: `brave://extensions/shortcuts`, and so on).

### Optional settings

Open `chrome://extensions` and click **Details** on Nightfall's card:

- **Site access**: leave it on *On all sites*. If you pick *On click*, the page stays
  light until you click the Nightfall icon on each site.
- **Allow in Incognito**: off by default. Turn it on for dark private windows.
- **Allow access to file URLs**: turn it on to darken local files opened in the browser
  (`file:///…`).

### What it can't change

Browsers don't let extensions change their own pages:

- Settings and other built-in pages (`chrome://…`, `brave://…`, `edge://…`).
- The Chrome Web Store and other extensions' pages.
- The new tab page.
- The built-in PDF viewer. Use the browser's own dark theme for these.

For those the popup says "This page can’t be changed". PDFs inside Google Drive and
Classroom are web pages, so they *are* darkened.

### Update

1. Download the new zip and unzip it over the same folder (replace the files).
2. On `chrome://extensions`, click the circular reload arrow on Nightfall's card.
3. Reload your open tabs.

Your settings are kept, because they're stored in the browser, not in the folder. If you
unzip to a *new* folder and load that instead, remove the old copy first. Settings then
start over.

### Remove

Click **Remove** on Nightfall's card at `chrome://extensions`, then delete the folder.

### Troubleshooting

- **"Disable developer mode extensions" message at startup** (some browsers, mostly
  Edge): click the × or *Keep*. Choosing *Turn off* disables Nightfall until you turn it
  back on at the extensions page.
- **An "Errors" button on the card**: click it to see what went wrong. Please include
  that text when reporting a bug.
- **A page still looks wrong**: in the popup, try **More → Invert** for that site. To
  report it, use **Click the spot…** and paste what it copies into an issue.
- **Nothing happens on any site**: check that Nightfall's switch on its card is on, that
  Site access is *On all sites*, and that the popup's header switch is on.

### Build it yourself

`./build-chrome.sh` makes `dist/chrome/` (load that folder unpacked) and
`dist/nightfall-chrome-<version>.zip`. Only the manifest (Manifest V3) and PNG icons
differ from the Firefox version.

## Test in real Firefox

`node test/firefox-run.mjs <url> out.png` starts a headless Firefox with the extension,
opens the page and saves a screenshot plus any page errors (`--off` for comparison).

- `node test/hover-test.mjs`: hovering must never flash light; icon/photo handling.
- `node test/settings-test.mjs`: popup settings, per-site look, site list, schedule, picker.
- `node test/frames-test.mjs`: see-through frames (Gmail chat) and frames filled by script.
- `node test/css-change-test.mjs`: late CSS, class toggles, injected rules, shadow DOM.
- `node test/perf.mjs [--off] <url>…`: time Nightfall spends on load and while hovering.

Chromium: run `./build-chrome.sh`, then put `NF_BROWSER=chrome` in front of
`firefox-run.mjs`, `hover-test.mjs` or `frames-test.mjs`. `node test/chrome-smoke.mjs`
checks the popup, its settings and the status call in Chromium.

## Use

Click the toolbar icon:

- **On / Off** next to the site name: dark mode for this site. The switch in the header
  turns Nightfall off everywhere. `Alt+Shift+D` does the same as the On/Off for this site.
- **Adjust**: background darkness, brightness, contrast, sepia, grayscale, faint text
  (how hard gray/faded text is brightened: Light fix / Normal / Strong), dim images.
  **Only for <site>** keeps these settings for the current site only.
- **Site list**: darken all sites, or only the ones set to On; every site with its own
  setting, removable with ×.
- **More**: turn on always, with the system dark theme, or on a schedule; Smart or Invert
  for this site; skip sites that are already dark; **Click the spot…** saves a description
  of a broken spot on the page (copied to the clipboard) for bug reports.

Settings apply instantly, without colors fading through.

## Develop

- `test/fixture.html`: test page with the tricky cases (serve the folder, e.g.
  `python3 -m http.server`, and open `/test/fixture.html`; it stubs the extension API).
- Tests (Node + Firefox, no dependencies): `node test/hover-test.mjs`, `settings-test.mjs`,
  `frames-test.mjs`, `css-change-test.mjs`, `native-dark-test.mjs`, `toggle-test.mjs`,
  `canvas-toggle-test.mjs`; `docs-live-test.mjs` (needs internet: a public Google Doc);
  after `./build-chrome.sh`, `node test/chrome-smoke.mjs`.
- Speed: `node test/bench.mjs [ff|cr|both] [--runs=3]` runs a Gmail-sized page
  (`test/heavy.html`) through load, app activity, scrolling, hovering, typing, a new
  stylesheet and opening a conversation, with and without Nightfall;
  `node test/profile.mjs [load|storm|scroll|hover]` shows where the time goes (Chromium).
- `node test/contrast-audit.mjs [page]`: text below the contrast target or left on a light
  background, after the page has been busy.
- `npx web-ext lint --ignore-files 'test/**' 'dist/**' 'release.sh' 'build-chrome.sh' --warnings-as-errors`
- `npx web-ext build --ignore-files 'test/**' 'dist/**' 'release.sh' 'build-chrome.sh'`
