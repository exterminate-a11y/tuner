import { STRINGS, detectPitch, analyse, createSmoother } from './pitch.js';
import { AUTO_RANGE, LOCK_RANGE_SEMITONES } from './config.js';

const IN_TUNE_CENTS = 3;
const DISPLAY_LIMIT_CENTS = 50;
const HOLD_MS = 700; // keep showing the last reading this long after the sound stops
const MIN_FRAME_MS = 14; // analyse at most about 70 times a second
const SWITCH_FRAMES = 2; // in auto mode, a different string must be heard this many frames in a row

const $ = (id) => document.getElementById(id);
const ui = {
  readout: $('readout'),
  note: $('note'),
  stringLabel: $('stringLabel'),
  needle: $('needle'),
  cents: $('cents'),
  hint: $('hint'),
  message: $('message'),
  strings: $('strings'),
  auto: $('auto'),
  start: $('start'),
};

let audio = null; // { ctx, stream, analyser, buf } while running
let locked = null; // index into STRINGS, or null for auto
let smoother = createSmoother();
let rafId = 0;
let lastFrame = 0;
let lastHeard = 0;
let farSeen = 0; // last time a clear pitch far from every string was heard (auto mode)
let shownIndex = null; // string on display while a note is held
let pendingIndex = null; // auto mode: a different string heard ...
let pendingCount = 0; // ... this many frames in a row
let wakeLock = null;
let wakeLockPending = false;

// ---------------------------------------------------------------------------
// String buttons

const stringButtons = STRINGS.map((s, i) => {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'string';
  b.setAttribute('aria-pressed', 'false');
  b.setAttribute('aria-label', `Lock to string ${s.number}, ${s.name}`);
  const name = document.createElement('span');
  name.textContent = s.note;
  const num = document.createElement('span');
  num.className = 'num';
  num.textContent = String(s.number);
  b.append(name, num);
  b.addEventListener('click', () => setLock(locked === i ? null : i));
  ui.strings.append(b);
  return b;
});

ui.auto.addEventListener('click', () => setLock(null));

function setLock(index) {
  locked = index;
  smoother.reset();
  shownIndex = null;
  pendingIndex = null;
  pendingCount = 0;
  // A far-off hint no longer applies once the target changes.
  farSeen = 0;
  if (ui.hint.classList.contains('far')) {
    ui.hint.classList.remove('far');
    ui.hint.textContent = 'Play a string';
  }
  stringButtons.forEach((b, i) => b.setAttribute('aria-pressed', String(i === locked)));
  ui.auto.setAttribute('aria-pressed', String(locked === null));
  if (!lastHeard) {
    if (locked !== null) showTarget(locked);
    else {
      ui.note.textContent = '–';
      ui.stringLabel.textContent = 'Standard tuning';
    }
  }
}

function lockRange(index) {
  const f = STRINGS[index].freq;
  const k = Math.pow(2, LOCK_RANGE_SEMITONES / 12);
  return { minFreq: f / k, maxFreq: f * k };
}

// ---------------------------------------------------------------------------
// Display

function showTarget(index) {
  const s = STRINGS[index];
  ui.note.textContent = s.note;
  ui.stringLabel.textContent = `String ${s.number} · ${s.name}`;
}

// Cents text for the display. In tune is decided on the unrounded value; the
// text is then made to agree with it: one decimal below 10 cents, an
// out-of-tune value never shows as 3.0 or less, and beyond the scale it
// reads "> +50" / "< −50".
function centsText(cents, inTune) {
  const sign = (v) => (v > 0 ? '+' : v < 0 ? '−' : '');
  if (cents > DISPLAY_LIMIT_CENTS) return `> +${DISPLAY_LIMIT_CENTS} cents`;
  if (cents < -DISPLAY_LIMIT_CENTS) return `< −${DISPLAY_LIMIT_CENTS} cents`;
  let size = Math.abs(cents) < 10 ? Math.round(Math.abs(cents) * 10) / 10 : Math.round(Math.abs(cents));
  if (!inTune) size = Math.max(size, IN_TUNE_CENTS + 0.1);
  const digits = size < 10 ? 1 : 0;
  return `${size === 0 ? '' : sign(cents)}${size.toFixed(digits)} cents`;
}

