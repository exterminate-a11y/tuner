// A fake DOM, fake audio and mic, and fake wake lock for driving app.js in
// Node. Shared by the app tests and the same-ticks tests (test/same-ticks.mjs),
// which also load the previous release's app.js from a data: URL.
import assert from 'node:assert/strict';
class FakeElement {
  constructor(id = '') {
    this.id = id;
    this.textContent = '';
    this.hidden = false;
    this.disabled = false;
    this.style = {};
    this.attrs = {};
    this.children = [];
    this.listeners = {};
    this.classes = new Set();
    this.classList = {
      add: (...c) => c.forEach((x) => this.classes.add(x)),
      remove: (...c) => c.forEach((x) => this.classes.delete(x)),
      contains: (c) => this.classes.has(c),
      toggle: (c, force) => {
        const on = force === undefined ? !this.classes.has(c) : Boolean(force);
        if (on) this.classes.add(c);
        else this.classes.delete(c);
        return on;
      },
    };
  }
  set className(v) {
    this.classes = new Set(String(v).split(/\s+/).filter(Boolean));
  }
  get className() {
    return [...this.classes].join(' ');
  }
  get offsetWidth() {
    return 0;
  }
  setAttribute(k, v) {
    this.attrs[k] = String(v);
  }
  getAttribute(k) {
    return this.attrs[k];
  }
  append(...c) {
    this.children.push(...c);
  }
  addEventListener(type, fn) {
    (this.listeners[type] ??= []).push(fn);
  }
  click() {
    for (const fn of this.listeners.click ?? []) fn();
  }
}

// A deferred promise the test resolves or rejects by hand.
export function deferred() {
  const d = { settled: false };
  d.promise = new Promise((res, rej) => {
    d.resolve = (v) => {
      d.settled = true;
      res(v);
    };
    d.reject = (e) => {
      d.settled = true;
      rej(e);
    };
  });
  return d;
}

const tick = () => new Promise((r) => setImmediate(r));
export const settle = async () => {
  for (let i = 0; i < 10; i++) await tick();
};

let instance = 0;

