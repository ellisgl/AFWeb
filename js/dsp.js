'use strict';
/*
 * DSP core: FFT, filter-curve evaluation, STFT filtering and spectrogram analysis.
 * Plain script (no modules) so the app works when opened straight from disk.
 */

class FFT {
  constructor(n) {
    if (n & (n - 1)) throw new Error('FFT size must be a power of two');
    this.n = n;
    this.cos = new Float64Array(n / 2);
    this.sin = new Float64Array(n / 2);
    for (let i = 0; i < n / 2; i++) {
      this.cos[i] = Math.cos((2 * Math.PI * i) / n);
      this.sin[i] = Math.sin((2 * Math.PI * i) / n);
    }
    this.rev = new Uint32Array(n);
    const bits = Math.log2(n);
    for (let i = 0; i < n; i++) {
      let r = 0;
      for (let b = 0; b < bits; b++) r |= ((i >> b) & 1) << (bits - 1 - b);
      this.rev[i] = r;
    }
  }

  /** In-place complex FFT. inverse=true also scales by 1/n. */
  transform(re, im, inverse) {
    const n = this.n, rev = this.rev, cs = this.cos, sn = this.sin;
    for (let i = 0; i < n; i++) {
      const j = rev[i];
      if (j > i) {
        let t = re[i]; re[i] = re[j]; re[j] = t;
        t = im[i]; im[i] = im[j]; im[j] = t;
      }
    }
    const sign = inverse ? 1 : -1;
    for (let size = 2; size <= n; size <<= 1) {
      const half = size >> 1, step = n / size;
      for (let i = 0; i < n; i += size) {
        for (let j = i, k = 0; j < i + half; j++, k += step) {
          const c = cs[k], s = sign * sn[k], l = j + half;
          const tre = re[l] * c - im[l] * s;
          const tim = re[l] * s + im[l] * c;
          re[l] = re[j] - tre; im[l] = im[j] - tim;
          re[j] += tre; im[j] += tim;
        }
      }
    }
    if (inverse) {
      const inv = 1 / n;
      for (let i = 0; i < n; i++) { re[i] *= inv; im[i] *= inv; }
    }
  }
  forward(re, im) { this.transform(re, im, false); }
  inverse(re, im) { this.transform(re, im, true); }
}

const CANCELLED = { cancelled: true };
const clampN = (v, a, b) => (v < a ? a : v > b ? b : v);
const nextTick = () => new Promise((r) => setTimeout(r, 0));

/** Cutoff frequency of a filter curve at time t (log-frequency interpolation), or null if inactive there. */
function freqAt(filter, t) {
  const p = filter.points, n = p.length;
  if (!n) return null;
  if (t <= p[0].t) return filter.extend || t === p[0].t ? p[0].f : null;
  if (t >= p[n - 1].t) return filter.extend || t === p[n - 1].t ? p[n - 1].f : null;
  let lo = 0, hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (p[mid].t <= t) lo = mid; else hi = mid;
  }
  const a = p[lo], b = p[hi];
  const u = b.t > a.t ? (t - a.t) / (b.t - a.t) : 0;
  return Math.exp(Math.log(a.f) + (Math.log(b.f) - Math.log(a.f)) * u);
}

/**
 * Bandwidth (Hz, at the fundamental) of a notch / band-pass at time t. Points may carry their own width `w`;
 * points without one use filter.width. Interpolated geometrically between points, held beyond the ends.
 */
function widthAt(filter, t) {
  const p = filter.points, n = p.length, def = filter.width;
  const wOf = (pt) => (pt.w > 0 ? pt.w : def);
  if (!n) return def;
  if (t <= p[0].t) return wOf(p[0]);
  if (t >= p[n - 1].t) return wOf(p[n - 1]);
  let lo = 0, hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (p[mid].t <= t) lo = mid; else hi = mid;
  }
  const a = p[lo], b = p[hi], wa = wOf(a), wb = wOf(b);
  if (wa === wb) return wa;
  const u = b.t > a.t ? (t - a.t) / (b.t - a.t) : 0;
  return Math.exp(Math.log(wa) + (Math.log(wb) - Math.log(wa)) * u);
}
const hasPointWidths = (filter) => filter.points.some((p) => p.w > 0);

