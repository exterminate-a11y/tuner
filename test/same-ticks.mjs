// "Same ticks as the previous release": plays one set of cases through the
// previous release's app.js (a byte-for-byte copy in
// test/fixtures/main-app.js.txt, release c160bb8; .txt so that node --test
// does not load it as a test file) and through this checkout's app.js, and
// records, per frame, when the vibration count or the ticked strings change,
// and a digest of everything shown (note, cents, string label, hint,
// message). The same-ticks-*.test.mjs files assert both are identical. This release changed only how it starts, stops and words its
// messages; the confirmation is the previous release's.
//
// The copy's SHA-256 is MAIN_APP_SHA256; to check it against the release,
// hash that release's app.js (for example from its source download).
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { boot, startTuner, settle, playCase } from './app-harness.mjs';
import { STRINGS } from '../pitch.js';

export const MAIN_APP_SHA256 = 'b8932f463da72ad4f7954c795943e7dfcace693933540690c6f70a93ed5843d2';
const root = new URL('../', import.meta.url);

// The previous release's app.js source, checked against MAIN_APP_SHA256.
export function mainAppSource() {
  const bytes = readFileSync(new URL('test/fixtures/main-app.js.txt', root));
  assert.equal(createHash('sha256').update(bytes).digest('hex'), MAIN_APP_SHA256, 'test/fixtures/main-app.js.txt is the release copy');
  return bytes.toString('utf8');
}

// An app.js source as a data: URL, its imports pointing at this checkout's
// pitch.js and config.js.
export function appUrlFrom(source) {
  for (const file of ['pitch.js', 'config.js']) {
    const from = `from './${file}'`;
    assert.ok(source.includes(from), from);
    source = source.replace(from, `from '${new URL(file, root).href}'`);
  }
  return `data:text/javascript,${encodeURIComponent(source)}`;
}

let mainUrl = null;
export function mainAppUrl() {
  return (mainUrl ??= appUrlFrom(mainAppSource()));
}

const hz = (s, cents = 0) => STRINGS[s].freq * 2 ** (cents / 1200);

// ---------------------------------------------------------------------------
// The cases. Each is a list of steps at one frame rate:
//   ['tone', hz | null, ms]   a pure tone (or silence) for ms
//   ['pair', spec]            a two-string case of app-harness.mjs (playCase)
//   ['stop'] / ['start']      tap Stop / tap Start (mic granted)
//   ['hide'] / ['show']       page hidden / shown again (mic granted)
//   ['lock', i]               tap string button i (lock it, or unlock it)

const FPS = [15, 30, 60];
export const KINDS = ['single', 'drift', 'switch', 'jump', 'overlap', 'overlap-mistuned', 'gap', 'stop-start', 'pause', 'lock'];

