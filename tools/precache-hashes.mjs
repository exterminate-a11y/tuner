// Records the SHA-256 of every file the service worker precaches, with the
// cache name, in test/precache-hashes.json. The static tests fail if a
// precached file changes without a new CACHE name in sw.js.
// Usage: bump CACHE in sw.js, then run: node tools/precache-hashes.mjs
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';

const root = new URL('../', import.meta.url);
const recordUrl = new URL('test/precache-hashes.json', root);

function currentState() {
  const sw = readFileSync(new URL('sw.js', root), 'utf8');
  const cache = sw.match(/^const CACHE = '([^']+)';$/m)[1];
  const files = [...sw.matchAll(/^\s+'\.\/([^']*)',$/gm)].map((m) => m[1] || 'index.html');
  const hashes = {};
  for (const f of [...new Set(files)].sort()) {
    hashes[f] = createHash('sha256').update(readFileSync(new URL(f, root))).digest('hex');
  }
  return { cache, hashes };
}

{
  const now = currentState();
  if (existsSync(recordUrl)) {
    const old = JSON.parse(readFileSync(recordUrl, 'utf8'));
    const changed = JSON.stringify(old.hashes) !== JSON.stringify(now.hashes);
    if (changed && old.cache === now.cache) {
      console.error(`Precached files changed but CACHE is still '${now.cache}'. Bump CACHE in sw.js first.`);
      process.exit(1);
    }
  }
  writeFileSync(recordUrl, JSON.stringify(now, null, 2) + '\n');
  console.log(`recorded ${Object.keys(now.hashes).length} files for ${now.cache}`);
}
