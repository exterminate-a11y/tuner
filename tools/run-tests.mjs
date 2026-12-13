// Runs `node --test` under a wall-clock limit. Node's own --test-timeout
// cannot stop a test stuck in a synchronous loop, so this runner starts the
// test run in its own process group and kills the whole group when the limit
// passes, when the run ends (in case a test left a process behind), or when
// this runner is itself interrupted or fails.
//
//   node tools/run-tests.mjs [--wall=MS] [node --test arguments...]
//
// The wall limit is TEST_WALL_MS or --wall=MS (default 100 s; the full suite
// takes about 25 to 30 s on a desktop). Each test also gets --test-timeout.
// Exit code: the test run's, or 124 when the wall limit was reached.
import { spawn } from 'node:child_process';

const PER_TEST_MS = 60_000; // the slowest single test takes 13 to 17 s
const DEFAULT_WALL_MS = 100_000;
const GRACE_MS = 2_000; // SIGTERM first, SIGKILL this long after

let wallMs = Number(process.env.TEST_WALL_MS || DEFAULT_WALL_MS);
const passthrough = [];
for (const arg of process.argv.slice(2)) {
  if (arg.startsWith('--wall=')) wallMs = Number(arg.slice('--wall='.length));
  else passthrough.push(arg);
}
if (!(Number.isFinite(wallMs) && wallMs > 0)) {
  console.error('run-tests: the wall limit must be a positive number of milliseconds');
  process.exit(2);
}

const child = spawn(process.execPath, ['--test', `--test-timeout=${PER_TEST_MS}`, ...passthrough], {
  detached: true, // its own process group, so the group can be killed as one
  stdio: 'inherit',
});
if (process.env.RUN_TESTS_REPORT_GROUP) console.error(`run-tests: group ${child.pid}`);

// Signals every process in the test run's group. A group already gone is
// fine (ESRCH), as is one whose processes are dead but not yet reaped (macOS
// answers EPERM for those).
function killGroup(signal) {
  try {
    process.kill(-child.pid, signal);
  } catch (err) {
    if (err.code !== 'ESRCH' && err.code !== 'EPERM') throw err;
  }
}

let timedOut = false;
const wallTimer = setTimeout(() => {
  timedOut = true;
  console.error(`run-tests: wall limit of ${wallMs} ms reached; stopping the test run`);
  killGroup('SIGTERM');
  setTimeout(() => {
    killGroup('SIGKILL');
    process.exit(124);
  }, GRACE_MS);
}, wallMs);

child.on('error', (err) => {
  console.error(`run-tests: could not start the test run: ${err.message}`);
  process.exit(1);
});
child.on('exit', (code, signal) => {
  clearTimeout(wallTimer);
  killGroup('SIGKILL'); // anything the run left behind
  if (timedOut) process.exit(124);
  process.exit(code ?? (signal ? 1 : 0));
});

for (const [sig, number] of [['SIGHUP', 1], ['SIGINT', 2], ['SIGTERM', 15]]) {
  process.on(sig, () => {
    killGroup('SIGKILL');
    process.exit(128 + number);
  });
}
process.on('uncaughtException', (err) => {
  killGroup('SIGKILL');
  console.error(err);
  process.exit(1);
});
process.on('exit', () => killGroup('SIGKILL'));
