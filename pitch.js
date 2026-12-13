// Pitch detection and tuning maths for a guitar tuner.
// Uses no browser APIs, so the same file runs in the page and under Node tests.
//
// Public API:
//   STRINGS                      standard tuning, low E first (deeply frozen)
//   detectPitch(samples, sampleRate, options?) -> { freq, clarity } | null
//   analyse(freq, lockedIndex?)  -> { index, cents } | null (auto mode, over a semitone off)
//   createSmoother(options?)     -> { update(cents, key, timeMs), reset(options?) }
//   createTuneConfirm(options?)  -> { update(cents, key, timeMs) -> boolean, reset(options?) }
//     (these options objects take no keys yet)
//
// Every argument is validated; an invalid value throws a TypeError or
// RangeError. An error thrown by a caller-supplied getter or Proxy trap while
// an options object is read propagates unchanged. Only null and undefined
// mean "not given".

import { IN_TUNE_CENTS } from './config.js';

const A4 = 440;
const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const STRING_MIDI = [40, 45, 50, 55, 59, 64]; // E2 A2 D3 G3 B3 E4

function midiToFreq(midi) {
  return A4 * Math.pow(2, (midi - 69) / 12);
}

export const STRINGS = Object.freeze(
  STRING_MIDI.map((midi, i) => {
    const note = NOTE_NAMES[midi % 12];
    const octave = Math.floor(midi / 12) - 1;
    return Object.freeze({
      number: 6 - i, // guitar string number: high E is 1, low E is 6
      name: note + octave,
      note,
      octave,
      midi,
      freq: midiToFreq(midi),
    });
  }),
);

// ---------------------------------------------------------------------------
// Shared validators

function describe(v) {
  if (typeof v === 'symbol') return 'a symbol';
  if (typeof v === 'bigint') return 'a bigint';
  if (typeof v === 'string') return JSON.stringify(v);
  if (Array.isArray(v)) return 'an array';
  if (v === null) return 'null';
  if (typeof v === 'object') return 'an object';
  if (typeof v === 'function') return 'a function';
  return String(v);
}

function checkNumber(name, v, min, max) {
  if (typeof v !== 'number' || Number.isNaN(v)) {
    throw new TypeError(`${name} must be a number, got ${describe(v)}`);
  }
  if (!Number.isFinite(v) || v < min || v > max) {
    throw new RangeError(`${name} must be between ${min} and ${max}, got ${describe(v)}`);
  }
  return v;
}

function checkIndex(name, v) {
  if (typeof v !== 'number' || !Number.isInteger(v)) {
    throw new TypeError(`${name} must be an integer string index, got ${describe(v)}`);
  }
  if (v < 0 || v >= STRINGS.length) {
    throw new RangeError(`${name} must be from 0 to ${STRINGS.length - 1}, got ${v}`);
  }
  return v;
}

