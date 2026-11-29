// Frames: see-through frames must not turn into white panels, and frames a page fills
// by script (Gmail) must be darkened too.
// NF_BROWSER=chrome runs it in Chromium (after ./build-chrome.sh).
const { launch, serve, sleep } = await import(process.env.NF_BROWSER === 'chrome' ? './cr.mjs' : './ff.mjs');

const srv = await serve(8773);
const ff = await launch({ width: 700, height: 300 });
let failed = false;
const check = (name, ok, got) => { if (!ok) failed = true; console.log(`${ok ? 'ok   ' : 'WRONG'} ${name.padEnd(48)} ${got}`); };
try {
  await ff.goto(`${srv.url}/test/scheme-frame.html`);
  await ff.activate();
  await sleep(2500);
  const s = await ff.eval(`JSON.stringify((() => { const d = document.getElementById('nav').contentDocument;
    return [getComputedStyle(d.documentElement).colorScheme, getComputedStyle(d.getElementById('first')).color]; })())`);
  // A differing scheme makes Firefox paint the frame's canvas behind it (white).
  check('frame asking for light scheme gets dark scheme', s[0] === 'dark', s[0]);
  const c = s[1].match(/\d+/g).map(Number);
  check('its text is light', c[0] > 150, s[1]);

  await ff.goto(`${srv.url}/test/written-frame.html`);
  await sleep(2500);
  const w = await ff.eval(`JSON.stringify(['w1','w2','w3'].map(id => { const d = document.getElementById(id).contentDocument; return getComputedStyle(d.getElementById('nav')).backgroundColor; }))`);
  w.forEach((bg, i) => check(`frame filled by script #${i + 1} darkened`, bg.match(/\d+/g).map(Number)[0] < 90, bg));
} finally {
  await ff.close();
  srv.close();
}
console.log(failed ? 'FAILED' : 'PASSED');
process.exit(failed ? 1 : 0);