/** Butterworth band-stop shape around fk with -3 dB bandwidth w. */
function notchShape(f, fk, w, order) {
  const d = f * f - fk * fk;
  if (d === 0) return 0;
  return 1 / Math.sqrt(1 + Math.pow(Math.abs((f * w) / d), 2 * order));
}
/** Butterworth band-pass shape around fk with -3 dB bandwidth w. */
function bandShape(f, fk, w, order) {
  if (f <= 0) return 0;
  const d = f * f - fk * fk;
  if (d === 0) return 1;
  return 1 / Math.sqrt(1 + Math.pow(Math.abs(d / (f * w)), 2 * order));
}
const harmonicCount = (filter) => (filter.type === 'notch' || filter.type === 'bandpass' ? Math.max(1, filter.harmonics | 0 || 1) : 1);
/** Bandwidth (Hz) used at harmonic k (1 = fundamental). */
const harmonicWidth = (filter, k, w = filter.width) => w * (filter.scaleWidth === false ? 1 : k);

/**
 * Magnitude response (linear gain) of one filter with cutoff/centre fc at frequency f.
 * Butterworth-shaped magnitudes, applied zero-phase. Notch and band-pass act on the fundamental fc
 * and on its harmonics 2fc, 3fc, ... up to filter.harmonics. `depth` (dB) limits the maximum cut.
 */
function response(filter, fc, f, width = filter.width) {
  const order = filter.order;
  let h;
  if (filter.type === 'highpass') {
    h = f <= 0 ? 0 : 1 / Math.sqrt(1 + Math.pow(fc / f, 2 * order));
  } else if (filter.type === 'lowpass') {
    h = 1 / Math.sqrt(1 + Math.pow(f / fc, 2 * order));
  } else {
    const H = harmonicCount(filter), notch = filter.type === 'notch';
    h = notch ? 1 : 0;
    for (let k = 1; k <= H; k++) {
      const fk = fc * k, w = harmonicWidth(filter, k, width);
      if (Math.abs(f - fk) > 40 * w) continue; // negligible effect this far out
      if (notch) h *= notchShape(f, fk, w, order);
      else h = Math.max(h, bandShape(f, fk, w, order));
    }
  }
  const floor = Math.pow(10, -filter.depth / 20);
  return floor + (1 - floor) * h;
}

function activeFilters(filters) {
  return filters.filter((f) => f.enabled && f.points.length);
}

let keepBuf = null;
/**
 * Fill `mask` with the combined gain of all filters at time t. Returns true if any gain != 1.
 * High-pass, low-pass and notch filters multiply. Band-pass filters are "keep" filters: their bands are
 * combined as a union, and whenever band-pass filters exist, anything outside every active band is cut,
 * including moments where no band-pass is active at all (so the gaps between drawn calls go quiet).
 */
function buildMask(filters, t, freqs, mask) {
  mask.fill(1);
  let touched = false, hasKeep = false, keepActive = false, keepFloor = 1;
  for (const flt of filters) {
    const fc = freqAt(flt, t);
    if (flt.type === 'bandpass') {
      hasKeep = true;
      keepFloor = Math.min(keepFloor, Math.pow(10, -flt.depth / 20));
      if (fc == null) continue;
      if (!keepActive) {
        if (!keepBuf || keepBuf.length !== mask.length) keepBuf = new Float64Array(mask.length);
        keepBuf.fill(0);
        keepActive = true;
      }
      const wd = widthAt(flt, t);
      for (let k = 0; k < mask.length; k++) { const g = response(flt, fc, freqs[k], wd); if (g > keepBuf[k]) keepBuf[k] = g; }
      continue;
    }
    if (fc == null) continue;
    touched = true;
    const wd = flt.type === 'notch' ? widthAt(flt, t) : flt.width;
    for (let k = 0; k < mask.length; k++) mask[k] *= response(flt, fc, freqs[k], wd);
  }
  if (hasKeep) {
    touched = true;
    if (keepActive) for (let k = 0; k < mask.length; k++) mask[k] *= keepBuf[k];
    else for (let k = 0; k < mask.length; k++) mask[k] *= keepFloor;
  }
  return touched;
}

