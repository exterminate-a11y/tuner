// Loaded into every node process of a test run (tools/run-tests.mjs adds it
// to NODE_OPTIONS). A worker thread checks every 200 ms that the runner is
// still alive; once it is gone (killed without cleaning up), the worker kills
// this process. A worker thread is used so it works even while the main
// thread is stuck in a synchronous loop.
import { Worker } from 'node:worker_threads';

const runner = Number(process.env.RUN_TESTS_WATCH_PID);
if (runner > 0) {
  const worker = new Worker(
    `
    const { workerData } = require('node:worker_threads');
    setInterval(() => {
      try {
        process.kill(workerData.runner, 0);
      } catch (err) {
        // ESRCH: gone. EPERM: dead but not yet reaped (macOS).
        if (err.code === 'ESRCH' || err.code === 'EPERM') process.kill(workerData.self, 'SIGKILL');
      }
    }, 200);
    `,
    { eval: true, workerData: { runner, self: process.pid } },
  );
  worker.unref(); // never keeps the process alive by itself
}
