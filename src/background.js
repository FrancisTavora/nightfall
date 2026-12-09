'use strict';

// Firefox (event page with a DOM) and Chrome (service worker, no DOM) share this file.
const api = globalThis.browser ?? globalThis.chrome;

function hostOf(url) {
  try { return new URL(url).hostname; } catch { return ''; }
}

// Iframes ask which site they belong to, so per-site settings follow the tab, not the frame.
// Answers go through sendResponse (Chrome ignores returned promises).
api.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  let p;
  if (msg?.type === 'whoami') p = Promise.resolve({ host: hostOf(sender.tab?.url) });
  else if (msg?.type === 'svg-verdict') p = svgVerdict(msg.svg);
  else if (msg?.type === 'img-info') p = imgInfo(msg.url, msg.crop);
  else if (msg?.type === 'css-text') p = cssText(msg.url);
  else if (msg?.type === 'toggle-site') p = toggleSite(hostOf(sender.tab?.url), sender.tab?.id);
  else return false;
  p.then((v) => sendResponse(v ?? null), () => sendResponse(null));
  return true;
});

function canvas(n) {
  if (typeof OffscreenCanvas === 'function') return new OffscreenCanvas(n, n);
  const cv = document.createElement('canvas');
  cv.width = cv.height = n;
  return cv;
}

// Style sheets from another site that the page's rules keep content scripts from reading.
async function cssText(url) {
  try {
    if (!/^https?:/.test(url)) return null;
    const res = await fetch(url, { credentials: 'include', cache: 'force-cache' });
    return res.ok ? await res.text() : null;
  } catch { return null; }
}

// Pictures the page itself shows but that sit on another site which doesn't let pages
// read them (Gmail's theme pictures): the add-on may fetch them from here.
async function imgInfo(url, crop) {
  try {
    if (!/^https?:/.test(url)) return null;
    const res = await fetch(url, { credentials: 'include', cache: 'force-cache' });
    if (!res.ok) return null;
    const blob = await res.blob();
    // SVG files don't decode to an ImageBitmap: draw them here (Firefox), or hand the file
    // back for the content script to read its colors (Chrome's worker can't draw SVG).
    if (/svg/.test(blob.type)) {
      const svg = (await blob.text()).slice(0, 3e6);
      const v = await svgVerdict(svg);
      return v ? { v } : { svg };
    }
    const full = await createImageBitmap(blob);
    const N = 48;
    const ctx = canvas(N).getContext('2d');
    if (crop) {
      const [x, y, w, h, bw, bh] = crop;
      const sx = bw ? full.width / bw : 1;
      const sy = bh ? full.height / bh : sx;
      ctx.drawImage(full, x * sx, y * sy, Math.max(1, w * sx), Math.max(1, h * sy), 0, 0, N, N);
    } else ctx.drawImage(full, 0, 0, N, N);
    full.close?.();
    const d = ctx.getImageData(0, 0, N, N).data;
    let sum = 0, n = 0;
    for (let i = 0; i < d.length; i += 4) {
      const a = d[i + 3] / 255;
      if (a < 0.1) continue;
      sum += a * (d[i] + d[i + 1] + d[i + 2]) / 765; n += a;
    }
    return { v: NFColor.classifyPixels(d), lum: n ? sum / n : 0 };
  } catch { return null; }
}

// Draw an SVG file small and classify its pixels (content scripts can't decode SVG files,
// and the page's own security policy may block them from trying via an <img>).
function svgVerdict(svg) {
  // A service worker can't decode SVG; the content script then uses its own guess.
  if (typeof Image !== 'function') return Promise.resolve(null);
  return new Promise((resolve) => {
    const N = 48;
    const img = new Image();
    img.onload = () => {
      try {
        const cv = document.createElement('canvas');
        cv.width = cv.height = N;
        const ctx = cv.getContext('2d');
        ctx.drawImage(img, 0, 0, N, N);
        resolve(NFColor.classifyPixels(ctx.getImageData(0, 0, N, N).data));
      } catch { resolve(null); }
    };
    img.onerror = () => resolve(null);
    img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
  });
}

// Alt+Shift+D (or whatever the user set it to). Pages with their own keyboard shortcuts
// (Gmail, Docs, YouTube) can swallow it before Firefox gives it to the add-on, so the
// content script also watches for it and asks for the toggle here. Both may arrive for
// one key press: the second one is ignored.
let lastToggle = 0;
async function toggleSite(host, tabId) {
  if (!host || Date.now() - lastToggle < 500) return;
  lastToggle = Date.now();
  const { sites = {}, scope = 'all', skipDark = true } = await api.storage.local.get(['sites', 'scope', 'skipDark']);
  // A site that is already dark is left alone by default: the press then has to turn it on.
  let nativeDark = false;
  if (tabId != null) {
    try { nativeDark = !!(await api.tabs.sendMessage(tabId, { type: 'status' }, { frameId: 0 }))?.nativeDark; } catch {}
  }
  const e = { ...(sites[host] || {}) };
  const cur = e.mode;
  // Same rules as the popup's On/Off (popup.js turnSite).
  const on = cur === 'smart' || cur === 'filter' ||
    (cur !== 'off' && scope !== 'listed' && !(nativeDark && skipDark));
  if (on) {
    if (scope === 'listed' && (cur === 'smart' || cur === 'filter')) delete e.mode;
    else e.mode = 'off';
  } else if (scope === 'all' && cur === 'off' && !nativeDark) delete e.mode;
  else e.mode = 'smart';
  if (e.mode || e.theme) sites[host] = e;
  else delete sites[host];
  await api.storage.local.set({ sites });
}

api.commands.onCommand.addListener(async (cmd) => {
  if (cmd !== 'toggle-site') return;
  const [tab] = await api.tabs.query({ active: true, currentWindow: true });
  toggleSite(hostOf(tab?.url), tab?.id);
});

// Tell content scripts the current shortcut (it can be changed in the browser's settings).
async function saveShortcut() {
  try {
    const c = (await api.commands.getAll()).find((x) => x.name === 'toggle-site');
    await api.storage.local.set({ shortcut: c?.shortcut || '' });
  } catch {}
}
saveShortcut();
api.commands.onChanged?.addListener(saveShortcut);
