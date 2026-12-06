// CPU-profile Nightfall on the heavy page in Chromium (DevTools Profiler; content scripts
// run on the page's thread so they show up). Prints the top functions by self time.
//
//   node test/profile.mjs [load|storm|scroll|hover] [--rows=400]
// Run ./build-chrome.sh first.
import { launch, serve, sleep } from './cr.mjs';

const args = process.argv.slice(2);
const phase = args.find((a) => !a.startsWith('--')) || 'storm';
const rows = +((args.find((a) => a.startsWith('--rows=')) || '--rows=400').split('=')[1]);
const srv = await serve(8791);
const b = await launch();
try {
  await b.send('Profiler.enable');
  await b.send('Profiler.setSamplingInterval', { interval: 200 });
  if (phase === 'load') await b.send('Profiler.start');
  await b.goto(`${srv.url}/test/heavy.html?rows=${rows}`);
  await sleep(phase === 'load' ? 3000 : 4000);
  if (phase !== 'load') {
    await b.send('Profiler.start');
    if (phase === 'hover') {
      for (let i = 0; i < 80; i++) await b.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 400 + ((i * 97) % 900), y: 120 + ((i * 53) % 820) });
    } else await b.eval(`__nfBench.${phase}(3000).then(String)`);
    await sleep(500);
  }
  const { profile } = await b.send('Profiler.stop');
  const dt = profile.timeDeltas;
  const self = new Map();
  const byId = new Map(profile.nodes.map((n) => [n.id, n]));
  const hits = new Map();
  for (let i = 0; i < profile.samples.length; i++) hits.set(profile.samples[i], (hits.get(profile.samples[i]) || 0) + (dt[i] || 0));
  let total = 0;
  for (const [id, us] of hits) {
    const n = byId.get(id);
    const f = n.callFrame;
    const file = f.url.split('/').pop() || '(native)';
    const key = `${f.functionName || '(anon)'} ${file}:${f.lineNumber + 1}`;
    self.set(key, (self.get(key) || 0) + us);
    total += us;
  }
  const rowsOut = [...self].sort((a, b) => b[1] - a[1]).slice(0, 35);
  console.log(`total sampled ${Math.round(total / 1000)} ms`);
  for (const [k, us] of rowsOut) console.log(String(Math.round(us / 1000)).padStart(6), 'ms ', k);
  // Inclusive time for our own functions.
  const incl = new Map();
  const parent = new Map();
  for (const n of profile.nodes) for (const c of n.children || []) parent.set(c, n.id);
  for (const [id, us] of hits) {
    const seen = new Set();
    for (let x = id; x; x = parent.get(x)) {
      const f = byId.get(x).callFrame;
      if (!/content\.js|cssindex\.js|color\.js|palette\.js/.test(f.url)) continue;
      const key = `${f.functionName || '(anon)'} ${f.url.split('/').pop()}:${f.lineNumber + 1}`;
      if (seen.has(key)) continue;
      seen.add(key);
      incl.set(key, (incl.get(key) || 0) + us);
    }
  }
  console.log('--- inclusive (Nightfall functions)');
  for (const [k, us] of [...incl].sort((a, b) => b[1] - a[1]).slice(0, 25)) console.log(String(Math.round(us / 1000)).padStart(6), 'ms ', k);
} finally {
  await b.close();
  srv.close();
}
