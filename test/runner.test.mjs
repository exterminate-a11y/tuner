import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const RUNNER = fileURLToPath(new URL('../tools/run-tests.mjs', import.meta.url));
const SPIN = fileURLToPath(new URL('../tools/fixtures/spin.mjs', import.meta.url));
const WALL_MS = 1500;
const GRACE_MS = 2000; // the runner's SIGTERM-to-SIGKILL grace
const HARD_MS = 15000; // this test's own outer limit

// Starts the runner on the endless-loop fixture. Resolves with the runner's
// exit code, the elapsed time and the test run's process group. An outer
// timer kills the runner (and the group, if known) so this test cannot hang.
function runSpin({ wallMs, afterGroup }) {
  const env = { ...process.env, RUN_TESTS_REPORT_GROUP: '1' };
  delete env.NODE_TEST_CONTEXT; // the runner's own `node --test` is a fresh run
  const start = Date.now();
  const runner = spawn(process.execPath, [RUNNER, `--wall=${wallMs}`, SPIN], { env, stdio: ['ignore', 'ignore', 'pipe'] });
  let group = null;
  let stderr = '';
  return new Promise((resolve, reject) => {
    const hard = setTimeout(() => {
      runner.kill('SIGKILL');
      if (group) gone(group) || process.kill(-group, 'SIGKILL');
      reject(new Error(`runner still running after ${HARD_MS} ms`));
    }, HARD_MS);
    runner.stderr.on('data', (chunk) => {
      stderr += chunk;
      const m = /run-tests: group (\d+)/.exec(stderr);
      if (m && group === null) {
        group = Number(m[1]);
        if (afterGroup) afterGroup(runner);
      }
    });
    runner.on('exit', (code, signal) => {
      clearTimeout(hard);
      resolve({ code, signal, ms: Date.now() - start, group, stderr });
    });
  });
}

// True when no process is left in the group.
function gone(group) {
  try {
    process.kill(-group, 0);
    return false;
  } catch (err) {
    if (err.code === 'ESRCH') return true;
    if (err.code === 'EPERM') return false; // dead but not yet reaped
    throw err;
  }
}

// Allows the system up to 2 s to reap the killed processes.
async function waitGone(group) {
  for (let i = 0; i < 100 && !gone(group); i++) await new Promise((r) => setTimeout(r, 20));
  return gone(group);
}

// Claim (README): the suite runs under a time-limited runner; a test stuck in
// an endless loop is stopped and its whole process group is gone.
test('run-tests: an endless test is stopped at the wall limit and its process group is gone', { timeout: HARD_MS + 5000 }, async (t) => {
  const r = await runSpin({ wallMs: WALL_MS });
  t.diagnostic(`exit ${r.code} after ${r.ms} ms`);
  assert.ok(r.group > 0, `no group reported: ${r.stderr}`);
  assert.equal(r.code, 124);
  assert.ok(r.ms < WALL_MS + GRACE_MS + 1500, `took ${r.ms} ms`);
  assert.ok(r.ms >= WALL_MS, `ended early, after ${r.ms} ms`);
  assert.ok(await waitGone(r.group), 'test process group still alive');
});

test('run-tests: SIGTERM to the runner mid-run ends it and its process group is gone', { timeout: HARD_MS + 5000 }, async (t) => {
  const r = await runSpin({
    wallMs: 60000,
    afterGroup: (runner) => setTimeout(() => runner.kill('SIGTERM'), 300),
  });
  t.diagnostic(`exit ${r.code} after ${r.ms} ms`);
  assert.ok(r.group > 0, `no group reported: ${r.stderr}`);
  assert.equal(r.code, 128 + 15);
  assert.ok(r.ms < 5000, `took ${r.ms} ms`);
  assert.ok(await waitGone(r.group), 'test process group still alive');
});
