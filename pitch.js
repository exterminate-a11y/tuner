// Pitch detection and tuning maths for a guitar tuner.
// Uses no browser APIs, so the same file runs in the page and under Node tests.
//
// Public API:
//   STRINGS                      standard tuning, low E first (deeply frozen)
//   detectPitch(samples, sampleRate, options?) -> { freq, clarity } | null
//   analyse(freq, lockedIndex?)  -> { index, cents }
//   createSmoother(options?)     -> { update(cents, key, timeMs), reset(options?) }
//     (the options objects of createSmoother and reset take no keys yet)
//
// Every argument is validated; an invalid value throws a TypeError or
// RangeError. Only null and undefined mean "not given".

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
// Pitch detection (YIN with a parabolic-interpolated difference function)

const MAX_SAMPLES = 65536;
const MIN_SAMPLE_RATE = 8000;
const MAX_SAMPLE_RATE = 384000;
const FREQ_LIMIT_LOW = 20;
const FREQ_LIMIT_HIGH = 2000; // at most MIN_SAMPLE_RATE / 4, so the half-rate YIN lag stays >= 2
const DEFAULT_MIN_FREQ = 60;
const DEFAULT_MAX_FREQ = 400;

const HALF_RATE_FROM = 32000; // sample rates from here run YIN at half rate
const RMS_GATE = 0.003; // below this the input counts as silence
const YIN_THRESHOLD = 0.15; // first dip below this is taken as the period
const MAX_APERIODICITY = 0.35; // a best dip above this counts as unpitched
const FALLBACK_SLACK = 0.1; // with no dip below threshold, take the first dip this close to the best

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

  // The YIN stage only has to find the period to within a few cents (the
  // refinement below does the rest), so at high sample rates it runs on a
  // low-passed, half-rate copy, which is much cheaper.
  const D = sampleRate >= HALF_RATE_FROM ? 2 : 1;
  const yinRate = sampleRate / D;
  const z = D === 1 ? x : new Float64Array(Math.floor(W / 2));
  if (D === 2) {
    for (let i = 0; i < z.length; i++) {
      const prev = i > 0 ? x[2 * i - 1] : x[0];
      z[i] = 0.25 * prev + 0.5 * x[2 * i] + 0.25 * x[2 * i + 1];
    }
  }
  const Z = z.length;
  const tauMin = Math.max(2, Math.floor(yinRate / maxFreq));
  const tauMax = Math.ceil(yinRate / minFreq) + 1;

  // Difference function d(tau) = sum_{t<N} (z[t] - z[t+tau])^2 for tau = 0..tauMax.
  const N = Z - tauMax;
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
  for (let tau = tauMin; tau < tauMax; tau++) {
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
      if (isDip(tau) && cmnd[tau] <= cmnd[deepest] + FALLBACK_SLACK) {
        best = tau;
        break;
      }
    }
  }
  if (cmnd[best] > MAX_APERIODICITY) return null;

  // Refine on the raw difference function, which has no normalisation slope:
  // move to its local minimum, then fit a parabola through three points.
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
  const freq = refineFreq(x, sampleRate, yinRate / period);
  if (freq < minFreq || freq > maxFreq) return null;
  return { freq, clarity: Math.max(0, Math.min(1, 1 - cmnd[best])) };
}

// YIN settles which octave the note is in, but a one-period lag is noisy on a
// low, nearly pure tone. Refine by maximising the summed power of the first
// few harmonics (Hann window, Goertzel) within a few cents of the YIN
// estimate: the least-squares harmonic fit, which uses the whole window.
const REFINE_HARMONICS = 5;
const REFINE_SPAN_CENTS = 24;
const REFINE_STEP_CENTS = 2;

function harmonicPower(y, sampleRate, freq) {
  const nyquist = sampleRate / 2;
  let total = 0;
  for (let h = 1; h <= REFINE_HARMONICS && h * freq < nyquist * 0.9; h++) {
    const coeff = 2 * Math.cos((2 * Math.PI * h * freq) / sampleRate);
    let s1 = 0;
    let s2 = 0;
    for (let t = 0; t < y.length; t++) {
      const s0 = y[t] + coeff * s1 - s2;
      s2 = s1;
      s1 = s0;
    }
    total += s1 * s1 + s2 * s2 - coeff * s1 * s2;
  }
  return total;
}

