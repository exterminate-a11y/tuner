// Detection ranges the app passes to detectPitch(); the tests use the same values.

// Auto mode: from just under a low E tuned down a whole step, and above
// 50/60 Hz mains hum, up to above a high E.
export const AUTO_RANGE = Object.freeze({ minFreq: 70, maxFreq: 400 });

// Locked mode: a locked string still reads this many semitones off.
export const LOCK_RANGE_SEMITONES = 8;