function showReading(index, cents) {
  showTarget(index);
  const inTune = Math.abs(cents) <= IN_TUNE_CENTS;
  const shown = Math.max(-DISPLAY_LIMIT_CENTS, Math.min(DISPLAY_LIMIT_CENTS, cents));
  ui.cents.textContent = centsText(cents, inTune);
  ui.needle.style.left = `${50 + (shown / DISPLAY_LIMIT_CENTS) * 50}%`;
  ui.hint.classList.remove('far');
  ui.hint.textContent = inTune ? '✓ In tune' : cents < 0 ? '▲ Tune up' : '▼ Tune down';
  ui.readout.classList.toggle('in-tune', inTune);
  ui.readout.classList.remove('idle');
  stringButtons.forEach((b, i) => b.classList.toggle('heard', i === index));
}

function showIdle(hint) {
  ui.readout.classList.add('idle');
  ui.readout.classList.remove('in-tune');
  ui.cents.textContent = ' ';
  ui.hint.textContent = hint;
  stringButtons.forEach((b) => b.classList.remove('heard'));
}

function showMessage(text) {
  ui.message.textContent = text;
  ui.message.hidden = !text;
}

// ---------------------------------------------------------------------------
// Audio

function frame(now) {
  rafId = requestAnimationFrame(frame);
  if (now - lastFrame < MIN_FRAME_MS) return;
  lastFrame = now;
  const { ctx, analyser, buf } = audio;
  analyser.getFloatTimeDomainData(buf);
  const range = locked === null ? AUTO_RANGE : lockRange(locked);
  const pitch = detectPitch(buf, ctx.sampleRate, range);
  // In auto mode analyse() gives null for a pitch over a semitone from every
  // string (hum, noise between strings): treat it as no reading.
  const reading = pitch && analyse(pitch.freq, locked);
  if (reading) {
    const { index, cents } = reading;
    if (locked === null && shownIndex !== null && index !== shownIndex) {
      // A one-frame jump to another string is more likely a glitch in a
      // fading note than a new string: wait for it to repeat.
      pendingCount = index === pendingIndex ? pendingCount + 1 : 1;
      pendingIndex = index;
      if (pendingCount < SWITCH_FRAMES) {
        holdOrIdle(now);
        return;
      }
    }
    pendingIndex = null;
    pendingCount = 0;
    lastHeard = now;
    shownIndex = index;
    showReading(index, smoother.update(cents, index, now));
  } else {
    // A clear pitch that is no string in auto mode gets a hint, not a reading.
    if (pitch && locked === null) farSeen = now;
    holdOrIdle(now);
  }
  if (!lastHeard) showFarHint(farSeen > 0 && now - farSeen <= HOLD_MS);
}

// No usable reading this frame: keep the last one for HOLD_MS, then go idle.
function holdOrIdle(now) {
  if (lastHeard && now - lastHeard > HOLD_MS) goIdle('Play a string');
}

// While idle, says when a clear pitch is far from every string. The text is
// muted and small, the needle is hidden and no cents are shown; the previous
// note letter (if any) stays dimmed as in any idle state, so it does not look
// like a reading.
function showFarHint(far) {
  if (ui.hint.classList.contains('far') === far) return;
  ui.hint.classList.toggle('far', far);
  ui.hint.textContent = far ? 'Far from any string — tap one to lock' : 'Play a string';
}

function goIdle(hint) {
  lastHeard = 0;
  farSeen = 0;
  ui.hint.classList.remove('far');
  shownIndex = null;
  pendingIndex = null;
  pendingCount = 0;
  smoother.reset();
  showIdle(hint);
}

// Window of at least ~85 ms whatever the device sample rate (4096 at 48 kHz).
function windowSize(sampleRate) {
  let size = 4096;
  while (size < sampleRate * 0.085 && size < 32768) size *= 2;
  return size;
}

