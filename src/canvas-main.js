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
  new MutationObserver(readState).observe(root, { attributes: true, attributeFilter: ['data-nf-canvas'] });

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
})();