/**
 * Time-varying filtering by STFT overlap-add (sqrt-Hann analysis + synthesis windows, 75% overlap).
 * Two real channels are packed into one complex FFT; a real, symmetric mask filters both independently.
 */
async function processAudio(channels, sr, filters, opts = {}) {
  const N = opts.fftSize || 4096;
  const onProgress = opts.onProgress || (() => {});
  const isCancelled = opts.isCancelled || (() => false);
  const len = channels[0].length;
  const active = activeFilters(filters);
  if (!active.length) return channels.map((c) => new Float32Array(c));

  const half = N / 2, hop = N / 4, bins = half + 1;
  const fft = new FFT(N);
  const w = new Float64Array(N);
  for (let i = 0; i < N; i++) w[i] = Math.sqrt(0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N));
  const freqs = new Float64Array(bins);
  for (let k = 0; k < bins; k++) freqs[k] = (k * sr) / N;
  const mask = new Float64Array(bins);
  const outs = channels.map(() => new Float32Array(len));
  const norm = new Float32Array(len);
  const re = new Float64Array(N), im = new Float64Array(N);
  const totalFrames = Math.ceil((len + half) / hop);

  let frame = 0;
  for (let start = -half; start < len; start += hop, frame++) {
    const touched = buildMask(active, (start + half) / sr, freqs, mask);
    const i0 = Math.max(0, -start), i1 = Math.min(N, len - start);

    for (let c = 0; c < channels.length; c += 2) {
      const a = channels[c], b = channels[c + 1];
      const oa = outs[c], ob = outs[c + 1];
      if (!touched) {
        // Unity mask: analysis * synthesis window, no FFT needed.
        for (let i = i0; i < i1; i++) {
          const ww = w[i] * w[i], idx = start + i;
          oa[idx] += a[idx] * ww;
          if (b) ob[idx] += b[idx] * ww;
        }
        continue;
      }
      re.fill(0); im.fill(0);
      for (let i = i0; i < i1; i++) {
        re[i] = a[start + i] * w[i];
        if (b) im[i] = b[start + i] * w[i];
      }
      fft.forward(re, im);
      re[0] *= mask[0]; im[0] *= mask[0];
      re[half] *= mask[half]; im[half] *= mask[half];
      for (let k = 1; k < half; k++) {
        const g = mask[k];
        re[k] *= g; im[k] *= g;
        re[N - k] *= g; im[N - k] *= g;
      }
      fft.inverse(re, im);
      for (let i = i0; i < i1; i++) {
        oa[start + i] += re[i] * w[i];
        if (b) ob[start + i] += im[i] * w[i];
      }
    }
    for (let i = i0; i < i1; i++) norm[start + i] += w[i] * w[i];

    if ((frame & 63) === 63) {
      onProgress(frame / totalFrames);
      await nextTick();
      if (isCancelled()) throw CANCELLED;
    }
  }
  for (const o of outs) for (let i = 0; i < len; i++) if (norm[i] > 1e-9) o[i] /= norm[i];
  onProgress(1);
  return outs;
}

