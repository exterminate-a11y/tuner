import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTuneConfirm } from '../pitch.js';
import { IN_TUNE_CENTS } from '../config.js';

const HOLD_MS = 500; // CONFIRM_HOLD_MS in pitch.js
const REARM = 5; // REARM_CENTS in pitch.js

// Feeds `cents` (a number or a function of the frame index) on `key` from
// time `t0` for `ms` at `fps`; returns the times at which update() fired.
function feed(c, cents, key, t0, ms, fps) {
  const fired = [];
  const dt = 1000 / fps;
  const n = Math.round(ms / dt);
  for (let i = 0; i < n; i++) {
    const t = t0 + i * dt;
    if (c.update(typeof cents === 'function' ? cents(i) : cents, key, t)) fired.push(t);
  }
  return { fired, end: t0 + n * dt };
}

// Claim (pitch.js): fires exactly once per in-tune episode, after the
// reading has stayed within IN_TUNE_CENTS for CONFIRM_HOLD_MS.
for (const fps of [60, 120]) {
  test(`confirm at ${fps} fps: fires once, ${HOLD_MS} ms after a held note comes into tune, and not again while held`, () => {
    const c = createTuneConfirm();
    const { fired } = feed(c, 1.5, 2, 1000, 5000, fps);
    assert.equal(fired.length, 1);
    assert.ok(fired[0] - 1000 >= HOLD_MS && fired[0] - 1000 < HOLD_MS + 1000 / fps + 1e-9, `fired at +${fired[0] - 1000} ms`);
  });

  test(`confirm at ${fps} fps: in tune for only 400 ms does not fire`, () => {
    const c = createTuneConfirm();
    const a = feed(c, 0, 1, 0, 400, fps);
    const b = feed(c, 20, 1, a.end, 1000, fps);
    assert.deepEqual([...a.fired, ...b.fired], []);
  });

  test(`confirm at ${fps} fps: jitter between 2.5 and 4.5 cents never fires twice`, () => {
    const c = createTuneConfirm();
    // Alternating runs in and just out of the band (never beyond REARM).
    const pattern = (i) => [2.5, 2.9, 3.0, 3.6, 4.5, -3.2, -2.8][Math.floor(i / 40) % 7];
    const { fired } = feed(c, pattern, 0, 0, 10000, fps);
    assert.ok(fired.length <= 1, `fired ${fired.length} times`);
  });

  test(`confirm at ${fps} fps: re-fires after leaving beyond ${REARM} cents and coming back`, () => {
    const c = createTuneConfirm();
    const a = feed(c, 0, 3, 0, 800, fps);
    const b = feed(c, -12, 3, a.end, 200, fps);
    const d = feed(c, 1, 3, b.end, 800, fps);
    assert.equal(a.fired.length, 1);
    assert.equal(b.fired.length, 0);
    assert.equal(d.fired.length, 1);
  });

  test(`confirm at ${fps} fps: a string change or reset() re-arms; a gap restarts the wait`, () => {
    const c = createTuneConfirm();
    const a = feed(c, 0, 0, 0, 800, fps);
    const b = feed(c, 0, 1, a.end, 800, fps); // another string
    c.reset(); // the note went idle
    const d = feed(c, 0, 1, b.end + 100, 800, fps);
    assert.deepEqual([a.fired.length, b.fired.length, d.fired.length], [1, 1, 1]);
    // 300 ms in tune, a 300 ms gap (no updates), 300 ms in tune: no fire.
    const e = createTuneConfirm();
    const f = feed(e, 0, 4, 0, 300, fps);
    const g = feed(e, 0, 4, f.end + 300, 300, fps);
    assert.deepEqual([...f.fired, ...g.fired], []);
  });
}

// Boundaries (LS-19): the in-tune band edge, the hold time and the re-arm
// edge, swept over the whole cents range that matters, both signs.
test('confirm boundaries: fires iff |cents| <= IN_TUNE_CENTS held for exactly >= 500 ms', () => {
  let swept = 0;
  const edges = [0, IN_TUNE_CENTS - 1e-9, IN_TUNE_CENTS, IN_TUNE_CENTS + 1e-9];
  const values = [...edges];
  for (let c = 0; c <= 8; c += 0.125) values.push(c);
  for (const mag of values) {
    for (const sign of [1, -1]) {
      const cents = sign * mag;
      // exactly HOLD_MS after the first in-tune reading
      const c1 = createTuneConfirm();
      const r0 = c1.update(cents, 2, 1000);
      const r1 = c1.update(cents, 2, 1000 + HOLD_MS / 2);
      const r2 = c1.update(cents, 2, 1000 + HOLD_MS);
      assert.deepEqual([r0, r1, r2], [false, false, mag <= IN_TUNE_CENTS], `${cents} c at exactly ${HOLD_MS} ms`);
      // just under HOLD_MS
      const c2 = createTuneConfirm();
      c2.update(cents, 2, 1000);
      c2.update(cents, 2, 1000 + HOLD_MS / 2);
      assert.equal(c2.update(cents, 2, 1000 + HOLD_MS - 1e-6), false, `${cents} c just under ${HOLD_MS} ms`);
      swept++;
    }
  }
  assert.ok(values.includes(IN_TUNE_CENTS) && swept >= 2 * values.length);
});

test('confirm boundaries: re-arms iff the reading goes beyond REARM cents', () => {
  const values = [IN_TUNE_CENTS + 1e-9, 4, REARM - 1e-9, REARM, REARM + 1e-9, 6, 50];
  for (let c = 3; c <= 8; c += 0.25) values.push(c);
  for (const mag of values) {
    for (const sign of [1, -1]) {
      const c = createTuneConfirm();
      c.update(0, 5, 0);
      c.update(0, 5, HOLD_MS / 2);
      assert.equal(c.update(0, 5, HOLD_MS), true);
      c.update(sign * mag, 5, HOLD_MS + 20); // leave the band by mag
      c.update(0, 5, HOLD_MS + 40);
      c.update(0, 5, HOLD_MS + 40 + HOLD_MS / 2);
      const again = c.update(0, 5, HOLD_MS + 40 + HOLD_MS);
      assert.equal(again, mag > REARM, `left by ${sign * mag} c`);
    }
  }
});

test('confirm: time going backwards throws a RangeError', () => {
  const c = createTuneConfirm();
  c.update(0, 0, 100);
  assert.throws(() => c.update(0, 0, 99), RangeError);
});