function isPlainObject(v) {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

// Reads an options object against a spec of { key: validator }.
// null/undefined options, or a null/undefined key, mean "use the default".
function readOpts(name, options, spec) {
  const out = {};
  if (options == null) return out;
  if (!isPlainObject(options)) {
    throw new TypeError(`${name} must be a plain object, got ${describe(options)}`);
  }
  for (const key of Reflect.ownKeys(options)) {
    if (typeof key !== 'string' || !Object.hasOwn(spec, key)) {
      throw new TypeError(`${name} has unknown key ${describe(key)}`);
    }
  }
  for (const key of Object.keys(spec)) {
    const v = options[key];
    if (v != null) out[key] = spec[key](`${name}.${key}`, v);
  }
  return out;
}

function checkSamples(name, v) {
  const ok = v instanceof Float32Array || Array.isArray(v);
  if (!ok) throw new TypeError(`${name} must be a Float32Array or an array of numbers, got ${describe(v)}`);
  if (v.length > MAX_SAMPLES) {
    throw new RangeError(`${name} is too long (${v.length} > ${MAX_SAMPLES})`);
  }
  for (let i = 0; i < v.length; i++) {
    const s = v[i];
    if (typeof s !== 'number' || !Number.isFinite(s)) {
      throw new TypeError(`${name}[${i}] must be a finite number, got ${describe(s)}`);
    }
  }
  return v;
}

// ---------------------------------------------------------------------------
// Pitch detection
//
// 1. YIN (cumulative mean normalised difference, absolute threshold,
//    parabolic interpolation) on a low-passed, decimated copy finds the
//    period, which settles the octave. The low-pass keeps strong upper
//    partials from dragging the period. Its clarity (1 - the dip depth) must
//    be at least 0.7.
// 2. The frequency of each partial is measured from the spectrum of the full
//    window (FFT peak, then Goertzel polish): partials 1-6 within +-70 cents
//    of n x the YIN estimate, higher ones around the model fitted so far.
//    The YIN estimate itself is never reported: with no partial found, the
//    result is null.
// 3. Real strings are slightly inharmonic: partial n sits at
//    n * f0 * sqrt(1 + B n^2). A weighted least-squares fit of f0 and B to the
//    measured partials gives the frequency of partial 1, the fundamental,
//    even when the fundamental itself is weak.

const MAX_SAMPLES = 65536;
const MIN_SAMPLE_RATE = 8000;
const MAX_SAMPLE_RATE = 384000;
const FREQ_LIMIT_LOW = 20;
const FREQ_LIMIT_HIGH = 2000; // at most MIN_SAMPLE_RATE / 4, so YIN's shortest lag is >= 4 samples
const DEFAULT_MIN_FREQ = 60;
const DEFAULT_MAX_FREQ = 400;

const RMS_GATE = 0.003; // below this the input counts as silence
const YIN_RATE_PER_MAX_FREQ = 16; // YIN runs at about 16 x maxFreq (or the input rate if lower)
const YIN_THRESHOLD = 0.15; // first dip below this is taken as the period
const MAX_APERIODICITY = 0.3; // a best dip above this (clarity below 0.7) counts as unpitched
const FALLBACK_SLACK = 0.1; // with no dip below threshold, take the first dip this close to the best

const MAX_PARTIALS = 12;
const MAX_PARTIAL_HZ = 2500;
const LOW_PARTIALS = 6; // partials searched around n x the YIN estimate ...
const FIRST_SEARCH_CENTS = 70; // ... within this window
const NEXT_SEARCH_CENTS = 35; // higher partials: window around the fitted prediction
const ANCHOR_POWER = 0.05; // only partials within 13 dB of the strongest steer that prediction
const MIN_PARTIAL_POWER = 1e-3; // partials 30 dB below the strongest are ignored
const SUBHARMONIC_SHARE = 0.15; // see fitFundamental
// Two strings sounding together (B3 still ringing when E4 is plucked) have a
// common subharmonic (82.4 Hz there) whose partials 3 and 4 are the two real
// notes: YIN locks onto that period. See fitFundamental and detectPitch.
const WEAK_PARTIAL = 0.02; // a partial more than 17 dB below the strongest counts as missing
const ABSENT_PARTIAL = 0.01; // partials 5 and 7: more than 20 dB below counts as absent
const STRAY_FROM = 1.25; // a stray peak is looked for from 1.25x the estimate ...
const STRAY_TO = 6.5; // ... to 6.5x (inharmonicity moves partials little there),
const STRAY_OFF = 0.25; // at least this far (in harmonics) from every harmonic,
const STRAY_POWER = 0.05; // and within 13 dB of the strongest partial
const RETRY_ABOVE = 1.25; // a retry only looks for periods this much shorter
const MAX_RETRIES = 2;
const RETRY_MAX_APERIODICITY = 0.6; // the other note keeps the louder one's dip shallow
const RETRY_SLACK = 0.02; // on a retry, the deepest dip (the louder note) wins
const CHECK_FIRST_POWER = 0.1; // a partial 1 within 10 dB of the strongest ...
const CHECK_FIRST_CENTS = 25; // ... must be within this of the fitted partial 1,
const CHECK_FIRST_BINS = 0.1; // or within this fraction of a bin (short windows)
const LOOK_HIGHER = Symbol('look higher');
const B_MIN = -1e-4;
const B_MAX = 2e-3;

const DETECT_OPTS = {
  minFreq: (n, v) => checkNumber(n, v, FREQ_LIMIT_LOW, FREQ_LIMIT_HIGH),
  maxFreq: (n, v) => checkNumber(n, v, FREQ_LIMIT_LOW, FREQ_LIMIT_HIGH),
};

export function detectPitch(samples, sampleRate, options) {
  checkSamples('samples', samples);
  checkNumber('sampleRate', sampleRate, MIN_SAMPLE_RATE, MAX_SAMPLE_RATE);
  const opts = readOpts('options', options, DETECT_OPTS);
  const minFreq = opts.minFreq ?? DEFAULT_MIN_FREQ;
  const maxFreq = opts.maxFreq ?? DEFAULT_MAX_FREQ;
  if (!(minFreq < maxFreq)) {
    throw new RangeError(`options.minFreq (${minFreq}) must be below options.maxFreq (${maxFreq})`);
  }
  const needed = 2 * (Math.ceil(sampleRate / minFreq) + 2);
  if (samples.length < needed) {
    throw new RangeError(
      `samples must hold at least ${needed} values for minFreq ${minFreq} Hz at ${sampleRate} Hz, got ${samples.length}`,
    );
  }

  const W = samples.length;
  const x = new Float64Array(W);
  let mean = 0;
  for (let i = 0; i < W; i++) mean += samples[i];
  mean /= W;
  let energy = 0;
  for (let i = 0; i < W; i++) {
    x[i] = samples[i] - mean;
    energy += x[i] * x[i];
  }
  if (Math.sqrt(energy / W) < RMS_GATE) return null;

  const D = Math.max(1, Math.floor(sampleRate / (YIN_RATE_PER_MAX_FREQ * maxFreq)));
  const z = D === 1 ? x : lowPassDecimate(x, D);
  const spectrum = makeSpectrum(x, sampleRate);
  // When the period YIN finds is a common period of two strings (see
  // fitFundamental), look again for a shorter period only. A retry takes the
  // deepest dip, as the louder note's period is the most periodic one left.
  let lowest = minFreq;
  for (let retry = 0; retry <= MAX_RETRIES; retry++) {
    const coarse =
      retry === 0
        ? yin(z, sampleRate / D, lowest, maxFreq, MAX_APERIODICITY, FALLBACK_SLACK, true)
        : yin(z, sampleRate / D, lowest, maxFreq, RETRY_MAX_APERIODICITY, RETRY_SLACK, false);
    if (coarse === null) return null;
    const freq = fitFundamental(spectrum, coarse.freq);
    if (freq === null) return null;
    if (freq === LOOK_HIGHER) {
      lowest = coarse.freq * RETRY_ABOVE;
      if (!(lowest < maxFreq)) return null;
      continue;
    }
    if (freq < minFreq || freq > maxFreq) return null;
    return { freq, clarity: coarse.clarity };
  }
  return null;
}

// Moving average of length 2D applied twice (zeros at multiples of
// rate / 2D, so little aliasing), keeping every D-th sample.
function lowPassDecimate(x, D) {
  const L = 2 * D;
  const smooth = (src) => {
    const out = new Float64Array(src.length);
    let acc = 0;
    for (let i = 0; i < src.length; i++) {
      acc += src[i];
      if (i >= L) acc -= src[i - L];
      out[i] = acc / Math.min(i + 1, L);
    }
    return out;
  };
  const y = smooth(smooth(x));
  const z = new Float64Array(Math.floor(x.length / D));
  for (let i = 0; i < z.length; i++) z[i] = y[i * D];
  return z;
}

// YIN. With firstBelow, the first dip under YIN_THRESHOLD is the period;
// otherwise (and when there is none) the first dip within `slack` of the
// deepest. A best dip above maxAperiodicity counts as unpitched.
function yin(z, rate, minFreq, maxFreq, maxAperiodicity, slack, firstBelow) {
  const Z = z.length;
  const tauMin = Math.max(2, Math.floor(rate / maxFreq));
  const tauMax = Math.ceil(rate / minFreq) + 1;
  const N = Z - tauMax;
  if (N < 1) return null; // cannot happen with a validated window length

  // Difference function d(tau) = sum_{t<N} (z[t] - z[t+tau])^2 for tau = 0..tauMax.
  const sq = new Float64Array(Z + 1); // prefix sums of z^2
  for (let i = 0; i < Z; i++) sq[i + 1] = sq[i] + z[i] * z[i];
  const e0 = sq[N];
  const d = new Float64Array(tauMax + 1);
  for (let tau = 1; tau <= tauMax; tau++) {
    let r = 0;
    for (let t = 0; t < N; t++) r += z[t] * z[t + tau];
    d[tau] = Math.max(0, e0 + (sq[tau + N] - sq[tau]) - 2 * r);
  }

  // Cumulative mean normalised difference.
  const cmnd = new Float64Array(tauMax + 1);
  cmnd[0] = 1;
  let running = 0;
  for (let tau = 1; tau <= tauMax; tau++) {
    running += d[tau];
    cmnd[tau] = running > 0 ? (d[tau] * tau) / running : 1;
  }

  const isDip = (tau) => cmnd[tau] <= cmnd[tau - 1] && cmnd[tau] <= cmnd[tau + 1];

  // Absolute threshold: the first dip below it is the period. Taking the
  // first one (shortest lag) avoids picking a multiple of the period.
  let best = -1;
  for (let tau = tauMin; firstBelow && tau < tauMax; tau++) {
    if (cmnd[tau] < YIN_THRESHOLD) {
      while (tau + 1 < tauMax && cmnd[tau + 1] < cmnd[tau]) tau++;
      if (isDip(tau)) best = tau;
      break;
    }
  }
  if (best < 0) {
    // No dip below threshold: find the deepest dip, then take the first dip
    // nearly as deep, so a slightly deeper dip at 2x or 3x the period loses.
    let deepest = -1;
    for (let tau = tauMin; tau < tauMax; tau++) {
      if (isDip(tau) && (deepest < 0 || cmnd[tau] < cmnd[deepest])) deepest = tau;
    }
    if (deepest < 0) return null;
    for (let tau = tauMin; tau <= deepest; tau++) {
      if (isDip(tau) && cmnd[tau] <= cmnd[deepest] + slack) {
        best = tau;
        break;
      }
    }
  }
  if (cmnd[best] > maxAperiodicity) return null;

  // Parabolic interpolation on the raw difference function, which has no
  // normalisation slope.
  let m = best;
  while (m - 1 >= 1 && d[m - 1] < d[m]) m--;
  while (m + 1 < tauMax && d[m + 1] < d[m]) m++;
  if (m <= 1 || m >= tauMax) return null;
  const a = d[m - 1];
  const b = d[m];
  const c = d[m + 1];
  const denom = a - 2 * b + c;
  const shift = denom > 0 ? (0.5 * (a - c)) / denom : 0;
  const period = m + Math.max(-0.5, Math.min(0.5, shift));
  return { freq: rate / period, clarity: Math.max(0, Math.min(1, 1 - cmnd[best])) };
}

// In-place iterative radix-2 FFT of (re, im); length a power of two.
function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      let t = re[i];
      re[i] = re[j];
      re[j] = t;
      t = im[i];
      im[i] = im[j];
      im[j] = t;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wr = Math.cos(ang);
    const wi = Math.sin(ang);
    const half = len >> 1;
    for (let i = 0; i < n; i += len) {
      let cr = 1;
      let ci = 0;
      for (let k = 0; k < half; k++) {
        const a = i + k;
        const b = a + half;
        const tr = re[b] * cr - im[b] * ci;
        const ti = re[b] * ci + im[b] * cr;
        re[b] = re[a] - tr;
        im[b] = im[a] - ti;
        re[a] += tr;
        im[a] += ti;
        const nr = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = nr;
      }
    }
  }
}

