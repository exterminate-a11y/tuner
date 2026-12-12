import { STRINGS, detectPitch, analyse, createSmoother } from './pitch.js';

const IN_TUNE_CENTS = 3;
const DISPLAY_LIMIT_CENTS = 50;
const HOLD_MS = 700; // keep showing the last reading this long after the sound stops
const MIN_FRAME_MS = 14; // analyse at most about 70 times a second
const LOCK_RANGE_SEMITONES = 8; // a locked string still reads this far off
const AUTO_RANGE = { minFreq: 60, maxFreq: 400 };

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
let wakeLock = null;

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
  stringButtons.forEach((b, i) => b.setAttribute('aria-pressed', String(i === locked)));
  ui.auto.setAttribute('aria-pressed', String(locked === null));
  if (locked !== null && !lastHeard) showTarget(locked);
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

function showReading(index, cents) {
  showTarget(index);
  const shown = Math.max(-DISPLAY_LIMIT_CENTS, Math.min(DISPLAY_LIMIT_CENTS, cents));
  const inTune = Math.abs(cents) <= IN_TUNE_CENTS;
  // Decisions above use the unrounded value; rounding is for the text only.
  const rounded = Math.round(shown);
  const sign = rounded > 0 ? '+' : rounded < 0 ? '−' : '';
  ui.cents.textContent = `${sign}${Math.abs(rounded)} cents`;
  ui.needle.style.left = `${50 + (shown / DISPLAY_LIMIT_CENTS) * 50}%`;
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
  if (pitch) {
    const { index, cents } = analyse(pitch.freq, locked);
    lastHeard = now;
    showReading(index, smoother.update(cents, index, now));
  } else if (lastHeard && now - lastHeard > HOLD_MS) {
    lastHeard = 0;
    smoother.reset();
    showIdle('Play a string');
  }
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
      return 'Microphone access was blocked. Allow the microphone for this site (Chrome: lock icon › Permissions), then tap Start again.';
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
  // Create the AudioContext inside the tap, before any await, so Android lets it run.
  const ctx = new AudioCtx();
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
      video: false,
    });
  } catch (err) {
    ctx.close();
    ui.start.disabled = false;
    showMessage(micErrorText(err));
    return;
  }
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
  smoother.reset();
  lastHeard = 0;
  ui.start.disabled = false;
  ui.start.textContent = 'Stop';
  ui.start.classList.add('running');
  showIdle('Play a string');
  requestWakeLock();
  rafId = requestAnimationFrame(frame);
}

function stop() {
  if (!audio) return;
  cancelAnimationFrame(rafId);
  for (const track of audio.stream.getTracks()) track.stop();
  audio.ctx.close();
  audio = null;
  releaseWakeLock();
  ui.start.textContent = 'Start';
  ui.start.classList.remove('running');
  smoother.reset();
  lastHeard = 0;
  showIdle('Tap Start, then play a string');
}

ui.start.addEventListener('click', () => (audio ? stop() : start()));

// ---------------------------------------------------------------------------
// Keep the screen on while tuning (where the browser supports it).

async function requestWakeLock() {
  if (!('wakeLock' in navigator) || wakeLock || document.visibilityState !== 'visible') return;
  try {
    wakeLock = await navigator.wakeLock.request('screen');
    wakeLock.addEventListener('release', () => {
      wakeLock = null;
    });
  } catch {
    // Refused (e.g. battery saver): the tuner still works, the screen may just dim.
    wakeLock = null;
  }
}

function releaseWakeLock() {
  if (wakeLock) wakeLock.release().catch(() => {});
  wakeLock = null;
}

document.addEventListener('visibilitychange', () => {
  if (!audio || document.visibilityState !== 'visible') return;
  requestWakeLock();
  if (audio.ctx.state === 'suspended') audio.ctx.resume();
});

// ---------------------------------------------------------------------------
// Offline support

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('./sw.js').catch((err) => {
    console.warn('Offline support unavailable:', err);
  });
}
