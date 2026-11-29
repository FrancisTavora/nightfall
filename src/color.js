'use strict';
// Color helpers shared by the content script. Colors are {r, g, b, a}, r/g/b 0..255, a 0..1.
var NFColor = (() => {
  const cache = new Map();
  let probe = null;

  const RGB_RE = /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/i;
  // Any color token that can appear inside a computed gradient or box-shadow.
  const TOKEN_RE = /(?:rgba?|hsla?|oklch|oklab|lab|lch|hwb|color)\([^()]*\)|transparent/gi;

  function parse(str) {
    if (!str) return null;
    let c = cache.get(str);
    if (c !== undefined) return c;
    c = fastParse(str);
    if (c === null) c = slowParse(str);
    if (cache.size > 4000) cache.clear();
    cache.set(str, c);
    return c;
  }

  function fastParse(s) {
    if (s === 'transparent') return { r: 0, g: 0, b: 0, a: 0 };
    if (s[0] === '#') return parseHex(s);
    const m = RGB_RE.exec(s);
    if (!m) return null;
    let a = 1;
    if (m[4] !== undefined) a = m[4].endsWith('%') ? parseFloat(m[4]) / 100 : parseFloat(m[4]);
    return { r: +m[1], g: +m[2], b: +m[3], a };
  }

  function parseHex(s) {
    let h = s.slice(1);
    if (!/^[0-9a-f]+$/i.test(h) || ![3, 4, 6, 8].includes(h.length)) return null;
    if (h.length < 6) h = [...h].map((x) => x + x).join('');
    const n = (i) => parseInt(h.slice(i, i + 2), 16);
    return { r: n(0), g: n(2), b: n(4), a: h.length === 8 ? n(6) / 255 : 1 };
  }

  // Modern color spaces (oklch(), color(), ...) are resolved by painting one pixel.
  function slowParse(s) {
    if (s === 'none' || s === 'currentcolor' || s.startsWith('url(')) return null;
    try {
      if (!probe) {
        const cv = document.createElement('canvas');
        cv.width = cv.height = 1;
        probe = cv.getContext('2d', { willReadFrequently: true });
      }
      probe.clearRect(0, 0, 1, 1);
      probe.fillStyle = 'rgba(1,2,3,0)';
      probe.fillStyle = s;
      if (probe.fillStyle === 'rgba(1, 2, 3, 0)') return null;
      probe.fillRect(0, 0, 1, 1);
      const d = probe.getImageData(0, 0, 1, 1).data;
      return { r: d[0], g: d[1], b: d[2], a: d[3] / 255 };
    } catch {
      return null;
    }
  }

  function css(c) {
    const r = Math.round(c.r), g = Math.round(c.g), b = Math.round(c.b);
    if (c.a >= 0.999) return `rgb(${r}, ${g}, ${b})`;
    return `rgba(${r}, ${g}, ${b}, ${Math.round(c.a * 1000) / 1000})`;
  }

  function lin(v) {
    v /= 255;
    return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
  }

  // WCAG relative luminance (ignores alpha).
  function lum(c) {
    return 0.2126 * lin(c.r) + 0.7152 * lin(c.g) + 0.0722 * lin(c.b);
  }

  function contrast(a, b) {
    const la = lum(a), lb = lum(b);
    return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
  }

  // Paint `top` over an opaque `bottom`.
  function blend(top, bottom) {
    const a = top.a;
    if (a >= 1) return { r: top.r, g: top.g, b: top.b, a: 1 };
    if (a <= 0) return bottom;
    return {
      r: top.r * a + bottom.r * (1 - a),
      g: top.g * a + bottom.g * (1 - a),
      b: top.b * a + bottom.b * (1 - a),
      a: 1,
    };
  }

  function toHsl(c) {
    const r = c.r / 255, g = c.g / 255, b = c.b / 255;
    const max = Math.max(r, g, b), min = Math.min(r, g, b);
    const l = (max + min) / 2;
    if (max === min) return { h: 0, s: 0, l };
    const d = max - min;
    const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    let h;
    if (max === r) h = (g - b) / d + (g < b ? 6 : 0);
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    return { h: h * 60, s, l };
  }

  function fromHsl(h, s, l, a = 1) {
    l = Math.max(0, Math.min(1, l));
    s = Math.max(0, Math.min(1, s));
    const k = (n) => (n + h / 30) % 12;
    const q = s * Math.min(l, 1 - l);
    const f = (n) => l - q * Math.max(-1, Math.min(k(n) - 3, 9 - k(n), 1));
    return { r: f(0) * 255, g: f(8) * 255, b: f(4) * 255, a };
  }

  function same(x, y) {
    return Math.abs(x.r - y.r) < 0.5 && Math.abs(x.g - y.g) < 0.5 &&
      Math.abs(x.b - y.b) < 0.5 && Math.abs(x.a - y.a) < 0.002;
  }

  // What kind of picture is this? `d` is RGBA pixel data of a small copy of it.
  //   'ink'   dark single-color artwork on transparency (icons, logos)
  //   'white' nothing but white (corner pieces, white shapes, white icons)
  //   'paper' a document page: white with dark text and only touches of color
  //   'light' almost entirely white / pastel "paper" colors (diagrams, frames, scans)
  //   'keep'  everything else (photos, colorful art)
  function classifyPixels(d) {
    let vis = 0, light = 0, darkNeutral = 0, colored = 0;
    for (let i = 0; i < d.length; i += 4) {
      if (d[i + 3] < 26) continue;
      vis++;
      const r = d[i], g = d[i + 1], b = d[i + 2];
      const L = (r + g + b) / 765;
      const sat = Math.max(r, g, b) - Math.min(r, g, b);
      if (sat >= 70) colored++;
      else if (L > 0.8) light++;
      else if (L < 0.45) darkNeutral++;
    }
    const n = d.length / 4;
    if (!vis) return 'keep';
    if (vis / n < 0.7 && darkNeutral / vis > 0.85) return 'ink';
    // Dark wordmark with a colored accent (Amazon's black text + orange smile): still
    // mostly dark ink that would vanish on a dark page.
    if (vis / n < 0.7 && darkNeutral / vis >= 0.55 && light / vis < 0.05) return 'ink';
    if (light / vis >= 0.92 && darkNeutral / vis < 0.04 && colored / vis < 0.02) return 'white';
    const mid = vis - light - darkNeutral - colored;
    if (vis / n > 0.9 && light / vis >= 0.75 && colored / vis <= 0.08 && mid / vis <= 0.12) return 'paper';
    if (vis / n > 0.25 && light / vis >= 0.72) return 'light';
    return 'keep';
  }

  return { parse, css, lum, contrast, blend, toHsl, fromHsl, same, classifyPixels, TOKEN_RE };
})();
