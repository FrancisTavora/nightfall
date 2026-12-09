'use strict';

const api = globalThis.browser ?? globalThis.chrome;

// Keep in sync with src/content.js.
const THEME_KEYS = ['darkness', 'contrast', 'dimImages', 'brightness', 'pageContrast', 'sepia', 'grayscale'];
const DEFAULTS = { enabled: true, scope: 'all', auto: 'always', timeFrom: '19:00', timeTo: '07:00',
  skipDark: true, darkness: 60, contrast: 4.5, dimImages: false, brightness: 100, pageContrast: 100,
  sepia: 0, grayscale: 0, sites: {} };
const $ = (id) => document.getElementById(id);
const $$ = (sel) => [...document.querySelectorAll(sel)];

let cfg = { ...DEFAULTS };
let host = '';
let tabId = null;
let status = null;

const entry = () => cfg.sites[host] || {};

function setEntry(e) {
  const sites = { ...cfg.sites };
  if (!e || (!e.mode && !e.theme)) delete sites[host];
  else sites[host] = e;
  save({ sites });
}

function save(patch) {
  Object.assign(cfg, patch);
  api.storage.local.set(patch);
  render();
  setTimeout(refreshStatus, 450);
}

// The values being edited: this site's own look, or the global one.
function themeTarget() {
  return entry().theme || null;
}
function themeValue(k) {
  const t = themeTarget();
  return t && t[k] !== undefined ? t[k] : cfg[k];
}
function setTheme(k, v) {
  const t = themeTarget();
  if (t) setEntry({ ...entry(), theme: { ...t, [k]: v } });
  else save({ [k]: v });
}

// Is dark mode wanted on this site (ignoring the global switch and schedule)?
function siteOn() {
  const m = entry().mode;
  if (m === 'smart' || m === 'filter') return true;
  if (m === 'off') return false;
  if (cfg.scope === 'listed') return false;
  return !(status?.nativeDark && cfg.skipDark);
}

function turnSite(on) {
  const e = { ...entry() };
  if (on) {
    if (siteOn()) return;
    if (cfg.scope === 'all' && e.mode === 'off' && !status?.nativeDark) delete e.mode;
    else e.mode = 'smart';
  } else {
    if (!siteOn()) return;
    if (cfg.scope === 'listed' && (e.mode === 'smart' || e.mode === 'filter')) delete e.mode;
    else e.mode = 'off';
  }
  setEntry(e);
}

// ---------- sliders ----------
function buildSliders() {
  for (const box of $$('.slider')) {
    const { key, min, max, step, unit } = box.dataset;
    const label = box.querySelector('label');
    const head = document.createElement('div');
    head.className = 'head';
    const out = document.createElement('output');
    head.append(label, out);
    const ctl = document.createElement('div');
    ctl.className = 'ctl';
    const dec = document.createElement('button');
    dec.textContent = '−';
    dec.title = 'Less';
    dec.setAttribute('aria-label', 'Less: ' + label.textContent);
    const inc = document.createElement('button');
    inc.textContent = '+';
    inc.title = 'More';
    inc.setAttribute('aria-label', 'More: ' + label.textContent);
    const range = document.createElement('input');
    Object.assign(range, { type: 'range', min, max, step });
    range.setAttribute('aria-label', label.textContent);
    ctl.append(dec, range, inc);
    box.append(head, ctl);
    const show = () => { out.textContent = range.value + unit; };
    range.addEventListener('input', show);
    range.addEventListener('change', () => setTheme(key, Number(range.value)));
    const nudge = (d) => {
      const v = Math.min(Number(max), Math.max(Number(min), Number(range.value) + d * Number(step)));
      range.value = v;
      show();
      setTheme(key, v);
    };
    dec.addEventListener('click', () => nudge(-1));
    inc.addEventListener('click', () => nudge(1));
    box._sync = () => { range.value = themeValue(key); show(); };
  }
}

// ---------- render ----------
// Buttons that show a choice by their .on class: tell screen readers too.
function mark(b, on) {
  b.classList.toggle('on', on);
  b.setAttribute('aria-pressed', String(on));
}

function render() {
  $('enabled').checked = cfg.enabled;
  $('host').textContent = host || 'This page can’t be changed';
  $('onlyHost').textContent = host || 'this site';

  const on = siteOn();
  for (const b of $$('#sitePill button')) {
    b.disabled = !host;
    mark(b, (b.dataset.on === '1') === on);
  }

  // Adjust
  const own = !!entry().theme;
  mark($('onlyHere'), own);
  $('onlyHere').disabled = !host;
  $('onlyHint').textContent = own
    ? `These settings are used on ${host} only. Turn off to go back to your normal settings.`
    : 'Changes apply to every site.';
  for (const box of $$('.slider')) box._sync?.();
  const tf = String(themeValue('contrast'));
  for (const b of $$('#textFix button')) mark(b, b.dataset.v === tf);
  $('dimImages').checked = !!themeValue('dimImages');

  // Site list
  for (const b of $$('#scope button')) mark(b, b.dataset.scope === cfg.scope);
  $('scopeHint').textContent = cfg.scope === 'listed'
    ? 'Only sites set to On are darkened. Open a site and press On at the top to add it.'
    : 'Every site is darkened, except sites set to Off.';
  const list = $('siteList');
  list.textContent = '';
  const names = Object.keys(cfg.sites).sort();
  for (const name of names) {
    const e = cfg.sites[name];
    const li = document.createElement('li');
    const n = document.createElement('span');
    n.className = 'name';
    n.textContent = name;
    li.append(n);
    const tags = [];
    if (e.mode === 'smart') tags.push(['On', true]);
    if (e.mode === 'filter') tags.push(['Invert', true]);
    if (e.mode === 'off') tags.push(['Off', false]);
    if (e.theme) tags.push(['Own look', false]);
    for (const [t, isOn] of tags) {
      const tag = document.createElement('span');
      tag.className = 'tag' + (isOn ? ' on' : '');
      tag.textContent = t;
      li.append(tag);
    }
    const x = document.createElement('button');
    x.className = 'x';
    x.textContent = '×';
    x.title = `Remove ${name} from the list`;
    x.addEventListener('click', () => {
      const sites = { ...cfg.sites };
      delete sites[name];
      save({ sites });
    });
    li.append(x);
    list.append(li);
  }
  $('siteEmpty').hidden = names.length > 0;

  // More
  for (const b of $$('#auto button')) mark(b, b.dataset.auto === cfg.auto);
  $('times').hidden = cfg.auto !== 'time';
  $('timeFrom').value = cfg.timeFrom;
  $('timeTo').value = cfg.timeTo;
  $('autoHint').textContent = {
    always: 'Darkens whenever Nightfall is on.',
    system: 'Darkens only while your system / Firefox is in dark mode.',
    time: 'Darkens only between these times.',
  }[cfg.auto] || '';
  const how = entry().mode === 'filter' ? 'filter' : 'smart';
  for (const b of $$('#how button')) {
    b.disabled = !host;
    mark(b, b.dataset.how === how);
  }
  $('skipDark').checked = cfg.skipDark;
}