/** Magnitude spectrogram (dB re full-scale sine) of a mono signal, at most ~maxFrames frames. */
async function computeSpectrogram(mono, sr, N, opts = {}) {
  const maxFrames = opts.maxFrames || 6000;
  const onProgress = opts.onProgress || (() => {});
  const isCancelled = opts.isCancelled || (() => false);
  const len = mono.length, half = N / 2, bins = half + 1;
  const hop = Math.max(Math.floor(N / 8), Math.ceil(len / maxFrames));
  const frames = Math.floor(len / hop) + 1;
  const fft = new FFT(N);
  const w = new Float64Array(N);
  let wsum = 0;
  for (let i = 0; i < N; i++) { w[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N); wsum += w[i]; }
  const scale = 2 / wsum;
  const data = new Float32Array(frames * bins);
  const re = new Float64Array(N), im = new Float64Array(N);
  let maxDb = -Infinity;
  for (let m = 0; m < frames; m++) {
    const start = m * hop - half;
    re.fill(0); im.fill(0);
    const i0 = Math.max(0, -start), i1 = Math.min(N, len - start);
    for (let i = i0; i < i1; i++) re[i] = mono[start + i] * w[i];
    fft.forward(re, im);
    const base = m * bins;
    for (let k = 0; k < bins; k++) {
      const mag = Math.sqrt(re[k] * re[k] + im[k] * im[k]) * scale;
      const db = 20 * Math.log10(mag + 1e-12);
      data[base + k] = db;
      if (db > maxDb) maxDb = db;
    }
    if ((m & 127) === 127) {
      onProgress(m / frames);
      await nextTick();
      if (isCancelled()) throw CANCELLED;
    }
  }
  onProgress(1);
  return { data, frames, bins, hop, N, sr, maxDb };
}

/**
 * Snap a roughly drawn curve to the actual pitch. For each analysis frame between the curve's first and
 * last point, searches within ±range of the drawn frequency for the f0 that maximises the summed
 * magnitude at f0, 2f0 ... (harmonic summation, so weak harmonics help). Weak frames (gaps between notes)
 * are interpolated from their strong neighbours, then the track is simplified to a reasonable number of points.
 */
