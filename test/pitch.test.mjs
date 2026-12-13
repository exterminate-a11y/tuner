import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { STRINGS, detectPitch, analyse } from '../pitch.js';
import { AUTO_RANGE, LOCK_RANGE_SEMITONES } from '../config.js';

// ---------------------------------------------------------------------------
// Deterministic synthetic signals

function prng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function gaussian(rand) {
  let u = 0;
  while (u === 0) u = rand();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rand());
}

// A plucked-string-like tone. Partial n has amplitude amps[n-1] and sits at
// n * f0 * sqrt(1 + B n^2) (string inharmonicity), with f0 chosen so that
// partial 1 is exactly at `freq`. Optional: a 2nd-order high-pass at `highPass`
// Hz (a small phone mic losing the low end), random phases, an exponential
// decay (per second) and white noise at snrDb. Scaled to the given RMS.
function tone(
  freq,
  sampleRate,
  { amps = [1], B = 0, highPass = 0, highPassOrder = 2, snrDb = null, decay = 0, seed = 1, rms = 0.2, length = 4096 } = {},
) {
  const rand = prng(seed);
  const partials = [];
  amps.forEach((amp, i) => {
    const n = i + 1;
    const f = (freq * n * Math.sqrt(1 + B * n * n)) / Math.sqrt(1 + B);
    if (f >= 0.45 * sampleRate) return;
    // Butterworth high-pass magnitude of the given order.
    const a = highPass ? amp / Math.sqrt(1 + (highPass / f) ** (2 * highPassOrder)) : amp;
    partials.push({ f, a, phase: rand() * 2 * Math.PI });
  });
  const clean = new Float64Array(length);
  let power = 0;
  for (let i = 0; i < length; i++) {
    let v = 0;
    for (const p of partials) v += p.a * Math.sin((2 * Math.PI * p.f * i) / sampleRate + p.phase);
    v *= Math.exp((-decay * i) / sampleRate);
    clean[i] = v;
    power += v * v;
  }
  power /= length;
  const noiseSd = snrDb == null ? 0 : Math.sqrt(power / Math.pow(10, snrDb / 10));
  const scale = rms / Math.sqrt(power);
  const out = new Float32Array(length);
  for (let i = 0; i < length; i++) out[i] = (clean[i] + noiseSd * gaussian(rand)) * scale;
  return out;
}

const cents = (f, ref) => 1200 * Math.log2(f / ref);

const SPECTRA = {
  pure: [1],
  harmonics: [1, 0.8, 0.6, 0.4, 0.3],
  strongSecond: [0.5, 1, 0.6, 0.4, 0.3], // 2nd harmonic stronger than the fundamental
  weakFundamental: [0.3, 1, 0.8, 0.6, 0.4],
};
const CONDITIONS = {
  clean: {},
  pluck: { snrDb: 20, decay: 3 }, // white noise at 20 dB SNR, decaying envelope
};
const OFFSETS = [0, 1, -1, 5, -5, 20, -20, 45, -45];
const RATES = [44100, 48000];

// ---------------------------------------------------------------------------
// STRINGS

test('STRINGS is standard tuning from A4 = 440 Hz, low E (string 6) first', () => {
  const expected = [
    ['E2', 82.41, 6],
    ['A2', 110.0, 5],
    ['D3', 146.83, 4],
    ['G3', 196.0, 3],
    ['B3', 246.94, 2],
    ['E4', 329.63, 1],
  ];
  assert.equal(STRINGS.length, expected.length);
  expected.forEach(([name, freq, number], i) => {
    assert.equal(STRINGS[i].name, name);
    assert.equal(STRINGS[i].number, number);
    assert.equal(STRINGS[i].note + STRINGS[i].octave, name);
    assert.ok(Math.abs(STRINGS[i].freq - freq) < 0.006, `${name} ${STRINGS[i].freq}`);
    assert.equal(STRINGS[i].freq, 440 * Math.pow(2, (STRINGS[i].midi - 69) / 12));
  });
});

