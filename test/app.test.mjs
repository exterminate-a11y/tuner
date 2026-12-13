// Drives app.js in Node with a small fake DOM and fake audio/mic APIs, to
// check the session behaviour the README describes: in-tune confirmation,
// per-string checks, and pausing while the page is hidden.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { STRINGS } from '../pitch.js';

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
function deferred() {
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
const settle = async () => {
  for (let i = 0; i < 10; i++) await tick();
};

let instance = 0;

// Installs fresh fakes, loads a fresh app.js, and returns handles to drive it.
async function boot({ ctxRuns = true } = {}) {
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
          const lock = { released: false, addEventListener() {}, release: async () => (lock.released = true) };
          env.wakeLocks.push(lock);
          return lock;
        },
      },
      vibrate: (ms) => env.vibrations.push(ms),
    },
  });
  globalThis.requestAnimationFrame = (fn) => {
    env.raf = fn;
    return 1;
  };
  globalThis.cancelAnimationFrame = () => {
    env.raf = null;
  };
  await import(`../app.js?instance=${++instance}`);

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
    micOpen() {
      return env.streams.some((s) => !s.stopped);
    },
    running() {
      return api.el('start').textContent === 'Stop';
    },
  };
  return api;
}

async function startTuner(app) {
  app.el('start').click();
  await settle();
  await app.grant();
  return app;
}

// Claim (README): holding a string in tune for about half a second flashes
// the readout and vibrates once, and ticks that string's button.
test('app: a string held in tune confirms once (flash, one vibration) and gets a check', async () => {
  const app = await startTuner(await boot());
  app.env.tone = STRINGS[1].freq; // A2, in tune
  let t = app.frames(1000, 300);
  assert.equal(app.env.vibrations.length, 0, 'not before about half a second');
  t = app.frames(t, 3000);
  assert.deepEqual(app.env.vibrations, [40], 'exactly one vibration while held');
  assert.ok(app.el('readout').classes.has('confirmed'), 'the readout flashes');
  assert.ok(app.stringButtons[1].classes.has('tuned'));
  assert.match(app.stringButtons[1].getAttribute('aria-label'), /\(tuned\)$/);
  assert.equal(app.stringButtons.filter((b) => b.classes.has('tuned')).length, 1);
  // Claim (README): a ticked string that drifts out of tune keeps its tick.
  app.env.tone = STRINGS[1].freq * Math.pow(2, 20 / 1200);
  app.frames(t, 1000);
  assert.ok(app.stringButtons[1].classes.has('tuned'));
});

// Claim (README): vibration only where the browser supports it.
test('app: without a vibration API the confirmation still flashes and ticks', async () => {
  const app = await startTuner(await boot());
  delete navigator.vibrate;
  app.env.tone = STRINGS[4].freq;
  app.frames(1000, 2000);
  assert.ok(app.stringButtons[4].classes.has('tuned'));
  assert.ok(app.el('readout').classes.has('confirmed'));
});

// Each in-tune episode confirms once: after the note goes idle (or the
// target changes by locking), the same string confirms again.
test('app: the same string confirms again after the note goes idle, or after locking it', async () => {
  const app = await startTuner(await boot());
  app.env.tone = STRINGS[1].freq;
  let t = app.frames(1000, 1500);
  app.env.tone = null; // the note stops: idle after the hold time
  t = app.frames(t, 1500);
  assert.equal(app.el('hint').textContent, 'Play a string');
  app.env.tone = STRINGS[1].freq;
  t = app.frames(t, 1500);
  assert.equal(app.env.vibrations.length, 2, 'confirmed again after idle');
  app.stringButtons[1].click(); // lock the string just heard
  t = app.frames(t, 1500);
  assert.equal(app.env.vibrations.length, 3, 'confirmed again after locking');
});

test('app: in locked mode the locked string gets the check', async () => {
  const app = await startTuner(await boot());
  app.stringButtons[0].click(); // lock low E
  app.env.tone = STRINGS[0].freq;
  app.frames(1000, 2000);
  assert.ok(app.stringButtons[0].classes.has('tuned'));
});

// Claim (README): checks last for the session and clear on Stop and Start.
test('app: checks survive a pause and resume, and clear on Stop and on Start', async () => {
  const app = await startTuner(await boot());
  app.env.tone = STRINGS[2].freq;
  app.frames(1000, 2000);
  assert.ok(app.stringButtons[2].classes.has('tuned'));
  await app.setVisible(false);
  await app.setVisible(true);
  await app.grant();
  assert.ok(app.running());
  assert.ok(app.stringButtons[2].classes.has('tuned'), 'kept across pause/resume');
  app.el('start').click(); // Stop
  assert.ok(!app.stringButtons[2].classes.has('tuned'), 'cleared on Stop');

  const app2 = await startTuner(await boot());
  app2.env.tone = STRINGS[3].freq;
  app2.frames(1000, 2000);
  app2.el('start').click(); // Stop
  app2.el('start').click(); // Start again (pending)
  await settle();
  assert.ok(!app2.stringButtons[3].classes.has('tuned'), 'cleared on a new Start');
});

