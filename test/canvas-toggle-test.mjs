// Google Docs-style canvas (test/docs-canvas.html): turning Nightfall off and on must
// repaint what is already drawn, without the page drawing it again.
import { launch, serve, sleep } from './ff.mjs';

const srv = await serve(8779);
const ff = await launch({ extension: false }); // the fixture loads the scripts itself
let failed = 0;
const ok = (name, cond, info) => { if (!cond) failed++; console.log(cond ? 'ok   ' : 'FAIL ', name.padEnd(44), info ?? ''); };
const px = () => ff.eval(`JSON.stringify((() => {
  const c = document.getElementById('c').getContext('2d');
  const at = (x, y) => [...c.getImageData(x, y, 1, 1).data].slice(0, 3);
  // Darkest pixel in a line of text: the text color.
  let ink = [255, 255, 255], inkL = 999, light = [0, 0, 0], lightL = -1;
  const d = c.getImageData(40, 88, 300, 16).data;
  for (let i = 0; i < d.length; i += 4) { const l = d[i] + d[i + 1] + d[i + 2]; if (l < inkL) { inkL = l; ink = [d[i], d[i + 1], d[i + 2]]; } if (l > lightL) { lightL = l; light = [d[i], d[i + 1], d[i + 2]]; } }
  return { page: at(5, 5), bar: at(35, 35), ink, light, block: at(60, 340) };
})())`);
const lum = (c) => (0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]) / 255;
try {
  await ff.goto(`${srv.url}/test/docs-canvas.html`);
  await sleep(2500);
  const on = await px();
  ok('dark page, light text', lum(on.page) < 0.2 && lum(on.light) > 0.6, JSON.stringify(on));
  const state = await ff.eval(`document.documentElement.getAttribute('data-nf-canvas')`);
  await ff.eval(`(document.documentElement.removeAttribute('data-nf-canvas'), 'ok')`);
  await sleep(300);
  const off = await px();
  ok('off: page white, text dark again', lum(off.page) > 0.95 && lum(off.ink) < 0.15, JSON.stringify(off));
  ok('off: picture keeps its colors', off.block.join() === '122,20,40', off.block.join());
  await ff.eval(`(document.documentElement.setAttribute('data-nf-canvas', ${JSON.stringify(state)}), 'ok')`);
  await sleep(300);
  const on2 = await px();
  ok('on again: same as before', JSON.stringify(on2) === JSON.stringify(on), JSON.stringify(on2));
  // Drawing after a repaint still works and is recolored.
  await ff.eval(`(() => { const c = document.getElementById('c').getContext('2d'); c.fillStyle = '#ffffff'; c.fillRect(400, 380, 40, 20); return 'ok'; })()`);
  const after = await ff.eval(`JSON.stringify([...document.getElementById('c').getContext('2d').getImageData(410, 390, 1, 1).data].slice(0, 3))`);
  ok('new drawing after a repaint is recolored', lum(after) < 0.2, JSON.stringify(after));
  // Darkness change repaints too.
  await ff.eval(`(document.documentElement.setAttribute('data-nf-canvas', ${JSON.stringify(state)}.replace(/^\\d+/, '100')), 'ok')`);
  await sleep(300);
  const dk = await px();
  ok('new darkness repaints the page', lum(dk.page) < lum(on.page), `${on.page} → ${dk.page}`);
  // Toggle off and on again; resolves after the repaint.
  const toggle = `const root = document.documentElement, v = root.getAttribute('data-nf-canvas');
    root.removeAttribute('data-nf-canvas');
    const back = () => new Promise((res) => setTimeout(() => { root.setAttribute('data-nf-canvas', v); res(); }, 100));`;
  // A canvas resized several times (Docs does it on scroll and zoom) is repainted once.
  const draws = await ff.eval(`(async () => {
    const cv = document.createElement('canvas');
    document.body.append(cv);
    for (let i = 0; i < 5; i++) {
      cv.width = 100 + i;
      const c = cv.getContext('2d');
      c.fillStyle = '#000000';
      c.fillText('x', 10, 10);
    }
    const P = CanvasRenderingContext2D.prototype, inner = P.fillText;
    let n = 0;
    P.fillText = function (...a) { if (this.canvas === cv) n++; return inner.apply(this, a); };
    ${toggle}
    await new Promise((r) => setTimeout(r, 100));
    P.fillText = inner;
    await back();
    return String(n);
  })()`);
  ok('resized canvas: repainted once per toggle', Number(draws) === 1, draws);
  // A see-through wash over the whole canvas is not a clear: what is under it stays.
  const under = await ff.eval(`(async () => {
    const cv = document.createElement('canvas');
    cv.width = cv.height = 50;
    document.body.append(cv);
    const c = cv.getContext('2d');
    c.fillStyle = '#ff0000';
    c.fillRect(0, 0, 20, 20);
    c.fillStyle = 'rgba(0, 0, 0, 0.3)';
    c.fillRect(0, 0, 50, 50);
    ${toggle}
    await new Promise((r) => setTimeout(r, 100));
    const px = [...c.getImageData(5, 5, 1, 1).data];
    await back();
    return px.join();
  })()`);
  ok('see-through wash keeps what is under it', Number(under.split(',')[0]) > 100, under);
} finally {
  if (ff.logs.length) console.log(ff.logs.slice(0, 5).join('\n'));
  await ff.close();
  srv.close();
}
console.log(failed ? `${failed} FAILED` : 'PASSED');
process.exit(failed ? 1 : 0);
