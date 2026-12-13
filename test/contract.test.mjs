// API contract for pitch.js, driven by the export list.
// Claims (pitch.js header): every argument is validated and an invalid value
// throws a TypeError or RangeError; only null and undefined mean "not given".
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pitch from '../pitch.js';

const sine = (n) => Float32Array.from({ length: n }, (_, i) => 0.3 * Math.sin((2 * Math.PI * 110 * i) / 48000));

// The standard bad-value set. Each argument spec lists the members of it that
// are genuinely valid for that argument (e.g. 42 Hz is a valid frequency).
const BAD = {
  "''": '',
  0: 0,
  false: false,
  NaN: NaN,
  "'x'": 'x',
  42: 42,
  '[]': [],
  '{}': {},
  Symbol: Symbol('s'),
  '10n': 10n,
  Infinity: Infinity,
  '-Infinity': -Infinity,
  '-1': -1,
  true: true,
  'function': () => 1,
  'new Number(5)': new Number(5),
};

// Hostile objects for options-style arguments.
const HOSTILE = {
  'throwing getter': () => ({
    get minFreq() {
      throw new Error('hostile getter');
    },
  }),
  'hostile proxy': () =>
    new Proxy(
      {},
      {
        ownKeys() {
          throw new Error('hostile proxy');
        },
        getPrototypeOf() {
          throw new Error('hostile proxy');
        },
      },
    ),
  'cyclic object': () => {
    const o = {};
    o.self = o;
    return o;
  },
  'symbol key': () => ({ [Symbol('k')]: 1 }),
  'unknown key': () => ({ nope: 1 }),
  'array-prototype object': () => Object.create(Array.prototype),
  'class instance': () => new (class Opts {})(),
};

// Per-export argument specs: good value, whether optional, members of BAD
// that are valid, and option keys (with their valid BAD members).
const SPEC = {
  STRINGS: { kind: 'value' },
  detectPitch: {
    kind: 'function',
    args: [
      { name: 'samples', good: () => sine(4096), extraBad: () => [new Float64Array(4096), [0.1, NaN, 0.2], ['0.1'], sine(100), new Float32Array(4096).fill(Infinity), new Float32Array(65537)] },
      { name: 'sampleRate', good: () => 48000, extraBad: () => [7999, 384001] },
      {
        name: 'options',
        optional: true,
        good: () => ({}),
        validBad: ['{}'],
        options: {
          minFreq: { validBad: ['42'], extraBad: [19, 2001, 500] },
          maxFreq: { validBad: [], extraBad: [19, 2001, 50] },
        },
      },
    ],
  },
  analyse: {
    kind: 'function',
    args: [
      { name: 'freq', good: () => 110, validBad: ['42'] },
      { name: 'lockedIndex', optional: true, good: () => 2, validBad: ['0'], extraBad: () => [6, 1.5] },
    ],
  },
  createTuneConfirm: {
    kind: 'function',
    args: [{ name: 'options', optional: true, good: () => ({}), validBad: ['{}'], options: {} }],
  },
  createSmoother: {
    kind: 'function',
    args: [{ name: 'options', optional: true, good: () => ({}), validBad: ['{}'], options: {} }],
  },
};

// Methods of the objects createSmoother and createTuneConfirm return.
const SMOOTHER_SPEC = {
  update: [
    { name: 'cents', good: () => 3, validBad: ['0', '42', '-1'], extraBad: () => [1e7] },
    { name: 'key', good: () => 1, validBad: ['0'], extraBad: () => [6, 0.5] },
    { name: 'timeMs', good: () => 10, validBad: ['0', '42'] },
  ],
  reset: [{ name: 'options', optional: true, good: () => ({}), validBad: ['{}'], options: {} }],
};

const isValidationError = (e) => e instanceof TypeError || e instanceof RangeError;

