import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const tool = (path) => fileURLToPath(new URL(`../tools/${path}`, import.meta.url));
const RUNNER = tool('run-tests.mjs');
const SPIN = tool('fixtures/spin.mjs');
const NESTED = tool('fixtures/nested.mjs');
const GRACE_MS = 2000; // the runner's SIGTERM-to-SIGKILL grace
const MARGIN_MS = 1500;
const HARD_MS = 20000; // each test's own outer limit

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// True while a process (pid > 0) or process group (pid < 0) has a live
// member. EPERM: dead but not yet reaped (macOS), so not alive.
function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if (err.code === 'ESRCH' || err.code === 'EPERM') return false;
    throw err;
  }
}

async function until(check, ms, what) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(20);
  }
}

const readPid = (file) => (existsSync(file) ? Number(readFileSync(file, 'utf8')) || 0 : 0);

// Runs `body` with a temp folder and a hard outer timer; afterwards kills
// every pid and group it recorded and removes the folder.
async function withRun(body) {
  const dir = mkdtempSync(join(tmpdir(), 'run-tests-'));
  const pids = [];
  let hard;
  try {
    await Promise.race([
      body(dir, pids),
      new Promise((_, reject) => {
        hard = setTimeout(() => reject(new Error(`still running after ${HARD_MS} ms`)), HARD_MS);
      }),
    ]);
  } finally {
    clearTimeout(hard);
    for (const pid of pids) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // already gone
      }
    }
    rmSync(dir, { recursive: true, force: true });
  }
}

// Starts the runner on `file`; records its pid. Resolves `exited` with the
// exit code.
function startRunner(dir, pids, file, wall) {
  const env = {
    ...process.env,
    RUN_TESTS_GROUP_FILE: join(dir, 'group'),
    INNER_GROUP_FILE: join(dir, 'inner-group'),
    SPIN_PID_FILE: join(dir, 'spin'),
  };
  delete env.NODE_TEST_CONTEXT; // the runner's `node --test` is a fresh run
  const runner = spawn(process.execPath, [RUNNER, `--wall=${wall}`, file], { env, stdio: 'ignore' });
  pids.push(runner.pid);
  const exited = new Promise((resolve) => runner.on('exit', (code, signal) => resolve({ code, signal })));
  return { runner, exited };
}

// Waits for the spin fixture to start; records the groups and its pid.
async function spinning(dir, pids, nested) {
  const files = ['group', 'spin', ...(nested ? ['inner-group'] : [])].map((f) => join(dir, f));
  await until(() => files.every((f) => readPid(f) > 0), 10000, 'the spin fixture');
  const [group, spin, inner] = files.map(readPid);
  pids.push(-group, spin, ...(inner ? [-inner] : []));
  return { group, spin, inner };
}

// Claim (README): the runner stops the test run and the processes in its
// group on a time limit or a signal.
test('run-tests: a test stuck in a loop is stopped at the wall limit, with its group', { timeout: HARD_MS + 5000 }, async (t) => {
  await withRun(async (dir, pids) => {
    const start = Date.now();
    const { exited } = startRunner(dir, pids, SPIN, 1500);
    const { group, spin } = await spinning(dir, pids, false);
    const { code } = await exited;
    const ms = Date.now() - start;
    t.diagnostic(`exit ${code} after ${ms} ms`);
    assert.equal(code, 124);
    assert.ok(ms >= 1500 && ms < 1500 + GRACE_MS + MARGIN_MS, `took ${ms} ms`);
    await until(() => !alive(spin) && !alive(-group), 2000, 'the group to go');
  });
});

for (const [signal, number] of [['SIGTERM', 15], ['SIGINT', 2]]) {
  test(`run-tests: ${signal} to a runner running a runner stops both groups and the inner spin`, { timeout: HARD_MS + 5000 }, async (t) => {
    await withRun(async (dir, pids) => {
      const { runner, exited } = startRunner(dir, pids, NESTED, 60000);
      const { group, spin, inner } = await spinning(dir, pids, true);
      await sleep(500);
      const sent = Date.now();
      runner.kill(signal);
      const { code } = await exited;
      await until(() => !alive(spin) && !alive(-inner) && !alive(-group), 1000, 'the groups to go');
      const ms = Date.now() - sent;
      t.diagnostic(`exit ${code}; spin and both groups gone ${ms} ms after ${signal}`);
      assert.equal(code, 128 + number);
      assert.ok(ms < GRACE_MS + MARGIN_MS, `took ${ms} ms`);
    });
  });
}

// Claim (README): if the runner itself is killed (SIGKILL), every node
// process of the run ends by itself.
test('run-tests: when the runner is SIGKILLed, the watchdog ends its test group', { timeout: HARD_MS + 5000 }, async (t) => {
  await withRun(async (dir, pids) => {
    const { runner, exited } = startRunner(dir, pids, SPIN, 60000);
    const { group, spin } = await spinning(dir, pids, false);
    await sleep(300);
    const sent = Date.now();
    runner.kill('SIGKILL');
    await exited;
    await until(() => !alive(spin) && !alive(-group), 2000, 'the watchdog');
    t.diagnostic(`spin and group gone ${Date.now() - sent} ms after SIGKILL`);
  });
});
