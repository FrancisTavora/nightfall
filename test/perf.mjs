// Measure how much Nightfall slows pages down, in real headless Firefox.
//
//   node test/perf.mjs [--off] url...
//
// For each page: time to the load event, main-thread time spent by Nightfall during the
// first seconds, and the cost of moving the mouse across the page (event-to-paint time
// for each hover, from the Event Timing API).
import { launch, sleep } from './ff.mjs';

const args = process.argv.slice(2);
const off = args.includes('--off');
const urls = args.filter((a) => !a.startsWith('--'));

const ff = await launch({ extension: !off, width: 1400, height: 1000 });
try {
  for (const url of urls) {
    const t0 = Date.now();
    await ff.goto(url).catch((e) => console.log('navigate:', e.message));
    const wall = Date.now() - t0;
    await sleep(4000);
    const load = await ff.eval(`JSON.stringify((() => {
      document.dispatchEvent(new Event('nightfall-stats'));
      const n = performance.getEntriesByType('navigation')[0];
      return { dcl: Math.round(n.domContentLoadedEventEnd), load: Math.round(n.loadEventEnd),
        els: document.getElementsByTagName('*').length,
        styled: document.querySelectorAll('[data-nf]').length,
        stats: document.documentElement.getAttribute('data-nf-stats') };
    })())`);
    await ff.eval(`(() => {
      window.__ev = [];
      new PerformanceObserver((l) => { for (const e of l.getEntries()) if (e.name === 'pointerover' || e.name === 'pointermove') window.__ev.push(e.duration); })
        .observe({ type: 'event', durationThreshold: 16, buffered: false });
      window.__hp = [];
      addEventListener('pointerover', () => { window.__h0 = performance.now(); }, true);
      addEventListener('pointerover', () => { window.__hp.push(performance.now() - window.__h0); }, false);
      return '1';
    })()`);
    // Sweep the mouse over the page in a zig-zag, like moving up and down a menu.
    const pts = [];
    for (let i = 0; i < 60; i++) pts.push({ x: 80 + ((i * 97) % 1200), y: 60 + ((i * 53) % 880) });
    const start = Date.now();
    await ff.send('input.performActions', { context: ff.ctx, actions: [{ type: 'pointer', id: 'mouse',
      parameters: { pointerType: 'mouse' },
      actions: pts.map((p) => ({ type: 'pointerMove', x: p.x, y: p.y, duration: 30 })) }] });
    const sweep = Date.now() - start;
    await sleep(500);
    const hov = await ff.eval(`JSON.stringify((() => {
      document.dispatchEvent(new Event('nightfall-stats'));
      const s = (a) => a.slice().sort((x, y) => x - y);
      const hp = s(window.__hp), ev = s(window.__ev);
      const q = (a, p) => a.length ? Math.round(a[Math.min(a.length - 1, Math.floor(a.length * p))] * 10) / 10 : 0;
      return { n: hp.length, handlerMed: q(hp, 0.5), handlerP90: q(hp, 0.9), handlerMax: q(hp, 1),
        slowEvents: ev.length, slowP90: q(ev, 0.9), stats: document.documentElement.getAttribute('data-nf-stats') };
    })())`);
    console.log(JSON.stringify({ url, wall, ...load, sweep, hover: hov }));
  }
} finally {
  if (ff.logs.length) console.log(ff.logs.filter((l) => !/Content-Security-Policy|downloadable font/.test(l)).slice(0, 10).join('\n'));
  await ff.close();
}
