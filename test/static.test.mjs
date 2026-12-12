// Checks on the shipped files that back the README's privacy and offline claims.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';

const root = new URL('../', import.meta.url);
const read = (path) => readFileSync(new URL(path, root), 'utf8');

const html = read('index.html');
const manifest = JSON.parse(read('manifest.webmanifest'));
const sw = read('sw.js');

// Local files referenced by the page, its scripts (imports) and the manifest.
function referencedFiles() {
  const files = new Set();
  for (const m of html.matchAll(/\s(?:src|href)="([^"]+)"/g)) files.add(m[1]);
  const scripts = [...files].filter((f) => f.endsWith('.js'));
  for (let i = 0; i < scripts.length; i++) {
    for (const m of read(scripts[i]).matchAll(/^import .* from '\.\/([^']+)';$/gm)) {
      if (!files.has(m[1])) {
        files.add(m[1]);
        scripts.push(m[1]);
      }
    }
  }
  for (const icon of manifest.icons) files.add(icon.src);
  return files;
}

const precached = [...sw.matchAll(/^\s+'\.\/([^']*)',$/gm)].map((m) => m[1]);
const appFiles = ['index.html', ...referencedFiles(), 'sw.js'];

test('every referenced path is relative and exists', () => {
  const refs = referencedFiles();
  assert.ok(refs.size >= 8, [...refs].join(', '));
  for (const f of refs) {
    assert.ok(!/^(\/|[a-z]+:)/i.test(f), `${f} must be relative`);
    assert.ok(existsSync(new URL(f, root)), `${f} exists`);
  }
  assert.equal(manifest.start_url, './');
  assert.equal(manifest.scope, './');
  assert.equal(manifest.display, 'standalone');
});

// Claim (README): works offline after the first load. The service worker
// precaches every file the page uses.
test('the service worker precaches every file the page, scripts and manifest use', () => {
  assert.ok(precached.includes(''), "precaches './'");
  for (const f of referencedFiles()) assert.ok(precached.includes(f), `${f} is precached`);
  for (const f of precached) if (f) assert.ok(existsSync(new URL(f, root)), `${f} exists`);
});

test('the service worker precaches from the network, bypassing the HTTP cache', () => {
  assert.match(sw, /cache\.addAll\(ASSETS\.map\(\(u\) => new Request\(u, \{ cache: 'reload' \}\)\)\)/);
  assert.doesNotMatch(sw, /addAll\(ASSETS\)/);
  assert.match(sw, /const CACHE = 'tuner-v\d+';/);
});

// Every GitHub Pages project of an account shares one origin, so the
// service worker must only delete its own old caches.
test('the service worker deletes only its own old caches', () => {
  assert.match(sw, /keys\.filter\(\(k\) => \/\^tuner-v\\d\+\$\/\.test\(k\) && k !== CACHE\)/);
  // The pattern matches this app's cache names and nothing else.
  const own = new RegExp(sw.match(/keys\.filter\(\(k\) => \/(.+?)\/\.test\(k\)/)[1]);
  for (const k of ['tuner-v1', 'tuner-v4', 'tuner-v123']) assert.ok(own.test(k), k);
  for (const k of ['tuner-other', 'tuner-v1-extra', 'chorder-v1', 'tuner-', 'my-tuner-v1']) assert.ok(!own.test(k), k);
  assert.match(sw, /const CACHE = 'tuner-v\d+';/);
});

test('the manifest id is the app path, not the origin root', () => {
  assert.equal(manifest.id, '/tuner/');
});

// A changed precached file needs a new CACHE name, or installed copies keep
// the old file. test/precache-hashes.json records the hashes for the current
// CACHE; tools/precache-hashes.mjs rewrites it (and refuses without a bump).
test('no precached file changed without a CACHE bump', () => {
  const record = JSON.parse(read('test/precache-hashes.json'));
  const cache = sw.match(/^const CACHE = '([^']+)';$/m)[1];
  const files = [...new Set(precached.map((f) => f || 'index.html'))].sort();
  assert.deepEqual(Object.keys(record.hashes), files, 'the record lists exactly the precached files');
  const changed = files.filter(
    (f) => createHash('sha256').update(readFileSync(new URL(f, root))).digest('hex') !== record.hashes[f],
  );
  if (record.cache === cache) {
    assert.deepEqual(changed, [], `changed without a CACHE bump (sw.js still '${cache}'); bump it, then run node tools/precache-hashes.mjs`);
  } else {
    assert.fail(`CACHE is '${cache}' but the record is for '${record.cache}': run node tools/precache-hashes.mjs`);
  }
});

test('icons are PNGs of the size the manifest says', () => {
  for (const icon of manifest.icons) {
    const buf = readFileSync(new URL(icon.src, root));
    assert.equal(buf.subarray(1, 4).toString('ascii'), 'PNG', icon.src);
    const [w, h] = icon.sizes.split('x').map(Number);
    assert.equal(buf.readUInt32BE(16), w, icon.src);
    assert.equal(buf.readUInt32BE(20), h, icon.src);
  }
  const purposes = manifest.icons.map((i) => `${i.sizes} ${i.purpose}`);
  for (const p of ['192x192 any', '512x512 any', '512x512 maskable']) assert.ok(purposes.includes(p), p);
});

// Claim (README): no third-party content and a strict content security policy.
test('the page has a strict CSP and no inline script or style', () => {
  const csp = html.match(/http-equiv="Content-Security-Policy"\s+content="([^"]+)"/);
  assert.ok(csp, 'CSP meta tag present');
  const policy = csp[1];
  assert.match(policy, /default-src 'self'/);
  assert.match(policy, /script-src 'self'/);
  assert.match(policy, /style-src 'self'/);
  assert.doesNotMatch(policy, /unsafe|https?:|\*/);
  assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/, 'no inline <script>');
  assert.doesNotMatch(html, /<style|\sstyle=|\son[a-z]+=/i, 'no inline styles or handlers');
});

// Claims (README): no analytics, nothing stored, no network use except
// loading its own files. Scans every shipped file.
test('shipped files reference no outside URLs, storage or network APIs', () => {
  const banned = [
    /https?:\/\//,
    /\/\/[a-z0-9.-]+\.[a-z]{2,}\//i,
    /localStorage|sessionStorage|indexedDB|document\.cookie|cookieStore/,
    /XMLHttpRequest|sendBeacon|WebSocket|EventSource|RTCPeerConnection/,
    /@import|url\(\s*['"]?(?!data:)[a-z]+:/i,
  ];
  for (const f of [...new Set([...appFiles, 'style.css', 'manifest.webmanifest'])]) {
    if (f.endsWith('.png')) continue;
    const text = read(f);
    for (const re of banned) assert.doesNotMatch(text, re, `${f} matches ${re}`);
    if (f !== 'sw.js') assert.doesNotMatch(text, /\bfetch\(/, `${f} calls fetch`);
  }
  // The service worker only fetches same-origin GET requests.
  assert.match(sw, /req\.method !== 'GET' \|\| new URL\(req\.url\)\.origin !== self\.location\.origin\) return;/);
});
