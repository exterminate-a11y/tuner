import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSmoother } from '../pitch.js';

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

// Claim (pitch.js): the time constant is in milliseconds, so it behaves the
// same at 60 or 120 frames per second.
for (const fps of [60, 120]) {
  test(`smoother at ${fps} fps: a step settles within 2 cents in 0.3 s and stays there`, () => {
    const s = createSmoother();
    const dt = 1000 / fps;
    let t = 0;
    for (; t < 1000; t += dt) s.update(-30, 2, t);
    const stepAt = t;
    let settledAt = null;
    for (; t < stepAt + 2000; t += dt) {
      const v = s.update(0, 2, t);
      if (Math.abs(v) <= 2) settledAt ??= t;
      else settledAt = null;
    }
    assert.ok(settledAt !== null && settledAt - stepAt <= 300, `settled after ${settledAt - stepAt} ms`);
  });

  test(`smoother at ${fps} fps: +-3 cent jitter wanders less than +-2 cents`, () => {
    const s = createSmoother();
    const rand = prng(fps);
    const dt = 1000 / fps;
    let worst = 0;
    for (let t = 0; t < 5000; t += dt) {
      const v = s.update(4 + (rand() * 6 - 3), 1, t);
      if (t >= 300) worst = Math.max(worst, Math.abs(v - 4));
    }
    assert.ok(worst < 2, `worst ${worst}`);
  });
}

// Claim (pitch.js): jumps to a new level when the median is more than
// JUMP_RESET_CENTS (50) from the smoothed value for JUMP_FRAMES (2) updates in
// a row, e.g. a pluck after hum or a re-pluck after a peg turn.
for (const fps of [60, 120]) {
  test(`smoother at ${fps} fps: a large jump on the same string settles within 2 cents in 0.3 s`, () => {
    for (const [from, to] of [
      [-283, -1],
      [-60, -1],
      [-55, -2],
      [45, 2],
      [-45, 0],
    ]) {
      const s = createSmoother();
      const dt = 1000 / fps;
      let t = 0;
      for (; t < 1000; t += dt) s.update(from, 0, t);
      const jumpAt = t;
      let settledAt = null;
      for (; t < jumpAt + 1000; t += dt) {
        const v = s.update(to, 0, t);
        if (Math.abs(v - to) <= 2) settledAt ??= t;
        else settledAt = null;
      }
      assert.ok(settledAt !== null && settledAt - jumpAt <= 300, `${from} -> ${to}: ${settledAt - jumpAt} ms`);
      // Jumps over JUMP_RESET_CENTS snap to the new level once confirmed
      // (value held while pending), well inside 0.1 s.
      if (Math.abs(to - from) > 50) assert.ok(settledAt - jumpAt <= 100, `${from} -> ${to}: ${settledAt - jumpAt} ms`);
    }
  });
}

// Claim (pitch.js): a re-pluck at a new level jumps there. In the app the
// analysis windows that straddle the pluck read values between the old and
// new level, so the step arrives as a ramp: 2 or 3 intermediate readings, or
// a ramp lasting one ~85 ms window. Both directions, every jump size.
for (const fps of [60, 120]) {
  test(`smoother at ${fps} fps: a re-pluck 40-80 cents away, through intermediate readings, settles within 2 cents in 0.25 s`, () => {
    const dt = 1000 / fps;
    const ramps = [2, 3, Math.round(85 / dt)];
    const slow = [];
    let worst = 0;
    for (const jump of [40, 45, 50, 55, 60, 65, 80]) {
      for (const sign of [1, -1]) {
        for (const ramp of ramps) {
          const from = -sign * (jump / 2) - 1;
          const to = from + sign * jump;
          const s = createSmoother();
          let t = 0;
          for (; t < 1000; t += dt) s.update(from, 1, t);
          const pluckAt = t;
          for (let i = 1; i <= ramp; i++, t += dt) s.update(from + ((to - from) * i) / (ramp + 1), 1, t);
          let settledAt = null;
          for (; t < pluckAt + 1500; t += dt) {
            const v = s.update(to, 1, t);
            if (Math.abs(v - to) <= 2) settledAt ??= t;
            else settledAt = null;
          }
          const ms = settledAt === null ? Infinity : settledAt - pluckAt;
          worst = Math.max(worst, ms);
          if (!(ms <= 250)) slow.push(`${from} -> ${to} via ${ramp}: ${ms} ms`);
        }
      }
    }
    assert.deepEqual(slow, [], `worst ${worst} ms`);
  });
}