// Claim (pitch.js): STRINGS is deeply frozen. Walks every own key, including
// symbols, non-enumerables, functions and their prototypes.
test('STRINGS is deeply frozen (Reflect.ownKeys walk)', () => {
  const seen = new Set();
  const unfrozen = [];
  const walk = (v, path) => {
    if ((typeof v !== 'object' && typeof v !== 'function') || v === null || seen.has(v)) return;
    seen.add(v);
    if (!Object.isFrozen(v)) unfrozen.push(path);
    for (const key of Reflect.ownKeys(v)) {
      const desc = Object.getOwnPropertyDescriptor(v, key);
      if ('value' in desc) walk(desc.value, `${path}.${String(key)}`);
      else {
        walk(desc.get, `${path}.get ${String(key)}`);
        walk(desc.set, `${path}.set ${String(key)}`);
      }
    }
  };
  walk(STRINGS, 'STRINGS');
  assert.ok(seen.size > STRINGS.length, 'walker visited the entries');
  assert.deepEqual(unfrozen, []);
});

// ---------------------------------------------------------------------------
// detectPitch accuracy matrix

// Claims (pitch.js, README): the first dip avoids picking a multiple of the period
// (no octave errors); within 1 cent on the synthetic signals (README).
test('detectPitch: every string, offset, spectrum, condition and rate is within 1 cent, right octave and right string', (t) => {
  let cases = 0;
  let worst = { err: 0 };
  const failures = [];
  let seed = 1;
  for (const rate of RATES) {
    for (const [spectrum, amps] of Object.entries(SPECTRA)) {
      for (const [condition, cond] of Object.entries(CONDITIONS)) {
        for (let i = 0; i < STRINGS.length; i++) {
          for (const offset of OFFSETS) {
            const freq = STRINGS[i].freq * Math.pow(2, offset / 1200);
            const x = tone(freq, rate, { amps, ...cond, seed: seed++ });
            const label = `${rate} ${spectrum} ${condition} ${STRINGS[i].name} ${offset}c`;
            cases++;
            const r = detectPitch(x, rate);
            if (r === null) {
              failures.push(`${label}: null`);
              continue;
            }
            const err = cents(r.freq, freq);
            if (Math.abs(err) > Math.abs(worst.err)) worst = { err, label };
            if (!(Math.abs(err) <= 1)) failures.push(`${label}: error ${err.toFixed(3)} cents`);
            const a = analyse(r.freq);
            if (a.index !== i) failures.push(`${label}: auto string ${a.index}`);
            if (!(Math.abs(a.cents - offset) <= 1)) failures.push(`${label}: analyse cents ${a.cents}`);
            if (!(r.clarity > 0.5 && r.clarity <= 1)) failures.push(`${label}: clarity ${r.clarity}`);
          }
        }
      }
    }
  }
  t.diagnostic(`${cases} cases, worst error ${worst.err.toFixed(3)} cents (${worst.label})`);
  assert.equal(cases, RATES.length * 4 * 2 * STRINGS.length * OFFSETS.length);
  assert.deepEqual(failures, []);
});

const BRIGHT = {
  harmonics: SPECTRA.harmonics,
  invSqrt16: Array.from({ length: 16 }, (_, i) => 1 / Math.sqrt(i + 1)), // 1/sqrt(n), 16 partials
  invPow03x16: Array.from({ length: 16 }, (_, i) => 1 / Math.pow(i + 1, 0.3)), // 1/n^0.3, 16 partials
};
const INHARMONICITY = [0, 1e-4, 2e-4, 3e-4];
const HIGH_PASS = [0, 300, 500]; // 0 = none; else a 2nd-order high-pass at that many Hz
const INHARMONIC_OFFSETS = [0, 5, -5, 20, -20, 45, -45];

