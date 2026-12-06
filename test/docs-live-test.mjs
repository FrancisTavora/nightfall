// Real Google Docs (a public document): turning Nightfall off and on for the site must
// repaint the document area at once, without reloading. Needs internet.
//
//   node test/docs-live-test.mjs [docUrl]
import { launch, sleep, POPUP } from './ff.mjs';

const url = process.argv[2] || 'https://docs.google.com/document/d/195j9eDD3ccgjQRttHhJPymLJUCOUjs-jmwTrekvdjFE/edit';
const ff = await launch({ extension: true });
let failed = 0;
const ok = (name, cond, info) => { if (!cond) failed++; console.log(cond ? 'ok   ' : 'FAIL ', name.padEnd(40), info ?? ''); };
const { context: pop } = await ff.send('browsingContext.create', { type: 'tab' });
const popEval = async (expr) => (await ff.send('script.evaluate', { expression: expr, target: { context: pop }, awaitPromise: true })).result?.value;
const set = (obj) => popEval(`browser.storage.local.set(${JSON.stringify(obj)}).then(() => 'ok')`);
// The document tile holds the text (the page itself is an element behind it): share of
// light and of dark pixels among the drawn (opaque) ones.
const tile = () => ff.eval(`JSON.stringify((() => {
  const c = document.querySelector('canvas.kix-canvas-tile-content');
  if (!c) return null;
  const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
  let light = 0, dark = 0, n = 0;
  for (let i = 0; i < d.length; i += 4 * 37) { if (d[i + 3] < 200) continue; n++; const l = d[i] + d[i + 1] + d[i + 2]; if (l > 690) light++; else if (l < 150) dark++; }
  return { light: +(light / n).toFixed(3), dark: +(dark / n).toFixed(3) };
})())`);
try {
  await ff.send('browsingContext.navigate', { context: pop, url: POPUP, wait: 'complete' });
  await ff.send('browsingContext.activate', { context: ff.ctx });
  await ff.goto(url);
  await sleep(6000);
  const on = await tile();
  ok('text drawn light', on && on.light > 0.8, JSON.stringify(on));
  await set({ sites: { 'docs.google.com': { mode: 'off' } } });
  await sleep(1500);
  const off = await tile();
  ok('off: text dark again at once', off && off.dark > 0.8, JSON.stringify(off));
  if (process.env.SHOTS) await ff.screenshot(process.env.SHOTS + '-off.png');
  await set({ sites: {} });
  await sleep(1500);
  const on2 = await tile();
  ok('on again: light text at once', on2 && on2.light > 0.8, JSON.stringify(on2));
  if (process.env.SHOTS) await ff.screenshot(process.env.SHOTS + '-on.png');
} finally {
  await set({ sites: {} }).catch(() => {});
  const errs = ff.logs.filter((l) => /nightfall|canvas-main|content\.js/i.test(l));
  if (errs.length) console.log(errs.slice(0, 5).join('\n'));
  await ff.close();
}
console.log(failed ? `${failed} FAILED` : 'PASSED');
process.exit(failed ? 1 : 0);
