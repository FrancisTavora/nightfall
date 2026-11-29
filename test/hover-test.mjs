// Real-Firefox check: hovering must never paint a light background, not even for a frame.
//   node test/hover-test.mjs
// NF_BROWSER=chrome runs it in Chromium (after ./build-chrome.sh).
const { launch, serve, sleep } = await import(process.env.NF_BROWSER === 'chrome' ? './cr.mjs' : './ff.mjs');

const IDS = ['plain', 'fade', 'js', 'parent', 'kid', 'btn'];
const srv = await serve();
const ff = await launch();
let failed = false;
try {
  await ff.goto(`${srv.url}/test/hover.html`);
  await sleep(1500);
  // Each animation frame (= what gets painted), record the brightest background seen.
  await ff.eval(`(() => {
    const lum = (s) => { const m = s.match(/[\\d.]+/g).map(Number); const a = m.length > 3 ? m[3] : 1;
      return a < 0.3 ? 0 : (0.2126 * m[0] + 0.7152 * m[1] + 0.0722 * m[2]) / 255; };
    window.__max = Object.fromEntries(${JSON.stringify(IDS)}.map((id) => [id, 0])); window.__frames = 0;
    const els = ${JSON.stringify(IDS)}.map((id) => document.getElementById(id));
    const tick = () => { __frames++;
      for (const el of els) { const l = lum(getComputedStyle(el).backgroundColor); if (!(l <= (__max[el.id] ?? 0))) __max[el.id] = l; }
      requestAnimationFrame(tick); };
    requestAnimationFrame(tick);
    return 'ok';
  })()`);
  const boxes = await ff.eval(`JSON.stringify(Object.fromEntries(${JSON.stringify(IDS)}.map((id) => { const r = document.getElementById(id).getBoundingClientRect(); return [id, [r.x + r.width / 2, r.y + r.height / 2]]; })))`);
  for (let round = 0; round < 2; round++) {
    for (const id of ['plain', 'fade', 'js', 'parent', 'btn']) await ff.hover(...boxes[id], 450);
    await ff.hover(900, 600, 300);
  }
  const res = await ff.eval('JSON.stringify({ max: __max, frames: __frames })');
  // Final hovered state must also be visibly different from the resting state (hover still works).
  await ff.hover(...boxes.fade, 500);
  const hovered = await ff.eval(`getComputedStyle(document.getElementById('fade')).backgroundColor`);
  await ff.hover(900, 600, 500);
  const rest = await ff.eval(`getComputedStyle(document.getElementById('fade')).backgroundColor`);
  console.log(`frames sampled: ${res.frames}`);
  for (const id of IDS) {
    const bad = res.max[id] > 0.35;
    if (bad) failed = true;
    console.log(`${bad ? 'FLASH' : 'ok   '} ${id.padEnd(7)} brightest background ${(res.max[id] * 100).toFixed(0)}%`);
  }
  console.log(`hover feedback: resting ${rest} → hovered ${hovered}${rest === hovered ? '  (NO CHANGE)' : ''}`);
  if (rest === hovered) failed = true;

  // Static checks on the same page.
  const st = await ff.eval(`JSON.stringify({
    bgicon: getComputedStyle(document.getElementById('bgicon')).filter,
    pseudoicon: getComputedStyle(document.getElementById('pseudoicon')).filter,
    imgicon: getComputedStyle(document.getElementById('imgicon')).filter,
    photo: getComputedStyle(document.getElementById('photo')).filter,
    product: getComputedStyle(document.getElementById('product')).filter,
    corner: getComputedStyle(document.getElementById('corner')).fill,
    emoji: getComputedStyle(document.getElementById('emoji')).filter,
    chart: getComputedStyle(document.getElementById('chart')).filter,
    blend: getComputedStyle(document.getElementById('blend')).mixBlendMode,
    maskicon: getComputedStyle(document.getElementById('maskicon')).backgroundColor,
    lightwall: getComputedStyle(document.getElementById('lightwall')).backgroundImage,
    darkwall: getComputedStyle(document.getElementById('darkwall')).backgroundImage,
    xwall: getComputedStyle(document.getElementById('xwall')).backgroundImage,
    useicon: getComputedStyle(document.getElementById('useicon')).color,
    cpath: getComputedStyle(document.getElementById('cpath')).fill,
    xpath: getComputedStyle(document.getElementById('xpath')).stroke,
  })`);
  const check = (name, ok, got) => { if (!ok) failed = true; console.log(`${ok ? 'ok   ' : 'WRONG'} ${name}: ${got}`); };
  for (const k of ['bgicon', 'pseudoicon', 'imgicon']) check(`dark icon inverted (${k})`, st[k].includes('invert'), st[k]);
  check('photo left alone', st.photo === 'none', st.photo);
  check('white-background product photo left alone', st.product === 'none', st.product);
  const cl = st.corner.match(/\d+/g).map(Number);
  check('white corner shape darkened', cl[0] < 90, st.corner);
  check('colorful canvas (emoji) left alone', st.emoji === 'none', st.emoji);
  check('white chart canvas inverted', st.chart.includes('invert'), st.chart);
  check('photo blended into a gray tile shown normally', st.blend === 'normal', st.blend);
  const light = (c) => { const m = c.match(/[\d.]+/g).map(Number); return (m[0] + m[1] + m[2]) / 3 > 150 && (m[3] === undefined || m[3] > 0.5); };
  check('icon drawn as a mask stands out', light(st.maskicon), st.maskicon);
  check('light wallpaper behind text dimmed', st.lightwall.startsWith('linear-gradient(rgba(0, 0, 0'), st.lightwall.slice(0, 60));
  check('light wallpaper from another site dimmed', st.xwall.startsWith('linear-gradient(rgba(0, 0, 0'), st.xwall.slice(0, 60));
  check('dark wallpaper left alone', st.darkwall.startsWith('url('), st.darkwall.slice(0, 60));
  check('icon in the text color stays light', light(st.cpath), st.cpath);
  check('icon drawn from an SVG sprite stands out', light(st.useicon) && !/rgb\(\d{1,2},/.test(st.xpath), `${st.useicon} / sprite ${st.xpath}`);

  // A rule that recolors the hovered element's sibling.
  const sr = await ff.eval(`JSON.stringify((() => { const r = document.getElementById('sa').getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })())`);
  await ff.hover(sr[0], sr[1], 600);
  const sibBg = await ff.eval(`getComputedStyle(document.getElementById('sibtip')).backgroundColor`);
  check('hover rule on the next sibling stays dark', sibBg.startsWith('rgb(') && sibBg.match(/\d+/g).map(Number)[0] < 90, sibBg);
  await ff.hover(900, 600, 300);

  // Dim images must not make a Shopee-style absolutely positioned picture vanish.
  // (Settings are changed through the page here only to exercise the code path.)
  const size = async () => ff.eval(`(() => { const r = document.getElementById('shopimg').getBoundingClientRect(); return JSON.stringify([Math.round(r.width), Math.round(r.height)]); })()`);
  const before = await size();
  await ff.eval(`(() => { const st = document.createElement('style'); st.textContent = 'img,video{filter:brightness(0.82) contrast(1.05)}'; document.head.appendChild(st); return 'ok'; })()`);
  const after = await size();
  check('picture keeps its size with image dimming', before[0] === 96 && after[0] === 96 && after[1] === 96, `${before} → ${after}`);
  if (ff.logs.length) console.log(ff.logs.join('\n'));
} finally {
  await ff.close();
  srv.close();
}
console.log(failed ? 'FAILED' : 'PASSED');
process.exit(failed ? 1 : 0);