// Peak of a parabola through (-step, a), (0, b), (step, c), as an offset.
function parabolaPeak(a, b, c, step) {
  const denom = a - 2 * b + c;
  if (!(denom < 0)) return 0;
  return Math.max(-step, Math.min(step, (0.5 * step * (a - c)) / denom));
}

function refineFreq(x, sampleRate, coarse) {
  const n = x.length;
  const y = new Float64Array(n);
  for (let t = 0; t < n; t++) y[t] = x[t] * (0.5 - 0.5 * Math.cos((2 * Math.PI * t) / (n - 1)));
  const at = (cents) => harmonicPower(y, sampleRate, coarse * Math.pow(2, cents / 1200));

  const steps = REFINE_SPAN_CENTS / REFINE_STEP_CENTS;
  const grid = [];
  let bestI = 0;
  for (let i = -steps; i <= steps; i++) {
    const p = at(i * REFINE_STEP_CENTS);
    grid.push(p);
    if (p > grid[bestI]) bestI = grid.length - 1;
  }
  if (bestI === 0 || bestI === grid.length - 1) return coarse; // no peak inside the span
  let cents = (bestI - steps) * REFINE_STEP_CENTS;
  cents += parabolaPeak(grid[bestI - 1], grid[bestI], grid[bestI + 1], REFINE_STEP_CENTS);
  // Second, finer pass around the first estimate.
  const fine = REFINE_STEP_CENTS / 4;
  cents += parabolaPeak(at(cents - fine), at(cents), at(cents + fine), fine);
  return coarse * Math.pow(2, cents / 1200);
}

// ---------------------------------------------------------------------------
// Tuning analysis

function centsBetween(freq, ref) {
  return 1200 * Math.log2(freq / ref);
}

// Returns the target string index and the cents offset of freq from it.
// With lockedIndex the target is that string, however far off freq is;
// otherwise it is the string nearest to freq in cents.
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
  return { index, cents };
}

// ---------------------------------------------------------------------------
// Needle smoothing: median of the last few readings, then an exponential
// smoother in cents whose time constant is in milliseconds, so it behaves the
// same at 60 or 120 frames per second. It restarts when the target string
// (key) changes or after a gap of more than GAP_RESET_MS between updates.

const MEDIAN_SIZE = 5;
const TIME_CONSTANT_MS = 70;
const GAP_RESET_MS = 250;

export function createSmoother(options) {
  readOpts('options', options, {});
  let key = -1;
  let lastTime = -1;
  let value = 0;
  let recent = [];

  function reset(options) {
    readOpts('options', options, {});
    key = -1;
    lastTime = -1;
    value = 0;
    recent = [];
  }

  function update(cents, stringIndex, timeMs) {
    checkNumber('cents', cents, -1e6, 1e6);
    checkIndex('key', stringIndex);
    checkNumber('timeMs', timeMs, 0, Number.MAX_SAFE_INTEGER);
    if (lastTime >= 0 && timeMs < lastTime) {
      throw new RangeError(`timeMs went backwards (${timeMs} < ${lastTime})`);
    }
    if (stringIndex !== key || lastTime < 0 || timeMs - lastTime > GAP_RESET_MS) {
      key = stringIndex;
      recent = [cents];
      value = cents;
      lastTime = timeMs;
      return value;
    }
    recent.push(cents);
    if (recent.length > MEDIAN_SIZE) recent.shift();
    const sorted = recent.slice().sort((p, q) => p - q);
    const mid = sorted.length >> 1;
    const median = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
    const alpha = 1 - Math.exp(-(timeMs - lastTime) / TIME_CONSTANT_MS);
    value += alpha * (median - value);
    lastTime = timeMs;
    return value;
  }

  return { update, reset };
}