// Claim (README): when the page is hidden the mic, audio and wake lock are
// released; it resumes when visible again.
test('app: hidden releases mic, audio and wake lock; visible resumes', async () => {
  const app = await startTuner(await boot());
  assert.equal(app.env.wakeLocks.length, 1);
  await app.setVisible(false);
  assert.ok(!app.micOpen(), 'mic closed while hidden');
  assert.ok(app.env.contexts.every((c) => c.closed), 'audio closed while hidden');
  assert.ok(app.env.wakeLocks.every((l) => l.released), 'wake lock released');
  assert.equal(app.el('hint').textContent, 'Paused');
  await app.setVisible(true);
  assert.equal(app.env.gumCalls.length, 2, 'asked for the mic again');
  await app.grant();
  assert.ok(app.running() && app.micOpen());
  assert.equal(app.env.wakeLocks.filter((l) => !l.released).length, 1, 'wake lock re-acquired');
});

test('app: hidden -> visible -> hidden while the mic request is pending leaves the mic closed, then resumes', async () => {
  const app = await startTuner(await boot());
  await app.setVisible(false);
  await app.setVisible(true); // resume starts: getUserMedia pending
  await app.setVisible(false); // hidden again before it resolves
  await app.grant(); // the late stream arrives while hidden
  assert.ok(!app.micOpen(), 'the late stream was closed');
  assert.ok(app.env.contexts.every((c) => c.closed));
  await app.setVisible(true);
  await app.grant();
  assert.ok(app.running() && app.micOpen(), 'resumed once visible');
  assert.equal(app.env.streams.filter((s) => !s.stopped).length, 1, 'exactly one open stream');
});

test('app: visible -> hidden -> visible while a stale request is still pending still resumes', async () => {
  const app = await startTuner(await boot());
  await app.setVisible(false);
  await app.setVisible(true); // request A pending
  await app.setVisible(false);
  await app.setVisible(true); // A still pending: no second request yet
  assert.equal(app.env.gumCalls.length, 2, 'no second request while A is pending');
  await app.grant(); // A resolves stale, is closed, and a fresh resume starts
  assert.equal(app.env.gumCalls.length, 3, 'a fresh request after the stale one');
  await app.grant();
  assert.ok(app.running() && app.micOpen());
  assert.equal(app.env.streams.filter((s) => !s.stopped).length, 1);
});

test('app: Stop during a pending resume leaves everything closed', async () => {
  const app = await startTuner(await boot());
  await app.setVisible(false);
  await app.setVisible(true); // resume pending
  app.el('start').click(); // Stop
  await app.grant();
  assert.ok(!app.micOpen() && !app.running());
  assert.ok(app.env.contexts.every((c) => c.closed));
});

test('app: a failed resume (permission revoked) falls back to stopped with Start enabled', async () => {
  const app = await startTuner(await boot());
  await app.setVisible(false);
  await app.setVisible(true);
  await app.deny('NotAllowedError');
  assert.ok(!app.running() && !app.el('start').disabled && !app.micOpen());
  assert.ok(app.env.contexts.every((c) => c.closed));
  assert.match(app.el('message').textContent, /Microphone access is blocked/);
  // Becoming visible again does not retry by itself.
  await app.setVisible(false);
  await app.setVisible(true);
  assert.equal(app.env.gumCalls.length, 2);
});

test('app: a resume whose audio will not run without a tap falls back to "Tap Start to resume."', async () => {
  const app = await boot({ ctxRuns: false });
  // The first start: the tap lets the context run in a browser; here the
  // fake never runs, so the user's Start also falls back cleanly.
  app.el('start').click();
  await settle();
  await app.grant();
  await new Promise((r) => setTimeout(r, 1600));
  await settle();
  assert.ok(!app.running() && !app.micOpen() && !app.el('start').disabled);
  assert.ok(app.env.contexts.every((c) => c.closed));
});

// An outdated open (an auto-resume the user has since replaced with Stop and
// Start) has no say when it fails: the fresh Start keeps its mic.
test('app: an outdated resume failing while a fresh Start is pending does not cancel it', async () => {
  const app = await startTuner(await boot());
  await app.setVisible(false);
  await app.setVisible(true); // resume: request 1 pending
  app.el('start').click(); // Stop
  app.el('start').click(); // Start: request 2 pending
  await settle();
  assert.equal(app.env.gumCalls.length, 3);
  await app.deny('NotReadableError', 1); // the outdated request fails
  assert.equal(app.el('message').textContent, '', 'no message from the outdated request');
  assert.ok(app.running(), 'still showing Stop while the fresh Start is pending');
  await app.grant(2);
  assert.ok(app.running() && app.micOpen(), 'the fresh Start opened the mic');
  assert.equal(app.env.streams.filter((s) => !s.stopped).length, 1);
  assert.equal(app.el('message').textContent, '');
  assert.ok(app.env.raf, 'frames are running');
});

