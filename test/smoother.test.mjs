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

// Claim (pitch.js): restarts when JUMP_FRAMES (2) readings in a row are more
// than JUMP_RESET_CENTS (40) from the smoothed value, e.g. hum before a pluck.
for (const fps of [60, 120]) {
  test(`smoother at ${fps} fps: a jump of over 40 cents on the same string settles within 2 cents in 0.3 s`, () => {
    for (const [from, to] of [
      [-283, -1],
      [-60, -1],
      [45, 2],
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
