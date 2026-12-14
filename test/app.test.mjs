// Drives app.js in Node (fake DOM, audio and mic from app-harness.mjs), to
// check the session behaviour the README describes: in-tune confirmation,
// per-string checks, and pausing while the page is hidden.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { STRINGS } from '../pitch.js';
import { boot, startTuner, settle, deferred } from './app-harness.mjs';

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

// Claim (README): if audio will not start, it says so in plain words.
test('app: a resume whose audio will not run says "Audio could not start. Tap Start to resume."', async () => {
  const app = await startTuner(await boot());
  await app.setVisible(false);
  app.env.ctxRuns = false; // the resumed audio will not run without a tap
  await app.setVisible(true);
  await app.grant();
  await new Promise((r) => setTimeout(r, 1600));
  await settle();
  assert.ok(!app.running() && !app.micOpen() && !app.el('start').disabled);
  assert.ok(app.env.contexts.every((c) => c.closed));
  assert.equal(app.el('message').textContent, 'Audio could not start. Tap Start to resume.');
});

// Claim (README): any other failure to resume (no microphone, microphone
// busy, the audio refusing to resume) shows only "Tap Start to resume.".
// Every error name micErrorText handles (read from app.js) except
// NotAllowedError, plus names it does not handle and a missing name.
{
  const source = readFileSync(new URL('../app.js', import.meta.url), 'utf8');
  const start = source.indexOf('function micErrorText');
  const fn = source.slice(start, source.indexOf('\n}\n', start));
  const handled = [...fn.matchAll(/case '(\w+)':/g)].map((m) => m[1]);
  const names = [...handled.filter((n) => n !== 'NotAllowedError'), 'SecurityError', 'TypeError', 'WeirdInternalError', undefined];
  test('app: the resume error list comes from micErrorText and covers its handled names', () => {
    assert.ok(handled.length >= 6, `handled names: ${handled}`);
    for (const n of ['NotFoundError', 'NotReadableError', 'AbortError', 'OverconstrainedError', 'SecurityError']) assert.ok(names.includes(n), n);
    assert.ok(!names.includes('NotAllowedError'));
  });
  for (const name of [...new Set(names)]) {
    test(`app: a resume failing with ${name ?? '(no name)'} says only "Tap Start to resume."`, async () => {
      const app = await startTuner(await boot());
      await app.setVisible(false);
      await app.setVisible(true);
      const err = new Error('resume failed');
      err.name = name;
      app.pending().reject(err);
      await settle();
      assert.ok(!app.running() && !app.micOpen() && !app.el('start').disabled);
      assert.equal(app.el('message').textContent, 'Tap Start to resume.');
    });
  }
}
test('app: a resume whose AudioContext.resume() rejects says only "Tap Start to resume."', async () => {
  const app = await startTuner(await boot());
  await app.setVisible(false);
  app.env.ctxRuns = false;
  const err = new Error('resume refused');
  err.name = 'InvalidStateError';
  app.env.resumeError = err;
  await app.setVisible(true);
  await app.grant();
  await settle();
  assert.ok(!app.running() && !app.micOpen() && !app.el('start').disabled);
  assert.ok(app.env.contexts.every((c) => c.closed));
  assert.equal(app.el('message').textContent, 'Tap Start to resume.');
});

// Claim (README): if audio will not start, it says so and how to retry; an
// error's name never shows.
test('app: a Start whose audio will not run says "Audio could not start. Tap Start to try again."', async () => {
  const app = await boot({ ctxRuns: false });
  app.el('start').click();
  await settle();
  await app.grant();
  await new Promise((r) => setTimeout(r, 1600));
  await settle();
  assert.ok(!app.running() && !app.micOpen() && !app.el('start').disabled);
  assert.ok(app.env.contexts.every((c) => c.closed));
  assert.equal(app.el('message').textContent, 'Audio could not start. Tap Start to try again.');
});

