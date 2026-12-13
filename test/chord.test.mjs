// Two open strings sounding at once (one still ringing when the next is
// plucked). detectPitch must report one of the strings actually sounding, or
// null: never their common subharmonic or a third string. When one is at
// least 3 dB louder, a reading must be that one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { STRINGS, detectPitch, analyse } from '../pitch.js';
import { AUTO_RANGE, LOCK_RANGE_SEMITONES } from '../config.js';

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

const LENGTH = 4096;
const RATES = [44100, 48000];
const SPECTRA = {
  harmonics: [1, 0.8, 0.6, 0.4, 0.3],
  strongSecond: [0.5, 1, 0.6, 0.4, 0.3],
  invSqrt16: Array.from({ length: 16 }, (_, i) => 1 / Math.sqrt(i + 1)),
};
const INHARMONICITY = [0, 2e-4];
const LEVELS = [0, -3, -6, -10]; // the second string relative to the first, dB

// One string with random phases, partial n at n f0 sqrt(1 + B n^2) (partial 1
// exactly at freq), an exponential decay (per second) and silence before
// `onset` samples; scaled to RMS 1 over the window. Cached: the matrices
// reuse each voice many times.
const voices = new Map();
function voice(freq, rate, amps, B, decay, onset, seed) {
  const key = [freq, rate, amps.join(), B, decay, onset, seed].join('|');
  if (voices.has(key)) return voices.get(key);
  const rand = prng(seed);
  const partials = [];
  amps.forEach((a, i) => {
    const n = i + 1;
    const f = (freq * n * Math.sqrt(1 + B * n * n)) / Math.sqrt(1 + B);
    if (f < 0.45 * rate) partials.push({ f, a, phase: rand() * 2 * Math.PI });
  });
  const v = new Float64Array(LENGTH);
  let power = 0;
  for (let i = onset; i < LENGTH; i++) {
    let s = 0;
    for (const p of partials) s += p.a * Math.sin((2 * Math.PI * p.f * (i - onset)) / rate + p.phase);
    v[i] = s * Math.exp((-decay * (i - onset)) / rate);
    power += v[i] * v[i];
  }
  const scale = 1 / Math.sqrt(power / LENGTH);
  for (let i = 0; i < LENGTH; i++) v[i] *= scale;
  voices.set(key, v);
  return v;
}

// first + second at levelDb, optional white noise at snrDb, RMS 0.2.
function mix(first, second, levelDb, snrDb, seed) {
  const g = Math.pow(10, levelDb / 20);
  const rand = prng(seed);
  const noise = snrDb == null ? 0 : Math.sqrt((1 + g * g) / Math.pow(10, snrDb / 10));
  const out = new Float32Array(LENGTH);
  let power = 0;
  const s = new Float64Array(LENGTH);
  for (let i = 0; i < LENGTH; i++) {
    s[i] = first[i] + g * second[i] + noise * gaussian(rand);
    power += s[i] * s[i];
  }
  const scale = 0.2 / Math.sqrt(power / LENGTH);
  for (let i = 0; i < LENGTH; i++) out[i] = s[i] * scale;
  return out;
}

const cents = (f, ref) => 1200 * Math.log2(f / ref);
const lockRange = (i) => ({
  minFreq: STRINGS[i].freq * Math.pow(2, -LOCK_RANGE_SEMITONES / 12),
  maxFreq: STRINGS[i].freq * Math.pow(2, LOCK_RANGE_SEMITONES / 12),
});

// Pairs where the higher string sits on a partial of the lower one (within
// 5 cents): there the lower string's own pitch is a correct reading whatever
// the levels, as it is sounding and the higher one adds to its partial.
const harmonicPair = (a, b) => {
  const [lo, hi] = a < b ? [a, b] : [b, a];
  const ratio = STRINGS[hi].freq / STRINGS[lo].freq;
  return Math.abs(cents(ratio, Math.round(ratio))) < 5 ? lo : null;
};

// Checks one reading against the rule; returns a failure text or null.
// `first` is the louder string unless levelDb is 0.
function judge(r, first, second, levelDb, maxCents) {
  if (r === null) return null;
  const sounding = [first, second].filter((i) => Math.abs(cents(r.freq, STRINGS[i].freq)) <= maxCents);
  if (sounding.length === 0) {
    const a = analyse(r.freq);
    return `${r.freq.toFixed(2)} Hz (${a ? STRINGS[a.index].name : 'no string'}) is neither sounding string`;
  }
  const i = sounding[0];
  if (levelDb <= -3 && i !== first && harmonicPair(first, second) !== i) {
    return `read the quieter ${STRINGS[i].name}`;
  }
  return null;
}

