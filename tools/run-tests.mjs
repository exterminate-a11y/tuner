// Runs `node --test` under a wall-clock limit. Node's own --test-timeout
// cannot stop a test stuck in a synchronous loop, so this runner starts the
// test run in its own process group and stops that group (SIGTERM, then
// SIGKILL after a grace period) when the limit passes or when this runner
// gets SIGINT, SIGTERM or SIGHUP. When the run ends it kills whatever is left
// in the group. Every node process of the run also loads tools/watchdog.mjs,
// which kills that process if this runner dies without cleaning up (SIGKILL).
// A test that moves its own processes out of the group (detached) and
// outside node is beyond its reach.
//
//   node tools/run-tests.mjs [--wall=MS] [node --test arguments...]
//
// The wall limit is TEST_WALL_MS or --wall=MS (default 200 s; the full suite
// takes about 25 to 57 s on a desktop, depending on load). Each test also gets --test-timeout.
// Exit code: the test run's; 124 when the wall limit was reached; 128 + n
// after signal n.
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';

const PER_TEST_MS = 120_000; // the slowest single test takes 13 to 33 s
const DEFAULT_WALL_MS = 200_000;
const GRACE_MS = 2_000; // SIGTERM first, SIGKILL this long after
const WATCHDOG = new URL('./watchdog.mjs', import.meta.url).href;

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

const env = {
  ...process.env,
  NODE_OPTIONS: `${process.env.NODE_OPTIONS || ''} --import=${WATCHDOG}`.trim(),
  RUN_TESTS_WATCH_PID: String(process.pid), // the watchdog's runner to watch
};
const child = spawn(process.execPath, ['--test', `--test-timeout=${PER_TEST_MS}`, ...passthrough], {
  detached: true, // its own process group, so the group can be stopped as one
  stdio: 'inherit',
  env,
});
// For the runner's own tests: where to record the group's id.
if (process.env.RUN_TESTS_GROUP_FILE) writeFileSync(process.env.RUN_TESTS_GROUP_FILE, String(child.pid));

// Signals every process in the test run's group. Returns false when none is
// left: ESRCH, or EPERM (macOS answers that for processes that are dead but
// not yet reaped).
function signalGroup(signal) {
  try {
    process.kill(-child.pid, signal);
    return true;
  } catch (err) {
    if (err.code !== 'ESRCH' && err.code !== 'EPERM') throw err;
    return false;
  }
}

// Stops the group: SIGTERM, then SIGKILL after the grace period, staying
// alive until the group is gone or killed, then exits with `code`.
let stopping = false;
function stop(code) {
  if (stopping) return;
  stopping = true;
  clearTimeout(wallTimer);
  signalGroup('SIGTERM');
  const deadline = Date.now() + GRACE_MS;
  const poll = setInterval(() => {
    if (Date.now() < deadline && signalGroup(0)) return;
    clearInterval(poll);
    signalGroup('SIGKILL');
    process.exit(code);
  }, 50);
}

const wallTimer = setTimeout(() => {
  console.error(`run-tests: wall limit of ${wallMs} ms reached; stopping the test run`);
  stop(124);
}, wallMs);

child.on('error', (err) => {
  console.error(`run-tests: could not start the test run: ${err.message}`);
  process.exit(1);
});
child.on('exit', (code, signal) => {
  if (stopping) return; // stop() exits once the group is gone
  clearTimeout(wallTimer);
  signalGroup('SIGKILL'); // anything the run left behind
  process.exit(code ?? (signal ? 1 : 0));
});

for (const [sig, number] of [['SIGHUP', 1], ['SIGINT', 2], ['SIGTERM', 15]]) {
  process.on(sig, () => stop(128 + number));
}
process.on('uncaughtException', (err) => {
  signalGroup('SIGKILL');
  console.error(err);
  process.exit(1);
});
process.on('exit', () => signalGroup('SIGKILL'));
