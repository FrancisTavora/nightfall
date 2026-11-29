// Start a real headless Firefox with Nightfall loaded (WebDriver BiDi, no geckodriver).
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

export const extDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const POPUP = 'moz-extension://6e1f0f5e-0000-4000-8000-00000000f00d/popup/popup.html';
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function launch({ extension = true, width = 1400, height = 1000 } = {}) {
  const port = 9300 + Math.floor(Math.random() * 500);
  const profile = mkdtempSync(join(tmpdir(), 'nf-ff-'));
  writeFileSync(join(profile, 'user.js'), [
    'user_pref("browser.shell.checkDefaultBrowser", false);',
    'user_pref("datareporting.policy.dataSubmissionEnabled", false);',
    'user_pref("browser.aboutwelcome.enabled", false);',
    'user_pref("ui.systemUsesDarkTheme", 0);',
    // Fixed internal address, so tests can open the popup page.
    'user_pref("extensions.webextensions.uuids", "{\\"nightfall@francistavora.github.io\\":\\"6e1f0f5e-0000-4000-8000-00000000f00d\\"}");',
  ].join('\n'));
  const ff = spawn('firefox', ['--headless', '--no-remote', '--profile', profile,
    '--remote-debugging-port', String(port), '--width', String(width), '--height', String(height)],
    { stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: '1' } });
  let stderr = '';
  ff.stderr.on('data', (d) => { stderr += d; });

  let ws;
  for (let i = 0; i < 60; i++) {
    await sleep(500);
    try {
      ws = new WebSocket(`ws://127.0.0.1:${port}/session`);
      await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
      break;
    } catch { ws = null; }
  }
  if (!ws) { ff.kill(); throw new Error('Could not connect to Firefox\n' + stderr); }

  let id = 0;
  const pending = new Map();
  const logs = [];
  ws.onmessage = (m) => {
    const msg = JSON.parse(m.data);
    if (msg.id && pending.has(msg.id)) {
      const { res, rej } = pending.get(msg.id);
      pending.delete(msg.id);
      msg.type === 'error' ? rej(new Error(msg.error + ': ' + msg.message)) : res(msg.result);
    } else if (msg.method === 'log.entryAdded') {
      const e = msg.params;
      if (e.level === 'error' || e.level === 'warn') logs.push(`[${e.level}] ${e.text}`.slice(0, 400));
    }
  };
  const send = (method, params = {}) => new Promise((res, rej) => {
    const n = ++id;
    pending.set(n, { res, rej });
    ws.send(JSON.stringify({ id: n, method, params }));
  });

  await send('session.new', { capabilities: { alwaysMatch: { 'moz:firefoxOptions': {} } } });
  await send('session.subscribe', { events: ['log.entryAdded'] });
  if (extension) await send('webExtension.install', { extensionData: { type: 'path', path: extDir } });
  const { context: ctx } = await send('browsingContext.create', { type: 'tab' });
  await send('browsingContext.setViewport', { context: ctx, viewport: { width, height } });

  return {
    send, ctx, logs,
    goto: (url) => send('browsingContext.navigate', { context: ctx, url, wait: 'complete' }),
    // Evaluate in the page; the expression should produce a JSON string (or a promise of one).
    async eval(expression) {
      const r = await send('script.evaluate', { expression, target: { context: ctx }, awaitPromise: true, resultOwnership: 'none' });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.text);
      const v = r.result?.value;
      try { return JSON.parse(v); } catch { return v; }
    },
    async screenshot(path) {
      const shot = await send('browsingContext.captureScreenshot', { context: ctx });
      writeFileSync(path, Buffer.from(shot.data, 'base64'));
    },
    // Real mouse movement (triggers :hover), then wait.
    async hover(x, y, wait = 400) {
      await send('input.performActions', { context: ctx, actions: [{ type: 'pointer', id: 'mouse',
        parameters: { pointerType: 'mouse' }, actions: [{ type: 'pointerMove', x: Math.round(x), y: Math.round(y), duration: 60 }] }] });
      await sleep(wait);
    },
    activate: () => send('browsingContext.activate', { context: ctx }),
    async close() {
      try { await send('session.end'); } catch { /* already gone */ }
      ff.kill();
      await sleep(400);
      rmSync(profile, { recursive: true, force: true });
    },
  };
}

// Tiny static server for the repo, so content scripts run on the test pages.
export async function serve(port = 8766) {
  const http = await import('node:http');
  const { readFile } = await import('node:fs/promises');
  const types = { html: 'text/html', js: 'text/javascript', css: 'text/css', png: 'image/png', svg: 'image/svg+xml' };
  const server = http.createServer(async (req, res) => {
    try {
      const u = new URL(req.url, 'http://x');
      const delay = Number(u.searchParams.get('delay')) || 0;
      const body = await readFile(join(extDir, decodeURIComponent(u.pathname)));
      if (delay) await sleep(delay);
      res.writeHead(200, { 'content-type': types[u.pathname.split('.').pop()] || 'application/octet-stream' });
      res.end(body);
    } catch { res.writeHead(404); res.end(); }
  });
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${port}`, close: () => server.close() };
}
