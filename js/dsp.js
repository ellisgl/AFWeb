'use strict';
/*
 * DSP core: FFT, filter-curve evaluation, STFT filtering and spectrogram analysis.
 * Plain script (no modules) so the app works when opened straight from disk.
 *
 * Data model used throughout:
 *   filter = {
 *     type: 'highpass' | 'lowpass' | 'notch' | 'bandpass',
 *     points: [{ t, f, w? }],  // cutoff/centre curve: time (s), frequency (Hz), optional per-point width (Hz)
 *     extend,                  // hold the first/last point's frequency out to the file start/end
 *     order,                   // Butterworth order (slope / sharpness)
 *     width,                   // default bandwidth (Hz) of notch / band-pass at the fundamental
 *     depth,                   // maximum attenuation (dB)
 *     harmonics,               // notch / band-pass: number of harmonics the band applies to (1 = fundamental only)
 *     scaleWidth,              // notch / band-pass: widen the band at harmonic k by a factor of k
 *     enabled,
 *   }
 */

// ---------------------------------------------------------------- FFT

/** Radix-2 complex FFT with precomputed twiddle factors and bit-reversal table. */
class FFT {
  constructor(n) {
    if (n & (n - 1)) throw new Error('FFT size must be a power of two');
    this.n = n;

    // Twiddle factors: cos/sin of 2πi/n for the first half of the circle.
    this.cos = new Float64Array(n / 2);
    this.sin = new Float64Array(n / 2);
    for (let i = 0; i < n / 2; i++) {
      this.cos[i] = Math.cos((2 * Math.PI * i) / n);
      this.sin[i] = Math.sin((2 * Math.PI * i) / n);
    }

    // Bit-reversed index of every sample, for the input permutation.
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
    const n = this.n;
    const rev = this.rev;
    const cs = this.cos;
    const sn = this.sin;

    // Reorder the input into bit-reversed order.
    for (let i = 0; i < n; i++) {
      const j = rev[i];
      if (j > i) {
        let t = re[i];
        re[i] = re[j];
        re[j] = t;
        t = im[i];
        im[i] = im[j];
        im[j] = t;
      }
    }

    // Iterative Cooley–Tukey butterflies, doubling the sub-transform size each pass.
    const sign = inverse ? 1 : -1;
    for (let size = 2; size <= n; size <<= 1) {
      const half = size >> 1;
      const step = n / size; // twiddle table stride for this size
      for (let i = 0; i < n; i += size) {
        for (let j = i, k = 0; j < i + half; j++, k += step) {
          const c = cs[k];
          const s = sign * sn[k];
          const l = j + half;
          const tre = re[l] * c - im[l] * s;
          const tim = re[l] * s + im[l] * c;
          re[l] = re[j] - tre;
          im[l] = im[j] - tim;
          re[j] += tre;
          im[j] += tim;
        }
      }
    }

    if (inverse) {
      const inv = 1 / n;
      for (let i = 0; i < n; i++) {
        re[i] *= inv;
        im[i] *= inv;
      }
    }
  }

  forward(re, im) {
    this.transform(re, im, false);
  }

  inverse(re, im) {
    this.transform(re, im, true);
  }
}

// ---------------------------------------------------------------- helpers

/** Thrown by long-running jobs when their isCancelled() callback returns true. */
const CANCELLED = { cancelled: true };
const clampN = (v, a, b) => (v < a ? a : v > b ? b : v);
/** Yield to the event loop so the UI stays responsive during long jobs. */
const nextTick = () => new Promise((r) => setTimeout(r, 0));

// ---------------------------------------------------------------- filter curves

