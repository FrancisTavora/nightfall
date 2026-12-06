// Sites that are already dark are left alone (with "skip dark sites" on, the default),
// also when the dark background is on an inner element, not <html>/<body>.
import { launch, serve, sleep } from './ff.mjs';

const srv = await serve(8774);
const ff = await launch({ extension: true });
let failed = 0;
const cases = [['light', true], ['light-app', true], ['dark-body', false], ['dark-app', false]];
try {
  for (const [v, wantOn] of cases) {
    await ff.goto(`${srv.url}/test/native-dark.html?v=${v}`);
    await sleep(2500); // detection runs at DOMContentLoaded and again 500 ms after load
    const bg = await ff.eval(`getComputedStyle(document.getElementById('card')).backgroundColor`);
    const on = bg !== 'rgb(255, 255, 255)';
    const ok = on === wantOn;
    if (!ok) failed++;
    console.log(ok ? 'ok   ' : 'FAIL ', v.padEnd(12), wantOn ? 'darkened' : 'left alone', bg);
  }
} finally {
  if (ff.logs.length) console.log(ff.logs.join('\n'));
  await ff.close();
  srv.close();
}
console.log(failed ? `${failed} FAILED` : 'PASSED');
process.exit(failed ? 1 : 0);