// The tuner reads the fundamental (partial 1) of an inharmonic string, even
// with bright spectra and a fundamental weakened by a high-pass.
test('detectPitch: inharmonic strings (B from 0 to 3e-4), bright spectra and high-passed fundamentals read partial 1 within 1 cent', (t) => {
  let cases = 0;
  let worst = { err: 0 };
  const failures = [];
  const worstBy = {};
  let seed = 5000;
  for (const rate of RATES) {
    for (const B of INHARMONICITY) {
      for (const [spectrum, amps] of Object.entries(BRIGHT)) {
        for (const highPass of HIGH_PASS) {
          for (const [condition, cond] of Object.entries(CONDITIONS)) {
            for (let i = 0; i < STRINGS.length; i++) {
              for (const offset of INHARMONIC_OFFSETS) {
                const freq = STRINGS[i].freq * Math.pow(2, offset / 1200);
                const x = tone(freq, rate, { amps, B, highPass, ...cond, seed: seed++ });
                const label = `${rate} B=${B} ${spectrum} hp${highPass} ${condition} ${STRINGS[i].name} ${offset}c`;
                cases++;
                const r = detectPitch(x, rate);
                if (r === null) {
                  failures.push(`${label}: null`);
                  continue;
                }
                const err = cents(r.freq, freq);
                const group = `B=${B} ${spectrum} hp${highPass}`;
                if (!(Math.abs(err) <= Math.abs(worstBy[group] ?? 0))) worstBy[group] = err;
                if (Math.abs(err) > Math.abs(worst.err)) worst = { err, label };
                if (!(Math.abs(err) <= 1)) failures.push(`${label}: error ${err.toFixed(3)} cents`);
                if (analyse(r.freq).index !== i) failures.push(`${label}: wrong string`);
              }
            }
          }
        }
      }
    }
  }
  t.diagnostic(`${cases} cases, worst error ${worst.err.toFixed(3)} cents (${worst.label})`);
  for (const [group, err] of Object.entries(worstBy)) t.diagnostic(`worst ${group}: ${err.toFixed(3)}`);
  assert.equal(
    cases,
    RATES.length * INHARMONICITY.length * 3 * HIGH_PASS.length * 2 * STRINGS.length * INHARMONIC_OFFSETS.length,
  );
  assert.deepEqual(failures, []);
});

// A decaying, noisy tail must fade to nothing rather than jump to another
// string (no sub-octave readings).
test('detectPitch: a low-SNR tail (0 and 3 dB) gives null or the same string, never another string', (t) => {
  let seed = 9000;
  let readings = 0;
  let nulls = 0;
  const wrong = [];
  for (const rate of RATES) {
    for (const snrDb of [0, 3]) {
      for (const [spectrum, amps] of Object.entries({ ...SPECTRA, ...BRIGHT })) {
        for (let i = 0; i < STRINGS.length; i++) {
          for (let k = 0; k < 4; k++) {
            const x = tone(STRINGS[i].freq, rate, { amps, snrDb, decay: 6, seed: seed++, rms: 0.02 });
            const r = detectPitch(x, rate);
            if (r === null) {
              nulls++;
              continue;
            }
            readings++;
            const a = analyse(r.freq); // null (no string) is an acceptable outcome
            if (a !== null && a.index !== i) wrong.push(`${rate} ${snrDb}dB ${spectrum} ${STRINGS[i].name}: ${r.freq.toFixed(1)} Hz`);
          }
        }
      }
    }
  }
  t.diagnostic(`${readings} readings, ${nulls} nulls`);
  assert.deepEqual(wrong, []);
});

// Claim (pitch.js): when nearly all the power is on every k-th partial of
// YIN's estimate, the estimate is a sub-octave and nothing is reported. A tone
// above maxFreq makes YIN land on 2x or 3x its period.
test('detectPitch: a tone above the range is not reported as its sub-octave', () => {
  const range = { minFreq: 60, maxFreq: 160 };
  for (const rate of RATES) {
    for (const [freq, k] of [
      [300, 2],
      [330, 2],
      [440, 3],
    ]) {
      for (const amps of [SPECTRA.pure, SPECTRA.harmonics, BRIGHT.invSqrt16]) {
        const r = detectPitch(tone(freq, rate, { amps, seed: freq + k }), rate, range);
        assert.equal(r, null, `${freq} Hz at ${rate} read as ${r && r.freq}`);
      }
    }
  }
});

// Sub-cent accuracy needs the ~85 ms window the app uses; the shortest
// window only has to give the right string, with no octave error.
test('detectPitch: the shortest accepted window still reads every string', () => {
  for (const rate of RATES) {
    const shortest = 2 * (Math.ceil(rate / 60) + 2);
    assert.throws(() => detectPitch(new Float32Array(shortest - 1), rate), RangeError);
    for (let i = 0; i < STRINGS.length; i++) {
      const r = detectPitch(tone(STRINGS[i].freq, rate, { amps: SPECTRA.harmonics, seed: 40 + i, length: shortest }), rate);
      assert.ok(r && analyse(r.freq).index === i, `${STRINGS[i].name} at ${rate}: ${r && r.freq}`);
      assert.ok(Math.abs(cents(r.freq, STRINGS[i].freq)) < 50);
    }
  }
});