// Installs fresh fakes, loads a fresh app.js, and returns handles to drive it.
export async function boot({ ctxRuns = true, appUrl = new URL('../app.js', import.meta.url).href } = {}) {
  const els = {};
  const byId = (id) => (els[id] ??= new FakeElement(id));
  const docListeners = {};
  const env = {
    visibility: 'visible',
    gumCalls: [], // one deferred per getUserMedia call
    streams: [],
    contexts: [],
    wakeLocks: [], // { released }
    vibrations: [],
    raf: null,
    tone: null, // frequency the fake mic hears, or null for silence
    signal: null, // or a function of time (s) giving the sample the mic hears
    now: 0, // time of the current animation frame (ms)
    ctxRuns, // whether audio contexts made from now on can run
    resumeError: null, // or an error that AudioContext.resume() rejects with
    wakeManual: false, // when true, wake lock requests wait for the test
    wakeRequests: [], // one deferred per request (wakeManual only)
  };
  globalThis.document = {
    getElementById: byId,
    createElement: () => new FakeElement(),
    addEventListener: (t, fn) => (docListeners[t] ??= []).push(fn),
    get visibilityState() {
      return env.visibility;
    },
  };
  class FakeAudioContext {
    constructor() {
      this.sampleRate = 48000;
      this.runs = env.ctxRuns;
      this.state = this.runs ? 'running' : 'suspended';
      this.closed = false;
      env.contexts.push(this);
    }
    resume() {
      if (env.resumeError) return Promise.reject(env.resumeError);
      return this.runs ? Promise.resolve() : new Promise(() => {}); // never runs without a tap
    }
    close() {
      this.closed = true;
      this.state = 'closed';
      return Promise.resolve();
    }
    createAnalyser() {
      return {
        fftSize: 2048,
        getFloatTimeDomainData(buf) {
          for (let i = 0; i < buf.length; i++) {
            buf[i] = env.tone ? 0.3 * Math.sin((2 * Math.PI * env.tone * i) / 48000) : 0;
          }
          // Or a signal of time: the window ends at the current frame time.
          if (env.signal) {
            for (let i = 0; i < buf.length; i++) buf[i] = env.signal(env.now / 1000 - (buf.length - i) / 48000);
          }
        },
      };
    }
    createMediaStreamSource() {
      return { connect() {} };
    }
  }
  globalThis.window = { isSecureContext: true, AudioContext: FakeAudioContext };
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      mediaDevices: {
        getUserMedia: () => {
          const d = deferred();
          env.gumCalls.push(d);
          return d.promise;
        },
      },
      wakeLock: {
        request: async () => {
          if (env.wakeManual) {
            const d = deferred();
            env.wakeRequests.push(d);
            return d.promise;
          }
          return newLock();
        },
      },
      vibrate: (ms) => env.vibrations.push(ms),
    },
  });
  function newLock() {
    const lock = { released: false, addEventListener() {}, release: async () => (lock.released = true) };
    env.wakeLocks.push(lock);
    return lock;
  }
  globalThis.requestAnimationFrame = (fn) => {
    env.raf = fn;
    return 1;
  };
  globalThis.cancelAnimationFrame = () => {
    env.raf = null;
  };
  // A fresh copy each time: a query for a file, a trailing comment for a
  // data: URL (test/same-ticks.mjs).
  ++instance;
  await import(appUrl.startsWith('data:') ? `${appUrl}${encodeURIComponent(`\n// ${instance}`)}` : `${appUrl}?instance=${instance}`);

  const api = {
    env,
    el: byId,
    stringButtons: byId('strings').children,
    // The getUserMedia call still waiting for an answer (there must be one).
    pending() {
      const open = env.gumCalls.filter((d) => !d.settled);
      assert.equal(open.length, 1, `expected one pending mic request, found ${open.length}`);
      return open[0];
    },
    // The getUserMedia call number n (0-based), which must still be pending.
    call(n) {
      const d = env.gumCalls[n];
      assert.ok(d && !d.settled, `mic request ${n} is not pending`);
      return d;
    },
    // Grants the pending getUserMedia call (or call number n) with a new
    // fake stream.
    async grant(n) {
      const call = n == null ? api.pending() : api.call(n);
      const stream = { stopped: false, getTracks: () => [track], getAudioTracks: () => [track] };
      const track = { stop: () => (stream.stopped = true), addEventListener() {} };
      env.streams.push(stream);
      call.resolve(stream);
      await settle();
      return stream;
    },
    async deny(name, n) {
      const err = new Error(name);
      err.name = name;
      (n == null ? api.pending() : api.call(n)).reject(err);
      await settle();
    },
    async setVisible(visible) {
      env.visibility = visible ? 'visible' : 'hidden';
      for (const fn of docListeners.visibilitychange ?? []) fn();
      await settle();
    },
    // Runs animation frames every 1000/fps ms from t0 for ms.
    frames(t0, ms, fps = 60) {
      let t = t0;
      for (; t < t0 + ms; t += 1000 / fps) {
        env.now = t;
        if (env.raf) env.raf(t);
        if (api.onFrame) api.onFrame(t);
      }
      return t;
    },
    // Answers wake lock request n (wakeManual): grants a new lock, or refuses.
    async grantWake(n) {
      env.wakeRequests[n].resolve(newLock());
      await settle();
    },
    async refuseWake(n) {
      const err = new Error('NotAllowedError');
      err.name = 'NotAllowedError';
      env.wakeRequests[n].reject(err);
      await settle();
    },
    // Wake locks granted and not released.
    heldLocks() {
      return env.wakeLocks.filter((l) => !l.released).length;
    },
    micOpen() {
      return env.streams.some((s) => !s.stopped);
    },
    running() {
      return api.el('start').textContent === 'Stop';
    },
  };
  return api;
}

export async function startTuner(app) {
  app.el('start').click();
  await settle();
  await app.grant();
  return app;
}

// ---------------------------------------------------------------------------
// Two-string cases for the confirmation timing: string `a` rings from 0 ms
// and string `b` is plucked at PLUCK_MS, `onsetDb` louder than `a` is at that
// moment. With `mute`, `a` stops at the pluck instead (a plain switch), and
// `weak` gives `b` a weak fundamental. `decay` and `newDecay` set how fast
// `a` and `b` die away (per second; both 0.8 unless given), `cents` how far
// `b` is out of tune, and `seed` picks other random phases and noise. Ten
// partials with a little inharmonicity, seeded random phases and white noise
// 30 dB under `a`'s start, sampled at 48 kHz. Played at `fps` until
// PLUCK_MS + CASE_MS.

export const PLUCK_MS = 1000;
export const CASE_MS = 3500;
const DECAY = 0.8; // per second, about 7 dB in the first second
const PARTIALS = [1, 0.7, 0.5, 0.35, 0.25, 0.2, 0.15, 0.12, 0.1, 0.08];
const WEAK_PARTIALS = [0.08, 1, 0.8, 0.3, 0.2, 0.12, 0.08];
const NOISE_DB = -30;
const GAIN = 0.03;

