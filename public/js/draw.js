// Approximates drawing: a pad you draw on (recording compact strokes on an 800 x 600 page) and a renderer that
// draws or replays strokes stroke by stroke. Strokes are [colour, size, x0, y0, x1, y1, ...] (see engine.js).
// The last palette colour is the eraser: it rubs out down to the paper underneath.
(function (root) {
  const Engine = root.ApproximatesEngine;
  const W = Engine.CANVAS_W;
  const H = Engine.CANVAS_H;
  const PALETTE = Engine.PALETTE;
  const SIZES = Engine.SIZES;
  const ERASER = PALETTE.length - 1;
  const MIN_STEP = 2.5; // page pixels between recorded points

  // Sizes the canvas's backing store for sharp lines, and maps page coordinates onto it.
  function fit(canvas) {
    const dpr = Math.min(2, root.devicePixelRatio || 1);
    const rect = canvas.getBoundingClientRect();
    const w = Math.max(1, Math.round(rect.width * dpr));
    const h = Math.max(1, Math.round((rect.width * H / W) * dpr));
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    const ctx = canvas.getContext('2d');
    ctx.setTransform(w / W, 0, 0, h / H, 0, 0);
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    return ctx;
  }

  function strokeStyle(ctx, s) {
    const eraser = s[0] === ERASER;
    ctx.globalCompositeOperation = eraser ? 'destination-out' : 'source-over';
    ctx.strokeStyle = eraser ? '#000' : typeof s[0] === 'string' ? s[0] : PALETTE[s[0]];
    ctx.fillStyle = ctx.strokeStyle;
    ctx.lineWidth = SIZES[s[1]];
  }

  // Draws points [from, to) of a stroke (a dot when it's a single point).
  function drawSegment(ctx, s, from, to) {
    strokeStyle(ctx, s);
    const n = (s.length - 2) / 2;
    if (n === 1) {
      ctx.beginPath();
      ctx.arc(s[2], s[3], SIZES[s[1]] / 2, 0, Math.PI * 2);
      ctx.fill();
      return;
    }
    const a = Math.max(0, from - 1);
    if (to - a < 2) return;
    ctx.beginPath();
    ctx.moveTo(s[2 + a * 2], s[3 + a * 2]);
    for (let i = a + 1; i < to; i++) ctx.lineTo(s[2 + i * 2], s[3 + i * 2]);
    ctx.stroke();
  }

  function render(canvas, strokes) {
    const ctx = fit(canvas);
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.restore();
    (strokes || []).forEach((s) => drawSegment(ctx, s, 0, (s.length - 2) / 2));
    ctx.globalCompositeOperation = 'source-over';
  }

  // Draws every stroke onto a context already scaled to the 800x600 page (for exporting).
  function paint(ctx, strokes) {
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    (strokes || []).forEach((s) => drawSegment(ctx, s, 0, (s.length - 2) / 2));
    ctx.globalCompositeOperation = 'source-over';
  }

  // Replays a drawing point by point over `ms` (from `startAt` ms in, for late joiners). Returns stop().
  function replay(canvas, strokes, ms = 4000, startAt = 0, onDone) {
    const list = strokes || [];
    const total = list.reduce((n, s) => n + (s.length - 2) / 2, 0);
    const ctx = fit(canvas);
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.restore();
    if (!total) { if (onDone) onDone(); return () => {}; }
    let drawn = 0; // points drawn so far
    let si = 0; // stroke
    let pi = 0; // point within it
    let raf = 0;
    const t0 = performance.now() - startAt;
    const step = (now) => {
      const want = Math.min(total, Math.ceil(((now - t0) / ms) * total));
      while (drawn < want && si < list.length) {
        const s = list[si];
        const n = (s.length - 2) / 2;
        const take = Math.min(n - pi, want - drawn);
        drawSegment(ctx, s, pi, pi + take);
        pi += take;
        drawn += take;
        if (pi >= n) { si += 1; pi = 0; }
      }
      ctx.globalCompositeOperation = 'source-over';
      if (drawn < total) raf = requestAnimationFrame(step);
      else if (onDone) onDone();
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }

  // Under CSS zoom on <html>, Chrome and newer Safari report getBoundingClientRect in the same units as the
  // pointer's clientX/Y, but older Safari reports it unzoomed (about 11% too big at zoom 0.9), which put strokes
  // left of the cursor. The canvas's layout width x the zoom is its true on-screen width in every browser, so if
  // the rect disagrees, scale it back into pointer units.
  function rectScale(canvas, rect) {
    const zoom = Number(getComputedStyle(document.documentElement).zoom) || 1;
    if (zoom === 1 || !rect.width) return 1;
    const k = (canvas.offsetWidth * zoom) / rect.width;
    return Math.abs(k - 1) < Math.abs(k - zoom) ? 1 : zoom;
  }

  // A drawing pad on a canvas. onChange(strokes) fires as you draw (throttle on the caller's side).
  function createPad(canvas, { onChange, onStart } = {}) {
    const pad = { strokes: [], color: 0, size: 1, enabled: true };
    let current = null;
    let ctx = fit(canvas);
    const toPage = (e) => {
      const r = canvas.getBoundingClientRect();
      const k = rectScale(canvas, r);
      return [((e.clientX - r.left * k) / (r.width * k)) * W, ((e.clientY - r.top * k) / (r.height * k)) * H];
    };
    canvas.style.touchAction = 'none';
    canvas.addEventListener('pointerdown', (e) => {
      if (!pad.enabled || e.button > 0) return;
      e.preventDefault();
      canvas.setPointerCapture(e.pointerId);
      ctx = fit(canvas);
      const [x, y] = toPage(e);
      if (onStart) onStart();
      current = [pad.color, pad.size, Math.round(x), Math.round(y)];
      pad.strokes.push(current);
      drawSegment(ctx, current, 0, 1);
      ctx.globalCompositeOperation = 'source-over';
    });
    canvas.addEventListener('pointermove', (e) => {
      if (!current) return;
      const events = e.getCoalescedEvents ? e.getCoalescedEvents() : [e];
      events.forEach((ev) => {
        const [x, y] = toPage(ev);
        const lx = current[current.length - 2];
        const ly = current[current.length - 1];
        if (Math.hypot(x - lx, y - ly) < MIN_STEP) return;
        current.push(Math.round(x), Math.round(y));
        const n = (current.length - 2) / 2;
        drawSegment(ctx, current, n - 1, n);
      });
      ctx.globalCompositeOperation = 'source-over';
    });
    const end = () => {
      if (!current) return;
      current = null;
      if (onChange) onChange(pad.strokes);
    };
    canvas.addEventListener('pointerup', end);
    canvas.addEventListener('pointercancel', end);
    pad.reset = () => { pad.strokes = []; current = null; render(canvas, []); };
    pad.redraw = () => render(canvas, pad.strokes);
    pad.points = () => pad.strokes.reduce((n, s) => n + (s.length - 2) / 2, 0);
    return pad;
  }

  root.ApproximatesDraw = { createPad, render, replay, paint, fit, W, H, PALETTE, SIZES, ERASER };
})(window);
