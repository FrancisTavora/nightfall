'use strict';
// Color mapping rules, shared by the page-styling script and the Docs canvas hook.
var NFPalette = (() => {
  const C = NFColor;
  const P = {
    baseL: 0.104,
    base: C.fromHsl(220, 0.08, 0.104),

    toneOn: false,
    toneCfg: { brightness: 100, contrast: 100, sepia: 0, grayscale: 0 },

    // darkness 0..100 (higher = darker page background); tone: the optional
    // brightness / contrast / sepia / grayscale adjustments (100, 100, 0, 0 = none).
    setup(darkness, tone) {
      P.baseL = 0.2 - (darkness / 100) * 0.16;
      P.base = C.fromHsl(220, 0.08, P.baseL);
      const t = { brightness: 100, contrast: 100, sepia: 0, grayscale: 0, ...(tone || {}) };
      P.toneCfg = t;
      P.toneOn = t.brightness !== 100 || t.contrast !== 100 || t.sepia !== 0 || t.grayscale !== 0;
    },

    // Applied to every color we output, like Dark Reader's sliders.
    tone(c) {
      if (!P.toneOn || !c) return c;
      const t = P.toneCfg;
      let { r, g, b } = c;
      if (t.sepia) {
        const s = t.sepia / 100;
        const sr = 0.393 * r + 0.769 * g + 0.189 * b;
        const sg = 0.349 * r + 0.686 * g + 0.168 * b;
        const sb = 0.272 * r + 0.534 * g + 0.131 * b;
        r += (sr - r) * s; g += (sg - g) * s; b += (sb - b) * s;
      }
      if (t.grayscale) {
        const k = t.grayscale / 100;
        const y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        r += (y - r) * k; g += (y - g) * k; b += (y - b) * k;
      }
      if (t.contrast !== 100) {
        const k = t.contrast / 100;
        r = (r - 128) * k + 128; g = (g - 128) * k + 128; b = (b - 128) * k + 128;
      }
      if (t.brightness !== 100) {
        const k = t.brightness / 100;
        r *= k; g *= k; b *= k;
      }
      const cl = (v) => Math.max(0, Math.min(255, v));
      return { r: cl(r), g: cl(g), b: cl(b), a: c.a };
    },

    // Light backgrounds → dark, keeping the gaps between shades so boxes stay visible.
    mapBg(c) {
      if (c.a === 0) return c;
      const { h, s, l } = C.toHsl(c);
      if (c.a <= 0.25) {
        // Faint dark overlays (hover tints) become faint light overlays.
        return l < 0.3 ? { r: 255, g: 255, b: 255, a: c.a * 0.7 } : c;
      }
      const Y = C.lum(c);
      if (Y < (s > 0.45 ? 0.5 : 0.3)) return c;
      // Vivid colors (highlighter yellow) stay darker so light text on them stays readable.
      const nl = Math.min(P.baseL + (1 - l) * 0.6, s > 0.5 ? 0.28 : 0.42);
      // HSL exaggerates the tint of near-whites (#f9fbfd reads as 50% saturated); damp it.
      return C.fromHsl(h, s * 0.7 * Math.min(1, (1 - l) * 5), nl, c.a);
    },

    // Foreground (text, icons): change only if hard to see on its new backdrop.
    fixFg(c, bg, minC) {
      if (!c || c.a === 0) return null;
      if (C.contrast(C.blend(c, bg), bg) >= minC) return null;
      const dark = C.lum(bg) < 0.2;
      const hsl = C.toHsl(c);
      let l = 1 - hsl.l;
      l = dark ? Math.max(l, 0.6) : Math.min(l, 0.4);
      const s = Math.min(hsl.s, 0.85);
      let a = c.a;
      let out = C.fromHsl(hsl.h, s, l, a);
      for (let i = 0; i < 40 && C.contrast(C.blend(out, bg), bg) < minC; i++) {
        if (dark ? l < 1 : l > 0) l = dark ? Math.min(1, l + 0.03) : Math.max(0, l - 0.03);
        else if (a < 1) a = Math.min(1, a + 0.1);
        else break;
        out = C.fromHsl(hsl.h, s, l, a);
      }
      return out;
    },

    // Borders / ring shadows: keep them as visible as they were originally (within reason).
    fixLine(c, bg, origBg) {
      if (!c || c.a === 0) return null;
      const origC = C.contrast(C.blend(c, origBg), origBg);
      if (origC < 1.1) {
        // Was invisible against its background: stay invisible.
        const n = P.mapBg({ ...c, a: Math.max(c.a, 0.26) });
        return C.same(n, c) ? null : { ...n, a: c.a };
      }
      let n = c;
      const hsl = C.toHsl(c);
      if (C.lum(c) > 0.3) n = C.fromHsl(hsl.h, hsl.s * 0.7, Math.min(P.baseL + 0.1 + (1 - hsl.l) * 0.6, 0.5), c.a);
      const target = Math.min(Math.max(origC, 1.3), 2.2);
      for (let i = 0; i < 30 && C.contrast(C.blend(n, bg), bg) < target; i++) {
        const h2 = C.toHsl(n);
        if (h2.l >= 1 && n.a >= 1) break;
        n = C.fromHsl(h2.h, h2.s, Math.min(1, h2.l + 0.03), Math.min(1, Math.max(n.a, 0.5) + 0.02));
      }
      return C.same(n, c) ? null : n;
    },
  };
  return P;
})();
