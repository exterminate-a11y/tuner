// A test file stuck in a synchronous loop, for the runner's own tests. Kept
// outside test/ so the suite never picks it up. It records its pid in
// SPIN_PID_FILE (if set) and ends by itself after 30 s, so a failed test
// cannot leave it spinning for ever.
import { writeFileSync } from 'node:fs';

if (process.env.SPIN_PID_FILE) writeFileSync(process.env.SPIN_PID_FILE, String(process.pid));
const end = Date.now() + 30_000;
while (Date.now() < end) {
  // spin without yielding
}