// Power of the windowed signal y at f - step, f and f + step (Goertzel; the
// three run in one pass over y, which is faster than three passes).
function powerAt3(y, sampleRate, f, step) {
  const ca = 2 * Math.cos((2 * Math.PI * (f - step)) / sampleRate);
  const cb = 2 * Math.cos((2 * Math.PI * f) / sampleRate);
  const cc = 2 * Math.cos((2 * Math.PI * (f + step)) / sampleRate);
  let a1 = 0;
  let a2 = 0;
  let b1 = 0;
  let b2 = 0;
  let c1 = 0;
  let c2 = 0;
  for (let t = 0; t < y.length; t++) {
    const v = y[t];
    const a0 = v + ca * a1 - a2;
    a2 = a1;
    a1 = a0;
    const b0 = v + cb * b1 - b2;
    b2 = b1;
    b1 = b0;
    const c0 = v + cc * c1 - c2;
    c2 = c1;
    c1 = c0;
  }
  return [a1 * a1 + a2 * a2 - ca * a1 * a2, b1 * b1 + b2 * b2 - cb * b1 * b2, c1 * c1 + c2 * c2 - cc * c1 * c2];
}

// Weighted least squares of f_n^2 = p n^2 + q n^4 (that is, p = f0^2 and
// q = f0^2 B); weights are partial power / f_n^2. B is kept in [B_MIN, B_MAX].
// Returns partial 1's frequency, f0 * sqrt(1 + B).
function solveModel(parts) {
  if (parts.length === 1) return { f1: parts[0].f / parts[0].n, B: 0 };
  let saa = 0;
  let sab = 0;
  let sbb = 0;
  let say = 0;
  let sby = 0;
  for (const { n, f, w } of parts) {
    const a = n * n;
    const b = a * a;
    const y = f * f;
    saa += w * a * a;
    sab += w * a * b;
    sbb += w * b * b;
    say += w * a * y;
    sby += w * b * y;
  }
  const det = saa * sbb - sab * sab;
  let p = (say * sbb - sby * sab) / det;
  let B = (saa * sby - sab * say) / det / p;
  if (!(Number.isFinite(B) && B >= B_MIN && B <= B_MAX)) {
    B = Number.isFinite(B) ? Math.max(B_MIN, Math.min(B_MAX, B)) : 0;
    let num = 0;
    let den = 0;
    for (const { n, f, w } of parts) {
      const m = n * n * (1 + B * n * n);
      num += w * f * f * m;
      den += w * m * m;
    }
    p = num / den;
  }
  return { f1: Math.sqrt(p * (1 + B)), B };
}