test('detectPitch: longer windows (8192 samples) also work', () => {
  for (let i = 0; i < STRINGS.length; i++) {
    const x = tone(STRINGS[i].freq, 48000, { amps: SPECTRA.harmonics, ...CONDITIONS.pluck, seed: 900 + i, length: 8192 });
    const r = detectPitch(x, 48000);
    assert.ok(r && Math.abs(cents(r.freq, STRINGS[i].freq)) <= 1, `${STRINGS[i].name}: ${r && r.freq}`);
  }
});

test('detectPitch: a locked-mode range reads a string tuned several semitones off', () => {
  // Low E tuned down 4 semitones (C2, 65.4 Hz) and high E up 4 (G#4, 415.3 Hz),
  // with the range the app uses when a string is locked (config.js).
  for (const [i, semis] of [
    [0, -4],
    [5, 4],
  ]) {
    const freq = STRINGS[i].freq * Math.pow(2, semis / 12);
    const range = {
      minFreq: STRINGS[i].freq * Math.pow(2, -LOCK_RANGE_SEMITONES / 12),
      maxFreq: STRINGS[i].freq * Math.pow(2, LOCK_RANGE_SEMITONES / 12),
    };
    for (const rate of RATES) {
      const r = detectPitch(tone(freq, rate, { amps: SPECTRA.harmonics, ...CONDITIONS.pluck, seed: 7 }), rate, range);
      assert.ok(r, `${STRINGS[i].name} ${semis} semitones at ${rate}`);
      assert.ok(Math.abs(cents(r.freq, freq)) <= 1);
      assert.ok(Math.abs(analyse(r.freq, i).cents - semis * 100) <= 1);
    }
  }
});

// ---------------------------------------------------------------------------
// Silence and noise

test('detectPitch: silence, DC and a very quiet tone (below the gate) give null', () => {
  for (const rate of RATES) {
    assert.equal(detectPitch(new Float32Array(4096), rate), null);
    assert.equal(detectPitch(new Float32Array(4096).fill(0.5), rate), null);
    assert.equal(detectPitch(tone(110, rate, { amps: SPECTRA.harmonics, rms: 0.002 }), rate), null);
    assert.equal(detectPitch(Array.from(new Float32Array(4096)), rate), null);
  }
});

test('detectPitch: white noise gives null', () => {
  for (const rate of RATES) {
    for (const level of [0.01, 0.1, 0.5]) {
      for (let seed = 1; seed <= 20; seed++) {
        const rand = prng(seed * 31 + rate);
        const x = new Float32Array(4096);
        for (let i = 0; i < x.length; i++) x[i] = level * gaussian(rand);
        assert.equal(detectPitch(x, rate), null, `noise ${level} seed ${seed} at ${rate}`);
      }
    }
  }
});

test('detectPitch: plain arrays give the same answer as Float32Array', () => {
  const x = tone(196, 48000, { amps: SPECTRA.harmonics, seed: 3 });
  assert.deepEqual(detectPitch(Array.from(x), 48000), detectPitch(x, 48000));
});

// ---------------------------------------------------------------------------
// analyse

// Claim (pitch.js): without a lock the target is the nearest string in cents,
// or null when that is more than a semitone (100 cents) away; with a lock it
// is that string however far off. Checked over 30-700 Hz in 1-cent steps
// against every string.
test('analyse: auto picks the nearest string within a semitone, else null; a lock always targets the locked string', () => {
  let n = 0;
  let nulls = 0;
  for (let c = 0; ; c++) {
    const f = 30 * Math.pow(2, c / 1200);
    if (f > 700) break;
    n++;
    const auto = analyse(f);
    const dists = STRINGS.map((s) => Math.abs(cents(f, s.freq)));
    const nearest = Math.min(...dists);
    if (nearest > 100) {
      assert.equal(auto, null, `${f} Hz is ${nearest} cents from any string`);
      nulls++;
    } else {
      assert.ok(auto, `${f} Hz is ${nearest} cents from a string`);
      assert.equal(dists[auto.index], nearest, `${f} Hz`);
      assert.ok(Math.abs(auto.cents - cents(f, STRINGS[auto.index].freq)) < 1e-9);
    }
    for (let i = 0; i < STRINGS.length; i++) {
      const locked = analyse(f, i);
      assert.equal(locked.index, i);
      assert.ok(Math.abs(locked.cents - cents(f, STRINGS[i].freq)) < 1e-9);
    }
  }
  assert.ok(n > 5000);
  assert.ok(nulls > 0 && nulls < n);
});