/** Cutoff frequency of a filter curve at time t (log-frequency interpolation), or null if inactive there. */
function freqAt(filter, t) {
  const p = filter.points;
  const n = p.length;
  if (!n) return null;

  // Outside the drawn span: hold the end value if `extend` is set, otherwise the filter is inactive.
  if (t <= p[0].t) return filter.extend || t === p[0].t ? p[0].f : null;
  if (t >= p[n - 1].t) return filter.extend || t === p[n - 1].t ? p[n - 1].f : null;

  // Binary search for the segment [lo, hi] containing t.
  let lo = 0;
  let hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (p[mid].t <= t) lo = mid;
    else hi = mid;
  }

  // Interpolate linearly in log-frequency (i.e. geometrically), which matches how pitch moves.
  const a = p[lo];
  const b = p[hi];
  const u = b.t > a.t ? (t - a.t) / (b.t - a.t) : 0;
  return Math.exp(Math.log(a.f) + (Math.log(b.f) - Math.log(a.f)) * u);
}

/**
 * Bandwidth (Hz, at the fundamental) of a notch / band-pass at time t. Points may carry their own width `w`;
 * points without one use filter.width. Interpolated geometrically between points, held beyond the ends.
 */
function widthAt(filter, t) {
  const p = filter.points;
  const n = p.length;
  const def = filter.width;
  const wOf = (pt) => (pt.w > 0 ? pt.w : def);
  if (!n) return def;
  if (t <= p[0].t) return wOf(p[0]);
  if (t >= p[n - 1].t) return wOf(p[n - 1]);

  // Binary search for the segment containing t (same as freqAt).
  let lo = 0;
  let hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (p[mid].t <= t) lo = mid;
    else hi = mid;
  }

  const a = p[lo];
  const b = p[hi];
  const wa = wOf(a);
  const wb = wOf(b);
  if (wa === wb) return wa;
  const u = b.t > a.t ? (t - a.t) / (b.t - a.t) : 0;
  return Math.exp(Math.log(wa) + (Math.log(wb) - Math.log(wa)) * u);
}

/** True if any point of the filter has its own width. */
const hasPointWidths = (filter) => filter.points.some((p) => p.w > 0);

// ---------------------------------------------------------------- magnitude responses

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

/** Number of harmonics a filter acts on (always 1 for high-pass / low-pass). */
const harmonicCount = (filter) =>
  filter.type === 'notch' || filter.type === 'bandpass' ? Math.max(1, filter.harmonics | 0 || 1) : 1;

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
    // Notch: product of the stop-bands at every harmonic. Band-pass: the strongest pass-band wins.
    const H = harmonicCount(filter);
    const notch = filter.type === 'notch';
    h = notch ? 1 : 0;
    for (let k = 1; k <= H; k++) {
      const fk = fc * k;
      const w = harmonicWidth(filter, k, width);
      if (Math.abs(f - fk) > 40 * w) continue; // negligible effect this far out
      if (notch) h *= notchShape(f, fk, w, order);
      else h = Math.max(h, bandShape(f, fk, w, order));
    }
  }
  // Never cut deeper than `depth` dB: map h from [0, 1] onto [floor, 1].
  const floor = Math.pow(10, -filter.depth / 20);
  return floor + (1 - floor) * h;
}

/** Filters that are enabled and have at least one point. */
function activeFilters(filters) {
  return filters.filter((f) => f.enabled && f.points.length);
}

// Scratch buffer for the band-pass union in buildMask, reused between calls.
let keepBuf = null;

/**
 * Fill `mask` with the combined gain of all filters at time t. Returns true if any gain != 1.
 * High-pass, low-pass and notch filters multiply. Band-pass filters are "keep" filters: their bands are
 * combined as a union, and whenever band-pass filters exist, anything outside every active band is cut,
 * including moments where no band-pass is active at all (so the gaps between drawn calls go quiet).
 */