test('app: an unknown mic error shows a plain message without its name', async () => {
  const app = await boot();
  app.el('start').click();
  await settle();
  await app.deny('WeirdInternalError');
  const text = app.el('message').textContent;
  assert.equal(text, 'Could not start the microphone. Tap Start to try again.');
  assert.doesNotMatch(text, /Weird|Error/);
});

// Claim (app.js, micErrorText): a failed Start never shows an error's name
// or text. Every error name app.js handles (read from its source), and names
// it does not, each rejected with a distinctive message.
test('app: no failed Start shows the error\'s name or text, for every handled name and unknown ones', async () => {
  const source = readFileSync(new URL('../app.js', import.meta.url), 'utf8');
  const fn = source.slice(source.indexOf('function micErrorText'), source.indexOf('\n}\n', source.indexOf('function micErrorText')));
  const handled = [...fn.matchAll(/case '(\w+)':/g)].map((m) => m[1]);
  assert.ok(handled.length >= 6, `handled names: ${handled}`);
  const names = [...handled, 'TypeError', 'InvalidStateError', 'WeirdInternalError', ''];
  for (const name of names) {
    const app = await boot();
    app.el('start').click();
    await settle();
    const err = new Error('secret-detail-text');
    err.name = name;
    app.pending().reject(err);
    await settle();
    const text = app.el('message').textContent;
    assert.ok(text.length > 0, `a message for ${name || '(no name)'}`);
    if (name) assert.ok(!text.includes(name), `${name}: ${text}`);
    assert.ok(!text.includes('secret-detail-text'), `${name}: ${text}`);
    assert.ok(!app.running() && !app.micOpen());
  }
});

// Stop while the AudioContext is still starting, then it starts: the open
// must give up, close the mic and the audio, and leave the stopped screen.
test('app: Stop during a slow audio start, then it starts: mic and audio closed, stopped screen kept', async () => {
  const app = await startTuner(await boot());
  await app.setVisible(false);
  app.env.ctxRuns = false;
  await app.setVisible(true);
  const ctx = app.env.contexts.at(-1);
  const started = deferred();
  ctx.resume = () => started.promise.then(() => (ctx.state = 'running'));
  await app.grant(1); // the resume now waits for the audio
  app.el('start').click(); // Stop
  started.resolve(); // the audio starts after all
  await settle();
  assert.ok(!app.running() && !app.micOpen() && !app.el('start').disabled);
  assert.ok(app.env.contexts.every((c) => c.closed), 'audio closed');
  assert.equal(app.env.raf, null, 'no frames running');
  assert.equal(app.el('message').textContent, '');
  assert.equal(app.el('hint').textContent, 'Tap Start, then play a string');
});

// Claim (README): the screen stays on while tuning. A wake lock request from
// before a pause, answered late, must not cancel the current one.
test('app: a stale wake lock request refused after hide and show does not leave the tuner without a lock', async () => {
  const app = await boot();
  app.env.wakeManual = true;
  await startTuner(app); // request 0 pending
  assert.equal(app.env.wakeRequests.length, 1);
  await app.setVisible(false);
  await app.setVisible(true);
  await app.grant(); // resumed: request 1
  assert.equal(app.env.wakeRequests.length, 2, 'a fresh request while the stale one is pending');
  await app.refuseWake(0); // the stale request fails
  await app.grantWake(1);
  assert.ok(app.running());
  assert.equal(app.heldLocks(), 1, 'the running tuner holds a lock');
});

test('app: a stale wake lock granted before the current one is released; the current one is kept', async () => {
  const app = await boot();
  app.env.wakeManual = true;
  await startTuner(app);
  await app.setVisible(false);
  await app.setVisible(true);
  await app.grant();
  await app.grantWake(0); // the stale request answers first
  await app.grantWake(1); // then the current one
  assert.equal(app.heldLocks(), 1, 'one lock held');
  assert.ok(app.env.wakeLocks[0].released && !app.env.wakeLocks[1].released, 'the current lock is the one kept');
});

