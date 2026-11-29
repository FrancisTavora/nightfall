// Open a URL in real headless Firefox with Nightfall and save a screenshot + page errors.
//
//   node test/firefox-run.mjs <url> <out.png> [waitMs] [--off] [--eval "js"] [--pre "js"]
//
// --off       open the page without the extension (for comparison)
// --pre "js"  run, then resize the window (makes Docs repaint), then --eval
// NF_BROWSER=chrome uses Chromium (after ./build-chrome.sh).
const { launch, sleep } = await import(process.env.NF_BROWSER === 'chrome' ? './cr.mjs' : './ff.mjs');

const args = process.argv.slice(2);
const url = args[0];
const out = args[1] || 'shot.png';
const wait = Number(args[2]) || 8000;
const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : null; };

const ff = await launch({ extension: !args.includes('--off') });
try {
  await ff.goto(url).catch((e) => console.log('navigate:', e.message));
  await sleep(wait);
  if (opt('--pre')) {
    await ff.eval(opt('--pre'));
    if (process.env.NF_BROWSER === 'chrome') await ff.send('Emulation.setDeviceMetricsOverride', { width: 1300, height: 1000, deviceScaleFactor: 1, mobile: false });
    else await ff.send('browsingContext.setViewport', { context: ff.ctx, viewport: { width: 1300, height: 1000 } });
    await sleep(3000);
  }
  if (opt('--eval')) console.log('eval:', JSON.stringify(await ff.eval(opt('--eval'))));
  await ff.screenshot(out);
  console.log('screenshot', out);
} catch (e) {
  console.error('ERROR', e.message);
} finally {
  console.log(ff.logs.length ? ff.logs.join('\n') : '(no errors/warnings logged)');
  await ff.close();
}
