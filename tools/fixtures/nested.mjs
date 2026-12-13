// A test file that runs the runner on the spin fixture (a runner inside a
// runner's group), for the runner's own tests. Kept outside test/.
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const runner = fileURLToPath(new URL('../run-tests.mjs', import.meta.url));
const spin = fileURLToPath(new URL('./spin.mjs', import.meta.url));
const env = { ...process.env, RUN_TESTS_GROUP_FILE: process.env.INNER_GROUP_FILE };
delete env.NODE_TEST_CONTEXT; // a fresh test run, not part of this one
const inner = spawn(process.execPath, [runner, '--wall=60000', spin], { env, stdio: 'ignore' });
inner.on('exit', (code) => process.exit(code ?? 1));