test('app: a stale wake lock granted late is released; the current one is kept', async () => {
  const app = await boot();
  app.env.wakeManual = true;
  await startTuner(app);
  await app.setVisible(false);
  await app.setVisible(true);
  await app.grant();
  await app.grantWake(1); // the current request
  await app.grantWake(0); // the stale one, late
  assert.equal(app.heldLocks(), 1, 'one lock held');
  assert.ok(!app.env.wakeLocks[0].released && app.env.wakeLocks[1].released, 'the stale lock was released');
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

// Claim (README): a confirmed string confirms again after it moves more
// than 5 cents away and comes back into tune, not after moving less.
for (const [away, again] of [
  [8, true],
  [4, false],
]) {
  test(`app: a confirmed string ${away} cents out and back in tune ${again ? 'confirms again' : 'does not confirm again'}`, async () => {
    const app = await startTuner(await boot());
    app.env.tone = STRINGS[1].freq;
    let t = app.frames(1000, 1500);
    assert.equal(app.env.vibrations.length, 1);
    app.env.tone = STRINGS[1].freq * Math.pow(2, away / 1200);
    t = app.frames(t, 600);
    app.env.tone = STRINGS[1].freq;
    app.frames(t, 1500);
    assert.equal(app.env.vibrations.length, again ? 2 : 1);
  });
}

// Claim (README): a string played within about half a second of another one
// stopping is confirmed about a second after it is shown (1.0 to 1.1 s);
// after a longer pause, half a second after it is shown (0.5 to 0.55 s).
// The old tone stops, then `gap` ms of silence, then the new string (no
// overlap). The boundary is HOLD_MS in app.js (the last reading is kept that
// long): gaps up to 600 ms are under it, 800 ms and more over it; the band
// between is not asserted. Every ordered pair at 15, 30 and 60 fps.
const HOLD_MS = Number(/^const HOLD_MS = (\d+);/m.exec(readFileSync(new URL('../app.js', import.meta.url), 'utf8'))[1]);
const NEAR_GAPS = [0, 300, 600];
const PAUSE_GAPS = [800, 2000];
test('app: the switch gaps fall on the stated sides of HOLD_MS', () => {
  assert.ok(Math.max(...NEAR_GAPS) < HOLD_MS && Math.min(...PAUSE_GAPS) > HOLD_MS, `HOLD_MS ${HOLD_MS}`);
});
for (const gap of [...NEAR_GAPS, ...PAUSE_GAPS]) {
  const [low, high] = gap < HOLD_MS ? [1000, 1100] : [500, 550];
  test(`app: a string played ${gap} ms after a ticked one stopped confirms ${low / 1000} to ${high / 1000} s after it is shown, every pair`, async () => {
    let cases = 0;
    for (const fps of [15, 30, 60]) {
      for (let a = 0; a < STRINGS.length; a++) {
        for (let b = 0; b < STRINGS.length; b++) {
          if (a === b) continue;
          const app = await startTuner(await boot());
          app.env.tone = STRINGS[a].freq;
          let t = app.frames(0, 1500, fps);
          assert.equal(app.env.vibrations.length, 1, `${STRINGS[a].name} confirmed`);
          let shown = null;
          let confirmed = null;
          app.onFrame = (time) => {
            if (shown === null && app.el('stringLabel').textContent.endsWith(STRINGS[b].name)) shown = time;
            if (confirmed === null && app.env.vibrations.length === 2) confirmed = time;
          };
          app.env.tone = null;
          if (gap > 0) t = app.frames(t, gap, fps);
          app.env.tone = STRINGS[b].freq;
          app.frames(t, 2500, fps);
          const delay = confirmed - shown;
          assert.ok(shown !== null && confirmed !== null && delay >= low && delay <= high, `${STRINGS[a].name}>${STRINGS[b].name} ${fps} fps: ${delay} ms`);
          cases++;
        }
      }
    }
    assert.equal(cases, 90);
  });
}
