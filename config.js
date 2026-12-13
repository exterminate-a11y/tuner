// Settings shared by the app, pitch.js and the tests.

// Auto mode: from just under a low E tuned down a whole step, and above
// 50/60 Hz mains hum, up to above a high E.
export const AUTO_RANGE = Object.freeze({ minFreq: 70, maxFreq: 400 });

// Locked mode: a locked string still reads this many semitones off.
export const LOCK_RANGE_SEMITONES = 8;

// A reading within this many cents (on the unrounded value) counts as in tune:
// the needle turns green and the in-tune confirmation can fire.
export const IN_TUNE_CENTS = 3;