// Hann-windowed copy and its zero-padded power spectrum, shared by every fit
// of one frame.
function makeSpectrum(x, sampleRate) {
  const W = x.length;
  const y = new Float64Array(W); // Hann-windowed signal
  for (let t = 0; t < W; t++) y[t] = x[t] * (0.5 - 0.5 * Math.cos((2 * Math.PI * t) / (W - 1)));

  let size = 1;
  while (size < 2 * W) size <<= 1; // zero-pad to at least 2x for finer bins
  const re = new Float64Array(size);
  const im = new Float64Array(size);
  re.set(y);
  fft(re, im);
  const half = size >> 1;
  const mag = new Float64Array(half + 1);
  for (let k = 0; k <= half; k++) mag[k] = re[k] * re[k] + im[k] * im[k] + 1e-300;
  const binHz = sampleRate / size;
  const polishStep = (0.1 * sampleRate) / W;
  const topHz = Math.min(MAX_PARTIAL_HZ, 0.45 * sampleRate);
  return { y, mag, half, binHz, polishStep, topHz, sampleRate };
}

// Fits partial 1 around YIN's estimate. Returns its frequency; null when the
// estimate is a sub-octave of a single note or (with another note present)
// the fit disagrees with a strong partial 1; LOOK_HIGHER when the estimate
// has no partial 1 of its own and either the pattern of two higher notes
// (no partial 2, 5 or 7) or a stray peak.
function fitFundamental(spectrum, coarse) {
  const { y, mag, half, binHz, polishStep, topHz, sampleRate } = spectrum;

  // Finds the strongest spectral peak within +-cents of `predicted`, refined
  // to a fraction of a bin; null if there is none inside the window.
  const findPeak = (predicted, cents) => {
    const lo = predicted * Math.pow(2, -cents / 1200);
    const hi = predicted * Math.pow(2, cents / 1200);
    // Strongest local maximum of the spectrum in the window (+-1 bin).
    const kLo = Math.max(1, Math.floor(lo / binHz) - 1);
    const kHi = Math.min(half - 1, Math.ceil(hi / binHz) + 1);
    let k = -1;
    for (let j = kLo; j <= kHi; j++) {
      if (mag[j] >= mag[j - 1] && mag[j] >= mag[j + 1] && (k < 0 || mag[j] > mag[k])) k = j;
    }
    if (k < 0) return null;
    // Interpolate on log magnitude, then polish on the exact spectrum.
    const la = Math.log(mag[k - 1]);
    const lb = Math.log(mag[k]);
    const lc = Math.log(mag[k + 1]);
    const den = la - 2 * lb + lc;
    let f = (k + (den < 0 ? (0.5 * (la - lc)) / den : 0)) * binHz;
    let power = 0;
    for (let pass = 0; pass < 2; pass++) {
      const [pa, pb, pc] = powerAt3(y, sampleRate, f, polishStep);
      const d2 = pa - 2 * pb + pc;
      power = pb;
      if (!(d2 < 0)) break;
      f += Math.max(-polishStep, Math.min(polishStep, (0.5 * polishStep * (pa - pc)) / d2));
    }
    return f >= lo && f <= hi ? { f, power } : null;
  };

  // Low partials: each searched on its own around n x the YIN estimate, so a
  // noise peak standing in for a weak partial cannot steer the others.
  const parts = [];
  for (let n = 1; n <= LOW_PARTIALS; n++) {
    if (n * coarse * Math.pow(2, FIRST_SEARCH_CENTS / 1200) > topHz) break;
    const peak = findPeak(n * coarse, FIRST_SEARCH_CENTS);
    if (peak) parts.push({ n, f: peak.f, power: peak.power, w: peak.power / (peak.f * peak.f) });
  }
  // Upper partials: searched around the model fitted to the strong partials
  // found so far, as inharmonicity moves them further from n x f.
  const strong = () => {
    const top = Math.max(...parts.map((p) => p.power));
    return parts.filter((p) => p.power >= ANCHOR_POWER * top);
  };
  for (let n = LOW_PARTIALS + 1; n <= MAX_PARTIALS && parts.length > 0; n++) {
    const { f1, B } = solveModel(strong());
    const predicted = (n * f1 * Math.sqrt(1 + B * n * n)) / Math.sqrt(1 + B);
    if (predicted * Math.pow(2, NEXT_SEARCH_CENTS / 1200) > topHz) break;
    const peak = findPeak(predicted, NEXT_SEARCH_CENTS);
    if (peak) parts.push({ n, f: peak.f, power: peak.power, w: peak.power / (peak.f * peak.f) });
  }
  if (parts.length === 0) return null;
  const total = parts.reduce((sum, p) => sum + p.power, 0);
  const strongest = Math.max(...parts.map((p) => p.power));
  const missing = (n) => !parts.some((p) => p.n === n && p.power >= WEAK_PARTIAL * strongest);
  // A spectral peak within 13 dB of the strongest partial that sits between
  // two harmonics of the estimate: a note whose period is not a multiple of
  // the estimate's.
  const strayPeak = () => {
    const kLo = Math.ceil((STRAY_FROM * coarse) / binHz);
    const kHi = Math.min(half - 1, Math.floor((STRAY_TO * coarse) / binHz));
    for (let k = kLo; k <= kHi; k++) {
      if (!(mag[k] >= mag[k - 1] && mag[k] > mag[k + 1] && mag[k] >= STRAY_POWER * strongest)) continue;
      const h = (k * binHz) / coarse;
      if (Math.abs(h - Math.round(h)) > STRAY_OFF) return true;
    }
    return false;
  };
  // No partial 1 (or 2) is normal for one string: a phone mic loses low E's
  // lowest partials. The estimate is two strings' common period only when
  // partial 1 is missing and either partials 2, 5 and 7 are all missing (E4
  // + B3 share 82.4 Hz, with partials 3, 4, 6, 8 and 9; one string keeps at
  // least one of 5 and 7, as a pluck can silence only one of them), or
  // there is a stray peak (D3 + E4 share 73.4 Hz: partial 4.5 is A4).
  const absent = (n) => !parts.some((p) => p.n === n && p.power >= ABSENT_PARTIAL * strongest);
  if (missing(1) && ((missing(2) && absent(5) && absent(7)) || strayPeak())) return LOOK_HIGHER;
  // If nearly all the power sits on every k-th partial, the true pitch is
  // k times higher and YIN picked a sub-octave: report nothing.
  for (let k = 2; k <= 4; k++) {
    const off = parts.reduce((sum, p) => sum + (p.n % k === 0 ? 0 : p.power), 0);
    if (off < SUBHARMONIC_SHARE * total) return null;
  }
  const f1 = solveModel(parts.filter((p) => p.power >= MIN_PARTIAL_POWER * strongest)).f1;
  // A strong partial 1 that the fit lands far from, with a stray peak, means
  // another note's partials were caught in the search windows: report nothing.
  const own = parts.find((p) => p.n === 1);
  const tolerance = Math.max(
    f1 * (Math.pow(2, CHECK_FIRST_CENTS / 1200) - 1),
    (CHECK_FIRST_BINS * sampleRate) / y.length,
  );
  if (own && own.power >= CHECK_FIRST_POWER * strongest && Math.abs(f1 - own.f) > tolerance && strayPeak()) return null;
  return f1;
}

