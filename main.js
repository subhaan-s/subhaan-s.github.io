/* main.js: page logic. Camera, input, frame loop.
 *
 * URL flags:  ?debug             show fps and resolution scale
 *             ?scale=0.25        force the resolution scale
 *             ?t=SECONDS&still   freeze time and drift (for screenshots)
 *             ?test=shadow       bare black hole on a white sky, for measuring its shadow
 */
'use strict';

(function () {
  const $ = id => document.getElementById(id);
  const root = document.documentElement, canvas = $('sim'), hint = $('hint');
  const { VIEW, PHYS, Renderer, AdaptiveScale, idlePath, tanHalfHeight } = window.BlackHole;

  const params = new URLSearchParams(location.search);
  const TEST = params.get('test') === 'shadow', FROZEN = params.has('still'), DEBUG = params.has('debug');
  const FORCED = Math.min(1, Math.max(0.1, parseFloat(params.get('scale')))) || 0;
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');

  const DEG = Math.PI / 180;
  const HOLE_Y = parseFloat(getComputedStyle(root).getPropertyValue('--hole-y')) / 100 || 0.4;   // shared with style.css
  const clamp = (x, a, b) => Math.min(b, Math.max(a, x));

  let renderer = null, started = false, lost = false, visible = true, warmUp = 0;

  /* ---------- Camera ----------
   * Position = idle path + offset. The path clock stops while the visitor is in control. */
  const START = params.has('t') ? parseFloat(params.get('t')) || 0 : reduced.matches ? 4 : 0;   // at 4 s a galaxy sits right behind the hole: the best still
  const cam = {
    clock: START, idle: 1, lastInput: -Infinity,
    az: 0, el: 0, vAz: 0, vEl: 0,                      // offset from the path and its speed, degrees
    zoom: Math.log(VIEW.DISTANCE), zoomTo: Math.log(VIEW.DISTANCE), reset: null
  };
  let gas = START;

  const elevation = () => idlePath(cam.clock).el + cam.el;
  function orbit(dAz, dEl) {
    cam.az += dAz;
    cam.el = clamp(elevation() + dEl, -85, 85) - idlePath(cam.clock).el;
  }
  function zoomBy(factor) { cam.zoomTo = clamp(cam.zoomTo + Math.log(factor), Math.log(10), Math.log(80)); }

  function userInput() {                              // any deliberate camera input
    cam.lastInput = performance.now(); cam.reset = null;
    hideHint(); wake();
  }
  function resetView() {
    userInput(); cam.lastInput = -Infinity; cam.vAz = cam.vEl = 0;
    cam.az = ((cam.az + 180) % 360 + 360) % 360 - 180; // go home the short way round
    cam.zoomTo = Math.log(VIEW.DISTANCE);
    cam.reset = { az: cam.az, el: cam.el, t: 0 };
    if (still()) { cam.az = cam.el = 0; cam.reset = null; }
  }

  function moveCamera(dt, now) {
    if (drag.size === 0 && !cam.reset) {               // inertia, then rest
      if (keys.size) {
        const k = 1 - Math.exp(-dt * 7), on = c => (keys.has(c) ? 1 : 0);
        cam.vAz += ((on('ArrowRight') - on('ArrowLeft')) * 42 - cam.vAz) * k;
        cam.vEl += ((on('ArrowUp') - on('ArrowDown')) * 30 - cam.vEl) * k;
        cam.lastInput = now;
      }
      orbit(cam.vAz * dt, cam.vEl * dt);
      if (!keys.size) { const f = Math.exp(-dt * 2.4); cam.vAz *= f; cam.vEl *= f; }
    }
    if (cam.reset) {
      const r = cam.reset, t = r.t = Math.min(1, r.t + dt / 1.5), left = Math.pow(1 - t, 3);
      cam.az = r.az * left; cam.el = r.el * left; if (t === 1) cam.reset = null;
    }
    // Four seconds after the last input the drift eases back in.
    const wanted = now - cam.lastInput > 4000 && drag.size === 0 ? 1 : 0;
    cam.idle = clamp(cam.idle + (wanted ? dt / 3 : -dt / 0.3), 0, 1);
    const ease = cam.idle * cam.idle * (3 - 2 * cam.idle);
    if (!cam.reset) cam.el -= clamp(cam.el / 4, -7, 7) * ease * dt;
    cam.clock += dt * ease;
    cam.zoom += (cam.zoomTo - cam.zoom) * (1 - Math.exp(-dt * 6));
    gas += dt;
  }

  /* ---------- Drawing ---------- */
  const size = { w: innerWidth, h: innerHeight };
  const phone = matchMedia('(pointer: coarse)').matches;
  // First guess at the resolution on a desktop: the development laptop's GPU holds 60 fps at about 2.3 million pixels, so a small window
  // starts at full size and a big one starts lower. The scaler corrects a wrong guess within a second or two, in either direction.
  const guess = Math.round(clamp(Math.sqrt(2.3e6 / (size.w * size.h * Math.min(devicePixelRatio || 1, 1.5) ** 2)), 0.6, 1) * 20) / 20;
  const quality = new AdaptiveScale(phone ? 0.5 : guess);
  const still = () => FROZEN || TEST || reduced.matches || quality.stuck;
  const weak = () => renderer.software || quality.stuck;
  let samples = 0, shown = 0;                          // still mode averages many slightly shifted frames; scale in use

  /* Text has to stay readable over whatever the visitor steers behind it. Along the idle path it already is;
     as the view gets closer, steeper or goes below the disc, a soft shade (style.css, main::before) fades in. */
  const ramp = (x, a, b) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
  let shade = '';
  function shadeText(el, dist) {
    const s = (1 - (1 - ramp(el, 22, 34)) * (1 - ramp(el, 5, -8)) * (1 - ramp(dist, 29, 21))).toFixed(2);
    if (s !== shade) root.style.setProperty('--shade', shade = s);
  }

  function draw(fresh, steering) {                     // fresh: weight of this frame against the previous ones
    const { w, h } = size, hold = still(), sharp = hold && !drag.size;     // a still picture has time for full quality
    shown = TEST ? 1 : FORCED || (sharp ? (weak() ? 0.6 : 1) : quality.scale);
    const px = Math.min(Math.min(devicePixelRatio || 1, 1.5) * shown, hold ? Math.sqrt(4e6 / (w * h)) : 9);
    const rw = Math.max(8, Math.round(w * px)); renderer.resize(rw, Math.max(8, Math.round(h * px)));
    if (TEST) return renderer.render({ time: 0, az: 0, el: 0, dist: PHYS.TEST_DISTANCE, tanX: PHYS.TEST_TAN * w / h, tanY: PHYS.TEST_TAN, shiftY: 0, pixel: 0, blend: 1, test: true, still: true });

    const tanY = tanHalfHeight(w, h), path = idlePath(cam.clock);
    shadeText(path.el + cam.el, Math.exp(cam.zoom));
    renderer.render({
      time: gas, az: (path.az + cam.az) * DEG, el: (path.el + cam.el) * DEG, dist: Math.exp(cam.zoom),
      tanX: tanY * w / h, tanY, shiftY: 1 - 2 * HOLE_Y, pixel: 2 * tanY / h, low: quality.low && !sharp,
      blend: hold ? 0.9999 / ++samples : fresh, clamp: hold ? 0 : steering ? 1 : 2, still: hold,
      stretch: clamp(((devicePixelRatio || 1) * w / rw - 1) * 2.4, 0, 1)    // 0 when the picture is drawn 1:1 on the screen, 1 from about 1.4x stretch up
    });
  }

  /* ---------- Frame loop ---------- */
  let raf = 0, lastFrame = 0, lastTick = 0, tick = 0, every = 1, gaps = [], refresh = Infinity, fps = 0;

  function wake() { samples = 0; schedule(); }
  function schedule() { if (!raf && renderer && !lost && visible && !document.hidden) raf = requestAnimationFrame(frame); }

  /* Learn the display's refresh rate. Skip frames above 100 Hz. Where the display or the system allows less
     than 60 fps (50 Hz screens, phones in low-power mode), aim for that: a smaller picture would not help. */
  function pace(now) {
    const gap = now - lastTick; lastTick = now;
    if (gap < 3 || gap > 200) return;
    gaps.push(gap); if (gaps.length > 24) gaps.shift();
    if (gaps.length < 4) return;
    const mid = [...gaps].sort((a, b) => a - b)[gaps.length >> 1];
    if (mid < 10.5) every = Math.round(1000 / 60 / mid); else if (mid > 14) every = 1;
    refresh = Math.min(refresh, mid); quality.budget = Math.max(1000 / 60, refresh);
  }

  function frame(now) {
    raf = 0; pace(now);
    try {
      if (!renderer.poll() || renderer.busy()) return schedule();      // shaders still compiling, or the GPU is behind
      if (!started && !still() && ++warmUp < 6) return schedule();     // a few empty frames to learn the refresh rate

      if (still()) {
        if (samples >= (TEST ? 1 : weak() ? 12 : 32)) return canvas.classList.add('is-settled');
        cam.zoom = cam.zoomTo; draw();
      } else {
        if (tick++ % every) return schedule();
        const ms = lastFrame ? now - lastFrame : 0; lastFrame = now;
        if (ms) { if (!FORCED) quality.feed(ms); fps += (1000 / ms - fps) * 0.08; }
        const dt = Math.min(ms, 100) / 1000, az0 = cam.az + cam.el, z0 = cam.zoom;
        moveCamera(dt, now);
        // Past frames fade within about 0.1 s at any frame rate, and faster while the visitor steers.
        const speed = Math.abs(cam.az + cam.el - az0) * 6 + Math.abs(cam.zoom - z0) * 90, calm = 1 - Math.exp(-clamp(ms, 16, 50) / 110);
        draw(clamp(calm + speed * 0.12, calm, 0.7), speed > 0.05);
      }
      if (!started) { started = true; requestAnimationFrame(show); }
      if (DEBUG) report();
      schedule();
    } catch (e) { fallback(e); }
  }

  function show() {
    root.classList.remove('no-webgl'); canvas.classList.add('is-ready');
    setTimeout(() => root.classList.remove('is-slow'), 1700);
  }
  function fallback(why) {                             // the CSS black hole takes over; everything else keeps working
    if (why) { console.info('Simulation off: ' + why.message); renderer = null; }
    root.classList.add('no-webgl'); hideHint();
  }
  function restart() { lastFrame = 0; gaps = []; lastTick = 0; quality.reset(); if (still()) wake(); else schedule(); }

  /* ---------- Input ---------- */
  const drag = new Map(), keys = new Set();
  let pinch = 0, tap = { t: 0, x: 0, y: 0 }, moved = 0, trail = [];

  const spread = () => { const [a, b] = [...drag.values()]; return Math.hypot(a.x - b.x, a.y - b.y); };   // between two fingers

  canvas.addEventListener('pointerdown', e => {
    if (e.button) return;
    canvas.setPointerCapture(e.pointerId);
    drag.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (drag.size === 1) { moved = 0; trail = []; }
    pinch = drag.size === 2 ? spread() : 0; cam.vAz = cam.vEl = 0;
    canvas.classList.add('is-dragging');
    userInput();
  });

  canvas.addEventListener('pointermove', e => {
    const p = drag.get(e.pointerId); if (!p) return;
    const dx = e.clientX - p.x, dy = e.clientY - p.y; p.x = e.clientX; p.y = e.clientY;
    moved += Math.abs(dx) + Math.abs(dy);
    if (drag.size === 1) {
      const k = 180 / Math.min(size.w, size.h);        // a swipe across the short side turns the view by 180 degrees
      orbit(-dx * k, dy * k);
      trail.push({ t: e.timeStamp, x: -dx * k, y: dy * k });
    } else if (drag.size === 2) {
      const d = spread();
      if (pinch && d) zoomBy(pinch / d);
      pinch = d; trail = [];
    }
    userInput();
  });

  function release(e) {
    if (!drag.delete(e.pointerId)) return;
    pinch = 0; userInput();
    if (drag.size) return;
    canvas.classList.remove('is-dragging');
    const recent = trail.filter(p => e.timeStamp - p.t < 90);
    if (recent.length > 1 && !still()) {               // let go while moving: keep gliding
      const s = Math.max(e.timeStamp - recent[0].t, 16) / 1000, sum = k => recent.reduce((a, p) => a + p[k], 0) / s;
      cam.vAz = clamp(sum('x'), -260, 260); cam.vEl = clamp(sum('y'), -200, 200);
    }
    if (e.type === 'pointerup' && moved < 8) {
      if (e.timeStamp - tap.t < 350 && Math.hypot(e.clientX - tap.x, e.clientY - tap.y) < 30) { resetView(); tap.t = 0; }
      else tap = { t: e.timeStamp, x: e.clientX, y: e.clientY };
    }
  }
  canvas.addEventListener('pointerup', release);
  canvas.addEventListener('pointercancel', release);

  canvas.addEventListener('wheel', e => {
    e.preventDefault();
    const d = e.deltaY * (e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? size.h : 1);
    zoomBy(Math.exp(clamp(d, -120, 120) * (e.ctrlKey ? 0.01 : 0.0016)));    // ctrlKey: trackpad pinch
    userInput();
  }, { passive: false });
  let pinched = 1;                                     // Safari reports a trackpad pinch as a "gesture"
  canvas.addEventListener('gesturestart', e => { e.preventDefault(); pinched = 1; });
  canvas.addEventListener('gesturechange', e => {
    e.preventDefault(); if (drag.size) return;
    zoomBy(pinched / e.scale); pinched = e.scale; userInput();
  });

  addEventListener('keydown', e => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (/^Arrow/.test(e.key)) {
      e.preventDefault(); userInput();
      if (still()) orbit((e.key === 'ArrowRight') * 5 - (e.key === 'ArrowLeft') * 5, (e.key === 'ArrowUp') * 4 - (e.key === 'ArrowDown') * 4);
      else keys.add(e.key);
    } else if (e.key === '+' || e.key === '=') { zoomBy(1 / 1.12); userInput(); }
    else if (e.key === '-' || e.key === '_') { zoomBy(1.12); userInput(); }
  });
  addEventListener('keyup', e => keys.delete(e.key));
  addEventListener('blur', () => keys.clear());

  /* ---------- Hint: from 2.5 s to 7 s, or until the first interaction ---------- */
  let hintDone = false;
  function hideHint() { hintDone = true; hint.classList.remove('is-visible'); }
  setTimeout(() => { if (!hintDone && renderer && !TEST) hint.classList.add('is-visible'); }, 2500);
  setTimeout(hideHint, 7000);

  /* ---------- ?debug ---------- */
  let meter = null;
  function report() {
    if (!meter) { meter = document.body.appendChild(document.createElement('pre')); meter.className = 'debug'; }
    meter.textContent = `${still() ? 'still' : Math.round(fps) + ' fps'}\nscale ${shown.toFixed(2)}${quality.low ? ' low' : ''}\n${canvas.width} x ${canvas.height}`;
  }

  /* ---------- Life cycle ---------- */
  new ResizeObserver(() => {
    const w = canvas.clientWidth, h = canvas.clientHeight; if (!w || !h) return;
    size.w = w; size.h = h; if (still()) wake();
  }).observe(canvas);
  new IntersectionObserver(([e]) => { visible = e.isIntersecting; if (visible) restart(); }).observe(canvas);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) restart(); });
  reduced.addEventListener('change', restart);

  canvas.addEventListener('webglcontextlost', e => {
    e.preventDefault(); lost = true; started = false; warmUp = 0;
    cancelAnimationFrame(raf); raf = 0;
    canvas.classList.remove('is-ready'); fallback();
  });
  canvas.addEventListener('webglcontextrestored', () => {
    lost = false;
    try { if (renderer) renderer.setup(); else renderer = new Renderer(canvas); restart(); } catch (e) { fallback(e); }
  });

  if (TEST) root.classList.add('is-test');
  try {
    renderer = new Renderer(canvas);
    if (renderer.software && !FORCED) {                // no GPU: show the CSS hole until the first frame is ready
      quality.scale = AdaptiveScale.MIN; quality.low = true; quality.bad = 1;
      if (!TEST) root.classList.add('is-slow');
    }
    schedule();
  } catch (e) { fallback(e); }
})();