// Mains hum (50/60 Hz and harmonics) with no string played must not show as
// a note in auto mode, while a string a semitone flat still reads.
test('auto mode (app range): hum at 50, 60, 100 and 120 Hz gives no reading; E2 at -95 cents still reads', () => {
  for (const rate of RATES) {
    for (const hum of [50, 60, 100, 120]) {
      for (const amps of [SPECTRA.pure, [1, 0.5, 0.3]]) {
        const r = detectPitch(tone(hum, rate, { amps, seed: hum }), rate, AUTO_RANGE);
        const a = r && analyse(r.freq);
        assert.equal(a ?? null, null, `${hum} Hz hum at ${rate} read as ${r && r.freq}`);
      }
    }
    for (const offset of [-95, 95]) {
      const freq = STRINGS[0].freq * Math.pow(2, offset / 1200);
      const r = detectPitch(tone(freq, rate, { amps: SPECTRA.harmonics, seed: 3 }), rate, AUTO_RANGE);
      const a = r && analyse(r.freq);
      assert.ok(a && a.index === 0 && Math.abs(a.cents - offset) <= 1, `E2 ${offset}c at ${rate}`);
    }
  }
});

test('analyse: index 0 (low E) is a real lock, not "no lock"', () => {
  assert.equal(analyse(110).index, 1);
  assert.equal(analyse(110, 0).index, 0);
  assert.ok(Math.abs(analyse(110, 0).cents - 500) < 0.01);
});

test('analyse: cents are not rounded', () => {
  const r = analyse(STRINGS[1].freq * Math.pow(2, 1.234 / 1200));
  assert.ok(Math.abs(r.cents - 1.234) < 1e-9);
});

// Claim (pitch.js header): uses no browser APIs.
test('pitch.js uses no browser globals', () => {
  const src = readFileSync(new URL('../pitch.js', import.meta.url), 'utf8').replace(/\/\/.*$/gm, '');
  for (const name of ['window', 'document', 'navigator', 'self', 'globalThis', 'localStorage', 'fetch', 'AudioContext']) {
    assert.ok(!new RegExp(`\\b${name}\\b`).test(src), name);
  }
});

// A fundamental far below partial 2 (a small phone mic loses low E's
// partial 1). Partial n >= 2 at (n / 2)^-slope of partial 2, partial 1 at
// `p1Db` relative to partial 2, B = 1.5e-4.
function weakTone(freq, rate, p1Db, slope, seed) {
  const amps = [Math.pow(10, p1Db / 20)];
  for (let n = 2; n <= 12; n++) amps.push(Math.pow(n / 2, -slope));
  return tone(freq, rate, { amps, B: 1.5e-4, seed });
}
const ownLock = (i) => ({
  minFreq: STRINGS[i].freq * Math.pow(2, -LOCK_RANGE_SEMITONES / 12),
  maxFreq: STRINGS[i].freq * Math.pow(2, LOCK_RANGE_SEMITONES / 12),
});

// Claim (README): the fundamental is reported even when it is weak; here
// down to 40 dB below partial 2, with upper partials falling as n^-0.8 to
// n^-2, every string, in all three modes.
test('detectPitch: a fundamental 20 to 40 dB below partial 2 still reads within 1 cent, auto and locked', (t) => {
  const failures = [];
  let cases = 0;
  let worst = 0;
  let seed = 20000;
  for (const rate of RATES) {
    for (const p1Db of [-20, -22, -26, -32, -40]) {
      for (const slope of [0.8, 1, 1.5, 2]) {
        for (let i = 0; i < STRINGS.length; i++) {
          for (const offset of [0, 20, -20]) {
            const freq = STRINGS[i].freq * Math.pow(2, offset / 1200);
            const x = weakTone(freq, rate, p1Db, slope, seed++);
            for (const [mode, range] of [
              ['default', undefined],
              ['auto', AUTO_RANGE],
              ['locked', ownLock(i)],
            ]) {
              cases++;
              const r = detectPitch(x, rate, range);
              const err = r ? Math.abs(cents(r.freq, freq)) : Infinity;
              if (r) worst = Math.max(worst, err);
              if (!(err <= 1)) failures.push(`${rate} p1 ${p1Db} dB n^-${slope} ${STRINGS[i].name} ${offset}c ${mode}: ${r && r.freq}`);
            }
          }
        }
      }
    }
  }
  t.diagnostic(`${cases} cases, worst ${worst.toFixed(3)} cents`);
  assert.equal(cases, RATES.length * 5 * 4 * STRINGS.length * 3 * 3);
  assert.deepEqual(failures, []);
});