// ---------------------------------------------------------------------------
// Tuning analysis

function centsBetween(freq, ref) {
  return 1200 * Math.log2(freq / ref);
}

// Returns the target string index and the cents offset of freq from it.
// With lockedIndex the target is that string, however far off freq is;
// otherwise it is the string nearest to freq in cents, and if that is more
// than AUTO_MAX_CENTS (a semitone) away the result is null: in auto mode a
// pitch between strings, such as 50/60 Hz mains hum or its harmonics, is not
// a string being tuned.
const AUTO_MAX_CENTS = 100;

export function analyse(freq, lockedIndex) {
  checkNumber('freq', freq, Number.MIN_VALUE, Number.MAX_VALUE);
  if (lockedIndex != null) {
    checkIndex('lockedIndex', lockedIndex);
    return { index: lockedIndex, cents: centsBetween(freq, STRINGS[lockedIndex].freq) };
  }
  let index = 0;
  let cents = centsBetween(freq, STRINGS[0].freq);
  for (let i = 1; i < STRINGS.length; i++) {
    const c = centsBetween(freq, STRINGS[i].freq);
    if (Math.abs(c) < Math.abs(cents)) {
      index = i;
      cents = c;
    }
  }
  return Math.abs(cents) <= AUTO_MAX_CENTS ? { index, cents } : null;
}

