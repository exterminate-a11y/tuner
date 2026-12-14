import { STRINGS, detectPitch, analyse, createSmoother, createTuneConfirm } from './pitch.js';
import { AUTO_RANGE, LOCK_RANGE_SEMITONES, IN_TUNE_CENTS } from './config.js';

const DISPLAY_LIMIT_CENTS = 50;
const CONFIRM_FLASH_MS = 400;
const CONFIRM_VIBRATE_MS = 40;
const RESUME_TIMEOUT_MS = 1500; // an AudioContext that will not run by then needs a tap
const HOLD_MS = 700; // keep showing the last reading this long after the sound stops
const MIN_FRAME_MS = 14; // analyse at most about 70 times a second
const SWITCH_FRAMES = 2; // in auto mode, a different string must be heard this many frames in a row
const CONFIRM_SWITCH_MS = 500; // auto mode: a new string counts for the confirmation once shown this long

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

let audio = null; // { ctx, stream, analyser, buf } while the mic is open
let wanted = false; // the user tapped Start and has not tapped Stop (survives a pause)
let openToken = 0; // bumped by every close: an open that finds it changed gives up
let openings = 0; // opens in progress
let locked = null; // index into STRINGS, or null for auto
const smoother = createSmoother();
const confirm = createTuneConfirm();
const tuned = new Set(); // strings confirmed in tune this session
let flashTimer = 0;
let rafId = 0;
let lastFrame = 0;
let lastHeard = 0;
let farSeen = 0; // last time a clear pitch far from every string was heard (auto mode)
let shownIndex = null; // string on display while a note is held
let pendingIndex = null; // auto mode: a different string heard ...
let pendingCount = 0; // ... this many frames in a row
let confirmIndex = null; // string the confirmation is following
let otherSince = -1; // auto mode: since when another string has been shown, or -1
let wakeLock = null;
let wakeLockPending = false;
let wakeLockToken = 0; // bumped by every release: a request that finds it changed is stale

// ---------------------------------------------------------------------------
// String buttons

const stringButtons = STRINGS.map((s, i) => {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'string';
  b.setAttribute('aria-pressed', 'false');
  b.setAttribute('aria-label', stringLabel(i));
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

function stringLabel(i) {
  const s = STRINGS[i];
  return `Lock to string ${s.number}, ${s.name}${tuned.has(i) ? ' (tuned)' : ''}`;
}

// Marks a string tuned (a check on its button) for the rest of the session.
function markTuned(index) {
  tuned.add(index);
  stringButtons[index].classList.add('tuned');
  stringButtons[index].setAttribute('aria-label', stringLabel(index));
}

function clearTuned() {
  tuned.clear();
  stringButtons.forEach((b, i) => {
    b.classList.remove('tuned');
    b.setAttribute('aria-label', stringLabel(i));
  });
}

// One flash of the readout and one short vibration (where supported).
function signalConfirmed() {
  ui.readout.classList.remove('confirmed');
  void ui.readout.offsetWidth; // restart the CSS animation
  ui.readout.classList.add('confirmed');
  clearTimeout(flashTimer);
  flashTimer = setTimeout(() => ui.readout.classList.remove('confirmed'), CONFIRM_FLASH_MS);
  if (typeof navigator.vibrate === 'function') {
    try {
      navigator.vibrate(CONFIRM_VIBRATE_MS);
    } catch {
      // No vibration available: the flash is enough.
    }
  }
}

function setLock(index) {
  locked = index;
  smoother.reset();
  resetConfirm();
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
    const smoothed = smoother.update(cents, index, now);
    showReading(index, smoothed);
    // Held in tune long enough: confirm once (decided on the unrounded value).
    if (followConfirm(index, now) && confirm.update(smoothed, index, now)) {
      markTuned(index);
      signalConfirmed();
    }
  } else {
    // A clear pitch that is no string in auto mode gets a hint, not a reading.
    if (pitch && locked === null) farSeen = now;
    holdOrIdle(now);
  }
  if (!lastHeard) showFarHint(farSeen > 0 && now - farSeen <= HOLD_MS);
}

// Whether this frame's reading goes to the confirmation. A different string
// (which re-arms it) is followed only once it has been shown for
// CONFIRM_SWITCH_MS: a brief jump to another string and back is skipped, so
// the same held note does not confirm twice.
function followConfirm(index, now) {
  if (confirmIndex === null || index === confirmIndex) {
    confirmIndex = index;
    otherSince = -1;
    return true;
  }
  if (otherSince < 0) otherSince = now;
  if (now - otherSince < CONFIRM_SWITCH_MS) return false;
  confirmIndex = index;
  otherSince = -1;
  return true;
}

function resetConfirm() {
  confirm.reset();
  confirmIndex = null;
  otherSince = -1;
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
  resetConfirm();
  showIdle(hint);
}

// Window of at least ~85 ms whatever the device sample rate (4096 at 48 kHz).
function windowSize(sampleRate) {
  let size = 4096;
  while (size < sampleRate * 0.085 && size < 32768) size *= 2;
  return size;
}

// The message for a failed Start. Never shows an error's name or text.
function micErrorText(err) {
  if (err === AUDIO_NOT_RUNNING) return 'Audio could not start. Tap Start to try again.';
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
      return 'Could not start the microphone. Tap Start to try again.';
  }
}