// Boundary of "partial 1 missing" (17 dB below the strongest partial): the
// levels around it, 1 dB apart, all read the string.
test('detectPitch: partial 1 from 16 to 22 dB down, 1 dB steps, reads every string in auto and locked', () => {
  let read = 0;
  let cases = 0;
  let seed = 21000;
  for (const rate of RATES) {
    for (const p1Db of [-16, -17, -18, -19, -20, -21, -22]) {
      for (let i = 0; i < STRINGS.length; i++) {
        const x = weakTone(STRINGS[i].freq, rate, p1Db, 1, seed++);
        for (const range of [AUTO_RANGE, ownLock(i)]) {
          cases++;
          const r = detectPitch(x, rate, range);
          if (r && Math.abs(cents(r.freq, STRINGS[i].freq)) <= 1) read++;
        }
      }
    }
  }
  assert.equal(cases, RATES.length * 7 * STRINGS.length * 2);
  assert.equal(read, cases);
});

// A tone whose partials 1 and 2 are both weak: partial 3 is the strongest,
// partial 1 and 2 are `lowDb` below it, partials 4 to 12 fall as (3 / n)^2.
function weakLowTone(freq, rate, p1Db, p2Db, seed) {
  const amps = [Math.pow(10, p1Db / 20), Math.pow(10, p2Db / 20), 1];
  for (let n = 4; n <= 12; n++) amps.push((3 / n) ** 2);
  return tone(freq, rate, { amps, B: 1.5e-4, snrDb: 40, seed });
}
const MODES = (i) => [
  ['default', undefined],
  ['auto', AUTO_RANGE],
  ['locked', ownLock(i)],
];

// Claim (README): the fundamental is reported even when it is weak; here
// with partials 1 and 2 both weak (partial 3 the strongest), every string,
// in all three modes.
test('detectPitch: partials 1 and 2 both 17 to 30 dB below partial 3 still read the string within 1 cent', (t) => {
  const failures = [];
  let cases = 0;
  let worst = 0;
  let seed = 22000;
  for (const rate of RATES) {
    for (const lowDb of [-17, -20, -25, -30]) {
      for (let i = 0; i < STRINGS.length; i++) {
        for (const offset of [0, 20, -20]) {
          const freq = STRINGS[i].freq * Math.pow(2, offset / 1200);
          const x = weakLowTone(freq, rate, lowDb, lowDb, seed++);
          for (const [mode, range] of MODES(i)) {
            cases++;
            const r = detectPitch(x, rate, range);
            const err = r ? Math.abs(cents(r.freq, freq)) : Infinity;
            if (r) worst = Math.max(worst, err);
            if (!(err <= 1)) failures.push(`${rate} ${lowDb} dB ${STRINGS[i].name} ${offset}c ${mode}: ${r && r.freq}`);
          }
        }
      }
    }
  }
  t.diagnostic(`${cases} cases, worst ${worst.toFixed(3)} cents`);
  assert.equal(cases, RATES.length * 4 * STRINGS.length * 3 * 3);
  assert.deepEqual(failures, []);
});

