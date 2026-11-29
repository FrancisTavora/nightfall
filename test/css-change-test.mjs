// Pages whose CSS changes after load: late stylesheet, class toggles, insertRule, a big
// added stylesheet, constructed sheets in a shadow root, and :hover rules. Everything
// light must end up dark.
import { launch, serve, sleep } from './ff.mjs';

const srv = await serve(8772);
const ff = await launch({ extension: true });
let failed = 0;
const lum = (s) => { const m = s.match(/[\d.]+/g).map(Number); return (0.2126 * m[0] + 0.7152 * m[1] + 0.0722 * m[2]) / 255; };
const check = (name, bg, maxL = 0.25) => {
  const ok = !bg.startsWith('rgba(0, 0, 0, 0)') && lum(bg) <= maxL;
  if (!ok) failed++;
  console.log(ok ? 'ok   ' : 'FAIL ', name.padEnd(28), bg);
};
try {
  await ff.goto(srv.url + '/test/css-change.html');
  await sleep(3500);
  const r = await ff.eval(`JSON.stringify(Object.fromEntries(['late', 'panel', 'injected', 'bigsheet', 'row'].map((id) => [id, getComputedStyle(document.getElementById(id)).backgroundColor]).concat([['in', getComputedStyle(document.getElementById('shadowhost').shadowRoot.getElementById('in')).backgroundColor]])))`);
  for (const [k, v] of Object.entries(r)) check(k, v);
  const pos = await ff.eval(`JSON.stringify((() => { const r = document.getElementById('item').getBoundingClientRect(); return [r.x + 10, r.y + r.height / 2]; })())`);
  await ff.hover(pos[0], pos[1], 300);
  const h = await ff.eval(`JSON.stringify([getComputedStyle(document.getElementById('item')).backgroundColor, getComputedStyle(document.getElementById('tip')).backgroundColor])`);
  check('hovered item', h[0]);
  check('tip (.menu:hover .tip)', h[1]);
} finally {
  if (ff.logs.length) console.log(ff.logs.join('\n'));
  await ff.close();
  srv.close();
}
console.log(failed ? `${failed} FAILED` : 'PASSED');
process.exit(failed ? 1 : 0);