// Opens the mic and audio graph. Throws on failure, after undoing whatever it
// set up. Returns false, also after undoing, if it was superseded while
// waiting (Stop, Start again, or the page hidden: see openToken), whether it
// then succeeded or failed.
const SUPERSEDED = new Error('superseded');
const AUDIO_NOT_RUNNING = new Error('audio not running');

async function openAudio() {
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  const token = ++openToken;
  const current = () => token === openToken && wanted && document.visibilityState === 'visible';
  openings++;
  let ctx = null;
  let stream = null;
  try {
    // Create the AudioContext before any await, so a tap on Start lets it run.
    ctx = new AudioCtx();
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
      video: false,
    });
    if (!current()) throw SUPERSEDED; // undo quietly
    if (ctx.state !== 'running') {
      const running = ctx.resume().then(() => true);
      const late = new Promise((resolve) => setTimeout(() => resolve(false), RESUME_TIMEOUT_MS));
      if (!(await Promise.race([running, late]))) throw AUDIO_NOT_RUNNING;
      if (!current()) throw SUPERSEDED;
    }
    const analyser = ctx.createAnalyser();
    analyser.fftSize = windowSize(ctx.sampleRate);
    ctx.createMediaStreamSource(stream).connect(analyser);
    const opened = { ctx, stream, analyser, buf: new Float32Array(analyser.fftSize) };
    for (const track of stream.getAudioTracks()) {
      track.addEventListener('ended', () => {
        if (audio !== opened) return;
        if (document.visibilityState === 'hidden') {
          pause();
          return;
        }
        userStop();
        showMessage('The microphone was disconnected. Tap Start to try again.');
      });
    }
    audio = opened;
    return true;
  } catch (err) {
    if (stream) for (const track of stream.getTracks()) track.stop();
    if (ctx) ctx.close().catch(() => {});
    // An open that was superseded (Stop, Start again, or hidden) while it
    // waited has no say any more: whatever it failed with, it just gives up,
    // without touching the current state or the message.
    if (err === SUPERSEDED || !current()) return false;
    throw err;
  } finally {
    openings--;
  }
}

// Stops the mic and audio graph (if open) and cancels any open in progress.
function closeAudio() {
  openToken++;
  cancelAnimationFrame(rafId);
  if (audio) {
    for (const track of audio.stream.getTracks()) track.stop();
    audio.ctx.close().catch(() => {});
    audio = null;
  }
  releaseWakeLock();
}

function showRunning(running) {
  ui.start.textContent = running ? 'Stop' : 'Start';
  ui.start.classList.toggle('running', running);
}

// Opens audio and starts the frame loop; on failure goes back to the stopped
// state with Start enabled. `failText` gives the message for an error.
async function run(failText) {
  let ok;
  try {
    ok = await openAudio();
  } catch (err) {
    wanted = false;
    closeAudio();
    showRunning(false);
    goIdle('Tap Start, then play a string');
    showMessage(failText(err));
    return;
  }
  if (!ok) {
    // Superseded (Stop, or hidden). If the page has since become visible
    // again while this open was still pending, resume() skipped; do it now.
    if (document.visibilityState === 'visible') resume();
    return;
  }
  showRunning(true);
  goIdle('Play a string'); // also resets the smoother and the confirmation
  requestWakeLock();
  rafId = requestAnimationFrame(frame);
}

async function userStart() {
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
  wanted = true;
  clearTuned(); // a new session
  ui.start.disabled = true;
  showRunning(true);
  await run(micErrorText);
  ui.start.disabled = false;
}

function userStop() {
  wanted = false;
  closeAudio();
  clearTuned();
  showRunning(false);
  goIdle('Tap Start, then play a string');
}

// Page hidden: release the mic, audio and wake lock, but remember that the
// user wants to tune, so it resumes when the page is visible again.
function pause() {
  closeAudio();
  goIdle(wanted ? 'Paused' : 'Tap Start, then play a string');
}

function resume() {
  if (!wanted || audio || openings > 0) return;
  showMessage('');
  run((err) => {
    if (err && err.name === 'NotAllowedError') return micErrorText(err);
    if (err === AUDIO_NOT_RUNNING) return 'Audio could not start. Tap Start to resume.';
    return 'Tap Start to resume.';
  });
}

ui.start.addEventListener('click', () => (wanted ? userStop() : userStart()));

// ---------------------------------------------------------------------------
// Keep the screen on while tuning (where the browser supports it).

async function requestWakeLock() {
  if (!('wakeLock' in navigator) || wakeLock || wakeLockPending || document.visibilityState !== 'visible') return;
  const token = wakeLockToken;
  wakeLockPending = true;
  let lock = null;
  try {
    lock = await navigator.wakeLock.request('screen');
  } catch {
    // Refused (e.g. battery saver): the tuner still works, the screen may just dim.
  }
  // A request from before the last release (paused, stopped) has no say: it
  // must not clear a newer request's pending flag or take its place.
  if (token !== wakeLockToken) {
    if (lock) lock.release().catch(() => {});
    return;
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
  wakeLockToken++;
  wakeLockPending = false;
  if (wakeLock) wakeLock.release().catch(() => {});
  wakeLock = null;
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') {
    if (wanted) pause();
  } else {
    resume();
  }
});

// ---------------------------------------------------------------------------
// Offline support

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('./sw.js').catch((err) => {
    console.warn('Offline support unavailable:', err);
  });
}
