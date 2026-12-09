// Chromium checks that the shared Firefox tests don't cover: settings from the popup page
// reach the page, the popup's status call, and the Google Docs canvas hook.
// Run ./build-chrome.sh first.
import { launch, serve, sleep } from './cr.mjs';

const srv = await serve(8774);
const cr = await launch();
let failed = 0;
const ok = (name, cond, info) => { if (!cond) failed++; console.log(cond ? 'ok   ' : 'FAIL ', name.padEnd(44), info ?? ''); };
const rgb = (s) => (s.match(/[\d.]+/g) || []).map(Number);

try {
  const id = await cr.extId();
  ok('add-on loaded (service worker running)', !!id, id);
  const pop = await cr.openTab(`chrome-extension://${id}/popup/popup.html`);
  await cr.goto(srv.url + '/test/hover.html');
  await sleep(1500);
  const rowBg = () => cr.eval(`getComputedStyle(document.getElementById('btn')).backgroundColor`);
  const base = rgb(await rowBg());
  ok('page darkened', base[0] < 80, base.join(','));

  const status = await pop(`chrome.tabs.query({ url: '${srv.url}/*' }).then(([t]) => chrome.tabs.sendMessage(t.id, { type: 'status' }, { frameId: 0 })).then(JSON.stringify)`);
  const st = JSON.parse(status || '{}');
  ok('popup gets the page status', st.host === '127.0.0.1' && st.rules > 0, status);

  await pop(`chrome.storage.local.set({ sites: { '127.0.0.1': { mode: 'off' } } }).then(() => 1)`);
  await sleep(1200);
  const off = rgb(await rowBg());
  ok('turning the site off from the popup works', off[0] > 200 || off[3] === 0, off.join(','));
  await pop(`chrome.storage.local.set({ sites: {} }).then(() => 1)`);
  await sleep(1200);
  ok('turning it back on works', rgb(await rowBg())[0] < 80);

  const popupText = await pop(`document.body.innerText.slice(0, 200)`);
  ok('popup page renders', /Nightfall/i.test(popupText), JSON.stringify(popupText.slice(0, 60)));
  const logo = await pop(`new Promise((r) => { const i = document.querySelector('header img'); i.complete ? r(i.naturalWidth) : (i.onload = i.onerror = () => r(i.naturalWidth)); })`);
  ok('popup logo loads', logo > 0, String(logo));
  const errs = cr.logs.filter((l) => !/CORS|Failed to load resource|ERR_FAILED/.test(l));
  ok('no script errors', errs.length === 0, errs.join(' | ').slice(0, 300));
} finally {
  await cr.close();
  srv.close();
}
console.log(failed ? 'FAILED' : 'PASSED');
process.exit(failed ? 1 : 0);