// ---------------------------------------------------------------------------
// Needle smoothing: median of the last few readings, then an exponential
// smoother in cents whose time constant is in milliseconds, so it behaves the
// same at 60 or 120 frames per second. It restarts when the target string
// (key) changes or after a gap of more than GAP_RESET_MS between updates.
// It jumps straight to a new level (a new note, e.g. a pluck after hum or a
// re-pluck after a peg turn) when either
//   - the readings of the last STABLE_MS or more all lie within STABLE_SPREAD
//     cents of each other and their mean is more than STABLE_FAR cents from
//     the smoothed value (it jumps to that mean), or
//   - the MEDIAN is more than JUMP_RESET_CENTS from the smoothed value for
//     JUMP_FRAMES updates in a row (the value is held while this is pending).
// A burst of 2 stray readings is neither stable for STABLE_MS nor enough to
// move the median of 5, so it does not move the needle; 5 Hz vibrato of up
// to +-45 cents is never flat for STABLE_MS, so it never triggers a jump.

const MEDIAN_SIZE = 5;
const TIME_CONSTANT_MS = 70;
const JUMP_RESET_CENTS = 50;
const JUMP_FRAMES = 2;
const STABLE_MS = 48; // about 50 ms: 3 frame intervals at 60 Hz, 6 at 120 Hz
const STABLE_SPREAD = 6;
const STABLE_FAR = 15;
const HISTORY = 32; // readings kept for the stability check
const GAP_RESET_MS = 250;

