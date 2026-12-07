'use strict';
(() => {
  const $ = (s) => document.querySelector(s);
  const COLORS = ['#4fc3f7', '#ff8a65', '#aed581', '#ba68c8', '#ffd54f', '#4db6ac', '#f06292', '#9575cd'];
  const TYPE_LABEL = { highpass: 'High-pass', lowpass: 'Low-pass', notch: 'Notch', bandpass: 'Band-pass (keep)' };
  const isBand = (flt) => flt.type === 'notch' || flt.type === 'bandpass';
  /** Fill in fields added in later versions so old saved curves / undo states still work. */
  function normFilter(f) {
    if (f.harmonics == null) f.harmonics = f.type === 'bandpass' ? 4 : 1;
    if (f.scaleWidth == null) f.scaleWidth = true;
    if (f.trackRange == null) f.trackRange = 10;
    return f;
  }
  const M = { l: 58, r: 12, t: 10, b: 28 }; // plot margins (CSS px)
  const HIT_R = 8;

  // ---------------------------------------------------------------- state
  const S = {
    actx: null,
    audio: null, // AudioBuffer (original)
    name: '',
    sr: 44100,
    duration: 0,
    spec: null,
    filtered: null, // AudioBuffer
    filteredVersion: -1,
    version: 0, // bumps on every filter/audio change
    filters: [],
    nextId: 1,
    selectedId: null,
    selPoint: null,
    view: { t0: 0, t1: 1, fmin: 20, fmax: 22050, scale: 'log' },
    display: { range: 90, bright: 0, preview: true, shade: true },
    monitor: 'filtered',
    play: null, // {src, startCtx, offset}
    cursor: 0,
    hover: null,
  };
  const history = { undo: [], redo: [], last: '[]' };

  const canvas = $('#canvas');
  const g = canvas.getContext('2d');
  const specCanvas = document.createElement('canvas');
  const specCtx = specCanvas.getContext('2d');
  let cssW = 0, cssH = 0, dpr = 1, specDirty = true, drawPending = false;

  // ---------------------------------------------------------------- colormap (inferno-like)
  const LUT = (() => {
    const stops = [[0, 0, 4], [31, 12, 72], [85, 15, 109], [136, 34, 106], [186, 54, 85], [227, 89, 51], [249, 140, 10], [249, 201, 50], [252, 255, 164]];
    const lut = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      const x = (i / 255) * (stops.length - 1), j = Math.min(stops.length - 2, Math.floor(x)), u = x - j;
      const c = stops[j].map((v, k) => Math.round(v + (stops[j + 1][k] - v) * u));
      lut[i] = (255 << 24) | (c[2] << 16) | (c[1] << 8) | c[0];
    }
    return lut;
  })();

  // ---------------------------------------------------------------- coordinates
  const plot = () => ({ x: M.l, y: M.t, w: Math.max(10, cssW - M.l - M.r), h: Math.max(10, cssH - M.t - M.b) });
  const isLog = () => S.view.scale === 'log';
  const fToU = (f) => (isLog() ? Math.log(Math.max(f, 1e-3)) : f);
  const uToF = (u) => (isLog() ? Math.exp(u) : u);
  const timeToX = (t) => { const p = plot(); return p.x + ((t - S.view.t0) / (S.view.t1 - S.view.t0)) * p.w; };
  const xToTime = (x) => { const p = plot(); return S.view.t0 + ((x - p.x) / p.w) * (S.view.t1 - S.view.t0); };
  const freqToY = (f) => {
    const p = plot(), u0 = fToU(S.view.fmin), u1 = fToU(S.view.fmax);
    return p.y + p.h - ((fToU(f) - u0) / (u1 - u0)) * p.h;
  };
  const yToFreq = (y) => {
    const p = plot(), u0 = fToU(S.view.fmin), u1 = fToU(S.view.fmax);
    return uToF(u0 + ((p.y + p.h - y) / p.h) * (u1 - u0));
  };
  const nyquist = () => S.sr / 2;
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

  function resetView() {
    S.view.t0 = 0;
    S.view.t1 = S.duration || 1;
    S.view.fmin = isLog() ? 20 : 0;
    S.view.fmax = nyquist();
    requestDraw(true);
  }

  function clampView() {
    const v = S.view, D = S.duration || 1;
    let span = clamp(v.t1 - v.t0, Math.min(0.02, D), D);
    v.t0 = clamp(v.t0, 0, D - span);
    v.t1 = v.t0 + span;
    const uMin = fToU(isLog() ? 5 : 0), uMax = fToU(nyquist());
    const minSpan = isLog() ? Math.log(1.25) : 20;
    let u0 = fToU(v.fmin), u1 = fToU(v.fmax);
    let us = clamp(u1 - u0, minSpan, uMax - uMin);
    u0 = clamp(u0, uMin, uMax - us);
    v.fmin = uToF(u0);
    v.fmax = uToF(u0 + us);
  }

  // ---------------------------------------------------------------- drawing
  function requestDraw(spec) {
    if (spec) specDirty = true;
    if (drawPending) return;
    drawPending = true;
    requestAnimationFrame(() => { drawPending = false; draw(); });
  }

  function resize() {
    const r = canvas.getBoundingClientRect();
    dpr = window.devicePixelRatio || 1;
    cssW = r.width; cssH = r.height;
    canvas.width = Math.round(cssW * dpr);
    canvas.height = Math.round(cssH * dpr);
    requestDraw(true);
  }

  function renderSpec() {
    const p = plot(), w = Math.max(1, Math.round(p.w)), h = Math.max(1, Math.round(p.h));
    if (specCanvas.width !== w || specCanvas.height !== h) { specCanvas.width = w; specCanvas.height = h; }
    const sp = S.spec;
    const img = specCtx.createImageData(w, h);
    const px = new Uint32Array(img.data.buffer);
    const binHz = sp.sr / sp.N, bins = sp.bins, data = sp.data;
    const kLo = new Int32Array(h), kHi = new Int32Array(h), rowF = new Float64Array(h);
    const sy = p.h / h;
    for (let y = 0; y < h; y++) {
      const fTop = yToFreq(p.y + y * sy), fBot = yToFreq(p.y + (y + 1) * sy);
      rowF[y] = yToFreq(p.y + (y + 0.5) * sy);
      if (fBot > nyquist() || fTop < 0) { kLo[y] = -1; continue; }
      const a = clamp(Math.round(fBot / binHz), 0, bins - 1), b = clamp(Math.round(fTop / binHz), 0, bins - 1);
      kLo[y] = a; kHi[y] = Math.max(a, b);
    }
    const top = S.spec.maxDb - S.display.bright, range = S.display.range;
    const lo = top - range, scale = 255 / range, black = LUT[0];
    const active = S.display.preview ? DSP.activeFilters(S.filters) : [];
    const gdb = new Float32Array(h), gmask = new Float64Array(h);
    const sx = p.w / w;
    for (let x = 0; x < w; x++) {
      const t = xToTime(p.x + (x + 0.5) * sx);
      const m = Math.round((t * sp.sr) / sp.hop);
      if (m < 0 || m >= sp.frames) { for (let y = 0; y < h; y++) px[y * w + x] = black; continue; }
      let shaped = false;
      if (active.length && DSP.buildMask(active, t, rowF, gmask)) {
        shaped = true;
        for (let y = 0; y < h; y++) gdb[y] = 20 * Math.log10(Math.max(1e-12, gmask[y]));
      }
      const base = m * bins;
      for (let y = 0; y < h; y++) {
        const a = kLo[y];
        if (a < 0) { px[y * w + x] = black; continue; }
        let v = data[base + a];
        for (let k = a + 1, b = kHi[y]; k <= b; k++) if (data[base + k] > v) v = data[base + k];
        if (shaped) v += gdb[y];
        let i = ((v - lo) * scale) | 0;
        px[y * w + x] = LUT[i < 0 ? 0 : i > 255 ? 255 : i];
      }
    }
    specCtx.putImageData(img, 0, 0);
  }

  function niceStep(raw) {
    const p = Math.pow(10, Math.floor(Math.log10(raw)));
    for (const m of [1, 2, 5, 10]) if (m * p >= raw) return m * p;
    return 10 * p;
  }
  const fmtHz = (f) => (f >= 1000 ? +(f / 1000).toFixed(f >= 10000 ? 1 : 2) + 'k' : +f.toFixed(f < 10 ? 1 : 0) + '');
  function fmtTime(t, digits = 3) {
    const m = Math.floor(t / 60), s = t - m * 60;
    return `${m}:${s.toFixed(digits).padStart(digits ? digits + 3 : 2, '0')}`;
  }

  function freqTicks(p) {
    const v = S.view, ticks = [];
    if (isLog()) {
      for (const mants of [[1, 2, 5], [1, 1.5, 2, 3, 5, 7]]) {
        ticks.length = 0;
        for (let d = 1; d <= 1e5; d *= 10) for (const m of mants) { const f = m * d; if (f >= v.fmin && f <= v.fmax) ticks.push(f); }
        if (ticks.length >= 5) break;
      }
      if (ticks.length > p.h / 22) return ticks.filter((f) => /^[1]/.test(String(f)));
      return ticks;
    }
    const step = niceStep((v.fmax - v.fmin) / Math.max(2, p.h / 40));
    for (let f = Math.ceil(v.fmin / step) * step; f <= v.fmax; f += step) ticks.push(f);
    return ticks;
  }

  function drawAxes(p) {
    g.font = '11px system-ui, sans-serif';
    g.fillStyle = '#8a93a3';
    g.strokeStyle = 'rgba(255,255,255,0.08)';
    g.lineWidth = 1;
    // frequency
    g.textAlign = 'right'; g.textBaseline = 'middle';
    for (const f of freqTicks(p)) {
      const y = Math.round(freqToY(f)) + 0.5;
      if (y < p.y - 1 || y > p.y + p.h + 1) continue;
      g.beginPath(); g.moveTo(p.x, y); g.lineTo(p.x + p.w, y); g.stroke();
      g.fillText(fmtHz(f), p.x - 6, y);
    }
    // time
    const span = S.view.t1 - S.view.t0, step = niceStep(span / Math.max(2, p.w / 90));
    const digits = Math.max(0, -Math.floor(Math.log10(step) + 1e-9));
    g.textAlign = 'center'; g.textBaseline = 'top';
    for (let t = Math.ceil(S.view.t0 / step) * step; t <= S.view.t1 + 1e-9; t += step) {
      const x = Math.round(timeToX(t)) + 0.5;
      g.beginPath(); g.moveTo(x, p.y); g.lineTo(x, p.y + p.h); g.stroke();
      g.fillText(fmtTime(t, Math.min(3, digits)), x, p.y + p.h + 7);
    }
    // ruler band
    g.fillStyle = 'rgba(255,255,255,0.04)';
    g.fillRect(p.x, p.y + p.h, p.w, M.b);
    g.save();
    g.translate(12, p.y + p.h / 2); g.rotate(-Math.PI / 2);
    g.textAlign = 'center'; g.textBaseline = 'middle'; g.fillStyle = '#5d6676';
    g.fillText('Hz', 0, 0);
    g.restore();
  }

  function hexA(hex, a) {
    const n = parseInt(hex.slice(1), 16);
    return `rgba(${n >> 16},${(n >> 8) & 255},${n & 255},${a})`;
  }

  function curveSamples(flt, p) {
    const P = flt.points;
    let ta = flt.extend ? S.view.t0 : P[0].t, tb = flt.extend ? S.view.t1 : P[P.length - 1].t;
    ta = Math.max(ta, S.view.t0); tb = Math.min(tb, S.view.t1);
    if (tb < ta) return [];
    const ts = [ta], step = ((S.view.t1 - S.view.t0) / p.w) * 3;
    for (let t = ta + step; t < tb; t += step) ts.push(t);
    for (const pt of P) if (pt.t > ta && pt.t < tb) ts.push(pt.t);
    ts.push(tb);
    ts.sort((a, b) => a - b);
    const out = [];
    const band = isBand(flt);
    for (const t of ts) { const f = DSP.freqAt(flt, t); if (f != null) out.push({ x: timeToX(t), f, w: band ? DSP.widthAt(flt, t) : 0 }); }
    return out;
  }

  function drawFilters(p) {
    const order = S.filters.filter((f) => f.id !== S.selectedId);
    const sel = S.filters.find((f) => f.id === S.selectedId);
    if (sel) order.push(sel);
    for (const flt of order) {
      if (!flt.points.length) continue;
      const isSel = flt === sel;
      const alpha = flt.enabled ? 1 : 0.4;
      const s = curveSamples(flt, p);
      if (s.length > 1) {
        if (S.display.shade && flt.enabled) {
          g.beginPath();
          if (isBand(flt)) {
            for (let k = 1; k <= DSP.harmonicCount(flt); k++) {
              const hw = (o) => DSP.harmonicWidth(flt, k, o.w) / 2;
              s.forEach((o, i) => g[i ? 'lineTo' : 'moveTo'](o.x, freqToY(o.f * k + hw(o))));
              for (let i = s.length - 1; i >= 0; i--) g.lineTo(s[i].x, Math.min(p.y + p.h + 5, freqToY(Math.max(1e-3, s[i].f * k - hw(s[i])))));
              g.closePath();
            }
          } else {
            const edge = flt.type === 'highpass' ? p.y + p.h : p.y;
            g.moveTo(s[0].x, edge);
            for (const o of s) g.lineTo(o.x, freqToY(o.f));
            g.lineTo(s[s.length - 1].x, edge);
          }
          g.closePath();
          g.fillStyle = hexA(flt.color, (isSel ? 0.22 : 0.13) * (flt.type === 'bandpass' ? 0.7 : 1));
          g.fill();
        }
        g.beginPath();
        s.forEach((o, i) => g[i ? 'lineTo' : 'moveTo'](o.x, freqToY(o.f)));
        g.strokeStyle = hexA(flt.color, alpha);
        g.lineWidth = isSel ? 2.5 : 1.6;
        g.setLineDash(flt.enabled ? [] : [6, 4]);
        g.stroke();
        if (isBand(flt)) {
          for (let k = 1; k <= DSP.harmonicCount(flt); k++) {
            const hw = (o) => DSP.harmonicWidth(flt, k, o.w) / 2;
            if (k > 1) {
              g.setLineDash(flt.enabled ? [] : [6, 4]); g.lineWidth = isSel ? 1.5 : 1;
              g.strokeStyle = hexA(flt.color, alpha * 0.8);
              g.beginPath();
              s.forEach((o, i) => g[i ? 'lineTo' : 'moveTo'](o.x, freqToY(o.f * k)));
              g.stroke();
            }
            g.lineWidth = 1; g.setLineDash([3, 3]); g.strokeStyle = hexA(flt.color, alpha * 0.7);
            for (const sign of [1, -1]) {
              g.beginPath();
              s.forEach((o, i) => g[i ? 'lineTo' : 'moveTo'](o.x, freqToY(Math.max(1e-3, o.f * k + sign * hw(o)))));
              g.stroke();
            }
          }
        }
        g.setLineDash([]);
      }
      // Dense (e.g. tracked) curves get small dots so the line stays readable.
      let visible = 0;
      for (const pt of flt.points) if (pt.t >= S.view.t0 && pt.t <= S.view.t1) visible++;
      const dense = visible > 0 && p.w / visible < 12;
      for (const pt of flt.points) {
        const x = timeToX(pt.t), y = freqToY(pt.f);
        if (x < p.x - 10 || x > p.x + p.w + 10) continue;
        const big = !dense || pt === S.selPoint;
        g.beginPath();
        g.arc(x, y, big ? (isSel ? 5 : 3.5) : isSel ? 2 : 1.3, 0, Math.PI * 2);
        g.fillStyle = pt === S.selPoint ? flt.color : isSel ? '#fff' : hexA(flt.color, alpha);
        g.fill();
        if (big) { g.lineWidth = 2; g.strokeStyle = isSel ? flt.color : 'rgba(0,0,0,0.6)'; g.stroke(); }
      }
    }
  }

  function draw() {
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.fillStyle = '#0b0c10';
    g.fillRect(0, 0, cssW, cssH);
    if (!S.spec) return;
    if (specDirty) { renderSpec(); specDirty = false; }
    const p = plot();
    g.imageSmoothingEnabled = false;
    g.drawImage(specCanvas, p.x, p.y, p.w, p.h);
    drawAxes(p);
    g.save();
    g.beginPath(); g.rect(p.x, p.y, p.w, p.h); g.clip();
    drawFilters(p);
    if (S.hover && S.hover.inPlot && !drag) {
      g.strokeStyle = 'rgba(255,255,255,0.25)'; g.lineWidth = 1; g.setLineDash([2, 4]);
      g.beginPath(); g.moveTo(S.hover.x, p.y); g.lineTo(S.hover.x, p.y + p.h);
      g.moveTo(p.x, S.hover.y); g.lineTo(p.x + p.w, S.hover.y); g.stroke(); g.setLineDash([]);
    }
    g.restore();
    // playhead (also over the ruler)
    const x = timeToX(position());
    if (x >= p.x && x <= p.x + p.w) {
      g.strokeStyle = S.play ? '#ffffff' : 'rgba(255,255,255,0.55)';
      g.lineWidth = 1.5;
      g.beginPath(); g.moveTo(x, p.y); g.lineTo(x, p.y + p.h + M.b); g.stroke();
      g.fillStyle = g.strokeStyle;
      g.beginPath(); g.moveTo(x - 5, p.y + p.h + M.b); g.lineTo(x + 5, p.y + p.h + M.b); g.lineTo(x, p.y + p.h + M.b - 7); g.fill();
    }
    $('#timeReadout').textContent = `${fmtTime(position())} / ${fmtTime(S.duration)}`;
  }

  // ---------------------------------------------------------------- filters model
  function addFilter(type) {
    const flt = {
      id: S.nextId++,
      type,
      color: COLORS[(S.nextId - 2) % COLORS.length],
      enabled: true,
      extend: type !== 'bandpass',
      order: type === 'notch' || type === 'bandpass' ? 2 : 4,
      width: type === 'bandpass' ? 30 : 60,
      depth: type === 'highpass' || type === 'lowpass' ? 90 : 60,
      harmonics: type === 'bandpass' ? 4 : 1,
      scaleWidth: true,
      trackRange: 10,
      points: [],
    };
    S.filters.push(flt);
    S.selectedId = flt.id;
    S.selPoint = null;
    commit();
    renderFilterList();
    setStatus(type === 'bandpass'
      ? 'Band-pass added: click 2+ points roughly along the fundamental over one call, then press “Track pitch”. Anything outside band-pass bands is cut.'
      : `${TYPE_LABEL[type]} added — click on the spectrogram to place its cutoff points.`);
  }
  const selected = () => S.filters.find((f) => f.id === S.selectedId) || null;
  const sortPoints = (flt) => flt.points.sort((a, b) => a.t - b.t);

  function selectFilter(id) {
    if (S.selectedId === id) return;
    S.selectedId = id;
    S.selPoint = null;
    document.querySelectorAll('.filter').forEach((el) => el.classList.toggle('selected', +el.dataset.id === id));
    requestDraw();
  }

  /** Record an undo step if the filter set changed, and mark the filtered audio stale. */
  function commit() {
    const now = JSON.stringify({ filters: S.filters, nextId: S.nextId });
    if (now === history.last) return;
    history.undo.push(history.last);
    if (history.undo.length > 200) history.undo.shift();
    history.redo = [];
    history.last = now;
    changed();
  }
  function restore(json) {
    const st = JSON.parse(json);
    S.filters = (st.filters || []).map(normFilter);
    S.nextId = st.nextId || S.filters.reduce((m, f) => Math.max(m, f.id + 1), 1);
    if (!S.filters.some((f) => f.id === S.selectedId)) S.selectedId = S.filters.length ? S.filters[S.filters.length - 1].id : null;
    S.selPoint = null;
    history.last = json;
    renderFilterList();
    changed();
  }
  function undo() { if (history.undo.length) { history.redo.push(history.last); restore(history.undo.pop()); } }
  function redo() { if (history.redo.length) { history.undo.push(history.last); restore(history.redo.pop()); } }
  history.last = JSON.stringify({ filters: [], nextId: 1 });

  let autoTimer = 0;
  function changed() {
    S.version++;
    requestDraw(true);
    updateUI();
    clearTimeout(autoTimer);
    if ($('#autoApply').checked && S.audio) autoTimer = setTimeout(applyFilters, 350);
  }

  // ---------------------------------------------------------------- sidebar
  const widthToSlider = (hz) => Math.log(hz / 2) / Math.log(2000);
  const sliderToWidth = (v) => 2 * Math.pow(2000, v);

  function summary(flt) {
    const n = flt.points.length;
    if (!n) return 'no points yet';
    const fs = flt.points.map((p) => p.f);
    const lo = Math.min(...fs), hi = Math.max(...fs);
    const range = hi / lo < 1.01 ? `${fmtHz(lo)} Hz` : `${fmtHz(lo)}–${fmtHz(hi)} Hz`;
    let wr = '';
    if (isBand(flt) && DSP.hasPointWidths(flt)) {
      const ws = flt.points.map((p) => (p.w > 0 ? p.w : flt.width));
      const a = Math.min(...ws), b = Math.max(...ws);
      wr = ` · width ${b / a < 1.01 ? fmtHz(a) : `${fmtHz(a)}–${fmtHz(b)}`} Hz`;
    }
    return `${n} point${n > 1 ? 's' : ''} · ${range}${wr}`;
  }

  function renderFilterList() {
    const list = $('#filterList');
    list.innerHTML = '';
    if (!S.filters.length) {
      list.innerHTML = '<p class="muted">No filters yet. Add one, then click on the spectrogram to draw its cutoff line.</p>';
    }
    for (const flt of S.filters) {
      const el = document.createElement('div');
      el.className = 'filter' + (flt.id === S.selectedId ? ' selected' : '') + (flt.enabled ? '' : ' off');
      el.dataset.id = flt.id;
      el.style.setProperty('--fc', flt.color);
      el.innerHTML = `
        <div class="fhead">
          <span class="swatch" style="background:${flt.color}"></span>
          <select class="ftype">${Object.entries(TYPE_LABEL).map(([k, v]) => `<option value="${k}" ${k === flt.type ? 'selected' : ''}>${v}</option>`).join('')}</select>
          <label class="chk" title="Enable / bypass"><input type="checkbox" class="fen" ${flt.enabled ? 'checked' : ''}></label>
          <button class="icon fdel" title="Delete filter">✕</button>
        </div>
        <div class="fsummary">${summary(flt)}</div>
        <div class="fbody">
          <label class="row"><span>${isBand(flt) ? 'Sharpness' : 'Slope'}</span><input type="range" class="forder" min="1" max="16" step="1" value="${flt.order}"><span class="val vorder"></span></label>
          ${isBand(flt) ? `<label class="row" title="Bandwidth at the fundamental, for points without their own width"><span class="lwidth">Width</span><input type="range" class="fwidth" min="0" max="1" step="0.001" value="${widthToSlider(flt.width)}"><span class="val vwidth"></span></label>
          <label class="row" title="Also apply the band at 2×, 3×, … the drawn frequency"><span>Harmonics</span><input type="range" class="fharm" min="1" max="12" step="1" value="${flt.harmonics}"><span class="val vharm"></span></label>
          <label class="chk" title="The band at harmonic n is n × the width, since pitch wobble scales with n"><input type="checkbox" class="fscale" ${flt.scaleWidth ? 'checked' : ''}> Widen band at higher harmonics</label>` : ''}
          <label class="row"><span>Max cut</span><input type="range" class="fdepth" min="3" max="120" step="1" value="${flt.depth}"><span class="val vdepth"></span></label>
          <label class="chk"><input type="checkbox" class="fext" ${flt.extend ? 'checked' : ''}> Hold first/last cutoff to file start/end</label>
          ${isBand(flt) ? `<div class="trackbox">
            <label class="row" title="How far (±%) from your drawn line to search for the actual pitch"><span>Search</span><input type="range" class="ftrange" min="2" max="30" step="1" value="${flt.trackRange}"><span class="val vtr"></span></label>
            <button class="small ftrack" title="Snap the line to the actual pitch (uses all harmonics), between the first and last point">Track pitch</button>
          </div>` : ''}
          <div class="ptable${isBand(flt) ? ' wide' : ''}">
            <div class="phead"><span>#</span><span>Time (s)</span><span>Freq (Hz)</span>${isBand(flt) ? '<span title="Bandwidth at this point (Hz, at the fundamental). Empty = filter default">Width</span>' : ''}<span></span></div>
            <div class="plist"></div>
          </div>
          <div class="frow">
            <button class="small fadd" title="Add a point on the line at the current play position">+ At playhead</button>
            ${isBand(flt) ? '<button class="small fclearw" title="Remove per-point widths so every point uses the default width">Clear widths</button>' : ''}
            <button class="small fclear">Clear points</button>
          </div>
        </div>`;
      const labels = () => {
        el.querySelector('.vorder').textContent = flt.type === 'notch' ? `order ${flt.order}` : `${flt.order * 6} dB/oct`;
        if (isBand(flt)) {
          el.querySelector('.vwidth').textContent = `${fmtHz(flt.width)} Hz`;
          el.querySelector('.lwidth').textContent = DSP.hasPointWidths(flt) ? 'Default' : 'Width';
          el.querySelector('.vharm').textContent = flt.harmonics === 1 ? 'f0 only' : `f0–${flt.harmonics}f0`;
          el.querySelector('.vtr').textContent = `±${flt.trackRange}%`;
        }
        el.querySelector('.vdepth').textContent = `${flt.depth} dB`;
      };
      labels();
      el.querySelector('.fhead').addEventListener('mousedown', (e) => { if (!e.target.closest('select,input,button')) selectFilter(flt.id); });
      el.addEventListener('focusin', () => selectFilter(flt.id));
      el.querySelector('.ftype').addEventListener('change', (e) => {
        flt.type = e.target.value;
        if (isBand(flt) && flt.order > 4) flt.order = 2;
        commit(); renderFilterList();
      });
      el.querySelector('.fen').addEventListener('change', (e) => { flt.enabled = e.target.checked; el.classList.toggle('off', !flt.enabled); commit(); });
      el.querySelector('.fext').addEventListener('change', (e) => { flt.extend = e.target.checked; commit(); });
      el.querySelector('.fdel').addEventListener('click', () => {
        S.filters = S.filters.filter((f) => f !== flt);
        if (S.selectedId === flt.id) S.selectedId = S.filters.length ? S.filters[S.filters.length - 1].id : null;
        commit(); renderFilterList();
      });
      el.querySelector('.fclear').addEventListener('click', () => { flt.points = []; S.selPoint = null; commit(); renderFilterList(); });
      const cw = el.querySelector('.fclearw');
      if (cw) cw.addEventListener('click', () => { for (const p of flt.points) delete p.w; commit(); renderFilterList(); });
      el.querySelector('.fadd').addEventListener('click', () => addPointAtPlayhead(flt));
      const live = (cls, fn) => {
        const input = el.querySelector(cls);
        if (!input) return;
        input.addEventListener('input', () => { fn(+input.value); labels(); requestDraw(true); });
        input.addEventListener('change', () => commit());
      };
      live('.forder', (v) => (flt.order = v));
      live('.fwidth', (v) => (flt.width = Math.round(sliderToWidth(v) * 10) / 10));
      live('.fharm', (v) => (flt.harmonics = v));
      const tr = el.querySelector('.ftrange');
      if (tr) tr.addEventListener('input', () => { flt.trackRange = +tr.value; labels(); });
      const sc = el.querySelector('.fscale');
      if (sc) sc.addEventListener('change', () => { flt.scaleWidth = sc.checked; commit(); });
      const tb = el.querySelector('.ftrack');
      if (tb) tb.addEventListener('click', () => trackFilter(flt));
      live('.fdepth', (v) => (flt.depth = v));
      list.appendChild(el);
      renderPointRows(flt);
    }
    scrollSelRowIntoView();
  }

  // ---- editable point table
  const fmtT = (t) => t.toFixed(3);
  const fmtF = (f) => (f < 1000 ? f.toFixed(1) : f.toFixed(0));
  /** Seconds, or m:ss.sss */
  function parseT(s) {
    s = s.trim();
    const m = /^(\d+):(\d*\.?\d+)$/.exec(s);
    const v = m ? +m[1] * 60 + +m[2] : /^\d*\.?\d+$/.test(s) ? +s : NaN;
    return isFinite(v) ? v : null;
  }
  /** Hz, optional "k" multiplier and "Hz" suffix: 440, 3.2k, 3200 Hz */
  function parseF(s) {
    const m = /^(\d*\.?\d+)\s*(k)?\s*(hz)?$/i.exec(s.trim());
    if (!m) return null;
    const v = +m[1] * (m[2] ? 1000 : 1);
    return v > 0 ? v : null;
  }
  const clampT = (t) => clamp(t, 0, S.audio ? S.duration : Infinity);
  const clampF = (f) => clamp(f, 1, nyquist());
  const clampW = (w) => Math.round(clamp(w, 0.5, 5000) * 10) / 10;
  /** New points on a filter whose points carry widths get the width the line already has there. */
  function inheritWidth(flt, pt) {
    if (isBand(flt) && DSP.hasPointWidths(flt)) pt.w = clampW(DSP.widthAt(flt, pt.t));
    return pt;
  }

  function setSelPoint(pt) {
    S.selPoint = pt;
    document.querySelectorAll('.prow').forEach((r) => r.classList.toggle('sel', r._pt === pt));
    requestDraw();
  }

  function scrollSelRowIntoView() {
    const row = [...document.querySelectorAll('.filter.selected .prow')].find((r) => r._pt === S.selPoint);
    if (!row) return;
    const box = row.parentElement;
    if (row.offsetTop < box.scrollTop) box.scrollTop = row.offsetTop;
    else if (row.offsetTop + row.offsetHeight > box.scrollTop + box.clientHeight) box.scrollTop = row.offsetTop + row.offsetHeight - box.clientHeight;
  }

  /** (Re)build the point rows of one filter card, keeping focus on the same point/field if it had it. */
  function renderPointRows(flt) {
    const card = document.querySelector(`.filter[data-id="${flt.id}"]`);
    if (!card) return;
    const box = card.querySelector('.plist');
    const a = document.activeElement;
    const focus = box.contains(a) && a.tagName === 'INPUT' ? { pt: a.closest('.prow')._pt, cls: a.className.split(' ')[0], start: a.selectionStart, end: a.selectionEnd } : null;
    const scroll = box.scrollTop;
    box.innerHTML = '';
    card.querySelector('.fsummary').textContent = summary(flt);
    if (!flt.points.length) {
      box.innerHTML = '<div class="muted pempty">No points. Click the spectrogram or use “Add at playhead”.</div>';
      return;
    }
    flt.points.forEach((pt, i) => {
      const row = document.createElement('div');
      row.className = 'prow' + (pt === S.selPoint ? ' sel' : '');
      row._pt = pt;
      row.innerHTML = `<span class="pidx">${i + 1}</span>
        <input class="pt mono" type="text" inputmode="decimal" spellcheck="false" title="Time in seconds (or m:ss.sss). ↑/↓ = ±10 ms, Shift = ±100 ms">
        <input class="pf mono" type="text" inputmode="decimal" spellcheck="false" title="Frequency in Hz (3.2k works). ↑/↓ = ±1 Hz, Shift = ±1 semitone">
        ${isBand(flt) ? `<input class="pw mono" type="text" inputmode="decimal" spellcheck="false" placeholder="${fmtF(flt.width)}" title="Bandwidth here in Hz (at the fundamental). Empty = default ${fmtF(flt.width)} Hz. ↑/↓ = ±1 Hz, Shift = ±10%">` : ''}
        <button class="icon pdel" title="Delete point">✕</button>`;
      const fields = [
        { inp: row.querySelector('.pt'), key: 't', fmt: fmtT, parse: parseT, lim: clampT, step: (v, d, big) => v + d * (big ? 0.1 : 0.01) },
        { inp: row.querySelector('.pf'), key: 'f', fmt: fmtF, parse: parseF, lim: clampF, step: (v, d, big) => (big ? v * Math.pow(2, d / 12) : v + d) },
      ];
      if (isBand(flt)) {
        fields.push({
          inp: row.querySelector('.pw'), key: 'w', optional: true, fmt: (v) => (v > 0 ? fmtF(v) : ''), parse: parseF, lim: clampW,
          base: () => DSP.widthAt(flt, pt.t), step: (v, d, big) => (big ? v * (d > 0 ? 1.1 : 1 / 1.1) : v + d),
        });
      }
      for (const fd of fields) {
        const { inp } = fd;
        inp.value = fd.fmt(pt[fd.key]);
        inp.addEventListener('focus', () => { selectFilter(flt.id); setSelPoint(pt); });
        inp.addEventListener('input', () => {
          if (fd.optional && inp.value.trim() === '') { delete pt[fd.key]; inp.classList.remove('bad'); requestDraw(true); return; }
          const v = fd.parse(inp.value);
          inp.classList.toggle('bad', v == null);
          if (v == null) return;
          pt[fd.key] = fd.lim(v);
          sortPoints(flt);
          requestDraw(true);
        });
        inp.addEventListener('change', () => {
          if (inp.classList.contains('bad')) return;
          commit();
          setTimeout(() => renderPointRows(flt), 0); // re-sort rows once focus has settled
        });
        inp.addEventListener('blur', () => {
          if (inp.classList.contains('bad')) { inp.classList.remove('bad'); inp.value = fd.fmt(pt[fd.key]); }
        });
        inp.addEventListener('keydown', (e) => {
          if (e.key === 'Escape') { inp.classList.remove('bad'); inp.value = fd.fmt(pt[fd.key]); inp.blur(); return; }
          if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
          e.preventDefault();
          const cur = pt[fd.key] > 0 || !fd.base ? pt[fd.key] : fd.base();
          pt[fd.key] = fd.lim(fd.step(cur, e.key === 'ArrowUp' ? 1 : -1, e.shiftKey));
          inp.value = fd.fmt(pt[fd.key]);
          inp.classList.remove('bad');
          sortPoints(flt);
          commit();
          renderPointRows(flt);
        });
      }
      row.querySelector('.pdel').addEventListener('click', () => deletePoint(flt, pt));
      box.appendChild(row);
    });
    box.scrollTop = scroll;
    if (focus) {
      const row = [...box.children].find((r) => r._pt === focus.pt);
      const inp = row && row.querySelector('.' + focus.cls);
      if (inp) {
        inp.focus({ preventScroll: true });
        try { inp.setSelectionRange(focus.start, focus.end); } catch (_) { /* not a text field */ }
        scrollSelRowIntoView();
      }
    }
  }

  async function trackFilter(flt) {
    if (!S.audio || !S.mono) return;
    if (flt.points.length < 2) {
      setStatus('Track pitch: first click at least 2 points roughly along the fundamental, spanning the call.');
      return;
    }
    const btn = document.querySelector(`.filter[data-id="${flt.id}"] .ftrack`);
    if (btn) btn.disabled = true;
    setStatus('Tracking pitch…');
    try {
      const pts = await DSP.trackPitch(S.mono, S.sr, JSON.parse(JSON.stringify(flt)), {
        range: flt.trackRange / 100,
        onProgress: showProgress,
      });
      flt.points = pts;
      S.selectedId = flt.id;
      S.selPoint = null;
      commit();
      renderFilterList();
      const fs = pts.map((p) => p.f);
      setStatus(`Tracked ${pts.length} points, ${fmtTime(pts[0].t)}–${fmtTime(pts[pts.length - 1].t)}, f0 ${Math.min(...fs).toFixed(0)}–${Math.max(...fs).toFixed(0)} Hz. Ctrl+Z to undo.`);
    } catch (err) {
      console.error(err);
      setStatus('Tracking failed: ' + err.message);
    } finally {
      showProgress(null);
      if (btn) btn.disabled = false;
    }
  }

  function addPointAtPlayhead(flt) {
    const t = clampT(position());
    let f = DSP.freqAt({ ...flt, extend: true }, t);
    if (f == null) f = flt.type === 'highpass' ? 100 : flt.type === 'lowpass' ? 8000 : 1000;
    const pt = inheritWidth(flt, { t, f: clampF(f) });
    flt.points.push(pt);
    sortPoints(flt);
    S.selectedId = flt.id;
    S.selPoint = pt;
    commit();
    renderFilterList();
    const row = [...document.querySelectorAll('.filter.selected .prow')].find((r) => r._pt === pt);
    if (row) row.querySelector('.pf').focus();
  }

  // ---------------------------------------------------------------- canvas interaction
  let drag = null;
  let spaceHeld = false;

  function local(e) {
    const r = canvas.getBoundingClientRect();
    const x = e.clientX - r.left, y = e.clientY - r.top, p = plot();
    return { x, y, inPlot: x >= p.x && x <= p.x + p.w && y >= p.y && y <= p.y + p.h, inRuler: x >= p.x && x <= p.x + p.w && y > p.y + p.h };
  }

  function hitPoint(x, y) {
    const sel = selected();
    const order = sel ? [sel, ...S.filters.filter((f) => f !== sel)] : S.filters;
    for (const flt of order) {
      for (let i = 0; i < flt.points.length; i++) {
        const pt = flt.points[i];
        if (Math.hypot(timeToX(pt.t) - x, freqToY(pt.f) - y) <= HIT_R) return { flt, pt };
      }
    }
    return null;
  }

  function hitLine(x, y) {
    const t = xToTime(x);
    let best = null, bestD = 6;
    for (const flt of S.filters) {
      const f = DSP.freqAt(flt, t);
      if (f == null) continue;
      const d = Math.abs(freqToY(f) - y);
      if (d < bestD) { bestD = d; best = flt; }
    }
    return best;
  }

  const posToTF = (x, y) => ({ t: clamp(xToTime(x), 0, S.duration), f: clamp(yToFreq(y), 1, nyquist()) });

  canvas.addEventListener('contextmenu', (e) => e.preventDefault());

  canvas.addEventListener('mousedown', (e) => {
    if (!S.spec) return;
    const L = local(e);
    if (e.button === 1 || e.button === 2 || (e.button === 0 && spaceHeld)) {
      e.preventDefault();
      drag = { kind: 'pan', x0: L.x, y0: L.y, v: { ...S.view }, button: e.button, moved: false, L };
      return;
    }
    if (e.button !== 0) return;
    if (L.inRuler) { drag = { kind: 'seek' }; seek(xToTime(L.x)); return; }
    if (!L.inPlot) return;

    const hp = hitPoint(L.x, L.y);
    if (hp && (e.ctrlKey || e.metaKey) && isBand(hp.flt)) {
      selectFilter(hp.flt.id);
      setSelPoint(hp.pt);
      drag = { kind: 'width', flt: hp.flt, pt: hp.pt, y0: L.y, w0: hp.pt.w > 0 ? hp.pt.w : DSP.widthAt(hp.flt, hp.pt.t) };
      return;
    }
    if (hp) {
      selectFilter(hp.flt.id);
      setSelPoint(hp.pt);
      scrollSelRowIntoView();
      drag = { kind: 'point', flt: hp.flt, pt: hp.pt };
      return;
    }
    const line = hitLine(L.x, L.y);
    if (line && line.id !== S.selectedId && !e.shiftKey) { selectFilter(line.id); return; }
    const flt = selected();
    if (!flt) { setStatus('Add a filter first (sidebar), then click to place its cutoff points.'); return; }
    const tf = posToTF(L.x, L.y);
    if (e.shiftKey) {
      drag = { kind: 'free', flt, base: flt.points.slice(), stroke: [tf], lastX: L.x, lastY: L.y };
      applyStroke();
    } else {
      const pt = inheritWidth(flt, { t: tf.t, f: tf.f });
      flt.points.push(pt);
      sortPoints(flt);
      S.selPoint = pt;
      drag = { kind: 'point', flt, pt };
      requestDraw(true);
    }
  });

  function applyStroke() {
    const d = drag, ts = d.stroke.map((p) => p.t);
    const a = Math.min(...ts), b = Math.max(...ts);
    // Keep points outside the stroke's time span; the stroke replaces what's inside.
    const pts = d.base.filter((p) => p.t < a || p.t > b).concat(d.stroke.map((p) => ({ t: p.t, f: p.f })));
    pts.sort((x, y) => x.t - y.t);
    // Drop exact-duplicate times (keep last) so interpolation stays well defined.
    d.flt.points = pts.filter((p, i) => i === pts.length - 1 || pts[i + 1].t !== p.t);
    requestDraw(true);
  }

  window.addEventListener('mousemove', (e) => {
    if (!S.spec) return;
    const L = local(e);
    if (drag) {
      if (drag.kind === 'pan') {
        const dx = L.x - drag.x0, dy = L.y - drag.y0;
        if (Math.abs(dx) + Math.abs(dy) > 3) drag.moved = true;
        if (!drag.moved) return;
        const p = plot(), v = drag.v;
        const dt = (dx / p.w) * (v.t1 - v.t0);
        S.view.t0 = v.t0 - dt; S.view.t1 = v.t1 - dt;
        const u0 = fToU(v.fmin), u1 = fToU(v.fmax), du = (dy / p.h) * (u1 - u0);
        S.view.fmin = uToF(u0 + du); S.view.fmax = uToF(u1 + du);
        clampView();
        requestDraw(true);
      } else if (drag.kind === 'seek') {
        seek(clamp(xToTime(L.x), 0, S.duration));
      } else if (drag.kind === 'point') {
        const tf = posToTF(L.x, L.y);
        drag.pt.t = tf.t; drag.pt.f = tf.f;
        sortPoints(drag.flt);
        renderPointRows(drag.flt);
        scrollSelRowIntoView();
        requestDraw(true);
      } else if (drag.kind === 'width') {
        // drag up = wider; 100 px = ×2
        drag.pt.w = clampW(drag.w0 * Math.pow(2, (drag.y0 - L.y) / 100));
        renderPointRows(drag.flt);
        setStatus(`Width at ${fmtTime(drag.pt.t)}: ${fmtF(drag.pt.w)} Hz`);
        requestDraw(true);
      } else if (drag.kind === 'free') {
        if (Math.hypot(L.x - drag.lastX, L.y - drag.lastY) >= 6) {
          drag.stroke.push(posToTF(L.x, L.y));
          drag.lastX = L.x; drag.lastY = L.y;
          applyStroke();
          renderPointRows(drag.flt);
        }
      }
      return;
    }
    if (e.target !== canvas) { if (S.hover) { S.hover = null; $('#hover').textContent = ''; requestDraw(); } return; }
    S.hover = L;
    canvas.style.cursor = L.inRuler ? 'col-resize' : hitPoint(L.x, L.y) ? 'grab' : 'crosshair';
    updateHoverText(L);
    requestDraw();
  });

  window.addEventListener('mouseup', (e) => {
    if (!drag) return;
    const d = drag;
    drag = null;
    if (d.kind === 'pan' && !d.moved && d.button === 2) {
      const hp = hitPoint(d.L.x, d.L.y);
      if (hp) deletePoint(hp.flt, hp.pt);
    } else if (d.kind === 'point' || d.kind === 'free' || d.kind === 'width') {
      commit();
      renderFilterList();
    }
    requestDraw();
  });

  function deletePoint(flt, pt) {
    flt.points = flt.points.filter((p) => p !== pt);
    if (S.selPoint === pt) S.selPoint = null;
    commit();
    renderFilterList();
  }

  canvas.addEventListener('wheel', (e) => {
    if (!S.spec) return;
    e.preventDefault();
    const L = local(e), p = plot();
    const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1;
    if (e.shiftKey) {
      const delta = (e.deltaY || e.deltaX) * unit;
      const k = Math.exp(delta * 0.0015);
      const u0 = fToU(S.view.fmin), u1 = fToU(S.view.fmax);
      const uc = fToU(yToFreq(clamp(L.y, p.y, p.y + p.h)));
      S.view.fmin = uToF(uc + (u0 - uc) * k);
      S.view.fmax = uToF(uc + (u1 - uc) * k);
    } else if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
      const dt = ((e.deltaX * unit) / p.w) * (S.view.t1 - S.view.t0);
      S.view.t0 += dt; S.view.t1 += dt;
    } else {
      const k = Math.exp(e.deltaY * unit * 0.0015);
      const tc = xToTime(clamp(L.x, p.x, p.x + p.w));
      S.view.t0 = tc + (S.view.t0 - tc) * k;
      S.view.t1 = tc + (S.view.t1 - tc) * k;
    }
    clampView();
    requestDraw(true);
    updateHoverText(L);
  }, { passive: false });

  function updateHoverText(L) {
    if (!L.inPlot || !S.spec) { $('#hover').textContent = ''; return; }
    const t = xToTime(L.x), f = yToFreq(L.y), sp = S.spec;
    const m = Math.round((t * sp.sr) / sp.hop), k = Math.round(f / (sp.sr / sp.N));
    const db = m >= 0 && m < sp.frames && k >= 0 && k < sp.bins ? sp.data[m * sp.bins + k] : NaN;
    $('#hover').textContent = `${fmtTime(t)}   ${f >= 1000 ? (f / 1000).toFixed(3) + ' kHz' : f.toFixed(1) + ' Hz'}   ${isNaN(db) ? '' : db.toFixed(1) + ' dB'}`;
  }

  // ---------------------------------------------------------------- audio
  function ensureCtx() {
    if (!S.actx) S.actx = new (window.AudioContext || window.webkitAudioContext)();
    if (S.actx.state === 'suspended') S.actx.resume();
    return S.actx;
  }

  function position() {
    if (!S.play) return S.cursor;
    return Math.min(S.duration, S.play.offset + (S.actx.currentTime - S.play.startCtx));
  }

  function stopPlayback(keepPos = true) {
    if (S.play) {
      const pos = position();
      const src = S.play.src;
      S.play = null;
      try { src.stop(); } catch (_) { /* already stopped */ }
      if (keepPos) S.cursor = pos >= S.duration - 0.01 ? 0 : pos;
    }
    updateUI();
  }

  async function startPlayback(from) {
    if (!S.audio) return;
    ensureCtx();
    if (S.monitor === 'filtered' && !(await ensureFiltered())) return;
    stopPlayback(false);
    const buf = S.monitor === 'filtered' ? S.filtered : S.audio;
    const src = S.actx.createBufferSource();
    src.buffer = buf;
    src.connect(S.actx.destination);
    const offset = clamp(from ?? S.cursor, 0, Math.max(0, S.duration - 0.001));
    src.start(0, offset);
    S.play = { src, startCtx: S.actx.currentTime, offset };
    src.onended = () => {
      if (S.play && S.play.src === src) { S.play = null; S.cursor = 0; updateUI(); requestDraw(); }
    };
    updateUI();
    tick();
  }

  function tick() {
    if (!S.play) return;
    const t = position(), span = S.view.t1 - S.view.t0;
    if (!drag && (t > S.view.t1 || t < S.view.t0) && span < S.duration) {
      S.view.t0 = t - span * 0.05; S.view.t1 = S.view.t0 + span;
      clampView();
      specDirty = true;
    }
    draw();
    requestAnimationFrame(tick);
  }

  function togglePlay() { if (S.play) stopPlayback(); else startPlayback(); }

  function seek(t) {
    if (S.play) startPlayback(t);
    else { S.cursor = t; requestDraw(); }
  }

  // Jump the playhead to 0 (keeps playing if playing) and scroll the view there, keeping the zoom.
  function goToStart() {
    if (!S.audio) return;
    const span = S.view.t1 - S.view.t0;
    if (S.view.t0 > 0) { S.view.t0 = 0; S.view.t1 = span; requestDraw(true); }
    seek(0);
    updateUI();
  }

  function setMonitor(mode) {
    if (S.monitor === mode) return;
    S.monitor = mode;
    document.querySelectorAll('.seg button').forEach((b) => b.classList.toggle('on', b.dataset.mon === mode));
    if (S.play) startPlayback(position());
  }

  // ---- filtering
  let applyTask = null; // { version, promise }
  const isDirty = () => !S.filtered || S.filteredVersion !== S.version;

  function applyFilters() {
    clearTimeout(autoTimer);
    if (!S.audio) return Promise.resolve(false);
    if (applyTask && applyTask.version === S.version) return applyTask.promise;
    const task = { version: S.version };
    applyTask = task;
    task.promise = (async () => {
      showProgress(0);
      setStatus('Rendering filtered audio…');
      try {
        const chans = [];
        for (let c = 0; c < S.audio.numberOfChannels; c++) chans.push(S.audio.getChannelData(c));
        const filters = JSON.parse(JSON.stringify(S.filters));
        const t0 = performance.now();
        const out = await DSP.processAudio(chans, S.sr, filters, {
          fftSize: +$('#procN').value,
          onProgress: showProgress,
          isCancelled: () => applyTask !== task,
        });
        if (applyTask !== task) return false;
        const buf = ensureCtx().createBuffer(out.length, out[0].length, S.sr);
        out.forEach((d, c) => buf.copyToChannel(d, c));
        S.filtered = buf;
        S.filteredVersion = task.version;
        setStatus(`Filtered audio ready (${((performance.now() - t0) / 1000).toFixed(2)} s).`);
        if (S.play && S.monitor === 'filtered') startPlayback(position());
        return true;
      } catch (err) {
        if (err === DSP.CANCELLED) return false;
        console.error(err);
        setStatus('Processing failed: ' + err.message);
        return false;
      } finally {
        if (applyTask === task) { applyTask = null; showProgress(null); }
        updateUI();
      }
    })();
    return task.promise;
  }

  async function ensureFiltered() {
    for (let i = 0; i < 5 && isDirty(); i++) {
      const ok = await applyFilters();
      if (!ok && !applyTask) return false;
    }
    return !isDirty();
  }

  function showProgress(v) {
    const el = $('#progress');
    if (v == null) { el.classList.add('hidden'); return; }
    el.classList.remove('hidden');
    el.firstElementChild.style.width = `${Math.round(v * 100)}%`;
  }

  // ---- loading
  let specTask = 0;
  async function computeDisplaySpec() {
    if (!S.audio) return;
    const id = ++specTask;
    const n = S.audio.numberOfChannels, len = S.audio.length;
    const mono = new Float32Array(len);
    for (let c = 0; c < n; c++) { const d = S.audio.getChannelData(c); for (let i = 0; i < len; i++) mono[i] += d[i] / n; }
    setStatus('Analysing…');
    try {
      const sp = await DSP.computeSpectrogram(mono, S.sr, +$('#specN').value, { onProgress: showProgress, isCancelled: () => id !== specTask });
      S.spec = sp;
      S.mono = mono;
      showProgress(null);
      setStatus(`${S.name} — ${S.sr} Hz, ${n} ch, ${fmtTime(S.duration)}`);
      requestDraw(true);
    } catch (err) {
      if (err !== DSP.CANCELLED) throw err;
    }
  }

  async function setAudio(buf, name) {
    stopPlayback(false);
    S.audio = buf;
    S.name = name;
    S.sr = buf.sampleRate;
    S.duration = buf.duration;
    S.filtered = null;
    S.cursor = 0;
    S.version++;
    $('#empty').classList.add('hidden');
    resetView();
    await computeDisplaySpec();
    updateUI();
    if ($('#autoApply').checked && DSP.activeFilters(S.filters).length) applyFilters();
  }

  async function loadFile(file) {
    if (!file) return;
    setStatus(`Decoding ${file.name}…`);
    try {
      const ab = await file.arrayBuffer();
      const buf = await ensureCtx().decodeAudioData(ab);
      await setAudio(buf, file.name);
    } catch (err) {
      console.error(err);
      setStatus(`Could not decode ${file.name}: ${err.message || err}`);
    }
  }

  function generateDemo() {
    const ctx = ensureCtx(), sr = ctx.sampleRate, dur = 12, len = sr * dur;
    const buf = ctx.createBuffer(2, len, sr);
    const L = buf.getChannelData(0), R = buf.getChannelData(1);
    let b0 = 0, b1 = 0, b2 = 0, phase = 0, wphase = 0;
    for (let i = 0; i < len; i++) {
      const t = i / sr;
      // pinkish noise
      const w = Math.random() * 2 - 1;
      b0 = 0.99765 * b0 + w * 0.099046; b1 = 0.963 * b1 + w * 0.2965164; b2 = 0.57 * b2 + w * 1.0526913;
      const noise = (b0 + b1 + b2 + w * 0.1848) * 0.02;
      // mains hum + harmonics
      const hum = 0.08 * Math.sin(2 * Math.PI * 60 * t) + 0.04 * Math.sin(2 * Math.PI * 120 * t) + 0.03 * Math.sin(2 * Math.PI * 180 * t);
      // log sweep 150 Hz -> 6 kHz
      const f = 150 * Math.pow(40, t / dur);
      phase += (2 * Math.PI * f) / sr;
      const sweep = 0.15 * Math.sin(phase);
      // whistle that wanders around 3 kHz from 3–9 s
      let whistle = 0;
      if (t > 3 && t < 9) {
        const wf = 3000 + 600 * Math.sin(2 * Math.PI * 0.4 * (t - 3));
        wphase += (2 * Math.PI * wf) / sr;
        whistle = 0.08 * Math.sin(wphase) * Math.min(1, (t - 3) * 4, (9 - t) * 4);
      }
      L[i] = noise + hum + sweep + whistle;
      R[i] = noise * 0.9 + hum + sweep * 0.8 + whistle;
    }
    setAudio(buf, 'test-signal');
  }

  // ---- export / curves
  function encodeWav(buf, bits) {
    const nCh = buf.numberOfChannels, len = buf.length, bps = bits / 8;
    const dataSize = len * nCh * bps;
    const ab = new ArrayBuffer(44 + dataSize), v = new DataView(ab);
    const str = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
    str(0, 'RIFF'); v.setUint32(4, 36 + dataSize, true); str(8, 'WAVE');
    str(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, bits === 32 ? 3 : 1, true);
    v.setUint16(22, nCh, true); v.setUint32(24, buf.sampleRate, true);
    v.setUint32(28, buf.sampleRate * nCh * bps, true); v.setUint16(32, nCh * bps, true); v.setUint16(34, bits, true);
    str(36, 'data'); v.setUint32(40, dataSize, true);
    const chans = [];
    for (let c = 0; c < nCh; c++) chans.push(buf.getChannelData(c));
    let o = 44;
    for (let i = 0; i < len; i++) {
      for (let c = 0; c < nCh; c++) {
        const s = chans[c][i];
        if (bits === 32) { v.setFloat32(o, s, true); o += 4; }
        else { const q = Math.max(-1, Math.min(1, s)); v.setInt16(o, q < 0 ? q * 0x8000 : q * 0x7fff, true); o += 2; }
      }
    }
    return new Blob([ab], { type: 'audio/wav' });
  }

  function download(blob, name) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  }

  const baseName = () => (S.name || 'audio').replace(/\.[^.]+$/, '');

  async function exportWav() {
    if (!(await ensureFiltered())) return;
    download(encodeWav(S.filtered, +$('#exportBits').value), `${baseName()}_filtered.wav`);
  }

  function saveCurves() {
    const data = { app: 'spectral-filter-drawer', version: 1, filters: S.filters };
    download(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }), `${baseName()}_curves.json`);
  }

  async function loadCurves(file) {
    try {
      const data = JSON.parse(await file.text());
      const list = Array.isArray(data) ? data : data.filters;
      if (!Array.isArray(list)) throw new Error('no "filters" array');
      let id = 1;
      S.filters = list.map((f, i) => ({
        id: id++,
        type: TYPE_LABEL[f.type] ? f.type : 'highpass',
        color: f.color || COLORS[i % COLORS.length],
        enabled: f.enabled !== false,
        extend: f.extend !== false,
        order: clamp(+f.order || 4, 1, 16),
        width: +f.width || 60,
        harmonics: clamp(+f.harmonics || (f.type === 'bandpass' ? 4 : 1), 1, 12),
        scaleWidth: f.scaleWidth !== false,
        trackRange: clamp(+f.trackRange || 10, 2, 30),
        depth: clamp(+f.depth || 90, 3, 120),
        points: (f.points || []).map((p) => (+p.w > 0 ? { t: +p.t, f: +p.f, w: +p.w } : { t: +p.t, f: +p.f })).filter((p) => isFinite(p.t) && p.f > 0).sort((a, b) => a.t - b.t),
      }));
      S.nextId = id;
      S.selectedId = S.filters.length ? S.filters[0].id : null;
      commit();
      renderFilterList();
      setStatus(`Loaded ${S.filters.length} filter curve(s).`);
    } catch (err) {
      setStatus(`Could not load curves: ${err.message}`);
    }
  }

  // ---------------------------------------------------------------- UI wiring
  function setStatus(msg) { $('#status').textContent = msg; }

  function updateUI() {
    const has = !!S.audio;
    $('#btnPlay').disabled = !has;
    $('#btnStop').disabled = !has;
    $('#btnApply').disabled = !has;
    $('#btnExport').disabled = !has;
    $('#btnPlay').textContent = S.play ? '❚❚ Pause' : '▶ Play';
    $('#btnApply').classList.toggle('dirty', has && isDirty() && !applyTask);
    $('#btnUndo').disabled = !history.undo.length;
    $('#btnRedo').disabled = !history.redo.length;
    requestDraw();
  }

  $('#btnOpen').onclick = $('#btnOpen2').onclick = () => $('#fileInput').click();
  $('#fileInput').onchange = (e) => { loadFile(e.target.files[0]); e.target.value = ''; };
  $('#btnDemo').onclick = generateDemo;
  $('#btnPlay').onclick = togglePlay;
  $('#btnStop').onclick = () => { stopPlayback(false); S.cursor = 0; updateUI(); };
  document.querySelectorAll('.seg button').forEach((b) => (b.onclick = () => setMonitor(b.dataset.mon)));
  $('#btnApply').onclick = applyFilters;
  $('#btnExport').onclick = exportWav;
  $('#btnUndo').onclick = undo;
  $('#btnRedo').onclick = redo;
  $('#btnSave').onclick = saveCurves;
  $('#btnLoad').onclick = () => $('#curveInput').click();
  $('#curveInput').onchange = (e) => { if (e.target.files[0]) loadCurves(e.target.files[0]); e.target.value = ''; };
  document.querySelectorAll('[data-add]').forEach((b) => (b.onclick = () => addFilter(b.dataset.add)));
  $('#autoApply').onchange = (e) => { if (e.target.checked && isDirty()) applyFilters(); };
  $('#procN').onchange = () => { S.version++; changed(); };
  $('#specN').onchange = computeDisplaySpec;
  $('#scale').onchange = (e) => {
    S.view.scale = e.target.value;
    if (isLog() && S.view.fmin < 10) S.view.fmin = 20;
    if (!isLog() && S.view.fmin <= 25) S.view.fmin = 0;
    clampView();
    requestDraw(true);
  };
  $('#range').oninput = (e) => { S.display.range = +e.target.value; $('#rangeVal').textContent = `${e.target.value} dB`; requestDraw(true); };
  $('#bright').oninput = (e) => { S.display.bright = +e.target.value; $('#brightVal').textContent = `${e.target.value > 0 ? '+' : ''}${e.target.value} dB`; requestDraw(true); };
  $('#preview').onchange = (e) => { S.display.preview = e.target.checked; requestDraw(true); };
  $('#shade').onchange = (e) => { S.display.shade = e.target.checked; requestDraw(); };

  window.addEventListener('keydown', (e) => {
    const tag = e.target.tagName;
    const typing = tag === 'SELECT' || tag === 'TEXTAREA' || (tag === 'INPUT' && e.target.type !== 'checkbox' && e.target.type !== 'range');
    const mod = e.ctrlKey || e.metaKey;
    if (mod && e.key.toLowerCase() === 'z') { e.preventDefault(); e.shiftKey ? redo() : undo(); return; }
    if (mod && e.key.toLowerCase() === 'y') { e.preventDefault(); redo(); return; }
    if (typing || mod) return;
    if (e.code === 'Space') { e.preventDefault(); if (!e.repeat) togglePlay(); }
    else if (e.key === 'b' || e.key === 'B') setMonitor(S.monitor === 'filtered' ? 'original' : 'filtered');
    else if (e.key === 'Home') { e.preventDefault(); goToStart(); }
    else if (e.key === 'f' || e.key === 'F') resetView();
    else if ((e.key === '[' || e.key === ']') && S.selPoint) {
      const flt = S.filters.find((f) => f.points.includes(S.selPoint));
      if (flt && isBand(flt)) {
        const cur = S.selPoint.w > 0 ? S.selPoint.w : DSP.widthAt(flt, S.selPoint.t);
        S.selPoint.w = clampW(cur * (e.key === ']' ? 1.1 : 1 / 1.1));
        setStatus(`Width at ${fmtTime(S.selPoint.t)}: ${fmtF(S.selPoint.w)} Hz`);
        commit();
        renderFilterList();
      }
    }
    else if ((e.key === 'Delete' || e.key === 'Backspace') && S.selPoint) {
      const flt = S.filters.find((f) => f.points.includes(S.selPoint));
      if (flt) deletePoint(flt, S.selPoint);
    }
  });

  // drag & drop
  let dragDepth = 0;
  window.addEventListener('dragenter', (e) => { e.preventDefault(); dragDepth++; document.body.classList.add('dragging'); });
  window.addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; document.body.classList.remove('dragging'); } });
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', (e) => {
    e.preventDefault();
    dragDepth = 0;
    document.body.classList.remove('dragging');
    const file = e.dataTransfer.files[0];
    if (!file) return;
    if (/\.json$/i.test(file.name)) loadCurves(file); else loadFile(file);
  });

  new ResizeObserver(resize).observe(canvas);
  renderFilterList();
  updateUI();
  resize();

  // index.html#demo opens the test signal with example curves already drawn.
  if (location.hash === '#demo') {
    generateDemo();
    addFilter('highpass');
    S.filters[0].points = [{ t: 0, f: 90 }, { t: 6, f: 200 }, { t: 12, f: 120 }];
    addFilter('notch');
    const whistle = [];
    for (let t = 3; t <= 9.001; t += 0.25) whistle.push({ t, f: 3000 + 600 * Math.sin(2 * Math.PI * 0.4 * (t - 3)) });
    Object.assign(S.filters[1], { extend: false, width: 200, points: whistle });
    addFilter('lowpass');
    S.filters[2].points = [{ t: 0, f: 12000 }, { t: 12, f: 5000 }];
    commit();
    renderFilterList();
  }

  // exposed for debugging / automated tests
  window.SFD = { S, DSP, addFilter, applyFilters, generateDemo, commit, renderFilterList };
})();
