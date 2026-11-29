# Nightfall

A dark-mode extension for Firefox, built to fix what Dark Reader gets wrong:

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
  visible, and pictures keep their real colors. If you change a setting while a Doc is
  open, reload the tab to repaint the document area.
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

## Install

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

## Test in real Firefox

`node test/firefox-run.mjs <url> out.png` starts a headless Firefox with the extension,
opens the page and saves a screenshot plus any page errors (`--off` for comparison).

- `node test/hover-test.mjs`: hovering must never flash light; icon/photo handling.
- `node test/settings-test.mjs`: popup settings, per-site look, site list, schedule, picker.
- `node test/frames-test.mjs`: see-through frames (Gmail chat) and frames filled by script.
- `node test/css-change-test.mjs`: late CSS, class toggles, injected rules, shadow DOM.
- `node test/perf.mjs [--off] <url>…`: time Nightfall spends on load and while hovering.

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
- `npx web-ext lint --ignore-files 'test/**'`
- `npx web-ext build --ignore-files 'test/**'`
