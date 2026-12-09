'use strict';
// Google Docs / Sheets / Slides: recolor canvas drawing. Runs in the page's own JS world
// (manifest "world": "MAIN"); hooking from the isolated content-script world crashes Docs
// because Firefox's security wrappers block it from reading the wrapped calls.
//
// These apps paint each page onto a <canvas>. Instead of inverting the whole canvas
// (which also inverts photos and logos), we wrap the 2D drawing calls and swap colors as
// they are drawn: page and cell fills go dark, text goes light, thin lines stay visible.
// drawImage/putImageData are untouched, so images keep their colors.
//
// The isolated content script turns this on by setting
// <html data-nf-canvas="darkness,contrast,brightness,pageContrast,sepia,grayscale">, and off
// by removing it.
(() => {
  if (window.__nightfallCanvas) return;
  window.__nightfallCanvas = true;

  const C = NFColor;
  const P = NFPalette;
  const WHITE = { r: 255, g: 255, b: 255, a: 1 };
  const root = document.documentElement;
  let on = false;
  let contrast = 4.5;
  const css = (c) => C.css(P.tone(c));
  let memo = new Map();
  let busy = false;

  function readState() {
    const v = root.getAttribute('data-nf-canvas');
    on = !!v;
    if (v) {
      const [d, c, br, ct, se, gr] = v.split(',').map(Number);
      P.setup(d, { brightness: br || 100, contrast: ct || 100, sepia: se || 0, grayscale: gr || 0 });
      contrast = c || 4.5;
    }
    memo = new Map();
  }
  readState();
  let lastState = root.getAttribute('data-nf-canvas');
  new MutationObserver(() => {
    readState();
    const now = root.getAttribute('data-nf-canvas');
    if (now !== lastState) { lastState = now; redrawAll(); }
  }).observe(root, { attributes: true, attributeFilter: ['data-nf-canvas'] });

  function recolor(kind, s) {
    const key = kind + s;
    let out = memo.get(key);
    if (out !== undefined) return out;
    const c = C.parse(s);
    let n = null;
    if (c && c.a > 0) {
      if (kind === 't') n = P.fixFg(c, P.base, contrast);
      else if (kind === 'l') n = P.fixLine(c, P.base, WHITE);
      else if (kind === 'b') n = P.mapBg(c);
      else n = C.lum(c) > 0.3 ? P.mapBg(c) : P.fixFg(c, P.base, 3); // path fill, role unknown
    }
    if (!n && P.toneOn && c) n = c;
    out = n && (P.toneOn || !C.same(n, c)) ? css(n) : s;
    if (memo.size > 2000) memo = new Map();
    memo.set(key, out);
    return out;
  }

  const proto = CanvasRenderingContext2D.prototype;
  const fill = Object.getOwnPropertyDescriptor(proto, 'fillStyle');
  const stroke = Object.getOwnPropertyDescriptor(proto, 'strokeStyle');

  function wrap(name, desc, kindOf) {
    const orig = proto[name];
    const wrapped = {
      [name](...args) {
        if (!on || busy) return orig.apply(this, args);
        const cur = desc.get.call(this);
        if (typeof cur !== 'string') return orig.apply(this, args); // gradients, patterns
        busy = true;
        let next;
        try { next = recolor(kindOf(args), cur); } catch { next = cur; } finally { busy = false; }
        if (next === cur) return orig.apply(this, args);
        desc.set.call(this, next);
        try { return orig.apply(this, args); } finally { desc.set.call(this, cur); }
      },
    }[name];
    Object.defineProperty(proto, name, { value: wrapped, writable: true, configurable: true, enumerable: true });
  }

  // Thin rectangles are underlines, table borders and rules, not backgrounds.
  const rectKind = (a) => (Math.abs(a[2]) <= 3 || Math.abs(a[3]) <= 3 ? 'l' : 'b');
  wrap('fillText', fill, () => 't');
  wrap('strokeText', stroke, () => 't');
  wrap('fillRect', fill, rectKind);
  wrap('fill', fill, () => 'f');
  wrap('strokeRect', stroke, () => 'l');
  wrap('stroke', stroke, () => 'l');

  // ---------- redrawing what is already on screen ----------
  // Docs draws each page once and keeps the picture; turning Nightfall on or off (or a new
  // darkness) would only show on parts it happens to draw again. So every canvas keeps a
  // list of the drawing calls since it was last cleared completely, and when the colors
  // change it is cleared and drawn again from that list, through the wrapped calls above
  // (which pick the colors for the new state).
  const NO_LOG = new Set(['getImageData', 'measureText', 'isPointInPath', 'isPointInStroke',
    'getTransform', 'getLineDash', 'getContextAttributes', 'createLinearGradient',
    'createRadialGradient', 'createConicGradient', 'createPattern', 'createImageData',
    'isContextLost', 'drawFocusIfNeeded', 'constructor']);
  const MAX_LOG = 150000;
  const logs = new WeakMap();   // canvas → [[name, args] | [0, prop, value] | [1, matrix]]
  const canvases = new Set();   // WeakRefs of canvases with a log
  const refs = new WeakMap();   // canvas → its one WeakRef in `canvases`
  const depth = new WeakMap();  // canvas → save() nesting
  let recording = true;
  const props = [];             // [name, original descriptor] of every settable state property
  const orig = {};
  const propSet = new Map();
  for (const name of Object.getOwnPropertyNames(proto)) {
    const d = Object.getOwnPropertyDescriptor(proto, name);
    if (d.set && name !== 'canvas') { props.push([name, d]); propSet.set(name, d); }
    else if (typeof d.value === 'function') orig[name] = d.value;
  }

  // A fresh log that starts from the context's current state.
  function startLog(ctx) {
    const cv = ctx.canvas;
    const log = [[1, ctx.getTransform()]];
    for (const [name, d] of props) log.push([0, name, d.get.call(ctx)]);
    log.push(['setLineDash', [ctx.getLineDash()]]);
    for (let i = depth.get(cv) || 0; i > 0; i--) log.push(['save', []]);
    if (!refs.has(cv)) { const r = new WeakRef(cv); refs.set(cv, r); canvases.add(r); }
    logs.set(cv, log);
    return log;
  }

  // Does this rectangle cover the whole canvas (so nothing drawn before it still shows)?
  function covers(ctx, x, y, w, h) {
    const m = orig.getTransform.call(ctx);
    if (m.b || m.c) return false;
    const cv = ctx.canvas;
    const x0 = Math.min(x * m.a, (x + w) * m.a) + m.e, x1 = Math.max(x * m.a, (x + w) * m.a) + m.e;
    const y0 = Math.min(y * m.d, (y + h) * m.d) + m.f, y1 = Math.max(y * m.d, (y + h) * m.d) + m.f;
    return x0 <= 0 && y0 <= 0 && x1 >= cv.width && y1 >= cv.height;
  }

  for (const name of Object.keys(orig)) {
    if (NO_LOG.has(name)) continue;
    const inner = proto[name];
    const logged = {
      [name](...args) {
        if (recording && this.canvas instanceof HTMLCanvasElement) {
          const cv = this.canvas;
          if (name === 'save') depth.set(cv, (depth.get(cv) || 0) + 1);
          else if (name === 'restore') depth.set(cv, Math.max(0, (depth.get(cv) || 0) - 1));
          else if (name === 'reset') depth.set(cv, 0);
          let log = logs.get(cv);
          // A fill hides what is under it only when it is opaque: the canvas reports
          // opaque colors as #rrggbb and see-through ones as rgba(...) (gradients: objects).
          const full = (name === 'clearRect' || (name === 'fillRect' && this.globalAlpha === 1 &&
            this.globalCompositeOperation === 'source-over' && String(this.fillStyle)[0] === '#')) &&
            covers(this, ...args);
          if (full || name === 'reset' || log === undefined) log = startLog(this);
          if (log) {
            if (log.length > MAX_LOG) logs.set(cv, null); // too busy to keep: wait for a clear
            else log.push([name, args]);
          }
        }
        return inner.apply(this, args);
      },
    }[name];
    Object.defineProperty(proto, name, { value: logged, writable: true, configurable: true, enumerable: true });
  }
  for (const [name, d] of props) {
    Object.defineProperty(proto, name, {
      configurable: true, enumerable: d.enumerable, get: d.get,
      set(v) {
        if (recording && this.canvas instanceof HTMLCanvasElement) {
          const log = logs.get(this.canvas);
          if (log && log.length <= MAX_LOG) log.push([0, name, v]);
        }
        d.set.call(this, v);
      },
    });
  }
  // A canvas resized (even to the same size) is cleared and its state reset.
  const cproto = HTMLCanvasElement.prototype;
  for (const dim of ['width', 'height']) {
    const d = Object.getOwnPropertyDescriptor(cproto, dim);
    Object.defineProperty(cproto, dim, {
      configurable: true, enumerable: d.enumerable, get: d.get,
      set(v) { if (recording) { logs.delete(this); depth.delete(this); } d.set.call(this, v); },
    });
  }

  function redraw(cv) {
    const log = logs.get(cv);
    if (!log) return;
    const ctx = cv.getContext('2d');
    if (!ctx) return;
    orig.save.call(ctx);
    orig.setTransform.call(ctx, 1, 0, 0, 1, 0, 0);
    orig.clearRect.call(ctx, 0, 0, cv.width, cv.height);
    orig.restore.call(ctx);
    // Back to the state the log starts from: no saved states, then its first entries.
    for (let i = 0; i < 64; i++) orig.restore.call(ctx);
    for (const e of log) {
      if (e[0] === 1) orig.setTransform.call(ctx, e[1]);
      else if (e[0] === 0) propSet.get(e[1]).set.call(ctx, e[2]);
      else proto[e[0]].apply(ctx, e[1]);
    }
  }

  function redrawAll() {
    recording = false;
    try {
      const list = [];
      for (const ref of canvases) {
        const cv = ref.deref();
        if (!cv || !logs.has(cv)) { canvases.delete(ref); if (cv) refs.delete(cv); continue; }
        list.push(cv);
      }
      // Canvases drawn onto others (caches) first, then the ones on the page.
      list.sort((a, b) => a.isConnected - b.isConnected);
      for (const cv of list) { try { redraw(cv); } catch {} }
    } finally { recording = true; }
  }
})();
