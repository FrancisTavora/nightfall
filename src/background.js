'use strict';

function hostOf(url) {
  try { return new URL(url).hostname; } catch { return ''; }
}

// Iframes ask which site they belong to, so per-site settings follow the tab, not the frame.
browser.runtime.onMessage.addListener((msg, sender) => {
  if (msg?.type === 'whoami') return Promise.resolve({ host: hostOf(sender.tab?.url) });
  if (msg?.type === 'svg-verdict') return svgVerdict(msg.svg);
  if (msg?.type === 'img-info') return imgInfo(msg.url, msg.crop);
});

// Pictures the page itself shows but that sit on another site which doesn't let pages
// read them (Gmail's theme pictures): the add-on may fetch them from here.
async function imgInfo(url, crop) {
  try {
    if (!/^https?:/.test(url)) return null;
    const res = await fetch(url, { credentials: 'include', cache: 'force-cache' });
    if (!res.ok) return null;
    const full = await createImageBitmap(await res.blob());
    const N = 48;
    const cv = document.createElement('canvas');
    cv.width = cv.height = N;
    const ctx = cv.getContext('2d');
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

browser.commands.onCommand.addListener(async (cmd) => {
  if (cmd !== 'toggle-site') return;
  const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
  const host = hostOf(tab?.url);
  if (!host) return;
  const { sites = {}, scope = 'all' } = await browser.storage.local.get(['sites', 'scope']);
  const e = { ...(sites[host] || {}) };
  const cur = e.mode || 'auto';
  if (scope === 'listed') {
    // Only sites on the list are darkened: toggle between on the list and not.
    if (cur === 'smart' || cur === 'filter') delete e.mode;
    else e.mode = 'smart';
  } else if (cur === 'off') delete e.mode;
  else e.mode = 'off';
  if (e.mode || e.theme) sites[host] = e;
  else delete sites[host];
  await browser.storage.local.set({ sites });
});
