import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { STRINGS, detectPitch, analyse } from '../pitch.js';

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

// A tone with the given harmonic amplitudes, random phases, an optional
// exponential decay (per second) and optional white noise at snrDb,
// scaled to the given RMS.
function tone(freq, sampleRate, { amps = [1], snrDb = null, decay = 0, seed = 1, rms = 0.2, length = 4096 } = {}) {
  const rand = prng(seed);
  const phases = amps.map(() => rand() * 2 * Math.PI);
  const clean = new Float64Array(length);
  let power = 0;
  for (let i = 0; i < length; i++) {
    let v = 0;
    for (let h = 0; h < amps.length; h++) {
      v += amps[h] * Math.sin((2 * Math.PI * freq * (h + 1) * i) / sampleRate + phases[h]);
    }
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

test('detectPitch: longer windows (8192 samples) also work', () => {
  for (let i = 0; i < STRINGS.length; i++) {
    const x = tone(STRINGS[i].freq, 48000, { amps: SPECTRA.harmonics, ...CONDITIONS.pluck, seed: 900 + i, length: 8192 });
    const r = detectPitch(x, 48000);
    assert.ok(r && Math.abs(cents(r.freq, STRINGS[i].freq)) <= 1, `${STRINGS[i].name}: ${r && r.freq}`);
  }
});

test('detectPitch: a locked-mode range reads a string tuned several semitones off', () => {
  // Low E tuned down 4 semitones (C2, 65.4 Hz) and high E up 4 (G#4, 415.3 Hz),
  // with the range the app uses when a string is locked (+-8 semitones).
  for (const [i, semis] of [
    [0, -4],
    [5, 4],
  ]) {
    const freq = STRINGS[i].freq * Math.pow(2, semis / 12);
    const range = {
      minFreq: STRINGS[i].freq * Math.pow(2, -8 / 12),
      maxFreq: STRINGS[i].freq * Math.pow(2, 8 / 12),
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

// Claim (pitch.js): without a lock the target is the nearest string in cents;
// with a lock it is that string however far off. Checked over 30-700 Hz in
// 1-cent steps against every string.
test('analyse: auto picks the nearest string in cents; a lock always targets the locked string', () => {
  let n = 0;
  for (let c = 0; ; c++) {
    const f = 30 * Math.pow(2, c / 1200);
    if (f > 700) break;
    n++;
    const auto = analyse(f);
    const dists = STRINGS.map((s) => Math.abs(cents(f, s.freq)));
    assert.equal(dists[auto.index], Math.min(...dists), `${f} Hz`);
    assert.ok(Math.abs(auto.cents - cents(f, STRINGS[auto.index].freq)) < 1e-9);
    for (let i = 0; i < STRINGS.length; i++) {
      const locked = analyse(f, i);
      assert.equal(locked.index, i);
      assert.ok(Math.abs(locked.cents - cents(f, STRINGS[i].freq)) < 1e-9);
    }
  }
  assert.ok(n > 5000);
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