function seeded(seed) {
  let s = seed >>> 0;
  return () => (s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296;
}

function voice(freq, partials, startS, level, rand) {
  const parts = partials.map((amp, k) => ({
    w: 2 * Math.PI * (k + 1) * freq * Math.sqrt(1 + 1.5e-4 * (k + 1) ** 2),
    amp,
    phase: rand() * 2 * Math.PI,
  }));
  return { parts, startS, level };
}

export function caseSignal({ a, b, onsetDb = 0, mute = false, weak = false, decay = DECAY, newDecay = DECAY, cents = 0, seed = 0 }, strings) {
  const rand = seeded(
    1 + a * 7 + b * 41 + Math.round(onsetDb * 3) * 331 + (mute ? 5 : 0) + (weak ? 11 : 0) +
      Math.round(cents) * 977 + (decay === DECAY ? 0 : Math.round(decay * 10) * 53) + seed * 7919 +
      (newDecay === DECAY ? 0 : Math.round(newDecay * 10) * 4241),
  );
  const pluckS = PLUCK_MS / 1000;
  const ringing = voice(strings[a].freq, PARTIALS, 0, 1, rand);
  ringing.decay = decay;
  const level = mute ? 1 : Math.exp(-decay * pluckS) * 10 ** (onsetDb / 20);
  const plucked = voice(strings[b].freq * 2 ** (cents / 1200), weak ? WEAK_PARTIALS : PARTIALS, pluckS, level, rand);
  plucked.decay = newDecay;
  const rms = Math.sqrt(PARTIALS.reduce((s, x) => s + x * x, 0) / 2);
  const noise = rms * 10 ** (NOISE_DB / 20);
  const gauss = () => {
    let u = 0;
    while (!u) u = rand();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rand());
  };
  const play = (v, time) => {
    const t = time - v.startS;
    if (t < 0) return 0;
    let x = 0;
    for (const p of v.parts) x += p.amp * Math.sin(p.w * time + p.phase);
    return v.level * Math.exp(-v.decay * t) * Math.min(1, t / 0.004) * x;
  };
  // Computed once per sample (frames' windows overlap).
  const rate = 48000;
  const samples = new Float64Array(Math.ceil(((PLUCK_MS + CASE_MS) / 1000 + 0.2) * rate));
  for (let n = 0; n < samples.length; n++) {
    const time = n / rate;
    const ring = mute && time >= pluckS ? 0 : play(ringing, time);
    samples[n] = GAIN * (ring + play(plucked, time) + noise * gauss());
  }
  return (time) => samples[Math.round(time * rate)] ?? 0;
}

// Plays one case on a started app. Returns ms from the pluck to `b`'s first
// tick and to its first showing (null: none), the times of any vibration
// in the same in-tune episode as the one before it, the strings ticked
// other than `a` and `b`, and the vibration and tick counts. `watch`, if
// given, is called after every frame with its time.
export function playCase(app, spec, strings, watch = null) {
  app.env.signal = caseSignal(spec, strings);
  let confirm = null;
  let shown = null;
  const doubles = [];
  let seen = 0;
  let episode = null; // string of the last vibration, until its episode ends
  app.onFrame = (t) => {
    const cents = app.el('cents').textContent.trim();
    const now = strings.findIndex((s) => app.el('stringLabel').textContent.endsWith(s.name));
    // An episode ends when the note goes idle, another string is shown, or
    // the reading moves more than 5 cents away.
    // (The app writes a minus sign, U+2212, and "> +50" / "< −50" past 50.)
    const off = cents.replace('\u2212', '-').match(/-?\d+(\.\d+)?/);
    if (!cents || now !== episode || !off || Math.abs(Number(off[0])) > 5) episode = null;
    if (app.env.vibrations.length > seen) {
      seen = app.env.vibrations.length;
      if (episode !== null) doubles.push(Math.round(t));
      episode = now;
    }
    if (shown === null && t >= PLUCK_MS && app.el('stringLabel').textContent.endsWith(strings[spec.b].name)) {
      shown = Math.round(t - PLUCK_MS);
    }
    if (confirm === null && app.stringButtons[spec.b].classes.has('tuned')) confirm = Math.round(t - PLUCK_MS);
    if (watch) watch(t);
  };
  app.frames(0, PLUCK_MS + CASE_MS, spec.fps);
  app.onFrame = null;
  const ticked = app.stringButtons.flatMap((x, i) => (x.classes.has('tuned') ? [i] : []));
  return {
    confirm,
    shown,
    doubles,
    wrong: ticked.filter((i) => i !== spec.a && i !== spec.b),
    ticks: ticked.length,
    vibrations: app.env.vibrations.length,
  };
}