function micErrorText(err) {
  switch (err && err.name) {
    case 'NotAllowedError':
    case 'SecurityError':
      return "Microphone access is blocked. Allow it in Chrome's site settings for this page, or long-press the app icon › App info › Permissions.";
    case 'NotFoundError':
    case 'OverconstrainedError':
      return 'No microphone was found on this device.';
    case 'NotReadableError':
    case 'AbortError':
      return 'The microphone is busy or unavailable. Close other apps using it and try again.';
    default:
      return `Could not start the microphone (${(err && err.name) || 'unknown error'}).`;
  }
}

async function start() {
  showMessage('');
  if (!window.isSecureContext) {
    showMessage('The microphone needs a secure (https) page. Open the tuner from its https address.');
    return;
  }
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || !AudioCtx) {
    showMessage('This browser cannot use the microphone. Try a current version of Chrome.');
    return;
  }
  ui.start.disabled = true;
  let ctx = null;
  let stream = null;
  try {
    // Create the AudioContext inside the tap, before any await, so Android lets it run.
    ctx = new AudioCtx();
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
      video: false,
    });
    if (ctx.state === 'suspended') await ctx.resume();
    const analyser = ctx.createAnalyser();
    analyser.fftSize = windowSize(ctx.sampleRate);
    ctx.createMediaStreamSource(stream).connect(analyser);
    for (const track of stream.getAudioTracks()) {
      track.addEventListener('ended', () => {
        stop();
        showMessage('The microphone was disconnected. Tap Start to try again.');
      });
    }
    audio = { ctx, stream, analyser, buf: new Float32Array(analyser.fftSize) };
  } catch (err) {
    // Anything failing, before or after permission: undo what was set up.
    if (stream) for (const track of stream.getTracks()) track.stop();
    if (ctx) ctx.close().catch(() => {});
    audio = null;
    ui.start.disabled = false;
    showMessage(micErrorText(err));
    return;
  }
  ui.start.disabled = false;
  ui.start.textContent = 'Stop';
  ui.start.classList.add('running');
  goIdle('Play a string');
  requestWakeLock();
  rafId = requestAnimationFrame(frame);
}

function stop() {
  if (!audio) return;
  cancelAnimationFrame(rafId);
  for (const track of audio.stream.getTracks()) track.stop();
  audio.ctx.close().catch(() => {});
  audio = null;
  releaseWakeLock();
  ui.start.textContent = 'Start';
  ui.start.classList.remove('running');
  goIdle('Tap Start, then play a string');
}

ui.start.addEventListener('click', () => (audio ? stop() : start()));

// ---------------------------------------------------------------------------
// Keep the screen on while tuning (where the browser supports it).

async function requestWakeLock() {
  if (!('wakeLock' in navigator) || wakeLock || wakeLockPending || document.visibilityState !== 'visible') return;
  wakeLockPending = true;
  let lock = null;
  try {
    lock = await navigator.wakeLock.request('screen');
  } catch {
    // Refused (e.g. battery saver): the tuner still works, the screen may just dim.
  }
  wakeLockPending = false;
  if (!lock) return;
  // Stopped while the request was pending, or a lock is already held: let it go.
  if (!audio || wakeLock) {
    lock.release().catch(() => {});
    return;
  }
  wakeLock = lock;
  lock.addEventListener('release', () => {
    if (wakeLock === lock) wakeLock = null;
  });
}

function releaseWakeLock() {
  if (wakeLock) wakeLock.release().catch(() => {});
  wakeLock = null;
}

document.addEventListener('visibilitychange', () => {
  if (!audio || document.visibilityState !== 'visible') return;
  requestWakeLock();
  if (audio.ctx.state === 'suspended') audio.ctx.resume().catch(() => {});
});

// ---------------------------------------------------------------------------
// Offline support

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('./sw.js').catch((err) => {
    console.warn('Offline support unavailable:', err);
  });
}
