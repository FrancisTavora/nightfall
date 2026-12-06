'use strict';
// What can the page's own CSS change? Built from the page's stylesheets, so that after a
// hover, a class change or new CSS we only re-read the elements that can really have
// changed color (instead of whole ancestor chains or the whole page).
//
// Only rules that set color-related properties count. Everything is kept over-inclusive:
// a false "may change" costs a re-read, a false "can't change" would leave a light patch.
var NFCssIndex = (() => {
  const COLOR_PROP = /color|background|border|fill|stroke|shadow|outline|^--/;
  const DYN = /:(?:hover|focus-within|focus-visible|focus|active)(?![\w-])/;
  const DYN_G = /:(?:hover|focus-within|focus-visible|focus|active)(?![\w-])/g;
  const PSEUDO_EL = /::?(?:before|after)(?![\w-])/;
  const STRIP_EL = /::[\w-]+(?:\((?:[^()]|\([^()]*\))*\))?|:(?:before|after|first-line|first-letter)(?![\w-])/g;
  const CLASS_G = /\.((?:[\w-]|\\.)+)/g;
  const ATTR_G = /\[\s*(?:[\w-]*\|)?([\w-]+)/g;

  const unesc = (s) => s.replace(/\\(.)/g, '$1');

  // Split at top-level commas (not inside :is(...) or [..] or strings).
  function splitList(sel) {
    const out = [];
    let depth = 0, q = null, start = 0;
    for (let i = 0; i < sel.length; i++) {
      const ch = sel[i];
      if (ch === '\\') { i++; continue; }
      if (q) { if (ch === q) q = null; continue; }
      if (ch === '"' || ch === "'") q = ch;
      else if (ch === '(' || ch === '[') depth++;
      else if (ch === ')' || ch === ']') depth--;
      else if (ch === ',' && depth === 0) { out.push(sel.slice(start, i).trim()); start = i + 1; }
    }
    out.push(sel.slice(start).trim());
    return out.filter(Boolean);
  }

  // Compound selectors and the combinators between them.
  function compounds(sel) {
    const parts = [], combs = [];
    let depth = 0, q = null, cur = '';
    for (let i = 0; i < sel.length; i++) {
      const ch = sel[i];
      if (ch === '\\') { cur += ch + (sel[i + 1] ?? ''); i++; continue; }
      if (q) { cur += ch; if (ch === q) q = null; continue; }
      if (ch === '"' || ch === "'") { q = ch; cur += ch; continue; }
      if (ch === '(' || ch === '[') depth++;
      else if (ch === ')' || ch === ']') depth--;
      if (depth === 0 && /[\s>+~]/.test(ch)) {
        let comb = ch.trim() ? ch : ' ';
        while (i + 1 < sel.length && /[\s>+~]/.test(sel[i + 1])) { i++; if (sel[i].trim()) comb = sel[i]; }
        if (cur) { parts.push(cur); combs.push(comb); cur = ''; }
        continue;
      }
      cur += ch;
    }
    if (cur) parts.push(cur);
    combs.length = Math.max(0, parts.length - 1);
    return { parts, combs };
  }

  // A compound without state pseudo-classes and pseudo-elements: which elements it can be.
  function cleanCompound(c) {
    const s = c.replace(DYN_G, '').replace(STRIP_EL, '').replace(/:(?:not|is|where)\(\s*\)/g, '');
    return s || '*';
  }

  function join(parts, combs, upto) {
    let s = '';
    for (let i = 0; i <= upto; i++) {
      if (i) s += combs[i - 1] === ' ' ? ' ' : ` ${combs[i - 1]} `;
      s += cleanCompound(parts[i]);
    }
    return s;
  }

  // Bucket a selector by its rightmost compound, like browsers do, so looking up the
  // rules for one element only tries the ones that can match it.
  function keyOf(compound) {
    let c = compound;
    for (let i = 0; i < 3; i++) c = c.replace(/\((?:[^()])*\)/g, '');
    c = c.replace(/\[[^\]]*\]/g, '');
    let m = /#((?:[\w-]|\\.)+)/.exec(c);
    if (m) return '#' + unesc(m[1]);
    m = /\.((?:[\w-]|\\.)+)/.exec(c);
    if (m) return '.' + unesc(m[1]);
    m = /^([a-zA-Z][\w-]*)/.exec(c);
    if (m) return m[1].toLowerCase();
    return '*';
  }

  function create(doc, onNew) {
    const probe = doc.createElement('div');
    const valid = (sel) => { try { probe.matches(sel); return true; } catch { return false; } };

    const seen = new WeakSet();       // sheets indexed
    const sizes = new WeakMap();      // adopted sheet → rule count when indexed
    const settled = new WeakSet();    // <link> elements that finished loading (or failed)
    const classes = new Set();        // class names in color rules
    const attrs = new Set();          // attribute names in color rules
    const hasClasses = new Set();     // ... inside :has() (change recolors ancestors)
    const sibClasses = new Set();     // ... before a + / ~ combinator (recolors siblings)
    // Classes / attributes that can change what the element's descendants (not just the
    // element itself) look like on their own: used in an ancestor position (`.open .x`),
    // inside :is()/:not() with a combinator, or in a rule that sets a CSS variable (which
    // inherits). A change of anything else can only recolor the element itself, so its
    // descendants keep their own colors and only need their backdrop updated.
    const ctxClasses = new Set();
    const ctxAttrs = new Set();
    const dyn = new Map();            // key → Map(selector → scope bits) for :hover etc.
    const pseudo = new Map();         // key → Set(selector) for colored ::before/::after
    let hostDyn = false;
    let missing = 0;                  // stylesheets we could not read (yet)
    let count = 0;
    let scratch = null;

    // bucket: Map(host selector → { bits, rest: Set of selectors for what it recolors,
    // or null for "anything inside" })
    // sib (for bits 4): { sel, deep, far } — which siblings it recolors (sel null: any),
    // whether their insides too, and whether beyond the next one (~ rather than +).
    function addTo(map, key, sel, bits, rest, sib) {
      let b = map.get(key);
      if (!b) map.set(key, b = new Map());
      let e = b.get(sel);
      if (!e) b.set(sel, e = { bits: 0, rest: new Set(), sibs: new Map(), far: false });
      e.bits |= bits;
      if (bits & 2) {
        if (rest === null) e.rest = null;
        else if (e.rest) { e.rest.add(rest); if (e.rest.size > 200) e.rest = null; }
      }
      if (bits & 4) {
        if (!sib || sib.sel === null) { e.sibs = null; e.far = true; }
        else {
          if (sib.far) e.far = true;
          if (e.sibs) {
            e.sibs.set(sib.sel, (e.sibs.get(sib.sel) || false) || sib.deep);
            if (e.sibs.size > 100) e.sibs = null;
          }
        }
      }
    }

    // Classes and attribute names a selector piece refers to (state pseudo-classes count
    // as the attributes that drive them).
    function names(s, cls, att) {
      for (const m of s.matchAll(CLASS_G)) cls.add(unesc(m[1]));
      for (const m of s.matchAll(ATTR_G)) att.add(m[1].toLowerCase());
      if (/:checked/.test(s)) { att.add('checked'); att.add('selected'); }
      if (/:(?:disabled|enabled)/.test(s)) att.add('disabled');
      if (/:(?:open|modal|popover-open)|\[open/.test(s)) att.add('open');
    }

    function addSelector(part, isPseudoRule, out, setsVar) {
      count++;
      names(part, classes, attrs);
      if (part.includes(':has(')) {
        for (const m of part.matchAll(CLASS_G)) hasClasses.add(unesc(m[1]));
      }
      const { parts, combs } = compounds(part);
      const last = parts.length ? parts[parts.length - 1] : '';
      if (setsVar || part.includes(':has(') || /\([^()]*[\s>+~]/.test(last)) names(part, ctxClasses, ctxAttrs);
      else for (let i = 0; i < parts.length - 1; i++) names(parts[i], ctxClasses, ctxAttrs);
      if (combs.some((c) => c === '+' || c === '~')) {
        for (const m of part.matchAll(CLASS_G)) sibClasses.add(unesc(m[1]));
      }
      if (DYN.test(part)) {
        if (part.includes(':host')) hostDyn = true;
        else {
          let k = -1;
          for (let i = 0; i < parts.length; i++) if (DYN.test(parts[i])) k = i;
          if (k >= 0) {
            let bits = k === parts.length - 1 ? 1 : (combs[k] === '+' || combs[k] === '~') ? 4 : 2;
            // A variable set on hover reaches everything inside through inheritance.
            if (setsVar && bits === 1) bits = 2;
            const host = join(parts, combs, k);
            let rest = null;
            if (bits === 2 && !setsVar) { rest = join(parts, combs, parts.length - 1); if (!valid(rest)) rest = null; }
            let sib = null;
            if (bits === 4) {
              const t = parts[k + 1].replace(DYN_G, '') || '*';
              sib = { sel: valid(t) ? t : null, deep: setsVar || k + 1 < parts.length - 1, far: combs[k] === '~' };
            }
            if (valid(host)) addTo(dyn, keyOf(parts[k].replace(DYN_G, '')), host, bits, rest, sib);
            else addTo(dyn, '*', '*', bits, null); // couldn't simplify: any element may be the trigger
          }
        }
      }
      if (isPseudoRule && PSEUDO_EL.test(part) && parts.length) {
        const host = join(parts, combs, parts.length - 1);
        if (valid(host)) addTo(pseudo, keyOf(parts[parts.length - 1]), host, 1);
        else addTo(pseudo, '*', '*', 1);
      }
      if (out) {
        const t = parts.length ? join(parts, combs, parts.length - 1) : '*';
        out.push(valid(t) ? t : '*');
      }
    }

    // 0: no color-related declaration, 1: some, 2: some, and it sets a CSS variable.
    function touches(style, pseudoRule) {
      let r = 0;
      for (let i = 0; i < style.length; i++) {
        const p = style[i];
        if (p.startsWith('--')) return 2;
        if (COLOR_PROP.test(p)) r = 1;
        else if (pseudoRule && p === 'content' && style.getPropertyValue('content').includes('url(')) r = 1;
      }
      return r;
    }

    function nested(sel, parent) {
      return splitList(sel).map((s) => (s.includes('&') ? s.replace(/&/g, `:is(${parent})`) : `:is(${parent}) ${s}`)).join(', ');
    }

    function walkRules(list, parent, out) {
      for (const r of list) {
        if (r.styleSheet !== undefined && r.href !== undefined) { // @import
          if (r.styleSheet) indexSheet(r.styleSheet, out);
          continue;
        }
        if (r.type === 6 || r.type === 7) continue; // @page, @keyframes
        if (r.selectorText !== undefined) {
          const sel = parent ? nested(r.selectorText, parent) : r.selectorText;
          const isPseudo = PSEUDO_EL.test(sel);
          const t = r.style ? touches(r.style, isPseudo) : 0;
          if (t) for (const p of splitList(sel)) addSelector(p, isPseudo, out, t === 2);
          if (r.cssRules?.length) walkRules(r.cssRules, sel, out);
          continue;
        }
        if (parent && r.style && !r.cssRules) { // declarations nested after child rules
          const isPseudo = PSEUDO_EL.test(parent);
          const t = touches(r.style, isPseudo);
          if (t) for (const p of splitList(parent)) addSelector(p, isPseudo, out, t === 2);
          continue;
        }
        if (r.cssRules) walkRules(r.cssRules, parent, out); // @media, @supports, @layer, @container ...
      }
    }

    function parse(text) {
      const sh = new (doc.defaultView.CSSStyleSheet)();
      sh.replaceSync(text);
      return sh;
    }

    let curRoot = doc;
    function indexSheet(sheet, out) {
      if (seen.has(sheet)) return;
      const root = curRoot;
      seen.add(sheet);
      let rules;
      try { rules = sheet.cssRules; } catch { rules = null; }
      if (rules) { walkRules(rules, null, out); return; }
      // Cross-origin sheet the page can't read either: fetch and parse a copy (the browser
      // usually has it cached). Until then we don't know everything.
      missing++;
      if (!sheet.href) return;
      // Chrome applies the page's cross-site rules to add-on content scripts; its
      // background worker may read the file instead.
      const api = globalThis.browser ?? globalThis.chrome;
      const foreign = !!globalThis.chrome?.dom && new URL(sheet.href).origin !== location.origin;
      (foreign ? Promise.reject() : fetch(sheet.href, { credentials: 'include', cache: 'force-cache' }))
        .then((r) => (r.ok ? r.text() : Promise.reject()))
        .catch(() => api.runtime.sendMessage({ type: 'css-text', url: sheet.href })
          .then((t) => (typeof t === 'string' ? t : Promise.reject())))
        .then((text) => {
          const copy = parse(text);
          const o = [];
          walkRules(copy.cssRules, null, o);
          missing--;
          onNew(o.length > 1500 ? null : o, root, [sheet]);
        })
        .catch(() => { /* stays missing: callers fall back to the slow, safe path */ });
    }

    function links(root) {
      return root.querySelectorAll('link[rel~="stylesheet" i]');
    }

    function linkPending(l) {
      if (settled.has(l) || l.disabled || !l.getAttribute('href')) return false;
      if (l.media && !doc.defaultView.matchMedia(l.media).matches) return false;
      try { if (l.sheet && l.sheet.cssRules.length) return false; } catch { if (l.sheet) return false; }
      return true;
    }

    return {
      // Index any sheets not seen yet (and all adopted sheets again when `adopted`).
      // New rules are reported through onNew(selectors) so their elements can be re-read.
      scan(roots, adopted = false) {
        for (const root of roots) {
          const out = [], sheets = [];
          curRoot = root;
          const add = (sh) => { const n = out.length; indexSheet(sh, out); if (out.length > n) sheets.push(sh); };
          try { for (const sh of root.styleSheets) if (!seen.has(sh)) add(sh); } catch { /* ignore */ }
          let ad = null;
          try { ad = root.adoptedStyleSheets; } catch { /* ignore */ }
          // Adopted sheets can be rewritten in place (replaceSync); look again at ones
          // whose size changed.
          if (ad) for (const sh of ad) {
            let n = -1;
            try { n = sh.cssRules.length; } catch { /* ignore */ }
            if (!seen.has(sh)) add(sh);
            else if (adopted && sizes.get(sh) !== n) {
              const k = out.length;
              try { walkRules(sh.cssRules, null, out); } catch { /* ignore */ }
              if (out.length > k) sheets.push(sh);
            }
            sizes.set(sh, n);
          }
          if (out.length) onNew(out.length > 1500 ? null : out, root, sheets);
        }
        curRoot = doc;
      },
      // Rule text a script inserted (insertRule): index it, report what it can match.
      addRules(texts) {
        const out = [];
        try {
          if (!scratch) scratch = parse('');
          scratch.replaceSync(texts.join('\n'));
          walkRules(scratch.cssRules, null, out);
        } catch {
          onNew(null, null, null);
          return;
        }
        if (out.length) onNew(out.length > 1500 ? null : out, null, null);
      },
      linkDone(l) { settled.add(l); },
      linkPending,
      // Do we know every color rule on the page?
      complete(roots) {
        if (missing) return false;
        for (const r of roots) for (const l of links(r)) if (linkPending(l)) return false;
        return true;
      },
      // Which other elements may a change of these classes recolor?
      //   0 nothing, 1 the element (and its insides), |2 its ancestors (:has), |4 its siblings,
      //   |8 its descendants' own colors (not just through what they inherit)
      classChange(oldValue, el) {
        const before = new Set((oldValue || '').split(/\s+/).filter(Boolean));
        let r = 0;
        const check = (c) => {
          if (classes.has(c)) r |= 1;
          if (hasClasses.has(c)) r |= 2;
          if (sibClasses.has(c)) r |= 4;
          if (ctxClasses.has(c)) r |= 8;
        };
        for (const c of el.classList) if (!before.delete(c)) check(c);
        for (const c of before) check(c);
        return r;
      },
      attrMatters(name) { return attrs.has(name); },
      // Can a change of this attribute change the descendants' own colors?
      attrCtx(name) { return ctxAttrs.has(name); },
      // How can this element's :hover/:focus/:active state recolor things?
      //   bits: 1 itself, 2 things inside it, 4 its siblings (and their insides)
      //   rest: for 2, selectors of the things inside (null: could be anything inside)
      //   sibs: for 4, Map(selector → deep) of the siblings it recolors (null: any, deep)
      //   far: siblings beyond the next one too
      dynInfo(el) {
        let bits = hostDyn && el.shadowRoot ? 3 : 0;
        let rest = bits & 2 ? null : new Set();
        let sibs = new Map(), far = false;
        const visit = (b) => {
          if (!b) return;
          for (const [sel, e] of b) {
            if ((bits & e.bits) === e.bits && (!(e.bits & 2) || rest === null) &&
              (!(e.bits & 4) || (sibs === null && far))) continue;
            let hit = false;
            try { hit = el.matches(sel); } catch { /* ignore */ }
            if (!hit) continue;
            bits |= e.bits;
            if (e.bits & 2 && rest) {
              if (e.rest === null) rest = null;
              else for (const r of e.rest) rest.add(r);
            }
            if (e.bits & 4) {
              if (e.far) far = true;
              if (e.sibs === null) sibs = null;
              else if (sibs) for (const [s, d] of e.sibs) sibs.set(s, sibs.get(s) || d);
            }
          }
        };
        visit(dyn.get('*'));
        visit(dyn.get(el.localName.toLowerCase()));
        if (el.id) visit(dyn.get('#' + el.id));
        for (const c of el.classList) visit(dyn.get('.' + c));
        return { bits, rest, sibs, far };
      },
      // Can this element's ::before / ::after be colored by the page?
      hasPseudo(el) {
        const visit = (b) => {
          if (!b) return false;
          for (const sel of b.keys()) { try { if (el.matches(sel)) return true; } catch { /* ignore */ } }
          return false;
        };
        if (visit(pseudo.get('*')) || visit(pseudo.get(el.localName.toLowerCase()))) return true;
        if (el.id && visit(pseudo.get('#' + el.id))) return true;
        for (const c of el.classList) if (visit(pseudo.get('.' + c))) return true;
        return false;
      },
      stats() { return { selectors: count, classes: classes.size, missing }; },
    };
  }

  return { create, splitList, compounds };
})();
