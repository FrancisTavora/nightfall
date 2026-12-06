// Readability audit: every visible text element's color against what is really behind
// it, after the page has been busy (heavy.html: storm, scroll, hovers, a new stylesheet,
// opening a conversation). Lists text below the contrast target and light backgrounds.
//
//   node test/contrast-audit.mjs [page=test/heavy.html] [--target=4.5]
import { launch, serve, sleep } from './ff.mjs';

const args = process.argv.slice(2);
const page = args.find((a) => !a.startsWith('--')) || 'test/heavy.html';
const target = +((args.find((a) => a.startsWith('--target=')) || '--target=4.5').split('=')[1]);
const srv = await serve(8775);
const ff = await launch({ extension: true });
const audit = () => ff.eval(`JSON.stringify((() => {
  const p = (s) => { const m = (s.match(/[\\d.]+/g) || []).map(Number); return m.length < 3 ? null : { r: m[0], g: m[1], b: m[2], a: m.length > 3 ? m[3] : 1 }; };
  const lin = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
  const L = (c) => 0.2126 * lin(c.r) + 0.7152 * lin(c.g) + 0.0722 * lin(c.b);
  const over = (c, b) => ({ r: c.r * c.a + b.r * (1 - c.a), g: c.g * c.a + b.g * (1 - c.a), b: c.b * c.a + b.b * (1 - c.a), a: 1 });
  const cr = (x, y) => { const a = L(x), b = L(y); return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05); };
  const backdrop = (el) => {
    const chain = [];
    for (let e = el; e; e = e.parentElement || e.getRootNode().host) chain.push(e);
    let bg = { r: 255, g: 255, b: 255, a: 1 };
    for (let i = chain.length - 1; i >= 0; i--) { const c = p(getComputedStyle(chain[i]).backgroundColor); if (c && c.a > 0) bg = over(c, bg); }
    return bg;
  };
  const low = [], light = [];
  let n = 0;
  const visit = (root) => {
    for (const el of root.querySelectorAll('*')) {
      if (el.shadowRoot) visit(el.shadowRoot);
      const own = [...el.childNodes].some((t) => t.nodeType === 3 && t.data.trim());
      if (!own || !el.getClientRects().length) continue;
      const cs = getComputedStyle(el);
      if (cs.visibility === 'hidden' || +cs.opacity === 0) continue;
      n++;
      const bg = backdrop(el);
      const fg = over(p(cs.color), bg);
      const r = cr(fg, bg);
      const id = el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') + (el.className && typeof el.className === 'string' ? '.' + el.className.trim().split(/\\s+/).slice(0, 2).join('.') : '');
      if (r < ${target} - 0.05) low.push(id + ' ' + r.toFixed(2));
      if (L(bg) > 0.4) light.push(id);
    }
  };
  visit(document);
  return { text: n, low: low.length, lowEx: low.slice(0, 8), light: light.length, lightEx: light.slice(0, 8) };
})())`);
try {
  await ff.goto(`${srv.url}/${page}`);
  await sleep(3500);
  const report = { loaded: await audit() };
  if (page.includes('heavy')) {
    await ff.eval(`__nfBench.storm(2000).then(String)`);
    await sleep(800);
    report.afterStorm = await audit();
    for (let i = 0; i < 25; i++) await ff.hover(400 + ((i * 97) % 900), 120 + ((i * 53) % 820), 60);
    await sleep(500);
    report.hovering = await audit();
    await ff.eval(`__nfBench.sheet().then(String)`);
    await sleep(1500);
    report.afterSheet = await audit();
    await ff.eval(`__nfBench.open().then(String)`);
    await sleep(1500);
    report.opened = await audit();
  }
  for (const [k, v] of Object.entries(report)) console.log(k.padEnd(11), JSON.stringify(v));
} finally {
  if (ff.logs.length) console.log(ff.logs.slice(0, 5).join('\n'));
  await ff.close();
  srv.close();
}