// Sweeps one function: for each argument, every BAD value (except the ones
// listed as valid), extra bad values, hostile objects (options only) and bad
// values under every option key must throw. Optional args accept null and
// undefined. Returns the number of throwing calls checked.
function sweep(label, fn, args) {
  let checked = 0;
  const goodArgs = () => args.map((a) => a.good());
  assert.doesNotThrow(() => fn(...goodArgs()), `${label}: good call`);
  args.forEach((arg, i) => {
    const call = (v) => {
      const a = goodArgs();
      a[i] = v;
      return fn(...a);
    };
    const expectThrow = (v, what, anyError = false) => {
      checked++;
      assert.throws(
        () => call(v),
        (e) => anyError || isValidationError(e),
        `${label}(${arg.name} = ${what}) should throw`,
      );
    };
    for (const [what, v] of Object.entries(BAD)) {
      if ((arg.validBad ?? []).includes(what)) assert.doesNotThrow(() => call(v), `${label}(${arg.name} = ${what}) is valid`);
      else expectThrow(v, what);
    }
    for (const v of arg.extraBad?.() ?? []) expectThrow(v, String(v?.constructor?.name ?? v));
    if (arg.optional) {
      assert.doesNotThrow(() => call(undefined), `${label}(${arg.name} = undefined)`);
      assert.doesNotThrow(() => call(null), `${label}(${arg.name} = null)`);
    } else {
      expectThrow(undefined, 'undefined');
      expectThrow(null, 'null');
    }
    if (arg.options) {
      for (const [what, make] of Object.entries(HOSTILE)) expectThrow(make(), what, true);
      for (const [key, kspec] of Object.entries(arg.options)) {
        for (const [what, v] of Object.entries(BAD)) {
          if (kspec.validBad.includes(what)) assert.doesNotThrow(() => call({ [key]: v }), `${key} = ${what} is valid`);
          else expectThrow({ [key]: v }, `{ ${key}: ${what} }`);
        }
        for (const v of kspec.extraBad) expectThrow({ [key]: v }, `{ ${key}: ${v} }`);
        assert.doesNotThrow(() => call({ [key]: undefined }), `${key} = undefined means default`);
        assert.doesNotThrow(() => call({ [key]: null }), `${key} = null means default`);
      }
    }
  });
  return checked;
}

test('pitch.js exports exactly the specced names', () => {
  assert.deepEqual(Object.keys(pitch).sort(), Object.keys(SPEC).sort());
  for (const [name, spec] of Object.entries(SPEC)) {
    assert.equal(typeof pitch[name] === 'function', spec.kind === 'function', name);
  }
});

for (const [name, spec] of Object.entries(SPEC)) {
  if (spec.kind !== 'function') continue;
  test(`${name}: every argument and option key rejects bad values; null/undefined mean not given`, (t) => {
    assert.equal(spec.args.length, pitch[name].length, `${name} spec covers every declared parameter`);
    t.diagnostic(`${sweep(name, pitch[name], spec.args)} rejecting calls checked`);
  });
}

// The objects createSmoother and createTuneConfirm return have the same
// methods and argument specs (SMOOTHER_SPEC).
for (const factory of ['createSmoother', 'createTuneConfirm']) {
  test(`${factory} result: exactly update and reset, each with every argument swept`, (t) => {
    const s = pitch[factory]();
    assert.deepEqual(Object.keys(s).sort(), Object.keys(SMOOTHER_SPEC).sort());
    let checked = 0;
    for (const [name, args] of Object.entries(SMOOTHER_SPEC)) {
      assert.equal(args.length, s[name].length, `${name} spec covers every declared parameter`);
      // A fresh object per call, so time ordering never interferes.
      checked += sweep(name, (...a) => pitch[factory]()[name](...a), args);
    }
    t.diagnostic(`${checked} rejecting calls checked`);
  });
}

test('detectPitch: option combinations that conflict are rejected', () => {
  const x = sine(4096);
  assert.throws(() => pitch.detectPitch(x, 48000, { minFreq: 300, maxFreq: 200 }), RangeError);
  assert.throws(() => pitch.detectPitch(x, 48000, { minFreq: 200, maxFreq: 200 }), RangeError);
  assert.throws(() => pitch.detectPitch(x, 8000, { maxFreq: 2001 }), RangeError);
  assert.doesNotThrow(() => pitch.detectPitch(x, 8000, { maxFreq: 2000 })); // the top limit works at the lowest rate
  assert.throws(() => pitch.detectPitch(x, 48000, { minFreq: 20 }), RangeError); // window too short for 20 Hz
});