async function trackPitch(mono, sr, filter, opts = {}) {
  // 4096-sample window, zero-padded 4x so the search isn't quantised to coarse bins.
  const N = opts.fftSize || 4096, NF = N * 4, hop = opts.hop || 512, r = opts.range || 0.1;
  const H = Math.max(1, opts.harmonics || harmonicCount(filter));
  const thrDb = opts.thresholdDb ?? 30, tol = opts.tolerance ?? 0.006;
  const onProgress = opts.onProgress || (() => {});
  const P = filter.points;
  if (P.length < 2) throw new Error('need at least 2 points');
  const ta = P[0].t, tb = P[P.length - 1].t;
  const guide = { ...filter, extend: true };
  const fft = new FFT(NF), half = N / 2, bins = NF / 2 + 1, binHz = sr / NF, nyq = sr / 2;
  const w = new Float64Array(N);
  for (let i = 0; i < N; i++) w[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N);
  const re = new Float64Array(NF), im = new Float64Array(NF), mag = new Float64Array(bins);
  const magAt = (x) => { const i = Math.floor(x); if (i < 0 || i + 1 >= bins) return 0; const u = x - i; return mag[i] * (1 - u) + mag[i + 1] * u; };
  const step = Math.log(1.0015);
  const ts = [], fs = [], sc = [];
  const total = Math.max(1, Math.ceil(((tb - ta) * sr) / hop));
  const scores = [];
  for (let n = 0; ; n++) {
    const t = ta + (n * hop) / sr;
    if (t > tb + 1e-9) break;
    const start = Math.round(t * sr) - half;
    re.fill(0); im.fill(0);
    const i0 = Math.max(0, -start), i1 = Math.min(N, mono.length - start);
    for (let i = i0; i < i1; i++) re[i] = mono[start + i] * w[i];
    fft.forward(re, im);
    for (let k = 0; k < bins; k++) mag[k] = Math.sqrt(re[k] * re[k] + im[k] * im[k]);
    const fc = freqAt(guide, t);
    const lo = Math.log(fc / (1 + r)), hi = Math.log(fc * (1 + r));
    scores.length = 0;
    let best = -1, bi = 0;
    for (let u = lo; u <= hi; u += step) {
      const f = Math.exp(u);
      let s = 0;
      for (let h = 1; h <= H && h * f < nyq; h++) s += magAt((h * f) / binHz);
      if (s > best) { best = s; bi = scores.length; }
      scores.push(s);
    }
    // Refine: interpolate each harmonic's actual peak (parabola on log magnitude), magnitude-weighted average.
    const f0 = Math.exp(lo + bi * step);
    let sw = 0, swf = 0;
    for (let h = 1; h <= H && h * f0 < nyq; h++) {
      const x = (h * f0) / binHz;
      let j = Math.round(x);
      for (let q = Math.max(1, Math.round(x - 3)); q <= Math.min(bins - 2, Math.round(x + 3)); q++) if (mag[q] > mag[j]) j = q;
      if (j < 1 || j > bins - 2) continue;
      const a = Math.log(mag[j - 1] + 1e-12), b = Math.log(mag[j] + 1e-12), c = Math.log(mag[j + 1] + 1e-12), den = a - 2 * b + c;
      const dj = den < 0 ? clampN((0.5 * (a - c)) / den, -0.5, 0.5) : 0;
      sw += mag[j]; swf += mag[j] * (((j + dj) * binHz) / h);
    }
    const fr = sw > 0 ? swf / sw : f0;
    ts.push(t); fs.push(Math.log(Math.abs(Math.log(fr / f0)) < r ? fr : f0)); sc.push(best);
    if ((n & 63) === 63) { onProgress(n / total); await nextTick(); }
  }
  // Confidence: frames far below the loud part of the call are treated as gaps.
  const sorted = sc.slice().sort((a, b) => a - b);
  const thr = sorted[Math.floor(0.9 * (sorted.length - 1))] * Math.pow(10, -thrDb / 20);
  const strong = sc.map((s) => s >= thr);
  // 5-frame median on strong frames removes isolated spikes.
  const lf = fs.slice();
  for (let i = 0; i < fs.length; i++) {
    if (!strong[i]) continue;
    const win = [];
    for (let j = i - 2; j <= i + 2; j++) if (j >= 0 && j < fs.length && strong[j]) win.push(fs[j]);
    win.sort((a, b) => a - b);
    lf[i] = win[win.length >> 1];
  }
  const idx = strong.map((s, i) => (s ? i : -1)).filter((i) => i >= 0);
  if (!idx.length) return P.map((p) => ({ ...p }));
  // Fill weak frames by interpolating between strong neighbours (hold at the ends).
  const out = new Float64Array(fs.length);
  let prev = -1;
  for (const i of idx) {
    if (prev < 0) for (let j = 0; j < i; j++) out[j] = lf[i];
    else for (let j = prev + 1; j < i; j++) out[j] = lf[prev] + ((lf[i] - lf[prev]) * (j - prev)) / (i - prev);
    out[i] = lf[i];
    prev = i;
  }
  for (let j = prev + 1; j < fs.length; j++) out[j] = lf[prev];
  // Ramer–Douglas–Peucker on log-frequency (vertical distance) to thin the points.
  const keep = new Uint8Array(fs.length);
  keep[0] = keep[fs.length - 1] = 1;
  const stack = [[0, fs.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop();
    let md = 0, mi = -1;
    for (let i = a + 1; i < b; i++) {
      const y = out[a] + ((out[b] - out[a]) * (ts[i] - ts[a])) / (ts[b] - ts[a]);
      const dd = Math.abs(out[i] - y);
      if (dd > md) { md = dd; mi = i; }
    }
    if (md > tol) { keep[mi] = 1; stack.push([a, mi], [mi, b]); }
  }
  onProgress(1);
  const pts = [];
  const keepW = hasPointWidths(filter);
  for (let i = 0; i < fs.length; i++) {
    if (!keep[i]) continue;
    const pt = { t: ts[i], f: Math.exp(out[i]) };
    if (keepW) pt.w = Math.round(widthAt(filter, ts[i]) * 10) / 10; // carry the drawn widths over
    pts.push(pt);
  }
  return pts;
}

const DSP = { FFT, CANCELLED, freqAt, widthAt, hasPointWidths, response, harmonicCount, harmonicWidth, trackPitch, activeFilters, buildMask, processAudio, computeSpectrogram };
if (typeof module !== 'undefined') module.exports = DSP;
