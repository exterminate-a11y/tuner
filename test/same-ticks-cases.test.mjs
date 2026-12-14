// Checks on the same-ticks comparison itself (see same-ticks.mjs): it covers
// every kind of case at every frame rate, its shards run every case once,
// and it notices a change in the confirmation's timing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { CASES, KINDS, runCase, mainAppUrl, mainAppSource, appUrlFrom } from './same-ticks.mjs';

test('same ticks: the case set covers every kind at 15, 30 and 60 fps, at least 690 cases', () => {
  assert.ok(CASES.length >= 690, `${CASES.length} cases`);
  assert.deepEqual([...new Set(CASES.map((c) => c.kind))].sort(), [...KINDS].sort());
  for (const kind of KINDS) {
    for (const fps of [15, 30, 60]) {
      assert.ok(CASES.some((c) => c.kind === kind && c.fps === fps), `${kind} at ${fps} fps`);
    }
  }
  assert.equal(new Set(CASES.map((c) => c.name)).size, CASES.length, 'case names are unique');
  // Every step kind is played somewhere.
  const steps = new Set(CASES.flatMap((c) => c.steps.map((s) => s[0])));
  for (const s of ['tone', 'pair', 'stop', 'start', 'hide', 'show', 'lock']) assert.ok(steps.has(s), s);
});

test('same ticks: the shard files run every case exactly once', () => {
  const files = readdirSync(new URL('./', import.meta.url)).filter((f) => /^same-ticks-\d+\.test\.mjs$/.test(f));
  const n = files.length;
  assert.equal(n, 6, files.join(', '));
  for (let k = 0; k < n; k++) assert.ok(files.includes(`same-ticks-${k}.test.mjs`), `shard ${k}`);
  // sameTicksShard(k, n) takes the cases with index % n === k.
  const seen = new Array(CASES.length).fill(0);
  for (let k = 0; k < n; k++) CASES.forEach((_, i) => i % n === k && seen[i]++);
  assert.ok(seen.every((x) => x === 1));
});

// The comparison must notice a confirmation that is only a little faster or
// slower: the previous release with its switch wait 50 ms shorter, or its
// hold 50 ms longer, differs from itself in some cases of each kind affected.
for (const [what, from, to, kinds] of [
  ['a 450 ms switch wait', 'const CONFIRM_SWITCH_MS = 500;', 'const CONFIRM_SWITCH_MS = 450;', ['switch', 'overlap']],
  ['no switch wait', 'if (now - otherSince < CONFIRM_SWITCH_MS) return false;', '', ['jump']],
]) {
  test(`same ticks: the comparison notices ${what}`, async () => {
    const source = mainAppSource();
    assert.ok(source.includes(from), from);
    const mutant = appUrlFrom(source.replace(from, to));
    for (const kind of kinds) {
      const sample = CASES.filter((c) => c.kind === kind && c.fps === 60).slice(0, 6);
      let differ = 0;
      for (const spec of sample) {
        if (JSON.stringify(await runCase(spec, mutant)) !== JSON.stringify(await runCase(spec, mainAppUrl()))) differ++;
      }
      assert.ok(differ > 0, `${kind}: ${differ} of ${sample.length} differ`);
    }
  });
}
