// Start a real headless Chromium with the Chrome build of Nightfall (dist/chrome, made by
// ./build-chrome.sh) loaded, driven over the DevTools protocol. Same interface as ff.mjs.
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { extDir, sleep, serve } from './ff.mjs';

export { extDir, sleep, serve };
export const crDir = join(extDir, 'dist', 'chrome');
const BIN = process.env.CHROMIUM || ['/usr/bin/chromium', '/usr/bin/google-chrome-stable', '/usr/bin/chromium-browser'].find(existsSync);

export async function launch({ extension = true, width = 1400, height = 1000 } = {}) {
  if (extension && !existsSync(join(crDir, 'manifest.json'))) throw new Error('Run ./build-chrome.sh first');
  const port = 9800 + Math.floor(Math.random() * 500);
  const profile = mkdtempSync(join(tmpdir(), 'nf-cr-'));
  const args = ['--headless=new', `--user-data-dir=${profile}`, `--remote-debugging-port=${port}`,
    '--no-first-run', '--no-default-browser-check', '--disable-gpu', `--window-size=${width},${height}`,
    '--force-color-profile=srgb', '--disable-features=DisableLoadExtensionCommandLineSwitch'];
  if (extension) args.push(`--disable-extensions-except=${crDir}`, `--load-extension=${crDir}`);
  const cr = spawn(BIN, [...args, 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  cr.stderr.on('data', (d) => { stderr += d; });

  let wsUrl;
  for (let i = 0; i < 60 && !wsUrl; i++) {
    await sleep(300);
    try { wsUrl = (await (await fetch(`http://127.0.0.1:${port}/json/version`)).json()).webSocketDebuggerUrl; } catch { /* not up yet */ }
  }
  if (!wsUrl) { cr.kill(); throw new Error('Could not connect to Chromium\n' + stderr.slice(-2000)); }
  const ws = new WebSocket(wsUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });

  let id = 0;
  const pending = new Map();
  const waiters = [];
  const logs = [];
  ws.onmessage = (m) => {
    const msg = JSON.parse(m.data);
    if (msg.id && pending.has(msg.id)) {
      const { res, rej } = pending.get(msg.id);
      pending.delete(msg.id);
      msg.error ? rej(new Error(msg.error.message)) : res(msg.result);
      return;
    }
    if (msg.method === 'Log.entryAdded' && /error|warning/.test(msg.params.entry.level)) {
      logs.push(`[${msg.params.entry.level}] ${msg.params.entry.text}`.slice(0, 400));
    } else if (msg.method === 'Runtime.exceptionThrown') {
      const d = msg.params.exceptionDetails;
      logs.push(`[error] ${d.exception?.description || d.text}`.slice(0, 400));
    }
    for (let i = waiters.length - 1; i >= 0; i--) {
      if (waiters[i].method === msg.method && msg.sessionId === waiters[i].sid) { waiters[i].res(msg.params); waiters.splice(i, 1); }
    }
  };
  const raw = (method, params = {}, sessionId) => new Promise((res, rej) => {
    const n = ++id;
    pending.set(n, { res, rej });
    ws.send(JSON.stringify({ id: n, method, params, ...(sessionId ? { sessionId } : {}) }));
  });

  const { targetId } = await raw('Target.createTarget', { url: 'about:blank' });
  const { sessionId: sid } = await raw('Target.attachToTarget', { targetId, flatten: true });
  const send = (method, params) => raw(method, params, sid);
  await send('Page.enable');
  await send('Runtime.enable');
  await send('Log.enable');
  await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
  await raw('Target.activateTarget', { targetId });
  // Give the extension's worker a moment to start.
  if (extension) await sleep(800);

  return {
    send, ctx: targetId, logs,
    async goto(url) {
      const loaded = new Promise((res) => waiters.push({ method: 'Page.loadEventFired', sid, res }));
      await send('Page.navigate', { url });
      await Promise.race([loaded, sleep(30000)]);
    },
    async eval(expression) {
      const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
      const v = r.result?.value;
      try { return JSON.parse(v); } catch { return v; }
    },
    async screenshot(path) {
      const shot = await send('Page.captureScreenshot', { format: 'png' });
      writeFileSync(path, Buffer.from(shot.data, 'base64'));
    },
    async hover(x, y, wait = 400) {
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: Math.round(x), y: Math.round(y) });
      await sleep(wait);
    },
    activate: () => raw('Target.activateTarget', { targetId }),
    // The add-on's own id, from its service worker.
    async extId() {
      for (let i = 0; i < 20; i++) {
        const { targetInfos } = await raw('Target.getTargets');
        const sw = targetInfos.find((t) => t.type === 'service_worker' && t.url.startsWith('chrome-extension://') && t.url.endsWith('/src/sw.js'));
        if (sw) return new URL(sw.url).host;
        await sleep(250);
      }
      return null;
    },
    // Another tab (for the popup page): returns an eval for it.
    async openTab(url) {
      const { targetId: t } = await raw('Target.createTarget', { url: 'about:blank', background: true });
      const { sessionId: s } = await raw('Target.attachToTarget', { targetId: t, flatten: true });
      const nav = await raw('Page.navigate', { url }, s);
      if (nav.errorText) throw new Error(url + ': ' + nav.errorText);
      await sleep(800);
      await raw('Target.activateTarget', { targetId });
      return async (expression) => {
        const r = await raw('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, s);
        if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
        return r.result?.value;
      };
    },
    async close() {
      try { await raw('Browser.close'); } catch { /* already gone */ }
      cr.kill();
      await sleep(400);
      rmSync(profile, { recursive: true, force: true });
    },
  };
}
