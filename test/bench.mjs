// Heavy-page benchmark: a Gmail-like page (test/heavy.html) with and without Nightfall,
// in headless Firefox and Chromium (run ./build-chrome.sh first for Chromium).
//
//   node test/bench.mjs [ff|cr|both] [--rows=400] [--runs=1] [--off-only] [--on-only]
//
// Phases, each measured from inside the page with requestAnimationFrame (so time spent by
// the add-on on the main thread shows up as slow frames):
//   load   time until the page and Nightfall are idle; Nightfall's own main-thread time
//   storm  3 s of app activity (~25 DOM/class changes per frame, new rows, new <style>s)
//   scroll 3 s of virtual-list scrolling (rows replaced every frame)
//   hover  mouse sweeping over the thread list
//   type   typing into the compose box (input-to-next-frame latency)
//   sheet  a big stylesheet arriving (600 rules, some recoloring what is on the page)
//   open   opening a conversation (whole list swapped for a message view)
import { launch as ffLaunch, serve, sleep } from './ff.mjs';
import { launch as crLaunch } from './cr.mjs';

const args = process.argv.slice(2);
const opt = (k, d) => { const a = args.find((x) => x.startsWith(`--${k}=`)); return a ? a.split('=')[1] : d; };
const which = args.find((a) => !a.startsWith('--')) || 'both';
const rows = +opt('rows', 400);
const runs = +opt('runs', 1);
const modes = args.includes('--off-only') ? [false] : args.includes('--on-only') ? [true] : [false, true];

const srv = await serve(8790);
const url = `${srv.url}/test/heavy.html?rows=${rows}`;
const stats = (b) => b.eval(`(() => { document.dispatchEvent(new Event('nightfall-stats')); return document.documentElement.getAttribute('data-nf-stats') || '{}'; })()`);
const nfMs = (s) => (s.run || 0) + (s.sync || 0) + (s.rescan || 0);

async function one(name, launch, ext) {
  const b = await launch({ extension: ext, width: 1400, height: 1000 });
  const res = { browser: name, nightfall: ext };
  try {
    const t0 = Date.now();
    await b.goto(url);
    // Idle: no Nightfall work for 500 ms (or 20 s).
    let prev = -1, still = 0, s = {};
    for (let i = 0; i < 100 && still < 5; i++) {
      await sleep(100);
      s = ext ? await stats(b) : {};
      const cur = nfMs(s);
      still = cur === prev ? still + 1 : 0;
      prev = cur;
      if (!ext && i > 4) break;
    }
    res.loadMs = Date.now() - t0 - (ext ? 500 : 0);
    res.els = await b.eval(`String(document.getElementsByTagName('*').length)`);
    res.loadNf = Math.round(nfMs(s));
    res.styled = ext ? +(await b.eval(`String(document.querySelectorAll('[data-nf]').length)`)) : 0;
    const phase = async (expr, ms) => {
      const before = ext ? nfMs(await stats(b)) : 0;
      const r = await b.eval(`__nfBench.measure(() => __nfBench.${expr}, ${ms}).then(JSON.stringify)`);
      await sleep(300);
      const after = ext ? nfMs(await stats(b)) : 0;
      return { ...r, nfMs: Math.round(after - before) };
    };
    res.storm = await phase('storm(3000)', 3000);
    res.scroll = await phase('scroll(3000)', 3000);
    // Hover sweep (real pointer events).
    const hb = ext ? nfMs(await stats(b)) : 0;
    const pts = [];
    for (let i = 0; i < 80; i++) pts.push({ x: 400 + ((i * 97) % 900), y: 120 + ((i * 53) % 820) });
    const ht = Date.now();
    if (name === 'firefox') {
      await b.send('input.performActions', { context: b.ctx, actions: [{ type: 'pointer', id: 'mouse',
        parameters: { pointerType: 'mouse' }, actions: pts.map((p) => ({ type: 'pointerMove', x: p.x, y: p.y, duration: 16 })) }] });
    } else {
      for (const p of pts) await b.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x, y: p.y });
    }
    res.hover = { ms: Date.now() - ht, nfMs: ext ? Math.round(nfMs(await stats(b)) - hb) : 0 };
    res.type = await b.eval(`__nfBench.type(120).then(JSON.stringify)`);
    res.sheet = await phase('sheet()', 2000);
    res.open = await b.eval(`__nfBench.open().then(String)`);
    await sleep(1500);
    if (ext) {
      const f = await stats(b);
      res.totalNf = Math.round(nfMs(f));
      res.rules = f.rules;
      // Correctness spot checks: page is dark, text readable.
      res.check = await b.eval(`JSON.stringify((() => {
        const cs = (el) => getComputedStyle(el);
        const p = (s) => (s.match(/[\\d.]+/g) || []).map(Number);
        const bg = p(cs(document.getElementById('main')).backgroundColor);
        const fg = p(cs(document.querySelector('#main b') || document.body).color);
        return { mainBg: bg.slice(0, 3).join(','), text: fg.slice(0, 3).join(',') };
      })())`);
    }
    const errs = b.logs.filter((l) => !/Content-Security-Policy|downloadable font|favicon|Failed to load resource|ERR_FAILED/.test(l));
    if (errs.length) res.errors = errs.slice(0, 5);
  } finally {
    await b.close();
  }
  return res;
}

const browsers = [];
if (which === 'ff' || which === 'both') browsers.push(['firefox', ffLaunch]);
if (which === 'cr' || which === 'both') browsers.push(['chromium', crLaunch]);
try {
  for (const [name, launch] of browsers) {
    for (const ext of modes) {
      for (let r = 0; r < runs; r++) console.log(JSON.stringify(await one(name, launch, ext)));
    }
  }
} finally {
  srv.close();
}