// Claim (pitch.js): a burst of 2 stray readings does not move the needle.
for (const fps of [60, 120]) {
  test(`smoother at ${fps} fps: a 2-frame burst of +45, +100 or +1200 cents moves the needle less than 2 cents`, () => {
    for (const burst of [45, 100, 1200]) {
      const s = createSmoother();
      const dt = 1000 / fps;
      let t = 0;
      for (; t < 1000; t += dt) s.update(0, 3, t);
      let worst = 0;
      for (let i = 0; i < 2; i++, t += dt) worst = Math.max(worst, Math.abs(s.update(burst, 3, t)));
      for (let i = 0; i < 60; i++, t += dt) worst = Math.max(worst, Math.abs(s.update(0, 3, t)));
      assert.ok(worst < 2, `+${burst}: needle reached ${worst}`);
    }
  });

  // Claim (pitch.js): vibrato up to about +-45 cents never triggers a jump.
  // A jump would show as a frame-to-frame step near the full swing and a
  // peak near the vibrato depth; the smoothed needle stays well inside both.
  test(`smoother at ${fps} fps: +-35 and +-45 cent vibrato at 5 Hz never jumps`, () => {
    for (const depth of [35, 45]) {
      const s = createSmoother();
      const dt = 1000 / fps;
      let prev = null;
      let step = 0;
      let peak = 0;
      for (let t = 0; t < 3000; t += dt) {
        const v = s.update(depth * Math.sin((2 * Math.PI * 5 * t) / 1000), 4, t);
        if (t > 300) {
          if (prev !== null) step = Math.max(step, Math.abs(v - prev));
          peak = Math.max(peak, Math.abs(v));
        }
        prev = v;
      }
      assert.ok(step < 12, `+-${depth}: largest step ${step}`);
      assert.ok(peak < depth * 0.6, `+-${depth}: peak ${peak}`);
    }
  });
}

test('smoother: one stray reading far off does not move the needle', () => {
  const s = createSmoother();
  let t = 0;
  for (; t < 1000; t += 16) s.update(1, 2, t);
  const v = s.update(80, 2, t);
  assert.ok(Math.abs(v - 1) < 0.5, `after the stray reading: ${v}`);
  t += 16;
  assert.ok(Math.abs(s.update(1, 2, t) - 1) < 0.5);
});

test('smoother: the first reading after creation is passed through unchanged', () => {
  assert.equal(createSmoother().update(-17.25, 0, 5), -17.25);
});

// Claim (pitch.js): restarts when the target string (key) changes.
test('smoother: restarts when the key changes, for every pair of keys', () => {
  for (let a = 0; a < 6; a++) {
    for (let b = 0; b < 6; b++) {
      if (a === b) continue;
      const s = createSmoother();
      for (let t = 0; t <= 500; t += 16) s.update(-40, a, t);
      assert.equal(s.update(12, b, 516), 12);
    }
  }
});

// Claim (pitch.js): restarts after a gap of more than GAP_RESET_MS (250 ms).
test('smoother: restarts after a gap over 250 ms but not after a shorter one', () => {
  const s = createSmoother();
  for (let t = 0; t <= 500; t += 20) s.update(-40, 3, t); // last update at 500
  assert.notEqual(s.update(10, 3, 500 + 250), 10);
  assert.equal(s.update(10, 3, 750 + 251), 10);
});

test('smoother: reset() makes the next reading pass through', () => {
  const s = createSmoother();
  for (let t = 0; t <= 500; t += 16) s.update(-40, 3, t);
  s.reset();
  assert.equal(s.update(7, 3, 520), 7);
});

test('smoother: time going backwards throws a RangeError', () => {
  const s = createSmoother();
  s.update(0, 0, 100);
  assert.throws(() => s.update(0, 0, 99), RangeError);
});