export function createSmoother(options) {
  readOpts('options', options, {});
  let key = -1;
  let lastTime = -1;
  let value = 0;
  let recent = [];
  let far = 0; // updates in a row with the median more than JUMP_RESET_CENTS from value
  let history = []; // recent [cents, timeMs] readings, oldest first

  function reset(options) {
    readOpts('options', options, {});
    key = -1;
    lastTime = -1;
    value = 0;
    recent = [];
    far = 0;
    history = [];
  }

  function update(cents, stringIndex, timeMs) {
    checkNumber('cents', cents, -1e6, 1e6);
    checkIndex('key', stringIndex);
    checkNumber('timeMs', timeMs, 0, Number.MAX_SAFE_INTEGER);
    if (lastTime >= 0 && timeMs < lastTime) {
      throw new RangeError(`timeMs went backwards (${timeMs} < ${lastTime})`);
    }
    if (stringIndex !== key || lastTime < 0 || timeMs - lastTime > GAP_RESET_MS) {
      far = 0;
      key = stringIndex;
      recent = [cents];
      history = [[cents, timeMs]];
      value = cents;
      lastTime = timeMs;
      return value;
    }
    recent.push(cents);
    if (recent.length > MEDIAN_SIZE) recent.shift();
    history.push([cents, timeMs]);
    if (history.length > HISTORY) history.shift();

    // The newest run of readings that agree within STABLE_SPREAD cents.
    let lo = cents;
    let hi = cents;
    let sum = 0;
    let count = 0;
    let since = timeMs;
    for (let i = history.length - 1; i >= 0; i--) {
      const [c, t] = history[i];
      if (Math.max(hi, c) - Math.min(lo, c) > STABLE_SPREAD) break;
      lo = Math.min(lo, c);
      hi = Math.max(hi, c);
      sum += c;
      count++;
      since = t;
    }
    if (timeMs - since >= STABLE_MS && Math.abs(sum / count - value) > STABLE_FAR) {
      value = sum / count;
      recent = history.slice(-Math.min(MEDIAN_SIZE, count)).map(([c]) => c);
      far = 0;
      lastTime = timeMs;
      return value;
    }

    const sorted = recent.slice().sort((p, q) => p - q);
    const mid = sorted.length >> 1;
    const median = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
    far = Math.abs(median - value) > JUMP_RESET_CENTS ? far + 1 : 0;
    if (far >= JUMP_FRAMES) {
      far = 0;
      value = median;
    } else if (far === 0) {
      value += (1 - Math.exp(-(timeMs - lastTime) / TIME_CONSTANT_MS)) * (median - value);
    } // else: a jump may be starting; hold the value until it is confirmed
    lastTime = timeMs;
    return value;
  }

  return { update, reset };
}

