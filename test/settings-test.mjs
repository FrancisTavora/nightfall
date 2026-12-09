// Settings in real Firefox: tone sliders, per-site look, "only sites on the list",
// schedule, and the report-a-spot picker. Settings are written through the popup page.
import { launch, serve, sleep, POPUP } from './ff.mjs';

const srv = await serve(8773);
const ff = await launch({ extension: true });
let failed = 0;
const ok = (name, cond, info) => { if (!cond) failed++; console.log(cond ? 'ok   ' : 'FAIL ', name.padEnd(44), info ?? ''); };
const rgb = (s) => (s.match(/[\d.]+/g) || []).map(Number);

const { context: pop } = await ff.send('browsingContext.create', { type: 'tab' });
const popEval = async (expr) => (await ff.send('script.evaluate', { expression: expr, target: { context: pop }, awaitPromise: true })).result?.value;
const set = (obj) => popEval(`browser.storage.local.set(${JSON.stringify(obj)}).then(() => 'ok')`);
const page = srv.url + '/test/hover.html';
const bodyBg = () => ff.eval(`getComputedStyle(document.body).backgroundColor`);
// The page's own white panel (#btn) and the page background.
const rowBg = () => ff.eval(`getComputedStyle(document.getElementById('btn')).backgroundColor`);
const rootBg = () => ff.eval(`getComputedStyle(document.documentElement).backgroundColor`);

try {
  await ff.send('browsingContext.navigate', { context: pop, url: POPUP, wait: 'complete' });
  await ff.send('browsingContext.activate', { context: ff.ctx }); // background tabs run timers slowly
  await ff.goto(page);
  await sleep(1200);
  const base = rgb(await rowBg());
  ok('darkened by default', base.length && base[0] < 80, base.join(','));
  const baseRoot = rgb(await rootBg());
  // Changing a setting must switch colors at once, not fade through in-between colors.
  await ff.eval(`(() => { window.__fr = []; const el = document.getElementById('btn'); const f = () => { window.__fr.push(getComputedStyle(el).backgroundColor); if (window.__fr.length < 40) requestAnimationFrame(f); }; requestAnimationFrame(f); return '1'; })()`);
  await set({ darkness: 95 });
  await sleep(1000);
  const frames = [...new Set(await ff.eval(`JSON.stringify(window.__fr)`))];
  ok('setting change: no fade through other colors', frames.length <= 2, frames.join(' → '));
  await set({ darkness: 60 });
  await sleep(500);

  await set({ sepia: 100 });
  await sleep(1200);
  const sep = rgb(await rootBg());
  ok('sepia tints colors warm (red > blue)', sep[0] > sep[2] + 3, sep.join(','));
  const sepRow = rgb(await rowBg());
  ok('sepia also on page panels', sepRow[0] > sepRow[2] + 3, sepRow.join(','));

  await set({ sepia: 0, sites: { '127.0.0.1': { theme: { darkness: 100, contrast: 4.5, dimImages: false, brightness: 100, pageContrast: 100, sepia: 0, grayscale: 0 } } } });
  await sleep(1200);
  const own = rgb(await rootBg());
  ok('site’s own look applies (darker)', own[0] < baseRoot[0] && own[0] <= own[2], own.join(',') + ' vs ' + baseRoot.join(','));

  await set({ sites: {}, scope: 'listed' });
  await sleep(1200);
  const off = rgb(await rowBg());
  ok('"only sites on the list": unlisted site left alone', off[0] > 200 || off.length === 4 && off[3] === 0, off.join(','));

  await set({ sites: { '127.0.0.1': { mode: 'smart' } } });
  await sleep(1200);
  const listed = rgb(await rowBg());
  ok('listed site darkened', listed[0] < 80, listed.join(','));

  const h = new Date().getHours();
  const pad = (n) => String((n + 24) % 24).padStart(2, '0') + ':00';
  await set({ scope: 'all', sites: {}, auto: 'time', timeFrom: pad(h + 2), timeTo: pad(h + 3) });
  await sleep(1200);
  const sched = rgb(await rowBg());
  ok('schedule outside its hours: left alone', sched[0] > 200 || sched[3] === 0, sched.join(','));
  await set({ auto: 'time', timeFrom: pad(h - 1), timeTo: pad(h + 1) });
  await sleep(1200);
  ok('schedule inside its hours: darkened', rgb(await rowBg())[0] < 80);
  await set({ auto: 'always' });
  await sleep(600);

  // Picker: start it from the popup page, click the first row.
  await popEval(`browser.tabs.query({}).then((ts) => { const t = ts.find((x) => x.url.includes('hover.html')); return browser.tabs.sendMessage(t.id, { type: 'pick' }); }).then(() => 'ok', (e) => String(e))`);
  await sleep(300);
  const pos = await ff.eval(`JSON.stringify((() => { const r = document.getElementById('plain').getBoundingClientRect(); return [r.x + 20, r.y + r.height / 2]; })())`);
  await ff.send('input.performActions', { context: ff.ctx, actions: [{ type: 'pointer', id: 'mouse', parameters: { pointerType: 'mouse' },
    actions: [{ type: 'pointerMove', x: Math.round(pos[0]), y: Math.round(pos[1]) }, { type: 'pointerDown', button: 0 }, { type: 'pointerUp', button: 0 }] }] });
  await sleep(600);
  const rep = await popEval(`browser.storage.local.get('lastReport').then((r) => r.lastReport || '')`);
  let parsed = null;
  try { parsed = JSON.parse(rep); } catch { /* */ }
  ok('picker saved a report of the clicked spot', parsed && parsed.atPoint?.length > 0, parsed ? parsed.atPoint[0].el : rep.slice(0, 80));

  // Pictures on sites that don't let pages read them are judged by the background page;
  // SVG files included (Firefox can't make an ImageBitmap from them).
  const svg = await popEval(`browser.runtime.sendMessage({ type: 'img-info', url: ${JSON.stringify(srv.url + '/icons/icon.svg')} }).then((r) => JSON.stringify(r))`);
  ok('background judges an SVG picture', !!JSON.parse(svg || 'null')?.v, svg);
} finally {
  if (ff.logs.length) console.log(ff.logs.join('\n'));
  await ff.close();
  srv.close();
}
console.log(failed ? `${failed} FAILED` : 'PASSED');
process.exit(failed ? 1 : 0);