function buildMask(filters, t, freqs, mask) {
  mask.fill(1);
  let touched = false; // any non-unity gain applied
  let hasKeep = false; // any band-pass filter exists
  let keepActive = false; // a band-pass filter is active at time t
  let keepFloor = 1; // deepest band-pass floor, used when none is active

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
      // Union of band-pass bands: take the maximum gain per bin.
      const wd = widthAt(flt, t);
      for (let k = 0; k < mask.length; k++) {
        const g = response(flt, fc, freqs[k], wd);
        if (g > keepBuf[k]) keepBuf[k] = g;
      }
      continue;
    }

    if (fc == null) continue;
    touched = true;
    const wd = flt.type === 'notch' ? widthAt(flt, t) : flt.width;
    for (let k = 0; k < mask.length; k++) mask[k] *= response(flt, fc, freqs[k], wd);
  }

  if (hasKeep) {
    touched = true;
    if (keepActive) {
      for (let k = 0; k < mask.length; k++) mask[k] *= keepBuf[k];
    } else {
      // Band-pass filters exist but none is active now: attenuate everything.
      for (let k = 0; k < mask.length; k++) mask[k] *= keepFloor;
    }
  }
  return touched;
}

// ---------------------------------------------------------------- processing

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

  const half = N / 2;
  const hop = N / 4;
  const bins = half + 1;
  const fft = new FFT(N);

  // sqrt-Hann window, used for both analysis and synthesis (their product is a Hann window).
  const w = new Float64Array(N);
  for (let i = 0; i < N; i++) w[i] = Math.sqrt(0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N));

  // Centre frequency of every FFT bin.
  const freqs = new Float64Array(bins);
  for (let k = 0; k < bins; k++) freqs[k] = (k * sr) / N;

  const mask = new Float64Array(bins);
  const outs = channels.map(() => new Float32Array(len));
  const norm = new Float32Array(len); // sum of squared windows, divided out at the end
  const re = new Float64Array(N);
  const im = new Float64Array(N);
  const totalFrames = Math.ceil((len + half) / hop);

  // Frames start half a window before the signal so the first samples are fully covered.
  let frame = 0;
  for (let start = -half; start < len; start += hop, frame++) {
    const touched = buildMask(active, (start + half) / sr, freqs, mask);
    // Window range that overlaps the signal.
    const i0 = Math.max(0, -start);
    const i1 = Math.min(N, len - start);

    // Channels are processed in pairs: channel c in the real part, channel c+1 in the imaginary part.
    for (let c = 0; c < channels.length; c += 2) {
      const a = channels[c];
      const b = channels[c + 1];
      const oa = outs[c];
      const ob = outs[c + 1];

      if (!touched) {
        // Unity mask: analysis * synthesis window, no FFT needed.
        for (let i = i0; i < i1; i++) {
          const ww = w[i] * w[i];
          const idx = start + i;
          oa[idx] += a[idx] * ww;
          if (b) ob[idx] += b[idx] * ww;
        }
        continue;
      }

      re.fill(0);
      im.fill(0);
      for (let i = i0; i < i1; i++) {
        re[i] = a[start + i] * w[i];
        if (b) im[i] = b[start + i] * w[i];
      }
      fft.forward(re, im);

      // Apply the real mask symmetrically (bins k and N-k), which keeps both packed channels separate.
      re[0] *= mask[0];
      im[0] *= mask[0];
      re[half] *= mask[half];
      im[half] *= mask[half];
      for (let k = 1; k < half; k++) {
        const g = mask[k];
        re[k] *= g;
        im[k] *= g;
        re[N - k] *= g;
        im[N - k] *= g;
      }

      fft.inverse(re, im);
      for (let i = i0; i < i1; i++) {
        oa[start + i] += re[i] * w[i];
        if (b) ob[start + i] += im[i] * w[i];
      }
    }
    for (let i = i0; i < i1; i++) norm[start + i] += w[i] * w[i];

    // Every 64 frames: report progress, let the UI breathe and check for cancellation.
    if ((frame & 63) === 63) {
      onProgress(frame / totalFrames);
      await nextTick();
      if (isCancelled()) throw CANCELLED;
    }
  }

  // Normalise by the summed window energy so the overlap-add has unity gain.
  for (const o of outs) {
    for (let i = 0; i < len; i++) {
      if (norm[i] > 1e-9) o[i] /= norm[i];
    }
  }
  onProgress(1);
  return outs;
}