// ---------------------------------------------------------------------------
// In-tune confirmation: update() returns true exactly once per "in-tune
// episode", when the reading has stayed within IN_TUNE_CENTS (unrounded) for
// CONFIRM_HOLD_MS. In tune means continuously: a reading outside the band, or
// a gap of more than GAP_RESET_MS between updates, restarts the wait. After
// firing it re-arms only when the reading goes beyond REARM_CENTS (so jitter
// just outside the band does not fire it twice), when the string (key)
// changes, or on reset() (the app calls it when the note goes idle).

const CONFIRM_HOLD_MS = 500;
const REARM_CENTS = 5;

export function createTuneConfirm(options) {
  readOpts('options', options, {});
  let key = -1;
  let armed = true;
  let inSince = -1; // time the current in-tune run started, or -1
  let lastTime = -1;

  function reset(options) {
    readOpts('options', options, {});
    key = -1;
    armed = true;
    inSince = -1;
    lastTime = -1;
  }

  function update(cents, stringIndex, timeMs) {
    checkNumber('cents', cents, -1e6, 1e6);
    checkIndex('key', stringIndex);
    checkNumber('timeMs', timeMs, 0, Number.MAX_SAFE_INTEGER);
    if (lastTime >= 0 && timeMs < lastTime) {
      throw new RangeError(`timeMs went backwards (${timeMs} < ${lastTime})`);
    }
    if (stringIndex !== key) {
      key = stringIndex;
      armed = true;
      inSince = -1;
    } else if (lastTime >= 0 && timeMs - lastTime > GAP_RESET_MS) {
      inSince = -1;
    }
    lastTime = timeMs;
    const size = Math.abs(cents);
    if (!armed) {
      if (size > REARM_CENTS) armed = true;
      return false;
    }
    if (size > IN_TUNE_CENTS) {
      inSince = -1;
      return false;
    }
    if (inSince < 0) inSince = timeMs;
    if (timeMs - inSince >= CONFIRM_HOLD_MS) {
      armed = false;
      inSince = -1;
      return true;
    }
    return false;
  }

  return { update, reset };
}