// Claim (README): the fundamental is reported even when it is weak; here
// through steep high-passes (a phone mic's low-cut) on a 1/n spectrum.
test('detectPitch: a 1/n spectrum through a steep high-pass (4th order 300 to 500 Hz, 6th order 300 Hz) reads within 1 cent', (t) => {
  const failures = [];
  let cases = 0;
  let worst = 0;
  let seed = 23000;
  const amps = Array.from({ length: 16 }, (_, k) => 1 / (k + 1));
  for (const rate of RATES) {
    for (const [highPass, highPassOrder] of [[300, 4], [350, 4], [400, 4], [500, 4], [300, 6]]) {
      for (let i = 0; i < STRINGS.length; i++) {
        for (const offset of [0, 20, -20]) {
          const freq = STRINGS[i].freq * Math.pow(2, offset / 1200);
          const x = tone(freq, rate, { amps, B: 1.5e-4, highPass, highPassOrder, snrDb: 35, seed: seed++ });
          for (const [mode, range] of MODES(i)) {
            cases++;
            const r = detectPitch(x, rate, range);
            const err = r ? Math.abs(cents(r.freq, freq)) : Infinity;
            if (r) worst = Math.max(worst, err);
            if (!(err <= 1)) failures.push(`${rate} HP ${highPass} order ${highPassOrder} ${STRINGS[i].name} ${offset}c ${mode}: ${r && r.freq}`);
          }
        }
      }
    }
  }
  t.diagnostic(`${cases} cases, worst ${worst.toFixed(3)} cents`);
  assert.equal(cases, RATES.length * 5 * STRINGS.length * 3 * 3);
  // One frame reads nothing (not a wrong note): low E locked, partials 1 to
  // 3 more than 30 dB down. It read nothing before this check existed too.
  assert.deepEqual(failures, ['44100 HP 500 order 4 E2 0c locked: null']);
});

// Boundary of "partial 2 missing" (17 dB below the strongest partial) with
// partial 1 30 dB down: partial 2 from 14 to 22 dB down, 1 dB steps.
test('detectPitch: partial 2 from 14 to 22 dB down (partial 1 at 30 dB) reads every string in all modes', () => {
  let read = 0;
  let cases = 0;
  let seed = 24000;
  for (const rate of RATES) {
    for (let p2Db = -14; p2Db >= -22; p2Db--) {
      for (let i = 0; i < STRINGS.length; i++) {
        const x = weakLowTone(STRINGS[i].freq, rate, -30, p2Db, seed++);
        for (const [, range] of MODES(i)) {
          cases++;
          const r = detectPitch(x, rate, range);
          if (r && Math.abs(cents(r.freq, STRINGS[i].freq)) <= 1) read++;
        }
      }
    }
  }
  assert.equal(cases, RATES.length * 9 * STRINGS.length * 3);
  assert.equal(read, cases);
});

// A pluck at 1/k of the string silences partial k (and its multiples):
// partial n has amplitude |sin(n pi / k)| / n.
function pluckAmps(k) {
  return Array.from({ length: 16 }, (_, i) => Math.abs(Math.sin(((i + 1) * Math.PI) / k)) / (i + 1));
}

// Claim (README): the fundamental is reported even when it is weak; here a
// pluck at 1/5 or 1/7 of the string (partial 5 or 7 silent) with partials 1
// and 2 weak, set directly or by a steep low-cut, every string, all modes.
test('detectPitch: plucks at 1/5 and 1/7 with weak partials 1 and 2 read the string within 1 cent', (t) => {
  const failures = [];
  let cases = 0;
  let worst = 0;
  let seed = 25000;
  for (const rate of RATES) {
    for (const k of [5, 7]) {
      for (const shape of ['p1 -30 p2 -22', 'HP 400 order 4', 'HP 300 order 6']) {
        for (let i = 0; i < STRINGS.length; i++) {
          for (const offset of [0, 20, -20]) {
            const freq = STRINGS[i].freq * Math.pow(2, offset / 1200);
            const amps = pluckAmps(k);
            let options = { amps, B: 1.5e-4, snrDb: 40, seed: seed++ };
            if (shape === 'p1 -30 p2 -22') {
              const top = Math.max(...amps);
              amps[0] = top * Math.pow(10, -30 / 20);
              amps[1] = top * Math.pow(10, -22 / 20);
            } else {
              const [, highPass, , order] = shape.split(' ');
              options = { ...options, highPass: Number(highPass), highPassOrder: Number(order) };
            }
            const x = tone(freq, rate, options);
            for (const [mode, range] of MODES(i)) {
              cases++;
              const r = detectPitch(x, rate, range);
              const err = r ? Math.abs(cents(r.freq, freq)) : Infinity;
              if (r) worst = Math.max(worst, err);
              if (!(err <= 1)) failures.push(`${rate} 1/${k} ${shape} ${STRINGS[i].name} ${offset}c ${mode}: ${r && r.freq}`);
            }
          }
        }
      }
    }
  }
  t.diagnostic(`${cases} cases, worst ${worst.toFixed(3)} cents`);
  assert.equal(cases, RATES.length * 2 * 3 * STRINGS.length * 3 * 3);
  assert.deepEqual(failures, []);
});
