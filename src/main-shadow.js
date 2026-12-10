'use strict';
// Page world (manifest "world": "MAIN"): tell the content script when a page attaches a
// shadow root after the host element was already styled.
(() => {
  const orig = Element.prototype.attachShadow;
  if (!orig || orig.__nightfall) return;
  const wrapped = {
    attachShadow(init) {
      const sr = orig.call(this, init);
      try { this.dispatchEvent(new CustomEvent('nightfall-shadow', { bubbles: true, composed: true })); } catch { /* ignore */ }
      return sr;
    },
  }.attachShadow;
  wrapped.__nightfall = true;
  Object.defineProperty(Element.prototype, 'attachShadow', { value: wrapped, writable: true, configurable: true, enumerable: true });

  // Sites that build their CSS from script (insertRule, constructed sheets) change colors
  // without touching the DOM. Report the new rules' text (so only the elements they can
  // match are looked at again), or 'rescan' when whole sheets were swapped.
  let rulesBuf = [];
  let rescan = false;
  let timer = 0;
  const flush = () => {
    timer = 0;
    const detail = JSON.stringify({ rules: rulesBuf, rescan });
    rulesBuf = []; rescan = false;
    document.dispatchEvent(new CustomEvent('nightfall-css', { detail }));
  };
  // A big burst (CSS-in-JS first render) goes out in batches of 2000 rules: a rescan
  // would not find rules added to sheets that were already read.
  const report = (rule) => {
    if (rule === null) rescan = true;
    else rulesBuf.push(rule);
    if (rulesBuf.length >= 2000) { clearTimeout(timer); flush(); }
    else if (!timer) timer = setTimeout(flush, 30);
  };
  const ins = CSSStyleSheet.prototype.insertRule;
  if (typeof ins === 'function') {
    const w = { insertRule(rule, ...rest) { report(typeof rule === 'string' ? rule : String(rule)); return ins.call(this, rule, ...rest); } }.insertRule;
    Object.defineProperty(CSSStyleSheet.prototype, 'insertRule', { value: w, writable: true, configurable: true, enumerable: true });
  }
  for (const name of ['replace', 'replaceSync']) {
    const o = CSSStyleSheet.prototype[name];
    if (typeof o !== 'function') continue;
    const w = { [name](...args) { const r = o.apply(this, args); if (r && typeof r.then === 'function') r.then(() => report(null), () => {}); else report(null); return r; } }[name];
    Object.defineProperty(CSSStyleSheet.prototype, name, { value: w, writable: true, configurable: true, enumerable: true });
  }
  for (const proto of [Document.prototype, ShadowRoot.prototype]) {
    const d = Object.getOwnPropertyDescriptor(proto, 'adoptedStyleSheets');
    if (!d || !d.set) continue;
    Object.defineProperty(proto, 'adoptedStyleSheets', { ...d, set(v) { const r = d.set.call(this, v); report(null); return r; } });
  }
})();