// ---------------------------------------------------------------- analysis

/** Magnitude spectrogram (dB re full-scale sine) of a mono signal, at most ~maxFrames frames. */
async function computeSpectrogram(mono, sr, N, opts = {}) {
  const maxFrames = opts.maxFrames || 6000;
  const onProgress = opts.onProgress || (() => {});
  const isCancelled = opts.isCancelled || (() => false);
  const len = mono.length;
  const half = N / 2;
  const bins = half + 1;
  // At least 87.5% overlap, but widen the hop for long files to cap the frame count.
  const hop = Math.max(Math.floor(N / 8), Math.ceil(len / maxFrames));
  const frames = Math.floor(len / hop) + 1;
  const fft = new FFT(N);

  // Hann window; `scale` makes a full-scale sine read 0 dB.
  const w = new Float64Array(N);
  let wsum = 0;
  for (let i = 0; i < N; i++) {
    w[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N);
    wsum += w[i];
  }
  const scale = 2 / wsum;

  const data = new Float32Array(frames * bins); // frame-major: data[m * bins + k]
  const re = new Float64Array(N);
  const im = new Float64Array(N);
  let maxDb = -Infinity;

  for (let m = 0; m < frames; m++) {
    // Frame m is centred on sample m * hop.
    const start = m * hop - half;
    re.fill(0);
    im.fill(0);
    const i0 = Math.max(0, -start);
    const i1 = Math.min(N, len - start);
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
  const N = opts.fftSize || 4096;
  const NF = N * 4;
  const hop = opts.hop || 512;
  const r = opts.range || 0.1; // search range, as a fraction of the drawn frequency
  const H = Math.max(1, opts.harmonics || harmonicCount(filter));
  const thrDb = opts.thresholdDb ?? 30; // frames this far below the loud part count as gaps
  const tol = opts.tolerance ?? 0.006; // simplification tolerance, in log-frequency
  const onProgress = opts.onProgress || (() => {});

  const P = filter.points;
  if (P.length < 2) throw new Error('need at least 2 points');
  const ta = P[0].t;
  const tb = P[P.length - 1].t;
  const guide = { ...filter, extend: true };

  const fft = new FFT(NF);
  const half = N / 2;
  const bins = NF / 2 + 1;
  const binHz = sr / NF;
  const nyq = sr / 2;
  const w = new Float64Array(N);
  for (let i = 0; i < N; i++) w[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N);
  const re = new Float64Array(NF);
  const im = new Float64Array(NF);
  const mag = new Float64Array(bins);

  /** Magnitude at fractional bin x, linearly interpolated. */
  const magAt = (x) => {
    const i = Math.floor(x);
    if (i < 0 || i + 1 >= bins) return 0;
    const u = x - i;
    return mag[i] * (1 - u) + mag[i + 1] * u;
  };

  const step = Math.log(1.0015); // candidate f0 spacing: 0.15% (about 2.6 cents)
  const ts = []; // frame times
  const fs = []; // log of the tracked f0 per frame
  const sc = []; // harmonic-sum score per frame (confidence)
  const total = Math.max(1, Math.ceil(((tb - ta) * sr) / hop));
  const scores = [];

  for (let n = 0; ; n++) {
    const t = ta + (n * hop) / sr;
    if (t > tb + 1e-9) break;

    // Magnitude spectrum of the frame centred on t.
    const start = Math.round(t * sr) - half;
    re.fill(0);
    im.fill(0);
    const i0 = Math.max(0, -start);
    const i1 = Math.min(N, mono.length - start);
    for (let i = i0; i < i1; i++) re[i] = mono[start + i] * w[i];
    fft.forward(re, im);
    for (let k = 0; k < bins; k++) mag[k] = Math.sqrt(re[k] * re[k] + im[k] * im[k]);

    // Coarse search: the candidate f0 within ±r of the drawn line with the largest harmonic sum.
    const fc = freqAt(guide, t);
    const lo = Math.log(fc / (1 + r));
    const hi = Math.log(fc * (1 + r));
    scores.length = 0;
    let best = -1;
    let bi = 0;
    for (let u = lo; u <= hi; u += step) {
      const f = Math.exp(u);
      let s = 0;
      for (let h = 1; h <= H && h * f < nyq; h++) s += magAt((h * f) / binHz);
      if (s > best) {
        best = s;
        bi = scores.length;
      }
      scores.push(s);
    }

    // Refine: interpolate each harmonic's actual peak (parabola on log magnitude), magnitude-weighted average.
    const f0 = Math.exp(lo + bi * step);
    let sw = 0;
    let swf = 0;
    for (let h = 1; h <= H && h * f0 < nyq; h++) {
      const x = (h * f0) / binHz;
      // Find the local maximum within ±3 bins of the expected harmonic.
      let j = Math.round(x);
      for (let q = Math.max(1, Math.round(x - 3)); q <= Math.min(bins - 2, Math.round(x + 3)); q++) {
        if (mag[q] > mag[j]) j = q;
      }
      if (j < 1 || j > bins - 2) continue;
      const a = Math.log(mag[j - 1] + 1e-12);
      const b = Math.log(mag[j] + 1e-12);
      const c = Math.log(mag[j + 1] + 1e-12);
      const den = a - 2 * b + c;
      const dj = den < 0 ? clampN((0.5 * (a - c)) / den, -0.5, 0.5) : 0;
      sw += mag[j];
      swf += mag[j] * (((j + dj) * binHz) / h);
    }
    const fr = sw > 0 ? swf / sw : f0;

    // Use the refined estimate only if it stayed inside the search range.
    ts.push(t);
    fs.push(Math.log(Math.abs(Math.log(fr / f0)) < r ? fr : f0));
    sc.push(best);

    if ((n & 63) === 63) {
      onProgress(n / total);
      await nextTick();
    }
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
    for (let j = i - 2; j <= i + 2; j++) {
      if (j >= 0 && j < fs.length && strong[j]) win.push(fs[j]);
    }
    win.sort((a, b) => a - b);
    lf[i] = win[win.length >> 1];
  }

  const idx = strong.map((s, i) => (s ? i : -1)).filter((i) => i >= 0);
  if (!idx.length) return P.map((p) => ({ ...p })); // nothing usable: keep the drawn curve

  // Fill weak frames by interpolating between strong neighbours (hold at the ends).
  const out = new Float64Array(fs.length);
  let prev = -1;
  for (const i of idx) {
    if (prev < 0) {
      for (let j = 0; j < i; j++) out[j] = lf[i];
    } else {
      for (let j = prev + 1; j < i; j++) out[j] = lf[prev] + ((lf[i] - lf[prev]) * (j - prev)) / (i - prev);
    }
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
    // Find the point between a and b farthest from the straight line a–b.
    let md = 0;
    let mi = -1;
    for (let i = a + 1; i < b; i++) {
      const y = out[a] + ((out[b] - out[a]) * (ts[i] - ts[a])) / (ts[b] - ts[a]);
      const dd = Math.abs(out[i] - y);
      if (dd > md) {
        md = dd;
        mi = i;
      }
    }
    if (md > tol) {
      keep[mi] = 1;
      stack.push([a, mi], [mi, b]);
    }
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

const DSP = {
  FFT,
  CANCELLED,
  freqAt,
  widthAt,
  hasPointWidths,
  response,
  harmonicCount,
  harmonicWidth,
  trackPitch,
  activeFilters,
  buildMask,
  processAudio,
  computeSpectrogram,
};
if (typeof module !== 'undefined') module.exports = DSP;