function buildCases() {
  const out = [];
  const add = (kind, name, fps, steps) => out.push({ kind, name: `${kind}: ${name} ${fps}fps`, fps, steps });

  // One string, in and out of tune (the band is 3 cents, re-arm 5), held,
  // gone idle and played again.
  for (const fps of FPS) {
    for (let s = 0; s < STRINGS.length; s++) {
      for (const c of [0, 2, -2.9, 3.5, -6, 15]) {
        add('single', `${STRINGS[s].name} ${c}c`, fps, [['tone', hz(s, c), 2500], ['tone', null, 1000], ['tone', hz(s, c), 1500]]);
      }
    }
  }
  // A string drifting out and back: beyond and within the re-arm distance.
  for (const fps of FPS) {
    for (const s of [0, 3, 5]) {
      add('drift', STRINGS[s].name, fps, [
        ['tone', hz(s), 1200],
        ['tone', hz(s, 8), 600],
        ['tone', hz(s), 1200],
        ['tone', hz(s, 4), 600],
        ['tone', hz(s), 1200],
        ['tone', hz(s, -20), 400],
        ['tone', hz(s), 1000],
      ]);
    }
  }
  // Clean switches between every ordered pair, the new string in or out of tune.
  for (const fps of FPS) {
    for (let a = 0; a < STRINGS.length; a++) {
      for (let b = 0; b < STRINGS.length; b++) {
        if (a === b) continue;
        for (const c of [0, 7]) add('switch', `${STRINGS[a].name}>${STRINGS[b].name} ${c}c`, fps, [['tone', hz(a), 1500], ['tone', hz(b, c), 2000]]);
      }
    }
  }
  // A brief jump to another string (k frames) and back.
  for (const fps of FPS) {
    const frames = fps === 60 ? [1, 2, 3, 10, 25, 30, 31, 40] : fps === 30 ? [1, 2, 14, 15, 16, 20] : [1, 2, 7, 8, 9];
    for (const k of frames) {
      add('jump', `A>D ${k} frames`, fps, [['tone', hz(1), 1500], ['tone', hz(2), (k * 1000) / fps], ['tone', hz(1), 1500]]);
    }
  }
  // Overlaps: the new string plucked while the old one rings (onset level in
  // dB against it), or the old one muted at the pluck; then out of tune.
  for (const fps of FPS) {
    const variants = fps === 60 ? [{ mute: true }, { onsetDb: 1 }, { onsetDb: 7 }, { onsetDb: 13 }] : [{ mute: true }, { onsetDb: 7 }];
    for (let a = 0; a < STRINGS.length; a++) {
      for (let b = 0; b < STRINGS.length; b++) {
        if (a === b) continue;
        for (const v of variants) add('overlap', `${STRINGS[a].name}>${STRINGS[b].name} ${v.mute ? 'muted' : `+${v.onsetDb}dB`}`, fps, [['pair', { a, b, ...v, fps }]]);
      }
    }
  }
  for (const fps of FPS) {
    for (const a of [5, 4]) {
      for (const b of [1, 0]) {
        for (const cents of [-15, -8, 8, 15]) {
          for (const onsetDb of [-3, 3]) {
            add('overlap-mistuned', `${STRINGS[a].name}>${STRINGS[b].name} ${cents}c ${onsetDb}dB`, fps, [['pair', { a, b, onsetDb, cents, fps }]]);
          }
        }
      }
    }
  }
  // A new string that stops and comes back.
  for (const fps of [...FPS, 120]) {
    for (const gap of [50, 100, 150, 300]) {
      add('gap', `D ${gap}ms`, fps, [['tone', hz(1), 1500], ['tone', hz(2), 200], ['tone', null, gap], ['tone', hz(2), 1500]]);
    }
  }
  // Stop and Start: ticks clear, and the confirmation starts over.
  for (const fps of FPS) {
    add('stop-start', 'after a tick', fps, [['tone', hz(1), 1500], ['stop'], ['start'], ['tone', hz(1), 1500]]);
    add('stop-start', 'while holding', fps, [['tone', hz(1), 300], ['stop'], ['start'], ['tone', hz(1), 1500]]);
    add('stop-start', 'during a switch', fps, [['tone', hz(1), 1500], ['tone', hz(2), 300], ['stop'], ['start'], ['tone', hz(2), 1500]]);
  }
  // A pause (page hidden and shown again): ticks are kept.
  for (const fps of FPS) {
    add('pause', 'after a tick', fps, [['tone', hz(1), 1500], ['hide'], ['show'], ['tone', hz(1), 1500], ['tone', hz(2), 1500]]);
    add('pause', 'while holding', fps, [['tone', hz(1), 300], ['hide'], ['show'], ['tone', hz(1), 1500]]);
    add('pause', 'during a switch', fps, [['tone', hz(1), 1500], ['tone', hz(2), 300], ['hide'], ['show'], ['tone', hz(2), 1500]]);
  }
  // Locked to one string, then back to auto.
  for (const fps of FPS) {
    add('lock', 'D locked, D then A, unlocked', fps, [['lock', 2], ['tone', hz(2), 1500], ['tone', hz(1), 1500], ['lock', 2], ['tone', hz(1), 1500]]);
    add('lock', 'A ticked, then D locked', fps, [['tone', hz(1), 1500], ['lock', 2], ['tone', hz(2, 2), 1500]]);
  }
  return out;
}

export const CASES = buildCases();

// Plays one case on a fresh app (app.js at appUrl, or this checkout's).
// Returns the change events ([time, vibrations, ticked strings], one entry
// per step, and a pair case's own result) and a digest of the display at
// every frame.
export async function runCase(spec, appUrl) {
  const app = await startTuner(await boot(appUrl ? { appUrl } : {}));
  const events = [];
  const hash = createHash('sha256');
  let last = '';
  let t = 0;
  const watch = (time) => {
    const ticked = app.stringButtons.flatMap((b, i) => (b.classes.has('tuned') ? [STRINGS[i].name] : [])).join(' ');
    const state = `${app.env.vibrations.length}|${ticked}`;
    if (state !== last) {
      events.push([time, app.env.vibrations.length, ticked]);
      last = state;
    }
    const shown = ['note', 'cents', 'stringLabel', 'hint', 'message'].map((id) => app.el(id).textContent);
    hash.update(`${time}|${shown.join('|')}\n`);
  };
  for (const s of spec.steps) {
    if (s[0] === 'tone') {
      app.env.signal = null;
      app.env.tone = s[1];
      app.onFrame = watch;
      t = app.frames(t, s[2], spec.fps);
    } else if (s[0] === 'pair') {
      // Plays from time 0 (the first step of its case).
      app.env.tone = null;
      events.push(['pair', playCase(app, s[1], STRINGS, watch)]);
    } else if (s[0] === 'stop' || s[0] === 'start') {
      app.el('start').click();
      await settle();
      if (s[0] === 'start') await app.grant();
    } else if (s[0] === 'hide' || s[0] === 'show') {
      await app.setVisible(s[0] === 'show');
      if (s[0] === 'show') await app.grant();
    } else if (s[0] === 'lock') {
      app.stringButtons[s[1]].click();
      await settle();
    }
    events.push([s[0], app.env.vibrations.length, app.running(), app.micOpen(), app.el('message').textContent]);
  }
  app.onFrame = null;
  return { events, display: hash.digest('hex') };
}

// Registers one test per case in shard k of n: the case's events and display
// with this checkout's app.js must equal those with the previous release's.
export function sameTicksShard(k, n) {
  for (const spec of CASES.filter((_, i) => i % n === k)) {
    test(`same ticks as the previous release: ${spec.name}`, async () => {
      const main = await runCase(spec, mainAppUrl());
      const now = await runCase(spec, null);
      assert.deepEqual(now, main);
    });
  }
}