async function refreshStatus() {
  const el = $('status');
  if (!cfg.enabled) { el.textContent = 'Nightfall is off everywhere.'; return; }
  if (tabId === null || !host) { el.textContent = ''; return; }
  try {
    status = await api.tabs.sendMessage(tabId, { type: 'status' }, { frameId: 0 });
  } catch {
    status = null;
    el.textContent = 'Reload the page to apply.';
    render();
    return;
  }
  let t;
  if (status.scheduledOff) t = 'Off right now because of your schedule (see More).';
  else if (status.mode === 'filter') t = 'Inverted.';
  else if (status.mode === 'smart') t = 'Darkened.';
  else if (status.nativeDark) t = 'Already dark, so left alone. Press On to darken it anyway.';
  else if (cfg.scope === 'listed' && !siteOn()) t = 'Not on your list. Press On to darken this site.';
  else t = 'Left as it is.';
  el.textContent = t;
  render();
}

function showTab(name) {
  for (const b of $$('.tabs button')) {
    b.classList.toggle('on', b.dataset.tab === name);
    b.setAttribute('aria-selected', String(b.dataset.tab === name));
  }
  for (const s of $$('.tab')) s.hidden = s.id !== 'tab-' + name;
  try { localStorage.setItem('tab', name); } catch { /* ignore */ }
}

async function init() {
  cfg = { ...DEFAULTS, ...(await api.storage.local.get(DEFAULTS)) };
  const { lastReport } = await api.storage.local.get('lastReport');
  const [tab] = await api.tabs.query({ active: true, currentWindow: true });
  tabId = tab?.id ?? null;
  try {
    const u = new URL(tab.url);
    host = /^https?:$/.test(u.protocol) ? u.hostname : '';
  } catch { host = ''; }

  buildSliders();
  render();
  let tabName = 'adjust';
  try { tabName = localStorage.getItem('tab') || 'adjust'; } catch { /* ignore */ }
  showTab(tabName);
  refreshStatus();

  $('enabled').addEventListener('change', (e) => save({ enabled: e.target.checked }));
  for (const b of $$('#sitePill button')) b.addEventListener('click', () => turnSite(b.dataset.on === '1'));
  for (const b of $$('.tabs button')) b.addEventListener('click', () => showTab(b.dataset.tab));

  $('onlyHere').addEventListener('click', () => {
    const e = { ...entry() };
    if (e.theme) delete e.theme;
    else e.theme = Object.fromEntries(THEME_KEYS.map((k) => [k, cfg[k]]));
    setEntry(e);
  });
  for (const b of $$('#textFix button')) b.addEventListener('click', () => setTheme('contrast', Number(b.dataset.v)));
  $('dimImages').addEventListener('change', (e) => setTheme('dimImages', e.target.checked));
  $('reset').addEventListener('click', () => {
    const t = themeTarget();
    const defaults = Object.fromEntries(THEME_KEYS.map((k) => [k, DEFAULTS[k]]));
    if (t) setEntry({ ...entry(), theme: defaults });
    else save(defaults);
  });

  for (const b of $$('#scope button')) b.addEventListener('click', () => save({ scope: b.dataset.scope }));
  for (const b of $$('#auto button')) b.addEventListener('click', () => save({ auto: b.dataset.auto }));
  $('timeFrom').addEventListener('change', (e) => save({ timeFrom: e.target.value || DEFAULTS.timeFrom }));
  $('timeTo').addEventListener('change', (e) => save({ timeTo: e.target.value || DEFAULTS.timeTo }));
  for (const b of $$('#how button')) {
    b.addEventListener('click', () => setEntry({ ...entry(), mode: b.dataset.how }));
  }
  $('skipDark').addEventListener('change', (e) => save({ skipDark: e.target.checked }));

  $('pick').disabled = tabId === null || !host;
  $('pick').addEventListener('click', async () => {
    try { await api.tabs.sendMessage(tabId, { type: 'pick' }); } catch { /* page not ready */ }
    window.close();
  });
  $('copyReport').disabled = !lastReport;
  $('copyReport').addEventListener('click', async () => {
    const { lastReport: r } = await api.storage.local.get('lastReport');
    if (!r) return;
    await navigator.clipboard.writeText(r);
    $('copyReport').textContent = 'Copied!';
  });
}

init();
