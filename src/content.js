'use strict';
// Nightfall content script.
//
// "Smart" mode reads the colors each element actually renders with (computed style),
// decides new colors, and applies them through generated rules keyed by data-nf*
// attributes. Key ideas:
//  - Only backgrounds that are really light get darkened; dark and vivid ones stay.
//  - Light shades keep their spacing when darkened, so nested boxes stay distinguishable.
//  - Text, icons and borders are changed only when they would be hard to see on the
//    background they now sit on (contrast check against the real composited backdrop).
//  - Canvases (Google Docs/Sheets) are sampled and inverted when they hold dark ink
//    on a now-dark page, or are mostly white.
//  - Our rules live in the first-declared cascade layer, so our !important beats the
//    page's !important regardless of selector specificity.
(() => {
  if (window.__nightfallLoaded) return;
  window.__nightfallLoaded = true;

  const api = globalThis.browser ?? globalThis.chrome;
  // Chrome holds content scripts to the page's cross-site rules, so reading another site's
  // file from here only fails noisily: ask the background worker straight away.
  // (Newer Chrome also has `browser`, so test for a Chrome-only API.)
  const PAGE_CORS = !!globalThis.chrome?.dom;
  const CR_DOM = !('openOrClosedShadowRoot' in Element.prototype) ? globalThis.chrome?.dom ?? null : null;
  const C = NFColor;
  const DOC = document;
  const IS_TOP = window === window.top;
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const WHITE = { r: 255, g: 255, b: 255, a: 1 };

  // Keep in sync with popup/popup.js.
  const THEME_KEYS = ['darkness', 'contrast', 'dimImages', 'brightness', 'pageContrast', 'sepia', 'grayscale'];
  const DEFAULTS = { enabled: true, scope: 'all', auto: 'always', timeFrom: '19:00', timeTo: '07:00',
    skipDark: true, darkness: 60, contrast: 4.5, dimImages: false, brightness: 100, pageContrast: 100,
    sepia: 0, grayscale: 0, sites: {}, shortcut: 'Alt+Shift+D' };

  const SKIP = new Set(['SCRIPT', 'STYLE', 'LINK', 'META', 'HEAD', 'TITLE', 'NOSCRIPT', 'TEMPLATE',
    'BR', 'WBR', 'BASE', 'PARAM', 'SOURCE', 'TRACK', 'VIDEO', 'AUDIO', 'IFRAME',
    'EMBED', 'OBJECT', 'script', 'style', 'foreignObject']);
  const SVG_SHAPES = new Set(['path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon',
    'text', 'tspan', 'textPath', 'use']);
  const WATCHED_ATTRS = ['class', 'style', 'hidden', 'disabled', 'checked', 'selected', 'open',
    'aria-selected', 'aria-expanded', 'aria-checked', 'aria-pressed', 'aria-current', 'data-state',
    'src', 'srcset', 'href'];
  const SIDES = ['top', 'right', 'bottom', 'left'];

  // Time spent, for test/perf.mjs (the page asks with a 'nightfall-stats' event).
  const STATS = { run: 0, sync: 0, items: 0, batches: 0, repass: 0, rescan: 0, rescanChanged: 0, targets: 0, derived: 0, underived: 0 };
  DOC.addEventListener('nightfall-stats', () => {
    const r = {};
    for (const k in STATS) r[k] = Math.round(STATS[k]);
    r.rules = rules.length;
    if (IDX) { Object.assign(r, IDX.stats()); r.complete = indexComplete(); }
    DOC.documentElement.setAttribute('data-nf-stats', JSON.stringify(r));
  });

  let cfg = { ...DEFAULTS };
  let th = {};                  // effective look for this site (global, or its own theme)
  function computeTheme() {
    const own = (host && cfg.sites[host]?.theme) || null;
    th = {};
    for (const k of THEME_KEYS) th[k] = own && own[k] !== undefined ? own[k] : cfg[k];
  }
  const out = (c) => C.css(P.tone(c));
  let host = IS_TOP ? location.hostname : null;
  computeTheme();
  let mode = 'off';           // 'smart' | 'filter' | 'off'
  let nativeDark = false;
  let BASE = { r: 24, g: 26, b: 29, a: 1 };

  // ---------- stylesheet management ----------
  const styleEls = new Map();       // <style> → the document / shadow root it belongs to
  const shadowRoots = new Set();
  let baseCss = '';
  let rules = [];
  let tokens = new Map();
  let nextId = 1;

  function layer(css) { return `@layer nightfall{${css}}`; }

  // Per document / shadow root: a base sheet, then a sheet with the per-color rules
  // (kept apart so the color rules alone can be switched off to see the page's colors).
  const tokSheets = new Map();      // root → <style> holding the color rules

  function makeStyle(root) {
    const base = DOC.createElement('style');
    base.className = 'nightfall-style';
    base.textContent = layer(baseCss);
    const tok = DOC.createElement('style');
    tok.className = 'nightfall-style';
    // The document gets every color rule. A shadow root only gets the rules its own
    // elements use (copying all of them into each of hundreds of roots, and adding each
    // new rule to all of them, is what made pages like Reddit slow).
    if (root === DOC) tok.textContent = rules.map(layer).join('');
    else {
      const used = new Set();
      for (const el of root.querySelectorAll('[data-nf],[data-nf-b],[data-nf-a]')) {
        for (const a of TOK_ATTRS) { const id = el.getAttribute(a); if (id) used.add(id); }
      }
      tok.textContent = [...used].map((id) => ruleOf.get(id)).filter(Boolean).map(layer).join('');
      rootRules.set(root, used);
    }
    const parent = root === DOC ? (DOC.head && DOC.head.firstChild ? DOC.head : DOC.documentElement) : root;
    const first = root === DOC ? (DOC.head && DOC.head.firstChild) || DOC.documentElement.firstChild : root.firstChild;
    parent.insertBefore(base, first);
    parent.insertBefore(tok, base.nextSibling);
    styleEls.set(base, root);
    styleEls.set(tok, root);
    tokSheets.set(root, tok);
  }

  const TOK_ATTRS = ['data-nf', 'data-nf-b', 'data-nf-a'];
  let ruleOf = new Map();        // token id → its rule
  let rootRules = new WeakMap(); // shadow root → Set of token ids its sheet has

  function addRule(rule, id) {
    rules.push(rule);
    ruleOf.set(id, rule);
    const st = tokSheets.get(DOC);
    try { st?.sheet.insertRule(layer(rule), st.sheet.cssRules.length); } catch { /* sheet gone; watchdog rebuilds */ }
  }

  // An element inside a shadow root got a token: make sure that root has its rule.
  function ruleIn(el, id) {
    const root = el.getRootNode();
    if (root === DOC || !(root instanceof ShadowRoot)) return;
    const used = rootRules.get(root);
    if (!used || used.has(id)) return;
    used.add(id);
    const st = tokSheets.get(root);
    try { st?.sheet.insertRule(layer(ruleOf.get(id)), st.sheet.cssRules.length); } catch { /* rebuilt by watchdog */ }
  }

  function token(kind, decl) {
    const key = kind + '|' + decl;
    let id = tokens.get(key);
    if (id === undefined) {
      id = (nextId++).toString(36);
      tokens.set(key, id);
      const body = decl.split(';').map((d) => d + '!important').join(';');
      if (kind === 'e') addRule(`[data-nf="${id}"]{${body}}`, id);
      else if (kind === 'b') addRule(`[data-nf-b="${id}"]::before{${body}}`, id);
      else addRule(`[data-nf-a="${id}"]::after{${body}}`, id);
    }
    return id;
  }

  // Re-insert our style if the page wiped it (SPAs replacing <head>, document.write ...).
  function watchdog() {
    const redo = new Set();
    for (const [st, root] of styleEls) if (!st.isConnected) redo.add(root);
    for (const root of redo) {
      for (const [st, r] of [...styleEls]) if (r === root) { st.remove(); styleEls.delete(st); }
      tokSheets.delete(root);
      if (root === DOC || root.host?.isConnected) makeStyle(root);
    }
  }

  function baseRules() {
    const bg = out(BASE);
    // !important: a page that declares `color-scheme: light` would otherwise keep it, and a
    // see-through frame whose scheme differs from the page around it is painted solid
    // white by the browser (Gmail's chat list).
    let css = `:root{color-scheme:dark!important}` +
      // While we re-read an element, nothing inside it may animate (see processBatch).
      `[data-nf-m],[data-nf-m]::before,[data-nf-m]::after,[data-nf-scan],[data-nf-scan] *,` +
      `[data-nf-scan] *::before,[data-nf-scan] *::after,:host([data-nf-scan]) *,` +
      `:host([data-nf-scan]) *::before,:host([data-nf-scan]) *::after{transition:none!important}` +
      `[data-nf-inv]{filter:invert(0.9) hue-rotate(180deg)!important}` +
      `::selection{background-color:#35577f!important;color:#fff!important}` +
      `::placeholder{color:#8f959c!important;opacity:1!important}`;
    if (IS_TOP) {
      css += `:root{background-color:${bg}!important;scrollbar-color:#474b52 ${bg}}` +
        `:root:not([data-nf-ready]) body{background-color:${bg}!important}`;
    }
    // Not <picture>: a filter there re-anchors an absolutely positioned <img> inside it
    // to the zero-sized <picture>, which makes the image vanish (Shopee).
    if (th.dimImages) css += `img,video{filter:brightness(0.82) contrast(1.05)}`;
    return css;
  }

  const FILTER_CSS =
    `:root{filter:invert(0.92) hue-rotate(180deg)!important;background-color:#fff!important}` +
    `img,video,picture,canvas,embed,object,svg image,[style*="background-image"]{filter:invert(1) hue-rotate(180deg)!important}`;

  // ---------- color decisions (rules live in palette.js) ----------
  const P = NFPalette;
  function setupPalette() {
    P.setup(th.darkness, { brightness: th.brightness, contrast: th.pageContrast, sepia: th.sepia, grayscale: th.grayscale });
    BASE = P.base;
  }
  const mapBg = (c) => P.mapBg(c);
  const fixFg = (c, bg, minC) => P.fixFg(c, bg, minC);
  const fixLine = (c, bg, origBg) => P.fixLine(c, bg, origBg);

  function mapColorsIn(str, fn) {
    let changed = false;
    let first = null;
    const res = str.replace(C.TOKEN_RE, (m) => {
      const c = C.parse(m);
      if (!c) return m;
      const n = fn(c) || (P.toneOn ? c : null);
      if (!n) return m;
      if (!first) first = n;
      if (P.toneOn || !C.same(n, c)) changed = true;
      return out(n);
    });
    return { out: res, changed, first };
  }

  // ---------- per-element analysis ----------
  // INFO: element → { bg: new composited backdrop, ob: original composited backdrop, d: decl key }
  let INFO = new WeakMap();
  let svgBg = new WeakMap();

  function parentOf(el) {
    return el.assignedSlot || el.parentElement || el.parentNode?.host || null;
  }

  function rootInfo() {
    return { bg: BASE, ob: WHITE };
  }

  function infoOf(el) {
    if (!el) return rootInfo();
    let info = INFO.get(el);
    if (info) return info;
    // Ancestor not processed yet: compute its backdrop on the fly (mapping is idempotent).
    const p = infoOf(parentOf(el));
    if (IS_TOP && el === DOC.documentElement) {
      info = { bg: BASE, ob: WHITE };
    } else {
      const raw = C.parse(getComputedStyle(el).backgroundColor);
      info = raw && raw.a > 0
        ? { bg: C.blend(mapBg(raw), p.bg), ob: C.blend(raw, p.ob) }
        : { bg: p.bg, ob: p.ob };
    }
    INFO.set(el, info);
    return info;
  }

  function svgRootOf(el) {
    let r = el;
    while (r.ownerSVGElement) r = r.ownerSVGElement;
    return r;
  }

  // Shared logic for an element or one of its pseudo-elements. Returns decl list + backdrop.
  function colorsFor(cs, parent, isRoot, elForCard) {
    const decl = [];
    let bg = parent.bg, ob = parent.ob;

    const bgS = cs.backgroundColor;
    const bi = cs.backgroundImage;
    if (isRoot) {
      bg = BASE;
      const raw = C.parse(bgS);
      ob = raw && raw.a > 0 ? C.blend(raw, WHITE) : WHITE;
    } else {
      const raw = C.parse(bgS);
      const mi = cs.maskImage;
      if (raw && raw.a > 0 && mi && mi !== 'none') {
        // Icon drawn as a mask (`mask: url(close.svg); background: currentColor`): the
        // background color is the icon's color, so it must stand out like text does.
        const n = fixFg(raw, bg, th.contrast) || (P.toneOn ? raw : null);
        if (n) decl.push(`background-color:${out(n)}`);
      } else if (raw && raw.a > 0) {
        let n = mapBg(raw);
        // White card on white page lifted by a shadow: give it a slightly lighter surface.
        if (elForCard && n.a >= 0.9 && C.contrast(C.blend(raw, ob), ob) < 1.05 &&
            cs.boxShadow !== 'none' && !C.same(n, raw)) {
          const h = C.toHsl(n);
          n = C.fromHsl(h.h, h.s, h.l + 0.035, n.a);
        }
        if (P.toneOn || !C.same(n, raw)) decl.push(`background-color:${out(n)}`);
        bg = C.blend(n, bg);
        ob = C.blend(raw, ob);
      }
      if (bi && bi !== 'none' && bi.includes('gradient')) {
        const r = mapColorsIn(bi, mapBg);
        if (r.changed) decl.push(`background-image:${r.out}`);
        if (r.first && !(raw && raw.a > 0)) bg = C.blend(r.first, bg);
      }
    }

    const colS = cs.color;
    const col = C.parse(colS);
    const nc = fixFg(col, bg, th.contrast) || (P.toneOn && col?.a ? col : null);
    if (nc) decl.push(`color:${out(nc)}`);
    const tfc = cs.getPropertyValue('-webkit-text-fill-color');
    if (tfc && tfc !== colS) {
      const tc = C.parse(tfc);
      const n = fixFg(tc, bg, th.contrast) || (P.toneOn && tc?.a ? tc : null);
      if (n) decl.push(`-webkit-text-fill-color:${out(n)}`);
    }

    // Most elements have no border at all: one read instead of twelve.
    const bst = cs.borderStyle;
    const bc = bst === 'none' ? '' : cs.borderColor;
    if (bst !== 'none') for (const side of SIDES) {
      if (cs.getPropertyValue(`border-${side}-style`) === 'none') continue;
      if (parseFloat(cs.getPropertyValue(`border-${side}-width`)) === 0) continue;
      const bc0 = C.parse(cs.getPropertyValue(`border-${side}-color`));
      const n = fixLine(bc0, parent.bg, parent.ob) || (P.toneOn && bc0?.a ? bc0 : null);
      if (n) decl.push(`border-${side}-color:${out(n)}`);
    }

    if (cs.outlineStyle !== 'none' && parseFloat(cs.outlineWidth) > 0) {
      const oc = C.parse(cs.outlineColor);
      const n = fixLine(oc, parent.bg, parent.ob) || (P.toneOn && oc?.a ? oc : null);
      if (n) decl.push(`outline-color:${out(n)}`);
    }

    const sh = cs.boxShadow;
    if (sh && sh !== 'none') {
      const r = mapColorsIn(sh, (c) => (C.lum(c) > 0.3 ? fixLine(c, parent.bg, parent.ob) : null));
      if (r.changed) decl.push(`box-shadow:${r.out}`);
    }

    return { decl, bg, ob, k: keyOf(bgS, colS, bc, sh, bi) };
  }

  // A copy of the computed values colorsFor() reads, with the same interface. Kept per
  // element so that, when only what is behind an element changed (its row got a hover or
  // selected color), its colors can be worked out again without touching the page: no
  // attribute changes, no style recalculation (see derive()).
  // Only what colorsFor() can read: which values it reads depends on the element's own
  // values (border and outline style), never on the backdrop, so a snapshot read the
  // same way is complete. Written out property by property: a computed style read by a
  // dynamic key (cs[k]) is much slower than by name.
  function snap(cs) {
    const s = {
      backgroundColor: cs.backgroundColor, backgroundImage: cs.backgroundImage,
      maskImage: cs.maskImage, boxShadow: cs.boxShadow, color: cs.color,
      borderStyle: cs.borderStyle, borderColor: '', outlineStyle: cs.outlineStyle,
      outlineWidth: '0px', outlineColor: '', p: null, getPropertyValue: snapGet,
    };
    const p = { '-webkit-text-fill-color': cs.getPropertyValue('-webkit-text-fill-color') };
    if (s.borderStyle !== 'none') {
      s.borderColor = cs.borderColor;
      for (const side of SIDES) {
        const st = cs.getPropertyValue(`border-${side}-style`);
        p[`border-${side}-style`] = st;
        if (st === 'none') continue;
        const w = cs.getPropertyValue(`border-${side}-width`);
        p[`border-${side}-width`] = w;
        if (parseFloat(w) !== 0) p[`border-${side}-color`] = cs.getPropertyValue(`border-${side}-color`);
      }
    }
    if (s.outlineStyle !== 'none') { s.outlineWidth = cs.outlineWidth; s.outlineColor = cs.outlineColor; }
    s.p = p;
    return s;
  }
  function snapGet(n) { return this.p[n] ?? ''; }
  // What an element passes down by inheritance that its descendants' colors depend on.
  const inheritKey = (s) => s.color + '|' + s.p['-webkit-text-fill-color'];

  function analyze(el) {
    const isSvg = el.namespaceURI === SVG_NS;
    const pEl = parentOf(el);
    const parent = infoOf(pEl);
    const isRoot = IS_TOP && el === DOC.documentElement;
    const cs = getComputedStyle(el);
    let res;

    const tag = el.tagName;
    let inv; // true/false: set/clear the invert filter; undefined: leave as is
    // Plain HTML elements keep a snapshot of their own colors (see derive()).
    const s = !isSvg && !isRoot && tag !== 'IMG' && tag !== 'CANVAS' ? snap(cs) : null;
    if (isSvg && tag !== 'svg') {
      res = { decl: [], bg: parent.bg, ob: parent.ob };
      if (SVG_SHAPES.has(tag)) analyzeSvgShape(el, cs, parent, res.decl);
      else if (tag === 'image') inv = pictureInv(el, el.href?.baseVal || el.getAttribute('href'));
    } else {
      res = colorsFor(s || cs, parent, isRoot, true);
      if (tag === 'IMG') inv = pictureInv(el, el.currentSrc || el.src);
    }
    // Shops blend product photos into a light-gray tile (`mix-blend-mode: multiply`, Amazon);
    // on the now-dark tile that turns the photo black. Show it as it is instead.
    let blend = false;
    if (!isSvg) {
      const mb = cs.mixBlendMode;
      if (mb === 'multiply' || mb === 'darken' || mb === 'color-burn') { res.decl.push('mix-blend-mode:normal'); blend = true; }
    }
    // k: the page's own colors, to tell whether a re-read element really changed.
    const info = { bg: res.bg, ob: res.ob, d: res.decl.join(';'), k: res.k ?? 0 };
    INFO.set(el, info);

    let before = null, after = null;
    if (!isSvg && tag !== 'IMG') {
      const urls = [];
      // Reading pseudo-element styles is the most expensive part; skip it when no rule on
      // the page can give this element a colored or image ::before/::after.
      let ps = null;
      if (!pseudoKnown || IDX.hasPseudo(el)) {
        ps = [];
        before = pseudo(el, '::before', res, urls, ps);
        after = pseudo(el, '::after', res, urls, ps);
      }
      // Icon drawn as a background / generated image (toolbar sprites): dark icons
      // would disappear on the dark page.
      const u = cssUrl(cs.backgroundImage);
      if (u) urls.push(spriteKey(u, cs, el));
      if (urls.length && tag !== 'CANVAS') inv = iconInv(el, urls);
      // A big light picture behind the page (Gmail themes, hero banners): light text on
      // it is hard to read, so lay a dark tint over it (the picture's own layer only).
      if (u && !inv && !cs.backgroundImage.includes(',')) {
        const dim = wallDim(u, el);
        if (dim) res.decl.push(`background-image:linear-gradient(rgba(0,0,0,${dim}),rgba(0,0,0,${dim})),${cs.backgroundImage}`);
      }
      // Pictures need a real look (and maybe a fetch); everything else can be derived.
      if (s && !u && !urls.length) {
        info.s = s;
        info.ps = ps;          // [before, after] snapshots (null: none), or null: not colored
        info.blend = blend;
        const pi = pEl && INFO.get(pEl);
        info.pk = pi?.s ? inheritKey(pi.s) : null;
      }
    }
    if (tag === 'CANVAS') queueCanvas(el);
    return { el, e: res.decl.join(';'), b: before, a: after, bg: res.bg, inv };
  }

  // Colors for an element whose own styles are known not to have changed, from its
  // snapshot: only its backdrop (or what it inherits) may differ. null: needs a real read.
  function derive(el) {
    const old = INFO.get(el);
    if (!old?.s || old.pk === null) return null;
    const pEl = parentOf(el);
    const pi = pEl && INFO.get(pEl);
    if (!pi?.s || inheritKey(pi.s) !== old.pk) return null; // inherited color changed
    const res = colorsFor(old.s, pi, false, true);
    if (old.blend) res.decl.push('mix-blend-mode:normal');
    const info = { bg: res.bg, ob: res.ob, d: res.decl.join(';'), k: old.k, s: old.s, ps: old.ps, blend: old.blend, pk: old.pk };
    INFO.set(el, info);
    let before = null, after = null;
    if (old.ps) {
      if (old.ps[0]) { const r = colorsFor(old.ps[0], res, false, false); before = r.decl.length ? r.decl.join(';') : null; }
      if (old.ps[1]) { const r = colorsFor(old.ps[1], res, false, false); after = r.decl.length ? r.decl.join(';') : null; }
    } else {
      // Pseudo-elements weren't read (no rule colors them): keep what they have.
      before = el.getAttribute('data-nf-b') !== null ? undefined : null;
      after = el.getAttribute('data-nf-a') !== null ? undefined : null;
    }
    return { el, e: info.d, b: before, a: after, bg: res.bg, inv: undefined };
  }

  // A number summing up the page's own colors for an element (to spot changes cheaply).
  function rawKey(cs) {
    const bst = cs.borderStyle;
    return keyOf(cs.backgroundColor, cs.color, bst === 'none' ? '' : cs.borderColor, cs.boxShadow, cs.backgroundImage);
  }

  function keyOf(bg, col, bc, sh, bi) {
    const s = bg + '|' + col + '|' + bc + '|' + sh + '|' + bi;
    let h = 0x811c9dc5;
    for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
    return h;
  }

  function pseudo(el, which, info, urls, snaps) {
    const ps = getComputedStyle(el, which);
    const content = ps.content;
    if (!content || content === 'none' || content === 'normal') { snaps.push(null); return null; }
    const u = cssUrl(content) || cssUrl(ps.backgroundImage);
    if (u) urls.push(u);
    const s = snap(ps);
    snaps.push(s);
    const r = colorsFor(s, info, false, false);
    return r.decl.length ? r.decl.join(';') : null;
  }

  // ---------- pictures and icon images ----------
  // We can't see inside an image from its styles, so we fetch it once, shrink it and
  // look at the pixels:
  //   'ink'   dark single-color artwork on transparency (icons, logos) → invert,
  //           otherwise it disappears on the dark page
  //   'light' almost entirely white/near-white (diagram, frame, scanned page). Inverted
  //           only in Docs/Slides, where such images sit behind light-on-dark text;
  //           elsewhere a white-background photo is left alone
  //   'keep'  everything else (photos, colorful art)
  let verdicts = new Map();      // url → verdict
  const lums = new Map();        // url → average lightness of the picture (0..1)
  const wallWait = new Set();    // urls of big pictures waiting for their lightness
  let waiting = new Map();       // url → Set of elements to re-check when the verdict arrives
  let fetching = 0;
  const fetchQueue = [];
  let pixelReader = null;

  function cssUrl(v) {
    if (!v || v === 'none' || v.includes('gradient')) return null;
    const m = /^url\("?([^")]+)"?\)/.exec(v);
    return m ? m[1] : null;
  }

  // A CSS sprite (one big image, a different piece shown per icon: Amazon's logo) must be
  // judged on the piece that shows, not the whole sheet. The piece is encoded in the key.
  const CROP = '#nf-crop=';
  function spriteKey(url, cs, el) {
    const pos = cs.backgroundPosition;
    if (!/-\d/.test(pos) || cs.backgroundImage.includes(',')) return url;
    const p = pos.split(' ').map(parseFloat);
    if (!/^-?[\d.]+px -?[\d.]+px$/.test(pos)) return url;
    const size = cs.backgroundSize;
    let bw = 0, bh = 0;
    if (size !== 'auto' && size !== 'auto auto') {
      const m = /^([\d.]+)px(?: (auto|[\d.]+px))?$/.exec(size);
      if (!m) return url;
      bw = +m[1];
      bh = m[2] && m[2] !== 'auto' ? parseFloat(m[2]) : 0;
    }
    const w = el.clientWidth, h = el.clientHeight;
    if (!w || !h) return url;
    return `${url}${CROP}${-p[0]},${-p[1]},${w},${h},${bw},${bh}`;
  }

  // How much to darken a big background picture: 0 (leave it) up to 0.75.
  function wallDim(url, el) {
    const w = el.clientWidth, h = el.clientHeight;
    if (w < 300 || h < 200 || w * h < innerWidth * innerHeight * 0.15) return 0;
    if (verdictFor(url, el) === undefined) { wallWait.add(url); return 0; } // re-read later
    const L = lums.get(url);
    if (L === undefined || L < 0.35) return 0;
    return Math.min(0.75, 1 - 0.22 / L).toFixed(2);
  }

  function verdictFor(url, el) {
    if (!url) return 'keep';
    const v = verdicts.get(url);
    if (v !== undefined) return v;
    let set = waiting.get(url);
    if (!set) {
      waiting.set(url, set = new Set());
      fetchQueue.push({ url, el });
      pumpFetches();
    }
    set.add(el);
    return undefined;
  }

  function pumpFetches() {
    while (fetching < 4 && fetchQueue.length) {
      const { url, el } = fetchQueue.shift();
      fetching++;
      inspectImage(url, el).catch(() => 'keep').then((v) => {
        fetching--;
        if (verdicts.size > 3000) verdicts.clear();
        verdicts.set(url, v);
        const els = waiting.get(url);
        waiting.delete(url);
        const wall = wallWait.delete(url) && (lums.get(url) ?? 0) >= 0.35;
        if (els && (v !== 'keep' || wall) && mode === 'smart') for (const el of els) if (el.isConnected) enqueue(el, false);
        pumpFetches();
      });
    }
  }

  function readPixels(src, N) {
    if (!pixelReader) {
      const cv = DOC.createElement('canvas');
      cv.width = cv.height = N;
      pixelReader = cv.getContext('2d', { willReadFrequently: true });
    }
    const cv = pixelReader.canvas;
    if (cv.width < N) cv.width = cv.height = N;
    pixelReader.clearRect(0, 0, N, N);
    pixelReader.drawImage(src, 0, 0, N, N);
    return pixelReader.getImageData(0, 0, N, N).data;
  }

  async function inspectImage(url, el) {
    // An <img> that is already decoded and same-origin (blob: pages in PDF viewers) can be
    // read directly; otherwise (cross-origin: the canvas would be tainted) fetch a copy.
    if (el?.tagName === 'IMG' && el.complete && el.naturalWidth) {
      try { return C.classifyPixels(readPixels(el, 48)); } catch { /* tainted: fetch below */ }
    }
    let crop = null;
    const ci = url.indexOf(CROP);
    if (ci >= 0) {
      crop = url.slice(ci + CROP.length).split(',').map(Number);
      url = url.slice(0, ci);
    }
    const abs = new URL(url, DOC.baseURI).href;
    let res = null;
    const foreign = PAGE_CORS && /^https?:/.test(abs) && new URL(abs).origin !== location.origin;
    if (!foreign) {
      try { res = await fetch(abs, { credentials: 'include', cache: 'force-cache' }); } catch { /* blocked */ }
    }
    if (!res || !res.ok) {
      // The picture's site doesn't let pages read it: the add-on's background page can.
      let r = null;
      try { r = await api.runtime.sendMessage({ type: 'img-info', url: abs, crop }); } catch { /* ignore */ }
      if (!r) return 'keep';
      if (r.svg) return svgVerdict(r.svg);
      if (!crop && r.lum !== undefined) lums.set(url, r.lum);
      return r.v;
    }
    const blob = await res.blob();
    const N = 48;
    if (crop) {
      try {
        const full = await createImageBitmap(blob);
        const [x, y, w, h, bw, bh] = crop;
        // Scale from CSS pixels (background-size) to the image's own pixels.
        const sx = bw ? full.width / bw : 1;
        const sy = bh ? full.height / bh : sx;
        const cut = await createImageBitmap(full, x * sx, y * sy, Math.max(1, w * sx), Math.max(1, h * sy),
          { resizeWidth: N, resizeHeight: N, resizeQuality: 'medium' });
        full.close?.();
        const d = readPixels(cut, N);
        cut.close?.();
        return C.classifyPixels(d);
      } catch { /* not a bitmap (SVG): judge the whole file below */ }
    }
    let bmp;
    try {
      bmp = await createImageBitmap(blob, { resizeWidth: N, resizeHeight: N, resizeQuality: 'low' });
    } catch {
      // SVG files don't decode this way; the background page can draw them.
      const text = await blob.text();
      if (!/<svg[\s>]/i.test(text)) return 'keep';
      if (text.length < 3e6 && !PAGE_CORS) {
        try {
          const v = await api.runtime.sendMessage({ type: 'svg-verdict', svg: text });
          if (v) return v;
        } catch { /* fall through to reading the colors in the file */ }
      }
      return svgVerdict(text);
    }
    const d = readPixels(bmp, N);
    bmp.close?.();
    let sum = 0, n = 0;
    for (let i = 0; i < d.length; i += 4) {
      const a = d[i + 3] / 255;
      if (a < 0.1) continue;
      sum += a * (d[i] + d[i + 1] + d[i + 2]) / 765; n += a;
    }
    if (lums.size > 3000) lums.clear();
    lums.set(url, n ? sum / n : 0);
    return C.classifyPixels(d);
  }

  function svgVerdict(text) {
    if (/<image[\s>]/i.test(text)) return 'keep';
    const cols = text.match(/#[0-9a-f]{3,8}\b|rgba?\([^)]*\)/gi) || [];
    for (const t of cols) {
      const c = C.parse(t.toLowerCase());
      if (!c || c.a === 0) continue;
      const sat = Math.max(c.r, c.g, c.b) - Math.min(c.r, c.g, c.b);
      if ((c.r + c.g + c.b) / 765 >= 0.45 || sat >= 70) return 'keep';
    }
    return 'ink'; // only dark colors, or none at all (SVG default is black)
  }

  // <img> / SVG <image>. Docs and Slides place a document's pictures as SVG <image>s
  // underneath the text they draw, so paper-like ones are flipped there too.
  function pictureInv(el, url) {
    if (!url) return false;
    const docPicture = canvasHooked && el.tagName === 'image';
    if (docPicture) {
      const v = verdictFor(url, el);
      return v === undefined ? undefined : v !== 'keep';
    }
    // Otherwise only icons and logos matter (never re-fetch a page's photos), which needs
    // the displayed size. Measuring now would force a layout in the middle of page load,
    // so it's done right after the browser's next layout instead.
    const known = verdicts.get(url);
    if (known === 'keep' && !PAGE_VIEWER) return false;
    imgPending.add(el);
    if (!imgTimer) imgTimer = requestAnimationFrame(() => { imgTimer = setTimeout(checkImgs, 0); });
    return undefined;
  }

  let imgPending = new Set();
  let imgTimer = 0;

  function checkImgs() {
    imgTimer = 0;
    const list = [...imgPending];
    imgPending = new Set();
    if (mode !== 'smart') return;
    for (const el of list) {
      if (!el.isConnected) continue;
      const url = el.currentSrc || el.src;
      if (!url) continue;
      const r = el.getBoundingClientRect();
      if (!r.width || !r.height) continue; // not laid out yet; its load event re-checks
      const icon = r.width <= 64 && r.height <= 64;
      const logo = r.width <= 360 && r.height <= 80 && /^data:|\.(svg|png|gif)([?#]|$)/i.test(url);
      // PDF / document viewers show each page as a big picture of white paper.
      const page = PAGE_VIEWER && r.width >= 250 && r.height >= 250;
      let inv = false;
      if (page) {
        const pv = pageVerdict(el);
        if (pv !== undefined) { setTok(el, 'data-nf-inv', pv ? '' : null); continue; }
        if (el.tagName === 'IMG' && !el.complete) continue; // its load event re-checks
      }
      if (icon || logo || page) {
        const v = verdictFor(url, el);
        if (v === undefined) continue; // re-read when the verdict arrives
        inv = v === 'ink' || (page && v !== 'keep') || (v === 'white' && onLightGround(el));
      }
      setTok(el, 'data-nf-inv', inv ? '' : null);
    }
  }

  // Element whose only content is a background / generated image.
  function iconInv(el, urls) {
    if (el.childElementCount || el.textContent.trim()) return false;
    let any = false;
    for (const u of urls) {
      const v = verdictFor(u, el);
      if (v === undefined) return undefined;
      if (v === 'ink' || (v === 'white' && onLightGround(el))) any = true;
    }
    return any;
  }

  // A white picture that sat on a white/light page was part of the page's surface (a
  // rounded-corner piece, a divider): flip it with the page. White on a colored button is
  // an icon, and stays.
  function onLightGround(el) {
    const ob = infoOf(parentOf(el)).ob;
    return C.contrast(WHITE, ob) < 1.35;
  }

  const PAGE_VIEWER = /^(drive|docs)\.google\.com$/.test(location.hostname);

  // Is this document page (PDF viewer) white paper? Read at a size where lines of text
  // stay text: smaller, they blur into gray and the page looks like a photo.
  // true: flip it; false: leave it; undefined: can't read it here.
  function pageVerdict(el) {
    if (el.tagName !== 'IMG' || !el.complete || !el.naturalWidth) return undefined;
    let d;
    try { d = readPixels(el, 160); } catch { return undefined; }
    let vis = 0, light = 0, colored = 0, dark = 0;
    for (let i = 0; i < d.length; i += 4) {
      if (d[i + 3] < 26) continue;
      vis++;
      const r = d[i], g = d[i + 1], b = d[i + 2];
      const sat = Math.max(r, g, b) - Math.min(r, g, b);
      const L = (r + g + b) / 765;
      if (sat >= 60) colored++;
      else if (L > 0.75) light++;
      else if (L < 0.3) dark++;
    }
    if (!vis) return false;
    // Mostly light, neutral paper with some text; pages full of photos or color stay.
    return light / vis >= 0.6 && colored / vis <= 0.15 && dark / vis <= 0.35;
  }

  function analyzeSvgShape(el, cs, parent, decl) {
    const root = svgRootOf(el);
    let backdrop = svgBg.get(root) || parent;
    const fill = cs.fill;
    if (fill && fill.startsWith('rgb')) {
      const c = C.parse(fill);
      // Painted in the text color (fill: currentColor): an icon that follows the text, whose
      // color may already be Nightfall's light one, so it can't be read as a light surface.
      const ink = fill === cs.color;
      if (c && c.a > 0 && !ink && el.tagName !== 'text' && el.tagName !== 'tspan' && isSvgBackground(el, root, c)) {
        const n = mapBg(c);
        if (P.toneOn || !C.same(n, c)) decl.push(`fill:${out(n)}`);
        backdrop = { bg: C.blend(n, backdrop.bg), ob: C.blend(c, backdrop.ob) };
        svgBg.set(root, backdrop);
      } else if (c && c.a > 0 && !ink && isSvgSurface(c, backdrop.ob)) {
        // Painted in (nearly) the page's original background color: corner masks,
        // cut-outs, panels. Darken it like a background instead of leaving a white patch.
        const n = mapBg(c);
        if (P.toneOn || !C.same(n, c)) decl.push(`fill:${out(n)}`);
      } else if (c && c.a > 0) {
        const n = fixFg(c, backdrop.bg, el.tagName === 'text' || el.tagName === 'tspan' ? th.contrast : 3) || (P.toneOn ? c : null);
        if (n) decl.push(`fill:${out(n)}`);
      }
    }
    const stroke = cs.stroke;
    if (stroke && stroke.startsWith('rgb') && parseFloat(cs.strokeWidth) > 0) {
      const sc = C.parse(stroke);
      const n = fixFg(sc, backdrop.bg, 2) || (P.toneOn && sc?.a ? sc : null);
      if (n) decl.push(`stroke:${out(n)}`);
    }
  }

  // Icons need real contrast to be seen. A shape that hardly differed from what was
  // behind it (white on #f0f4f9, say) was a surface.
  function isSvgSurface(c, origBackdrop) {
    const oc = C.contrast(C.blend(c, origBackdrop), origBackdrop);
    return oc < 1.1 || (C.lum(c) > 0.3 && oc < 1.6);
  }

  // A big light shape inside a big SVG (slides, charts) acts as a background, not an icon.
  function isSvgBackground(el, root, c) {
    if (C.lum(c) < 0.3) return false;
    const rr = root.getBoundingClientRect();
    if (rr.width < 160 || rr.height < 100) return false;
    const r = el.getBoundingClientRect();
    return r.width * r.height >= 0.3 * rr.width * rr.height;
  }

  // ---------- canvas (Docs, Sheets, charts) ----------
  let canvasTries = new WeakMap();
  let sampler = null;

  function queueCanvas(cv) {
    if (canvasHooked || canvasTries.has(cv)) return;
    canvasTries.set(cv, 0);
    setTimeout(() => checkCanvas(cv), 150);
  }

  function checkCanvas(cv) {
    if (mode !== 'smart' || !cv.isConnected) return;
    const v = sampleCanvas(cv);
    if (v === 'invert') cv.setAttribute('data-nf-inv', '');
    else if (v === 'keep') cv.removeAttribute('data-nf-inv');
    else {
      const t = canvasTries.get(cv) + 1;
      canvasTries.set(cv, t);
      if (t < 8) setTimeout(() => checkCanvas(cv), 300 * t);
    }
  }

  function sampleCanvas(cv) {
    const w = cv.width, h = cv.height;
    if (w < 48 || h < 32) return 'keep';
    // A tiny canvas stretched far beyond its size is a blurred backdrop (YouTube's ambient
    // glow is a 110×75 copy of the video): never a drawing to flip.
    if (cv.clientWidth > w * 4 || cv.clientHeight > h * 4) return 'keep';
    const S = 160;
    let d;
    try {
      if (!sampler) {
        const s = DOC.createElement('canvas');
        s.width = s.height = S;
        sampler = s.getContext('2d', { willReadFrequently: true });
        sampler.imageSmoothingQuality = 'high';
      }
      sampler.clearRect(0, 0, S, S);
      sampler.drawImage(cv, 0, 0, w, h, 0, 0, S, S);
      d = sampler.getImageData(0, 0, S, S).data;
    } catch {
      return 'keep'; // tainted (cross-origin images) or unreadable
    }
    let opaque = 0, opaqueL = 0, ink = 0, inkL = 0, colored = 0;
    for (let i = 0; i < d.length; i += 4) {
      const a = d[i + 3] / 255;
      if (a < 0.06) continue;
      const L = (0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2]) / 255;
      if (a > 0.9) { opaque++; opaqueL += L; }
      ink++; inkL += L;
      if (Math.max(d[i], d[i + 1], d[i + 2]) - Math.min(d[i], d[i + 1], d[i + 2]) >= 70) colored++;
    }
    const n = S * S;
    // Colorful drawings (animated emoji, game art, photos) keep their colors: only a
    // white/gray surface (charts, whiteboards, paper) is flipped. A yellow emoji is
    // "light" too, and inverted it turns brown.
    if (ink && colored / ink > 0.12) return 'keep';
    if (opaque / n > 0.5) return opaqueL / opaque > 0.6 ? 'invert' : 'keep';
    // Dark ink on a see-through canvas (drawings, signatures): it covers only part of
    // the canvas. A canvas covered all over is a picture (a video frame), not ink.
    if (ink / n > 0.001 && ink / n < 0.5) {
      const backdrop = infoOf(parentOf(cv)).bg;
      return inkL / ink < 0.35 && C.lum(backdrop) < 0.2 ? 'invert' : 'keep';
    }
    return null; // blank so far: look again later
  }

  // ---------- Google Docs / Sheets / Slides ----------
  // canvas-main.js (page world) recolors their canvas drawing; we tell it when and how.
  const CANVAS_APPS = /^docs\.google\.com$/;
  const canvasHooked = CANVAS_APPS.test(location.hostname);

  function signalCanvas() {
    if (!canvasHooked) return;
    if (mode === 'smart') DOC.documentElement.setAttribute('data-nf-canvas',
      [th.darkness, th.contrast, th.brightness, th.pageContrast, th.sepia, th.grayscale].join(','));
    else DOC.documentElement.removeAttribute('data-nf-canvas');
  }

  // ---------- scheduling ----------
  // Tasks: { el, deep, skipSelf, gen }
  let tasks = [];
  let head = 0;
  let timer = 0;
  let observer = null;
  let listeners = null;

  function shadowOf(el) {
    // Closed shadow roots too: Firefox exposes them to add-ons on the element, Chrome
    // through chrome.dom.
    const sr = el.openOrClosedShadowRoot || el.shadowRoot;
    if (sr || !CR_DOM || !(el instanceof HTMLElement)) return sr || null;
    try { return CR_DOM.openOrClosedShadowRoot(el) || null; } catch { return null; }
  }

  function adoptShadow(sr) {
    if (shadowRoots.has(sr)) return;
    shadowRoots.add(sr);
    makeStyle(sr);
    observer?.observe(sr, observeOpts);
    if (IDX) { IDX.scan([sr]); indexComplete(); }
  }

  // Shadow roots attached after their host was processed: main-shadow.js (page world)
  // fires 'nightfall-shadow' on the host; as a backstop we rescan at DOMContentLoaded/load.
  function hookAttachShadow() {
    DOC.addEventListener('nightfall-shadow', (e) => {
      const el = e.composedPath()[0];
      if (mode === 'smart' && el?.nodeType === 1) setTimeout(() => enqueue(el, true), 0);
    }, true);
  }

  // Shadow roots that existed before we could hear of them (main-shadow.js reports the
  // rest). Checked in slices so a big page is never blocked for long.
  let shadowScan = 0;
  function scanShadowRoots() {
    if (shadowScan) return;
    const lists = [DOC, ...shadowRoots].map((r) => r.querySelectorAll('*'));
    let li = 0, i = 0;
    const step = () => {
      shadowScan = 0;
      if (mode !== 'smart') return;
      const end = performance.now() + 8;
      while (li < lists.length) {
        const list = lists[li];
        while (i < list.length) {
          const el = list[i++];
          const sr = shadowOf(el);
          if (sr && !shadowRoots.has(sr)) enqueue(el, true);
          if ((i & 255) === 0 && performance.now() > end) { shadowScan = setTimeout(step, 0); return; }
        }
        li++; i = 0;
      }
    };
    step();
  }

  function* walk(node, includeSelf) {
    if (includeSelf) yield node;
    const sr = shadowOf(node);
    if (sr) {
      adoptShadow(sr);
      for (let ch = sr.firstElementChild; ch; ch = ch.nextElementSibling) {
        if (!SKIP.has(ch.tagName)) yield* walk(ch, true);
      }
    }
    for (let ch = node.firstElementChild; ch; ch = ch.nextElementSibling) {
      if (!SKIP.has(ch.tagName)) yield* walk(ch, true);
    }
  }

  // m ("measure"): the element may be mid-transition or already styled by us; read it
  // with transitions frozen (see processBatch).
  // While a page loads, every parsed element arrives as its own "added" task, and by the
  // time a task runs its subtree is usually complete. doneAt lets a task see that an
  // ancestor's walk already covered it after it was queued, so it can be skipped
  // (otherwise a big page costs elements × depth and the queue never drains).
  let seq = 0;
  let doneAt = new WeakMap();

  // solo: re-read only this element even if it changed (the caller already found every
  // element that changed).
  // dd: the descendants' own colors are known not to have changed (only the element's),
  // so they may be derived from their snapshots instead of re-read. For a single-element
  // task (deep false) it means: derive this element.
  function enqueue(el, deep, skipSelf = false, m = false, at = seq, solo = false, dd = false) {
    if (SKIP.has(el.tagName) || el.classList?.contains('nightfall-style')) return;
    tasks.push({ el, deep, skipSelf, m, at, solo, dd, gen: null });
    schedule();
  }

  function coveredSince(t) {
    return (doneAt.get(t.el) ?? -1) > t.at;
  }

  function schedule() {
    if (!timer && mode === 'smart') timer = setTimeout(run, 0);
  }

  function collect(max) {
    const out = [];
    const seen = new Set();
    while (out.length < max && head < tasks.length) {
      const t = tasks[head];
      if (!t.gen && coveredSince(t)) { head++; continue; }
      if (!t.deep) {
        head++;
        if (t.el.isConnected && !seen.has(t.el)) {
          seen.add(t.el);
          out.push(t.dd && t.solo ? { el: t.el, shallow: false, m: t.m, d: true } : { el: t.el, shallow: !t.solo, m: t.m, dd: t.dd });
        }
        continue;
      }
      if (!t.el.isConnected) { head++; continue; }
      if (!t.gen) t.gen = walk(t.el, !t.skipSelf);
      let r = null;
      while (out.length < max && !(r = t.gen.next()).done) {
        if ((doneAt.get(r.value) ?? -1) > t.at) continue; // read since this task was queued
        if (!seen.has(r.value)) {
          seen.add(r.value);
          out.push({ el: r.value, shallow: false, m: t.m, d: t.dd && r.value !== t.el });
        }
      }
      if (!r || r.done) head++;
    }
    if (head > 500 && head * 2 > tasks.length) { tasks = tasks.slice(head); head = 0; }
    return out;
  }

  // Running estimate of what one element costs to read and restyle, in ms.
  let perItem = 0.3;
  function batchSize(ms) {
    if (!(ms < Infinity)) return 250;
    return Math.max(8, Math.min(250, Math.floor(ms / perItem)));
  }
  function timedBatch(items) {
    const t = performance.now();
    processBatch(items);
    const d = (performance.now() - t) / items.length;
    perItem = Math.min(20, Math.max(0.02, perItem * 0.6 + d * 0.4));
  }

  function processBatch(items) {
    // 1. Elements we styled before: strip our attributes so we read the page's own colors.
    //    Those, and anything that may be mid-fade (hover, class change), are read with
    //    transitions frozen: otherwise we would read a half-faded color, decide nothing
    //    needs fixing, and the fade would carry on to the page's light color.
    STATS.items += items.length; STATS.batches++;
    const stripped = [];
    const stamp = ++seq;
    for (const it of items) {
      const el = it.el;
      doneAt.set(el, stamp);
      // Derivable: nothing to strip or read, its snapshot stands in for the page's colors.
      if (it.d) { if (INFO.get(el)?.s) continue; it.d = false; }
      const styled = el.hasAttribute('data-nf') || el.hasAttribute('data-nf-b') || el.hasAttribute('data-nf-a');
      if (styled || it.shallow) it.prev = INFO.get(el);
      if (styled || it.m) {
        el.setAttribute('data-nf-m', '');
        stripped.push(el);
      }
      if (styled) {
        el.removeAttribute('data-nf');
        el.removeAttribute('data-nf-b');
        el.removeAttribute('data-nf-a');
      }
      INFO.delete(el);
    }
    // 2. Read (or derive). Parents come before their insides, so a derived element sees
    //    its parent's fresh result.
    const results = [];
    let redo = null, bad = null;
    for (const it of items) {
      if (it.d) {
        STATS.derived++;
        // (Inside an element that couldn't be derived, what it inherits may differ too.)
        const r = bad?.has(parentOf(it.el)) ? null : derive(it.el);
        if (!r) { (redo ||= []).push({ el: it.el, shallow: false, m: true }); (bad ||= new Set()).add(it.el); }
        results.push(r);
        continue;
      }
      try { results.push(analyze(it.el)); } catch { results.push(null); }
    }
    // 3. Write.
    for (let i = 0; i < items.length; i++) {
      const r = results[i];
      if (!r) continue;
      setTok(r.el, 'data-nf', r.e ? token('e', r.e) : null);
      if (r.b !== undefined) setTok(r.el, 'data-nf-b', r.b ? token('b', r.b) : null);
      if (r.a !== undefined) setTok(r.el, 'data-nf-a', r.a ? token('a', r.a) : null);
      if (r.inv !== undefined) setTok(r.el, 'data-nf-inv', r.inv ? '' : null);
      const it = items[i];
      if (it.shallow) {
        // Its insides inherit from it: re-read them only if it really changed. (No `k`:
        // never processed itself yet, so its own pending task covers its insides.)
        const prev = it.prev;
        const now = INFO.get(r.el);
        if (prev?.k !== undefined && (prev.k !== now.k || prev.d !== now.d || !C.same(prev.bg, now.bg))) {
          enqueue(r.el, true, true, true, seq, false, !!it.dd && !!now.s && prev.s && inheritKey(prev.s) === inheritKey(now.s));
        }
      }
    }
    // Settle styles while transitions are still off; otherwise the brief "colors removed"
    // state we read in step 2 would animate back in (visible flicker, and a loop).
    //    Each element is read individually: Firefox only updates styles for the element
    //    asked about, and one left stale would fade in from the light color.
    if (stripped.length) {
      for (const el of stripped) void getComputedStyle(el).backgroundColor;
      for (const el of stripped) el.removeAttribute('data-nf-m');
    }
    // What it inherits changed after all: read those for real (their insides then see
    // a changed parent and are read too).
    if (redo) { STATS.underived += redo.length; processBatch(redo); }
  }

  function setTok(el, attr, id) {
    if (id !== null && attr !== 'data-nf-inv') ruleIn(el, id);
    if (id === null) { if (el.hasAttribute(attr)) el.removeAttribute(attr); }
    else if (el.getAttribute(attr) !== id) el.setAttribute(attr, id);
  }

  function run(budget = 12) {
    timer = 0;
    if (mode !== 'smart') return;
    if (waitingForCss()) return;
    const t0 = performance.now();
    const end = t0 + budget;
    try {
      while (head < tasks.length) {
        // As many elements as fit in the time left (pages differ a lot in how costly one
        // element is), so one turn never blocks the page for long.
        const items = collect(batchSize(end - performance.now()));
        if (items.length) timedBatch(items);
        if (performance.now() > end) { schedule(); return; }
      }
      tasks = []; head = 0;
      watchdog();
    } finally { STATS.run += performance.now() - t0; }
  }

  const observeOpts = { childList: true, subtree: true, attributes: true,
    attributeFilter: WATCHED_ATTRS, attributeOldValue: true };

  // Re-read these elements right now, in the same task as the event that changed them,
  // so the page's light color is never painted. An element with a small subtree is
  // re-read together with everything inside it (".row:hover .label" style rules);
  // bigger ones are re-read alone and their insides follow shortly after if needed.
  const SYNC_SUBTREE = 300;

  function reprocessNow(els, later) {
    if (mode !== 'smart') return;
    const t0 = performance.now();
    try { reprocessNowInner(els, later); } finally { STATS.sync += performance.now() - t0; }
  }

  function reprocessNowInner(els, later) {
    const items = [];
    const seen = new Map(); // element → its item
    // Derived elements cost a small fraction of a real read, so whole subtrees fit.
    let budget = SYNC_SUBTREE * 2;
    for (const x of els) {
      const el = x?.el ?? x;
      if (!el || el.nodeType !== 1 || !el.isConnected || SKIP.has(el.tagName)) continue;
      const dd = !!x.dd;
      if (seen.has(el) && (dd || x.shallow)) {
        // Asked for twice (say, once by itself and once inside a re-read ancestor): it is
        // asked for itself, so it gets a real read rather than a derived one.
        seen.get(el).d = false;
        continue;
      }
      if (x.shallow) {
        const it = { el, shallow: true, m: true, dd };
        seen.set(el, it);
        items.push(it);
        continue;
      }
      const size = el.getElementsByTagName('*').length;
      const cost = dd ? 1 + (size >> 4) : size;
      if ((dd ? size <= SYNC_SUBTREE * 8 : size <= SYNC_SUBTREE) && cost <= budget) {
        budget -= cost;
        for (const d of walk(el, true)) {
          if (seen.has(d)) {
            if (!dd) { const it = seen.get(d); if (it.d) it.d = false; }
            continue;
          }
          const it = { el: d, shallow: false, m: true, d: dd && d !== el };
          seen.set(d, it);
          items.push(it);
        }
      } else {
        const it = { el, shallow: true, m: true, dd };
        seen.set(el, it);
        items.push(it);
        if (later) scheduleRepass(el);
      }
    }
    if (!items.length) return;
    items.sort((a, b) => (a.el.compareDocumentPosition(b.el) & 2 ? 1 : -1)); // parents first
    // Only what fits in a frame is done right away; the rest goes to the queue.
    const now = batchSize(16);
    let real = 0, cut = items.length;
    for (let i = 0; i < items.length; i++) if (!items[i].d && ++real > now) { cut = i; break; }
    if (cut < items.length) {
      for (const it of items.slice(cut)) enqueue(it.el, false, false, true, seq, !it.shallow, it.d || (it.shallow && it.dd));
      items.length = cut;
      if (!timer) schedule();
    }
    timedBatch(items);
  }

  // Wider follow-up: re-read a whole subtree soon (rate-limited by its size). Used when
  // something changed that can recolor descendants without touching the element itself:
  // a CSS variable, a class on a big container, stylesheet rules added by script.
  let repassRoots = new Set();
  let repassTimer = 0;
  let repassDelay = 250;

  function scheduleRepass(el) {
    STATS.repass++;
    repassRoots.add(el);
    if (repassTimer) return;
    repassTimer = setTimeout(() => {
      repassTimer = 0;
      const roots = [...repassRoots].filter((r) => r.isConnected);
      repassRoots = new Set();
      if (mode !== 'smart') return;
      let n = 0;
      // Skip roots inside another root (walking up is cheap; comparing all pairs is not).
      const set = new Set(roots);
      for (const r of roots) {
        let inside = false;
        for (let a = parentOf(r); a; a = parentOf(a)) if (set.has(a)) { inside = true; break; }
        if (inside) continue;
        n += r.getElementsByTagName('*').length;
        enqueue(r, true);
      }
      repassDelay = Math.min(4000, Math.max(250, n * 0.4));
      run(20);
    }, repassDelay);
  }

  // ---------- the page's CSS ----------
  // NFCssIndex (cssindex.js) knows which classes, attributes and :hover/:focus rules can
  // change colors. While it knows every stylesheet ("complete"), events and DOM changes
  // that can't recolor anything are ignored; otherwise we fall back to re-reading more.
  let IDX = null;
  let pseudoKnown = false;      // complete index: pseudo-element reads can be skipped
  let targets = [];             // [{ sels, at }] new CSS rules whose elements need a re-read
  let targetTimer = 0;
  let cssWaitStart = 0;
  let cssWaitTimer = 0;

  function cssRoots() { return [DOC, ...shadowRoots]; }

  function indexComplete() {
    const ok = !!IDX && IDX.complete(cssRoots());
    pseudoKnown = ok;
    return ok;
  }

  // A whole new stylesheet: instead of re-reading every element, compare everyone's own
  // colors with and without that sheet (our color rules switched off, transitions frozen,
  // nothing painted in between) and re-read just the elements it changed.
  let rescanSheets = new Set();
  let rescanTimer = 0;
  function scheduleRescan(sheets) {
    for (const sh of sheets) rescanSheets.add(sh);
    if (!rescanTimer) rescanTimer = setTimeout(rescanChanged, 30);
  }

  function rescanChanged() {
    rescanTimer = 0;
    const sheets = [...rescanSheets];
    rescanSheets = new Set();
    if (mode !== 'smart' || !sheets.length) return;
    const els = [];
    for (const el of DOC.getElementsByTagName('*')) if (INFO.get(el)?.k !== undefined) els.push(el);
    // In slices, one per task: each slice compares with/without the sheets on its own, so
    // a big page never blocks for long.
    const SLICE = 8000;
    let i = 0;
    const step = () => {
      if (mode !== 'smart') return;
      rescanSlice(els.slice(i, i + SLICE), sheets);
      i += SLICE;
      if (i < els.length) setTimeout(step, 0);
    };
    step();
  }

  function rescanSlice(all, sheets) {
    const t0 = performance.now();
    const html = DOC.documentElement;
    const els = all.filter((el) => el.isConnected);
    const tok = tokSheets.get(DOC)?.sheet;
    const keys = new Array(els.length);
    const changed = [];
    html.setAttribute('data-nf-scan', '');
    if (tok) tok.disabled = true;
    const was = sheets.map((sh) => sh.disabled);
    try {
      for (const sh of sheets) sh.disabled = true;
      for (let i = 0; i < els.length; i++) keys[i] = rawKey(getComputedStyle(els[i]));
      sheets.forEach((sh, i) => { sh.disabled = was[i]; });
      for (let i = 0; i < els.length; i++) if (rawKey(getComputedStyle(els[i])) !== keys[i]) changed.push(els[i]);
    } finally {
      sheets.forEach((sh, i) => { sh.disabled = was[i]; });
      if (tok) tok.disabled = false;
      void getComputedStyle(html).color; // settle while transitions are still frozen
      html.removeAttribute('data-nf-scan');
    }
    for (const el of changed) {
      enqueue(el, false, false, false, seq, true);
      const sr = shadowOf(el); // colors inherit into shadow trees
      if (sr) enqueue(el, true, true);
    }
    STATS.rescan += performance.now() - t0;
    STATS.rescanChanged += changed.length;
    run(8);
  }

  function onNewCss(sels, root, sheets) {
    if (mode !== 'smart') return;
    if (sels && !sels.length) { indexComplete(); return; }
    targets.push({ sels, root, sheets, at: seq });
    if (!targetTimer) targetTimer = setTimeout(flushTargets, 0);
  }

  // Too much to look up by selector: compare before/after (document sheets), or re-read
  // the shadow tree (they are small), or as a last resort everything.
  function bigChange(t) {
    if (t.root === DOC && t.sheets?.length) scheduleRescan(t.sheets);
    else if (t.root && t.root !== DOC && t.root.host) enqueue(t.root.host, true, true);
    else scheduleRepass(DOC.documentElement);
  }

  // Re-read the elements new rules can match (but not ones read since the rule arrived,
  // or ones never read at all: their own pending task will see the new rule).
  function flushTargets() {
    targetTimer = 0;
    const list = targets;
    targets = [];
    if (mode !== 'smart' || !list.length) return;
    for (const t of list) {
      if (!t.sels || t.sels.length > 300) { bigChange(t); continue; }
      const roots = t.root ? [t.root] : cssRoots();
      const found = [];
      try {
        const sel = t.sels.join(',');
        for (const root of roots) for (const el of root.querySelectorAll(sel)) if (doneAt.has(el)) found.push(el);
      } catch { bigChange(t); continue; }
      if (found.length > 300) { bigChange(t); continue; }
      for (const el of found) enqueue(el, false, false, false, t.at);
      STATS.targets += found.length;
    }
    indexComplete();
  }

  function scanCss(adopted = false) {
    if (!IDX) return;
    IDX.scan(cssRoots(), adopted);
    indexComplete();
  }

  // Before the page's own head stylesheets arrive, the browser shows nothing anyway and
  // every color we read would be wrong; reading elements then is wasted work twice over.
  // Render-blocking stylesheets: the ones in <head> while the page is still being parsed.
  let blockingLinks = new Set();
  function noteBlocking(n) {
    if (DOC.readyState !== 'loading' || !IS_TOP) return;
    if (n.tagName === 'LINK') { if (/stylesheet/i.test(n.rel) && n.parentNode === DOC.head) blockingLinks.add(n); }
    else if (n.firstElementChild) for (const l of n.querySelectorAll('link')) noteBlocking(l);
  }

  function waitingForCss() {
    if (!IDX || !blockingLinks.size) return false;
    for (const l of blockingLinks) if (!l.isConnected || !IDX.linkPending(l)) blockingLinks.delete(l);
    if (!blockingLinks.size) return false;
    if (!cssWaitStart) cssWaitStart = performance.now();
    if (performance.now() - cssWaitStart > 3000) { blockingLinks.clear(); return false; }
    if (!cssWaitTimer) cssWaitTimer = setTimeout(() => { cssWaitTimer = 0; run(50); }, 3100);
    return true;
  }

  // Inline style changes that cannot affect colors (transform, top, width ... on every
  // animation frame) are ignored.
  const STYLE_KEYS = /color|background|border|fill|stroke|shadow|outline|--/;
  function colorPart(style) {
    if (!style) return '';
    return style.split(';').filter((d) => STYLE_KEYS.test(d.split(':')[0])).map((d) => d.trim()).join(';');
  }

  function isSheetNode(n) {
    const t = n.tagName;
    return (t === 'STYLE' || t === 'LINK' || t === 'style') && !n.classList.contains('nightfall-style');
  }

  function onMutations(muts) {
    const changed = new Set();
    let css = false, cssGone = false;
    for (const m of muts) {
      if (m.type === 'childList') {
        if (isSheetNode(m.target)) { css = true; continue; } // <style> text changed
        for (const n of m.addedNodes) {
          if (n.nodeType !== 1) continue;
          if (isSheetNode(n) || (n.firstElementChild && n.querySelector('style,link'))) { css = true; noteBlocking(n); }
          enqueue(n, true);
        }
        for (const n of m.removedNodes) if (n.nodeType === 1 && isSheetNode(n)) cssGone = true;
        if (m.removedNodes.length && !timer) watchdog();
        continue;
      }
      const el = m.target;
      const name = m.attributeName;
      if (name === 'style') {
        const now = colorPart(el.getAttribute('style')), was = colorPart(m.oldValue);
        if (now === was) continue;
        // A variable set inline reaches everything inside; other colors only the element
        // (and what it passes down by inheritance, which derive() checks).
        changed.add(pseudoKnown && !now.includes('--') && !was.includes('--') ? { el, dd: true } : el);
        continue;
      }
      if (name === 'src' || name === 'srcset' || name === 'href') {
        if (el.tagName === 'IMG' || el.tagName === 'image') changed.add(el);
        else if (el.tagName === 'LINK') css = true;
        continue;
      }
      if (pseudoKnown) {
        if (name === 'class') {
          const bits = IDX.classChange(m.oldValue, el);
          if (!bits) continue;
          if (bits & 2) for (let a = parentOf(el), i = 0; a && a.nodeType === 1 && i < 12; a = parentOf(a), i++) changed.add({ el: a, shallow: true });
          if (bits & 4) for (let sib = el.nextElementSibling, i = 0; sib && i < 30; sib = sib.nextElementSibling, i++) changed.add(sib);
          if (!(bits & 8)) { changed.add({ el, dd: true }); continue; }
        } else if (!IDX.attrMatters(name)) continue;
        else if (!IDX.attrCtx(name)) { changed.add({ el, dd: true }); continue; }
      }
      changed.add(el);
    }
    if (css) scanCss();
    if (cssGone) scheduleRepass(DOC.documentElement);
    // Process right away (before paint) to avoid flashes of light content.
    if (changed.size) {
      reprocessNow(changed, true);
    }
    if (tasks.length - head) { clearTimeout(timer); run(8); }
  }

  // :hover / :focus / :active styles live in the page's CSS rules; re-read the elements
  // whose state just changed, before the browser paints. With a complete index only the
  // elements that some rule actually colors in that state are re-read.
  let hoverOut = [];

  function hoverChain(from, other) {
    const chain = [];
    for (let el = from; el && el.nodeType === 1 && chain.length < 40; el = parentOf(el)) {
      if (other && other.nodeType === 1 && el.contains(other)) break; // still/also hovered
      chain.push(el);
    }
    return chain;
  }

  // What to re-read for elements whose state changed.
  function stateTargets(chain) {
    const out = [];
    if (!pseudoKnown) {
      // Unknown CSS: re-read the chain, but not the page-sized containers at its top
      // (re-reading <body> restyles the whole page).
      for (const el of chain) if (el.getElementsByTagName('*').length <= 1500) out.push(el);
      return out;
    }
    // The element is re-read; its insides only had their backdrop change (the rules that
    // reach inside are looked up separately), so they are derived (see derive()).
    const small = (el) => ({ el, dd: true });
    for (const el of chain) {
      const { bits, rest, sibs, far } = IDX.dynInfo(el);
      if (!bits) continue;
      if (bits & 2) {
        if (rest === null) out.push(el);
        else {
          // Only what those rules can reach (`.card:hover .title`: the titles in it).
          out.push(small(el));
          if (rest.size) {
            try {
              const found = el.querySelectorAll([...rest].join(','));
              if (found.length > 300) out.push(el);
              else for (const d of found) out.push(small(d));
            } catch { out.push(el); }
          }
        }
      } else if (bits & 1) out.push(small(el));
      if (bits & 4) {
        // Only the siblings those rules can reach (`.tab:hover + .tip`: the next .tip).
        for (let sib = el.nextElementSibling, i = 0; sib && i < 30; sib = sib.nextElementSibling, i++) {
          if (sibs === null) out.push(sib);
          else {
            for (const [sel, deep] of sibs) {
              let hit = false;
              try { hit = sib.matches(sel); } catch { hit = true; }
              if (hit) { out.push(deep ? sib : small(sib)); break; }
            }
          }
          if (!far) break;
        }
      }
    }
    return out;
  }

  function reprocessState(chain, target) {
    const list = stateTargets(chain);
    if (!list.length) return;
    list.reverse(); // parents first
    reprocessNow(list);
    // If the browser hadn't applied the new state yet, look again right after.
    if (target && target.nodeType === 1 && !target.matches(':hover')) setTimeout(() => reprocessNow(list), 0);
  }

  function onHover(e) {
    if (e.type === 'pointerout') {
      // The elements being left; re-read them together with the ones being entered.
      hoverOut = hoverChain(e.target, e.relatedTarget);
      if (!e.relatedTarget) setTimeout(() => { reprocessState(hoverOut, null); hoverOut = []; }, 0);
      return;
    }
    const chain = hoverChain(e.target, e.relatedTarget).concat(hoverOut);
    hoverOut = [];
    reprocessState(chain, e.target);
  }

  function onInteract(e) {
    const chain = [];
    // :focus-within reaches every ancestor; unknown CSS: only the nearest few.
    const depth = pseudoKnown ? 40 : 6;
    for (let el = e.target, i = 0; el && el.nodeType === 1 && i < depth; i++, el = parentOf(el)) chain.push(el);
    if (e.type === 'change') { reprocessNow(chain.slice(0, 6).reverse()); return; }
    const list = stateTargets(chain);
    if (!list.length) return;
    list.reverse();
    reprocessNow(list);
    setTimeout(() => reprocessNow(list), 0); // :active / :focus may settle after the event
  }

  // ---------- native dark detection ----------
  function detectNativeDark() {
    const sheets = [...styleEls.keys()].map((s) => s.sheet).filter(Boolean);
    sheets.forEach((s) => { s.disabled = true; });
    let dark = false, canvas = WHITE, htmlBg = '', bodyBg = '';
    try {
      const html = getComputedStyle(DOC.documentElement);
      const scheme = html.colorScheme;
      const darkCanvas = scheme.trim() === 'dark' ||
        (scheme.includes('dark') && matchMedia('(prefers-color-scheme: dark)').matches);
      if (darkCanvas) canvas = { r: 18, g: 18, b: 18, a: 1 };
      let bg = canvas;
      htmlBg = html.backgroundColor;
      const hb = C.parse(htmlBg);
      if (hb && hb.a > 0) bg = C.blend(hb, bg);
      let col = C.parse(html.color);
      if (DOC.body) {
        const bs = getComputedStyle(DOC.body);
        bodyBg = bs.backgroundColor;
        const bb = C.parse(bodyBg);
        if (bb && bb.a > 0) bg = C.blend(bb, bg);
        col = C.parse(bs.color);
      }
      dark = C.lum(bg) < 0.1 && (!col || C.lum(col) > 0.35);
    } finally {
      sheets.forEach((s) => { s.disabled = false; });
    }
    // Apps that paint their dark background on an inner element (YouTube's dark theme:
    // <ytd-app>, not <html>/<body>): look at what is actually shown around the edges.
    // With our colors on: they don't move anything, and switching them off for this
    // would restyle and lay out the whole page twice. The page's own background of an
    // element we colored is in its snapshot.
    if (!dark && DOC.body && innerWidth > 200 && innerHeight > 200) {
      const pts = [[0.04, 0.5], [0.96, 0.5], [0.5, 0.97], [0.04, 0.95], [0.96, 0.95], [0.5, 0.03]];
      let seen = 0, darkN = 0;
      for (const [fx, fy] of pts) {
        for (const el of DOC.elementsFromPoint(innerWidth * fx, innerHeight * fy)) {
          if (/^(IMG|VIDEO|CANVAS|PICTURE|IFRAME|svg|image)$/.test(el.tagName)) break;
          const info = INFO.get(el);
          let own;
          if (el === DOC.documentElement) own = htmlBg;
          else if (el === DOC.body) own = bodyBg;
          else if (info?.s) own = info.s.backgroundColor;
          else if (info?.k !== undefined && el.hasAttribute('data-nf')) break; // colored by us, own color unknown
          else own = getComputedStyle(el).backgroundColor;
          const c = C.parse(own);
          if (!c || c.a < 0.5) continue;
          seen++;
          if (C.lum(C.blend(c, canvas)) < 0.1) darkN++;
          break;
        }
      }
      dark = seen >= 4 && darkN >= seen - 1;
    }
    return dark;
  }

  // ---------- lifecycle ----------
  function startSmart() {
    setupPalette();
    baseCss = baseRules();
    makeStyle(DOC);
    observer = new MutationObserver(onMutations);
    observer.observe(DOC, observeOpts);
    listeners = new AbortController();
    // onReady() below may already turn the page off (dark site), which drops `listeners`.
    const { signal } = listeners;
    const opt = { capture: true, passive: true, signal };
    for (const ev of ['pointerover', 'pointerout']) DOC.addEventListener(ev, onHover, opt);
    for (const ev of ['focusin', 'focusout', 'mousedown', 'mouseup', 'change']) {
      DOC.addEventListener(ev, onInteract, opt);
    }
    IDX = NFCssIndex.create(DOC, onNewCss);
    cssWaitStart = 0;
    if (DOC.documentElement) noteBlocking(DOC.documentElement);
    scanCss();
    enqueue(DOC.documentElement, true);
    run(16);

    // Elements read before a stylesheet arrived were judged on the wrong colors: when one
    // arrives (or a script adds rules; main-shadow.js reports those), re-read the elements
    // its color rules can match.
    const sheetDone = (e) => {
      const t = e.target;
      if (t.tagName === 'LINK') IDX?.linkDone(t);
      if (t.tagName === 'LINK' || t.tagName === 'STYLE') {
        scanCss();
        if (tasks.length - head) { clearTimeout(timer); run(50); } // was waiting for this CSS
      } else if (t.tagName === 'IMG' && e.type === 'load') enqueue(t, false);
    };
    DOC.addEventListener('load', sheetDone, opt);
    DOC.addEventListener('error', sheetDone, opt);
    DOC.addEventListener('nightfall-css', (e) => {
      if (mode !== 'smart' || !IDX) return;
      let d = null;
      try { d = JSON.parse(e.detail); } catch { /* old page script */ }
      if (!d) { scheduleRepass(DOC.documentElement); return; }
      if (d.rules.length) IDX.addRules(d.rules);
      if (d.rescan) scanCss(true);
      indexComplete();
    }, opt);

    const onReady = () => {
      if (mode !== 'smart') return;
      scanShadowRoots();
      scanCss();
      clearTimeout(timer);
      run(50);
      DOC.documentElement.setAttribute('data-nf-ready', '');
      // Until now <body> was covered by our dark base color, so if it was already read
      // it was judged on that, not its own (Forms' light theme tint): read it again.
      if (DOC.body && INFO.get(DOC.body)?.k !== undefined) {
        enqueue(DOC.body, false, false, false, seq, true);
        run(8);
      }
      maybeNativeDark();
    };
    if (DOC.readyState === 'loading') DOC.addEventListener('DOMContentLoaded', onReady, { once: true, signal });
    else onReady();
    window.addEventListener('load', () => setTimeout(() => {
      if (mode !== 'smart') return;
      scanShadowRoots();
      scanCss();
      maybeNativeDark();
    }, 500), { once: true, signal });
  }

  function maybeNativeDark() {
    if (mode !== 'smart' || siteMode() !== 'auto' || nativeDark || !cfg.skipDark) return;
    if (detectNativeDark()) {
      nativeDark = true;
      apply('off');
    }
  }

  function startFilter() {
    if (!IS_TOP) return; // the top frame's filter already covers iframes
    baseCss = FILTER_CSS;
    makeStyle(DOC);
    observer = new MutationObserver(() => watchdog());
    observer.observe(DOC.documentElement, { childList: true });
  }

  function teardown() {
    observer?.disconnect();
    observer = null;
    listeners?.abort();
    listeners = null;
    clearTimeout(timer);
    timer = 0;
    clearTimeout(repassTimer);
    repassTimer = 0; repassRoots = new Set(); repassDelay = 250; hoverOut = [];
    clearTimeout(targetTimer); targetTimer = 0; targets = [];
    clearTimeout(rescanTimer); rescanTimer = 0; rescanSheets = new Set();
    cancelAnimationFrame(imgTimer); clearTimeout(imgTimer); imgTimer = 0; imgPending = new Set();
    clearTimeout(cssWaitTimer); cssWaitTimer = 0; blockingLinks = new Set();
    IDX = null; pseudoKnown = false;
    waiting = new Map();
    doneAt = new WeakMap();
    tasks = []; head = 0;
    const sel = '[data-nf],[data-nf-b],[data-nf-a],[data-nf-m],[data-nf-inv]';
    for (const root of [DOC, ...shadowRoots]) {
      for (const el of root.querySelectorAll(sel)) {
        for (const a of ['data-nf', 'data-nf-b', 'data-nf-a', 'data-nf-m', 'data-nf-inv']) el.removeAttribute(a);
      }
    }
    DOC.documentElement.removeAttribute('data-nf-ready');
    for (const st of styleEls.keys()) st.remove();
    styleEls.clear();
    tokSheets.clear();
    shadowRoots.clear();
    rules = []; tokens = new Map(); nextId = 1; ruleOf = new Map(); rootRules = new WeakMap();
    INFO = new WeakMap(); svgBg = new WeakMap(); canvasTries = new WeakMap();
  }

  function siteMode() {
    return (host && cfg.sites[host]?.mode) || 'auto';
  }

  // Automation: always, only while the system is in dark mode, or on a time schedule.
  const darkQuery = matchMedia('(prefers-color-scheme: dark)');
  function minutes(hhmm) {
    const [h, m] = String(hhmm || '0:0').split(':').map(Number);
    return (h || 0) * 60 + (m || 0);
  }
  function autoActive() {
    if (cfg.auto === 'system') return darkQuery.matches;
    if (cfg.auto === 'time') {
      const d = new Date();
      const now = d.getHours() * 60 + d.getMinutes();
      const a = minutes(cfg.timeFrom), b = minutes(cfg.timeTo);
      return a <= b ? now >= a && now < b : now >= a || now < b;
    }
    return true;
  }
  let autoTimer = 0;
  function watchAuto() {
    clearTimeout(autoTimer);
    if (cfg.auto === 'time') autoTimer = setTimeout(() => { reconcile(); watchAuto(); }, 60000 - (Date.now() % 60000) + 50);
  }
  darkQuery.addEventListener?.('change', () => { if (cfg.auto === 'system') reconcile(); });

  function wantedMode() {
    if (!cfg.enabled) return 'off';
    const m = siteMode();
    if (m === 'off') return 'off';
    if (m === 'auto' && cfg.scope === 'listed') return 'off'; // only sites the user picked
    if (!autoActive()) return 'off';
    if (m === 'filter') return 'filter';
    if (m === 'auto' && nativeDark) return 'off';
    return 'smart';
  }

  // While switching looks, page transitions would animate every color change (the whole
  // page fading between looks). Freeze them until the new colors have been painted.
  function freezeTransitions() {
    const css = '*,*::before,*::after{transition:none!important}';
    const els = [];
    for (const root of [DOC, ...shadowRoots]) {
      const st = DOC.createElement('style');
      st.className = 'nightfall-style';
      st.textContent = css;
      (root === DOC ? DOC.head || DOC.documentElement : root).appendChild(st);
      els.push(st);
    }
    requestAnimationFrame(() => requestAnimationFrame(() => { for (const st of els) st.remove(); }));
  }

  function apply(next) {
    if (DOC.body) freezeTransitions();
    teardown();
    mode = next;
    if (next === 'smart') startSmart();
    else if (next === 'filter') startFilter();
    signalCanvas();
  }

  // New darkness/contrast while already darkened: recompute everything in one go,
  // without tearing down first, so nothing flashes white in between.
  function restyle() {
    freezeTransitions();
    setupPalette();
    baseCss = baseRules();
    // Token ids keep counting up: elements not yet redone (run() may wait for the page's
    // CSS) still carry old ids, which must not name a new rule.
    rules = []; tokens = new Map(); ruleOf = new Map();
    INFO = new WeakMap(); svgBg = new WeakMap();
    for (const root of tokSheets.keys()) if (root !== DOC) rootRules.set(root, new Set());
    // The color rules were added through the CSSOM, so clearing textContent (already '')
    // would not remove them: delete them, or old colors would mix with the new ones.
    for (const st of tokSheets.values()) {
      const sh = st.sheet;
      if (sh) while (sh.cssRules.length) sh.deleteRule(sh.cssRules.length - 1);
    }
    for (const [st, root] of styleEls) if (tokSheets.get(root) !== st) st.textContent = layer(baseCss);
    tasks = []; head = 0;
    clearTimeout(timer); timer = 0;
    enqueue(DOC.documentElement, true);
    run(Infinity);
    signalCanvas();
  }

  hookAttachShadow();

  // ---------- settings ----------
  let applied = '';
  const signature = (want) => want + '|' + THEME_KEYS.map((k) => th[k]).join('|');

  // Start immediately with defaults to avoid a white flash; correct once settings arrive.
  if (IS_TOP) { applied = signature('smart'); apply('smart'); }

  async function loadConfig() {
    const stored = await api.storage.local.get(DEFAULTS);
    cfg = { ...DEFAULTS, ...stored };
    if (!host) {
      try { host = (await api.runtime.sendMessage({ type: 'whoami' }))?.host || location.hostname; }
      catch { host = location.hostname; }
    }
  }

  function reconcile() {
    computeTheme();
    watchAuto();
    const want = wantedMode();
    const sig = signature(want);
    if (sig === applied && want === mode) return;
    applied = sig;
    if (want === 'smart' && mode === 'smart') restyle();
    else apply(want);
  }

  loadConfig().then(reconcile, () => reconcile());

  api.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    for (const k of Object.keys(changes)) cfg[k] = changes[k].newValue ?? DEFAULTS[k];
    if ((changes.sites && siteMode() !== 'auto') || (changes.skipDark && !cfg.skipDark)) nativeDark = false;
    reconcile();
  });

  // ---------- the toggle shortcut ----------
  // Firefox lets a page's own keyboard handling (Gmail, Docs, YouTube) take a key press
  // before the add-on's shortcut sees it, so watch for it here too, ahead of the page.
  // The background ignores the second request when both get through.
  function shortcutMatches(e, sc) {
    if (!sc) return false;
    const parts = sc.split('+').map((x) => x.trim());
    const key = parts.pop();
    const want = new Set(parts.map((x) => x.toLowerCase()));
    const ctrl = want.has('ctrl') || want.has('macctrl');
    if (e.altKey !== want.has('alt') || e.shiftKey !== want.has('shift') ||
        e.ctrlKey !== ctrl || e.metaKey !== want.has('command')) return false;
    if (/^[A-Z]$/i.test(key)) return e.code === 'Key' + key.toUpperCase();
    if (/^[0-9]$/.test(key)) return e.code === 'Digit' + key;
    return e.code === key || e.key.toLowerCase() === key.toLowerCase();
  }
  window.addEventListener('keydown', (e) => {
    if (e.repeat || !e.isTrusted || !shortcutMatches(e, cfg.shortcut)) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    api.runtime.sendMessage({ type: 'toggle-site' }).catch?.(() => {});
  }, true);

  // ---------- "report a spot" picker ----------
  // The popup asks every frame to start; the user clicks the spot that looks wrong and we
  // copy what we know about the elements there (to paste into a bug report).
  function describe(el) {
    const cs = getComputedStyle(el);
    const d = {
      el: el.localName + (el.id ? '#' + el.id : '') + (typeof el.className === 'string' && el.className ? '.' + el.className.trim().split(/\s+/).slice(0, 4).join('.') : ''),
      nf: ['data-nf', 'data-nf-b', 'data-nf-a', 'data-nf-inv'].filter((a) => el.hasAttribute(a)).map((a) => a + '=' + el.getAttribute(a)).join(' '),
      bg: cs.backgroundColor, color: cs.color,
    };
    const extra = { backgroundImage: cs.backgroundImage, boxShadow: cs.boxShadow, borderColor: cs.borderStyle !== 'none' ? cs.borderColor : '',
      borderRadius: cs.borderRadius !== '0px' ? cs.borderRadius : '', fill: el.namespaceURI === SVG_NS ? cs.fill : '',
      filter: cs.filter !== 'none' ? cs.filter : '', opacity: cs.opacity !== '1' ? cs.opacity : '', position: cs.position };
    for (const [k, v] of Object.entries(extra)) if (v && v !== 'none' && v !== 'static') d[k] = String(v).slice(0, 160);
    for (const p of ['::before', '::after']) {
      const ps = getComputedStyle(el, p);
      if (ps.content && ps.content !== 'none' && ps.content !== 'normal') {
        d[p] = { content: ps.content.slice(0, 60), bg: ps.backgroundColor, bgImage: ps.backgroundImage.slice(0, 120), shadow: ps.boxShadow.slice(0, 120), color: ps.color };
      }
    }
    const r = el.getBoundingClientRect();
    d.box = [r.x, r.y, r.width, r.height].map(Math.round).join(',');
    if (el.src || el.href?.baseVal) d.src = String(el.currentSrc || el.src || el.href.baseVal).slice(0, 120);
    return d;
  }

  function startPicker() {
    const box = DOC.createElement('div');
    box.className = 'nightfall-style';
    box.style.cssText = 'position:fixed;z-index:2147483647;pointer-events:none;border:2px solid #e8c46a;' +
      'background:rgba(232,196,106,.15);border-radius:3px;transition:none;display:none';
    const tip = DOC.createElement('div');
    tip.className = 'nightfall-style';
    tip.style.cssText = 'position:fixed;z-index:2147483647;left:50%;top:12px;transform:translateX(-50%);' +
      'background:#1b1e24;color:#e6e8ec;font:13px system-ui,sans-serif;padding:8px 12px;border-radius:8px;' +
      'border:1px solid #e8c46a;box-shadow:0 4px 16px rgba(0,0,0,.4);pointer-events:none';
    tip.textContent = 'Nightfall: click the spot that looks wrong (Esc to cancel)';
    DOC.documentElement.append(box);
    if (IS_TOP) DOC.documentElement.append(tip);
    const timeout = setTimeout(() => { tip.textContent = 'Cancelled'; done(); }, 60000);
    const done = () => {
      clearTimeout(timeout);
      DOC.removeEventListener('pointermove', move, true);
      DOC.removeEventListener('click', click, true);
      DOC.removeEventListener('keydown', key, true);
      box.remove();
      setTimeout(() => tip.remove(), 2500);
    };
    const move = (e) => {
      const el = e.target;
      if (!el?.getBoundingClientRect) return;
      const r = el.getBoundingClientRect();
      Object.assign(box.style, { display: 'block', left: r.x + 'px', top: r.y + 'px', width: r.width + 'px', height: r.height + 'px' });
    };
    const key = (e) => { if (e.key === 'Escape') { tip.textContent = 'Cancelled'; done(); } };
    const click = (e) => {
      e.preventDefault();
      e.stopPropagation();
      box.style.display = 'none';
      const stack = DOC.elementsFromPoint(e.clientX, e.clientY).filter((x) => !x.classList?.contains('nightfall-style')).slice(0, 10);
      const chain = [];
      for (let a = stack[0] && parentOf(stack[0]), i = 0; a && a.nodeType === 1 && i < 10; a = parentOf(a), i++) chain.push(a);
      const report = {
        nightfall: api.runtime.getManifest().version, url: location.origin + location.pathname, frame: IS_TOP ? 'top' : 'iframe',
        mode, theme: th, point: [e.clientX, e.clientY], viewport: [innerWidth, innerHeight],
        atPoint: stack.map(describe), ancestors: chain.map(describe),
      };
      const text = JSON.stringify(report, null, 1);
      if (!tip.isConnected) DOC.documentElement.append(tip);
      api.storage.local.set({ lastReport: text });
      navigator.clipboard?.writeText(text).then(
        () => { tip.textContent = 'Copied! Paste it in your message about what looks wrong.'; },
        () => { tip.textContent = 'Saved. Open the Nightfall popup → More → Copy last report.'; });
      done();
    };
    DOC.addEventListener('pointermove', move, true);
    DOC.addEventListener('click', click, true);
    DOC.addEventListener('keydown', key, true);
  }

  api.runtime.onMessage.addListener((msg) => {
    if (msg?.type === 'pick') startPicker();
  });

  if (IS_TOP) {
    // sendResponse rather than a returned promise: works in both Firefox and Chrome.
    api.runtime.onMessage.addListener((msg, sender, sendResponse) => {
      if (msg?.type === 'status') {
        sendResponse({ host, mode, siteMode: siteMode(), nativeDark, scheduledOff: cfg.enabled && !autoActive(),
          rules: rules.length });
      }
    });
  }
})();
