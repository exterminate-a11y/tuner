# Tuner

A small guitar tuner that runs in the browser and installs to the home screen.
Standard tuning only (E A D G B E, A4 = 440 Hz). Plain HTML, CSS and JavaScript:
no build step, no dependencies.

Live at https://exterminate-a11y.github.io/tuner/

## Use

1. Open the page in Chrome. To install it, use the menu › **Install app** (or
   **Add to Home screen**).
2. Tap **Start** and allow the microphone.
3. Play one string. The tuner shows the note, the string number and how many
   cents it is off. The needle turns green within ±3 cents; otherwise the arrow
   says which way to turn the peg (**▲ Tune up** when flat, **▼ Tune down** when
   sharp).
4. By default it picks the nearest string; a sound more than a semitone from
   every string is not shown as a reading. That covers 50/60 Hz mains hum
   itself, but hum overtones that fall near a string may still show. Tap a
   string button to lock onto that string (useful when a string is far off);
   tap it again or tap **Auto** to unlock.
   If the previous string is still ringing when you pluck the next one, the
   tuner shows one of the two strings that are sounding (the louder one once
   it is clearly louder) or nothing, never a third string. When the two are
   about as loud, or their overtones overlap, the reading can be off (a few
   cents for most pairs; up to about 40 cents for low E with D or G
   ringing), so let the other string die down (or mute it) for the final
   check.
   Low E with B or high E, and A with high E, are special: the higher string
   is an overtone of the lower one, so the lower string may be shown.
5. Hold a string in tune (within ±3 cents) for about half a second: the
   readout flashes once and the phone gives one short vibration (where the
   browser supports vibration). It does this once per time the string comes
   into tune; it can do so again after the string moves more than 5 cents
   away, another string is shown for half a second or more, or the note
   dies away. A string played within about half a second of another one
   stopping (or being muted) counts only once it has been shown for half a
   second, so it is confirmed about a second after it is shown (1.0 to
   1.1 s in the tests); after a longer pause (0.8 s or more in the tests),
   half a second after it is shown (0.5 to 0.55 s).
6. That string's button then shows a ✓. The ticks last until you tap Stop or
   Start again. A ticked string that later drifts out of tune keeps its tick.

While running, the tuner asks the browser to keep the screen on. If you switch
away from the app (or the screen turns off), it releases the microphone and
the screen lock, and picks up again when you come back. If it cannot, it
stops and Start works again. It says why when the microphone permission was
removed, and shows "Audio could not start. Tap Start to resume." when the
audio will not start without a tap; for any other failure (no microphone,
microphone busy, or the audio refusing to resume) it shows only "Tap Start
to resume."
Ticks are kept across such a pause. After the first visit the app also works
offline.

If the microphone or the audio cannot start when you tap Start, the tuner
says so in plain words (for example "Audio could not start. Tap Start to try
again."), never with an error code, and Start works again.

## How it works

`pitch.js` finds the period with YIN (cumulative mean normalised difference,
absolute threshold, parabolic interpolation) on a low-passed copy of a window
of about 85 ms. That settles the octave. It then measures each partial's
frequency from the spectrum and fits the string's inharmonicity, so it reports
the fundamental (partial 1) even when the upper partials run sharp or the
fundamental itself is weak (tested down to 40 dB below partial 2, with
partials 1 and 2 both 30 dB below partial 3, and through a steep low-cut). Two
strings sounding together share a lower period; if the period found has no
partial 1 of its own and either the pattern of two higher notes (no partial 2,
5 or 7) or a strong peak between its harmonics, it looks again for a shorter
period and takes the most periodic one, the louder note. If the fit then lands
far from a strong partial 1 while such a peak is present, another note's
partials got in and nothing is reported. A median plus exponential smoother
steadies the needle. On the synthetic test signals (every string, in tune and
up to ±45 cents off, with harmonics, inharmonicity up to B = 3e-4, bright
spectra, a high-passed fundamental, noise and a decaying envelope) the
detected pitch is within 1 cent.

## Tests

```sh
npm test
```

`npm test` runs the suite under a time-limited runner (`tools/run-tests.mjs`).
On its time limit or a signal it stops the test run and the processes in its
group; if the runner itself is killed, the run's node processes end by
themselves. A test that detaches its own processes is outside its reach.

Needs Node 22.2 or later. To regenerate the icons: `node tools/make-icons.mjs`.
`test/fixtures/main-app.js.txt` is a copy of the previous release's `app.js`
(c160bb8); the same-ticks tests play about 700 cases through it and through
the current `app.js` and check that both give the same ticks and vibrations
at the same times and show the same readings.

## Privacy

Microphone audio is analysed on the device and not sent anywhere. The app has
no analytics, loads nothing from other sites, stores nothing, and makes no
network requests except loading its own files. A strict Content Security
Policy enforces the "own files only" part in the browser.