// The reported bug: B3 still ringing when high E is plucked read as low E.
// Accuracy is 2 cents for frames E4 fills; a frame in which E4 starts
// halfway (the one frame of the pluck itself) is held to ONSET_LIMIT.
const ONSET_LIMIT = 8;
test('chord: E4 with B3 ringing reads E4 within 2 cents (or nothing), never E2 or another string', (t) => {
  const [B3, E4] = [4, 5];
  const failures = [];
  const counts = { E4: 0, B3: 0, null: 0 };
  let cases = 0;
  let worst = 0;
  let worstOnset = 0;
  const autoE4 = Object.fromEntries(LEVELS.map((l) => [l, 0]));
  let seed = 1;
  const SCENES = {
    // E4 plucked on top of a ringing B3, at the start of the frame or halfway.
    plucked: { e4: { decay: 3, onsets: [0, LENGTH / 2] }, b3: { decay: 0.5 } },
    steady: { e4: { decay: 0, onsets: [0] }, b3: { decay: 0 } },
  };
  for (const rate of RATES) {
    for (const [spectrum, amps] of Object.entries(SPECTRA)) {
      for (const B of INHARMONICITY) {
        for (const [scene, sc] of Object.entries(SCENES)) {
          for (const onset of sc.e4.onsets) {
            for (const level of LEVELS) {
              for (const snrDb of [null, 20]) {
                const e4 = voice(STRINGS[E4].freq, rate, amps, B, sc.e4.decay, onset, 11);
                const b3 = voice(STRINGS[B3].freq, rate, amps, B, sc.b3.decay, 0, 12);
                const x = mix(e4, b3, level, snrDb, seed++);
                for (const [mode, range] of [
                  ['auto', AUTO_RANGE],
                  ['lock E4', lockRange(E4)],
                  ['lock B3', lockRange(B3)],
                ]) {
                  cases++;
                  const r = detectPitch(x, rate, range);
                  const label = `${rate} ${spectrum} B=${B} ${scene}@${onset} B3 ${level} dB snr ${snrDb} ${mode}`;
                  const bad = judge(r, E4, B3, level, 50);
                  if (bad) failures.push(`${label}: ${bad}`);
                  if (r === null) {
                    counts.null++;
                    continue;
                  }
                  const i = Math.abs(cents(r.freq, STRINGS[E4].freq)) <= 50 ? E4 : B3;
                  counts[STRINGS[i].name]++;
                  if (i === E4 && mode === 'auto' && onset === 0) autoE4[level]++;
                  const err = Math.abs(cents(r.freq, STRINGS[i].freq));
                  if (onset === 0) {
                    worst = Math.max(worst, err);
                    if (!(err <= 2)) failures.push(`${label}: ${STRINGS[i].name} off by ${err.toFixed(2)} cents`);
                  } else {
                    worstOnset = Math.max(worstOnset, err);
                    if (!(err <= ONSET_LIMIT)) failures.push(`${label}: ${STRINGS[i].name} off by ${err.toFixed(2)} cents`);
                  }
                }
              }
            }
          }
        }
      }
    }
  }
  t.diagnostic(`${cases} cases: ${JSON.stringify(counts)}, worst ${worst.toFixed(2)} cents (onset frames ${worstOnset.toFixed(2)})`);
  assert.equal(cases, RATES.length * 3 * INHARMONICITY.length * 3 * LEVELS.length * 2 * 3);
  assert.deepEqual(failures, []);
  // E4 must actually be read, not just avoided: in auto mode, in every
  // whole frame with B3 3 or 6 dB down, and in 32 of 48 at 10 dB down (the
  // rest give nothing).
  assert.deepEqual(autoE4, { 0: 0, '-3': 48, '-6': 48, '-10': 32 });
});

// Every pair of open strings, generated from STRINGS, at each level in both
// directions, in auto mode and locked to either sounding string.
const PAIRS = [];
for (let a = 0; a < STRINGS.length; a++) for (let b = 0; b < STRINGS.length; b++) if (a !== b) PAIRS.push([a, b]);
const PER_CELL = RATES.length * Object.keys(SPECTRA).length * INHARMONICITY.length * 2; // x 2 scenes

const matrix = (() => {
  const cells = [];
  let seed = 1000;
  for (const [first, second] of PAIRS) {
    for (const level of LEVELS) {
      const cell = { first, second, level, readings: [] };
      for (const rate of RATES) {
        for (const amps of Object.values(SPECTRA)) {
          for (const B of INHARMONICITY) {
            for (const [decayA, decayB, snrDb] of [
              [0, 0, null], // both steady
              [3, 0.5, 20], // first plucked over the second ringing, with noise
            ]) {
              const x = mix(
                voice(STRINGS[first].freq, rate, amps, B, decayA, 0, first + 1),
                voice(STRINGS[second].freq, rate, amps, B, decayB, 0, second + 21),
                level,
                snrDb,
                seed++,
              );
              cell.readings.push({
                auto: detectPitch(x, rate, AUTO_RANGE),
                lockFirst: detectPitch(x, rate, lockRange(first)),
                lockSecond: detectPitch(x, rate, lockRange(second)),
              });
            }
          }
        }
      }
      cells.push(cell);
    }
  }
  return cells;
})();

