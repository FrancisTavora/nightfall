// Turning a site off and on again (Alt+Shift+D, the popup's On/Off) must take effect at
// once, without reloading: off = the page's own colors everywhere, on = dark everywhere.
import { launch, serve, sleep, POPUP } from './ff.mjs';

const srv = await serve(8776);
const ff = await launch({ extension: true });
let failed = 0;
const ok = (name, cond, info) => { if (!cond) failed++; console.log(cond ? 'ok   ' : 'FAIL ', name.padEnd(46), info ?? ''); };
const { context: pop } = await ff.send('browsingContext.create', { type: 'tab' });
const popEval = async (expr) => (await ff.send('script.evaluate', { expression: expr, target: { context: pop }, awaitPromise: true })).result?.value;
const set = (obj) => popEval(`browser.storage.local.set(${JSON.stringify(obj)}).then(() => 'ok')`);
// Every visible element: is anything still ours, and how many light backgrounds / text
// elements with light backgrounds behind them are there.
const state = () => ff.eval(`JSON.stringify((() => {
  const p = (s) => (s.match(/[\\d.]+/g) || []).map(Number);
  const lum = (c) => (0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]) / 255;
  let ours = 0, lightBg = 0, darkBg = 0;
  const visit = (root) => {
    for (const el of root.querySelectorAll('*')) {
      if (el.shadowRoot) visit(el.shadowRoot);
      if (el.hasAttribute('data-nf') || el.hasAttribute('data-nf-b') || el.hasAttribute('data-nf-a')) ours++;
      const c = p(getComputedStyle(el).backgroundColor);
      if (c.length < 3 || (c.length > 3 && c[3] < 0.5) || !el.getClientRects().length) continue;
      if (lum(c) > 0.6) lightBg++; else if (lum(c) < 0.2) darkBg++;
    }
  };
  visit(document);
  const html = p(getComputedStyle(document.documentElement).backgroundColor);
  return { ours, lightBg, darkBg, styles: document.querySelectorAll('style.nightfall-style').length, html: html.slice(0, 3).join(',') };
})())`);

try {
  await ff.send('browsingContext.navigate', { context: pop, url: POPUP, wait: 'complete' });
  await ff.send('browsingContext.activate', { context: ff.ctx });
  for (const page of ['test/heavy.html?rows=120', 'test/hover.html', 'test/css-change.html']) {
    await set({ sites: {} });
    await ff.goto(`${srv.url}/${page}`);
    await sleep(3000);
    const on0 = await state();
    ok(`${page}: dark after load`, on0.lightBg === 0 && on0.ours > 0, JSON.stringify(on0));
    for (let round = 1; round <= 2; round++) {
      await set({ sites: { '127.0.0.1': { mode: 'off' } } });
      await sleep(800);
      const off = await state();
      ok(`${page}: off #${round}, page's own colors`, off.ours === 0 && off.styles === 0 && off.lightBg > 0, JSON.stringify(off));
      await set({ sites: {} });
      // A big page is redone from the top, a few thousand elements per frame: wait until done.
      let on;
      for (let i = 0; i < 30; i++) { await sleep(300); on = await state(); if (on.lightBg === 0) break; }
      ok(`${page}: on #${round}, dark again`, on.lightBg === 0 && on.ours > 0, JSON.stringify(on));
    }
  }
  // The shortcut on a page that uses the same keys itself (Gmail, Docs and YouTube take key
  // presses before Firefox hands them to add-ons).
  await set({ sites: {} });
  await ff.goto(`${srv.url}/test/hover.html`);
  await sleep(2000);
  await ff.eval(`(() => { window.__pageGot = 0; for (const t of [window, document]) t.addEventListener('keydown', (e) => { if (e.altKey && e.shiftKey && e.code === 'KeyD') { window.__pageGot++; e.preventDefault(); e.stopImmediatePropagation(); } }, true); return 'ok'; })()`);
  const press = () => ff.send('input.performActions', { context: ff.ctx, actions: [{ type: 'key', id: 'kb', actions: [
    { type: 'keyDown', value: '\uE00A' }, { type: 'keyDown', value: '\uE008' }, { type: 'keyDown', value: 'D' },
    { type: 'keyUp', value: 'D' }, { type: 'keyUp', value: '\uE008' }, { type: 'keyUp', value: '\uE00A' }] }] });
  const btn = () => ff.eval(`getComputedStyle(document.getElementById('btn')).backgroundColor`);
  await press();
  await sleep(900);
  const k1 = await btn();
  ok('shortcut turns the site off past the page', k1 === 'rgb(255, 255, 255)', k1);
  await press();
  await sleep(1500);
  const k2 = await btn();
  ok('pressed again: on again', k2 !== 'rgb(255, 255, 255)', k2);
  ok('the page itself never saw the key press', String(await ff.eval(`String(window.__pageGot)`)) === '0', String(await ff.eval(`String(window.__pageGot)`)));

  // A site that is already dark is left alone; the first press must darken it anyway.
  await set({ sites: {} });
  await sleep(600); // the background ignores a second toggle within 500 ms
  await ff.goto(`${srv.url}/test/native-dark.html?v=dark-body`);
  await sleep(2500);
  const card = () => ff.eval(`getComputedStyle(document.getElementById('card')).backgroundColor`);
  const d0 = await card();
  ok('dark site: left alone at first', d0 === 'rgb(255, 255, 255)', d0);
  await press();
  await sleep(1500);
  const d1 = await card();
  ok('dark site: shortcut darkens it', d1 !== 'rgb(255, 255, 255)', d1);
  await press();
  await sleep(1500);
  const d2 = await card();
  ok('dark site: pressed again, left alone', d2 === 'rgb(255, 255, 255)', d2);
} finally {
  await set({ sites: {} }).catch(() => {});
  if (ff.logs.length) console.log(ff.logs.slice(0, 5).join('\n'));
  await ff.close();
  srv.close();
}
console.log(failed ? `${failed} FAILED` : 'PASSED');
process.exit(failed ? 1 : 0);