test('app: an outdated resume timing out on its audio after Stop and Start does not cancel the fresh Start', async () => {
  const app = await startTuner(await boot());
  await app.setVisible(false);
  app.env.ctxRuns = false; // this resume's audio will not run without a tap
  await app.setVisible(true);
  await app.grant(1); // the resume now waits out its audio timeout
  assert.ok(app.running(), 'shows Stop during the wait');
  app.el('start').click(); // Stop
  app.env.ctxRuns = true; // a tap lets the fresh audio run
  app.el('start').click(); // Start: request 2 pending
  await settle();
  await new Promise((r) => setTimeout(r, 1600)); // the outdated open times out
  await settle();
  assert.equal(app.el('message').textContent, '', 'no message from the outdated open');
  await app.grant(2);
  assert.ok(app.running() && app.micOpen(), 'the fresh Start opened the mic');
  assert.equal(app.env.streams.filter((s) => !s.stopped).length, 1);
  assert.ok(app.env.contexts.filter((c) => !c.closed).length === 1, 'only the fresh audio is open');
});

test('app: Stop during a pending resume, then the outdated request is denied: no message, stays stopped', async () => {
  const app = await startTuner(await boot());
  await app.setVisible(false);
  await app.setVisible(true); // resume pending
  app.el('start').click(); // Stop
  await app.deny('NotAllowedError');
  assert.doesNotMatch(app.el('message').textContent, /Microphone access is blocked/);
  assert.equal(app.el('message').textContent, '');
  assert.ok(!app.running() && !app.micOpen() && !app.el('start').disabled);
  assert.ok(app.env.contexts.every((c) => c.closed));
});

// Claim (README): a held string confirms again after another string is
// played for half a second or more, but not after a brief jump to another
// string and back (a glitch in the same held note).
test('app: a 2-frame jump to another string and back does not confirm the held string twice', async () => {
  const app = await startTuner(await boot());
  app.env.tone = STRINGS[1].freq; // A2 in tune
  let t = app.frames(1000, 1500);
  assert.equal(app.env.vibrations.length, 1);
  app.env.tone = STRINGS[2].freq; // D3 for two frames: shown, then gone
  app.env.raf(t);
  app.env.raf(t + 17);
  assert.equal(app.el('note').textContent, STRINGS[2].note, 'the glitch was shown');
  app.env.tone = STRINGS[1].freq;
  app.frames(t + 34, 2000);
  assert.equal(app.el('note').textContent, STRINGS[1].note);
  assert.equal(app.env.vibrations.length, 1, 'still one vibration for the same held note');
});

test('app: another string shown for 500 ms or more, then back, confirms the first string again', async () => {
  const app = await startTuner(await boot());
  app.env.tone = STRINGS[1].freq;
  let t = app.frames(1000, 1500);
  assert.equal(app.env.vibrations.length, 1);
  app.env.tone = STRINGS[2].freq * Math.pow(2, 20 / 1200); // D3, 20 cents sharp: never confirms
  t = app.frames(t, 600);
  assert.equal(app.el('note').textContent, STRINGS[2].note);
  app.env.tone = STRINGS[1].freq;
  app.frames(t, 2000);
  assert.equal(app.env.vibrations.length, 2, 'confirmed again after a real switch');
});

// A plucked string from time `start` (s): five harmonics, decaying.
function pluck(freq, start, amp, decay) {
  const amps = [1, 0.8, 0.6, 0.4, 0.3];
  return (time) => {
    const t = time - start;
    if (t < 0) return 0;
    let v = 0;
    amps.forEach((a, k) => (v += a * Math.sin(2 * Math.PI * freq * (k + 1) * t + k)));
    return amp * Math.exp(-decay * t) * v;
  };
}

// Claim (README): with B still ringing, plucking high E reads high E, never
// low E (B3 and E4 share low E's period).
test('app: high E plucked while B rings never shows, ticks or vibrates for low E', async () => {
  const app = await startTuner(await boot());
  const b3 = pluck(STRINGS[4].freq, 0, 0.08, 0.4);
  const e4 = pluck(STRINGS[5].freq, 1.2, 0.12, 0.8);
  app.env.signal = (time) => b3(time) + e4(time);
  const labels = new Set();
  app.onFrame = () => labels.add(app.el('stringLabel').textContent);
  app.frames(0, 4000);
  const sounding = new Set([STRINGS[4].name, STRINGS[5].name]);
  for (const label of labels) {
    const m = /· (\S+)$/.exec(label);
    if (m) assert.ok(sounding.has(m[1]), `showed ${label}`);
  }
  assert.ok([...labels].some((l) => l.endsWith(STRINGS[5].name)), 'high E was shown');
  const ticked = app.stringButtons.flatMap((b, i) => (b.classes.has('tuned') ? [STRINGS[i].name] : []));
  assert.deepEqual(ticked, [STRINGS[4].name, STRINGS[5].name], 'B then high E confirmed, nothing else');
  assert.equal(app.env.vibrations.length, 2);
});