// Claim (README): low E with B or high E, and A with high E, are the pairs
// where the higher string is an overtone of the lower one.
test('chord: the harmonic pairs among the open strings are E2+B3, E2+E4 and A2+E4', () => {
  const found = [];
  for (let a = 0; a < STRINGS.length; a++) {
    for (let b = a + 1; b < STRINGS.length; b++) if (harmonicPair(a, b) !== null) found.push(`${STRINGS[a].name}+${STRINGS[b].name}`);
  }
  assert.deepEqual(found, ['E2+B3', 'E2+E4', 'A2+E4']);
});

// Claim (README): with two strings sounding, one of the two (the louder
// once it is clearly louder, from 3 dB) or nothing, never a third string;
// for the pairs above the lower string may be shown.
test('chord: every pair of open strings, both ways, auto and locked: one of the sounding strings (the louder from 3 dB) or nothing', (t) => {
  assert.equal(PAIRS.length, 30);
  assert.equal(matrix.length, 30 * LEVELS.length);
  const failures = [];
  for (const cell of matrix) {
    assert.equal(cell.readings.length, PER_CELL, 'cases per pair and level');
    const name = `${STRINGS[cell.first].name}+${STRINGS[cell.second].name} ${cell.level} dB`;
    for (const reading of cell.readings) {
      for (const [mode, r] of Object.entries(reading)) {
        const bad = judge(r, cell.first, cell.second, cell.level, 50);
        if (bad) failures.push(`${name} ${mode}: ${bad}`);
      }
    }
  }
  t.diagnostic(`${matrix.length * PER_CELL * 3} readings checked`);
  assert.deepEqual(failures, []);
});

// Claim (README): a few cents off for most pairs, up to about 40 cents for
// low E with D or G ringing (22 and 8 here; other signal models reach about
// 40 and 33, the same before and after the two-string changes).
// Accuracy of those readings: within 2 cents of the string read, except
// where a partial of the other string lies within about two FFT bins of one
// of its own (their peaks merge at this window length). Those pairs are
// listed with the worst error measured, so a change for the worse fails.
const OVERLAP_LIMITS = {
  'E2+D3': 8,
  'E2+G3': 22,
  'E2+B3': 3,
  'E2+E4': 6.5,
  'A2+G3': 12.5,
  'A2+B3': 4.5,
  'D3+E2': 6,
  'D3+B3': 3,
  'D3+E4': 4.5,
  'G3+E4': 3,
  'B3+E2': 3,
  'E4+E2': 3,
  'E4+A2': 2.5,
};
test('chord: readings are within 2 cents of the string read, apart from the listed overlapping pairs', (t) => {
  const failures = [];
  const worstBy = {};
  for (const cell of matrix) {
    const pair = `${STRINGS[cell.first].name}+${STRINGS[cell.second].name}`;
    const limit = OVERLAP_LIMITS[pair] ?? 2;
    for (const reading of cell.readings) {
      for (const [mode, r] of Object.entries(reading)) {
        if (r === null) continue;
        const i = [cell.first, cell.second].find((k) => Math.abs(cents(r.freq, STRINGS[k].freq)) <= 50);
        if (i === undefined) continue; // a wrong string: the test above reports it
        const err = Math.abs(cents(r.freq, STRINGS[i].freq));
        worstBy[pair] = Math.max(worstBy[pair] ?? 0, err);
        if (!(err <= limit)) failures.push(`${pair} ${cell.level} dB ${mode}: ${err.toFixed(2)} cents`);
      }
    }
  }
  for (const [pair, w] of Object.entries(worstBy)) t.diagnostic(`${pair}: worst ${w.toFixed(2)} cents`);
  assert.deepEqual(failures, []);
});

// Claim (README): the retry takes the most periodic period left, the louder
// note. Here the first dip of the retry is D3's octave (293.6 Hz, no string);
// the deepest is D3 itself.
test('chord: D3 over A2 (3 dB) reads D3, not its octave', () => {
  const [A2, D3] = [1, 2];
  const amps = SPECTRA.strongSecond;
  const x = mix(voice(STRINGS[D3].freq, 48000, amps, 0, 0, 0, 7), voice(STRINGS[A2].freq, 48000, amps, 0, 0, 0, 107), -3, null, 7);
  const r = detectPitch(x, 48000, AUTO_RANGE);
  assert.ok(r !== null);
  assert.ok(Math.abs(cents(r.freq, STRINGS[D3].freq)) <= 2, `${r.freq} Hz`);
});
