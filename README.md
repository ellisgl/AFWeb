# AFWeb — Audio Filter Web

Draw time-varying **high-pass**, **low-pass**, **notch** and **band-pass** filters directly on an audio file's spectrogram, preview the result, A/B it, and export a WAV.

**Try it:** https://ellisgl.github.io/AFWeb/ (or [with the demo signal](https://ellisgl.github.io/AFWeb/#demo))

![AFWeb isolating a birdcall: three band-pass curves tracking the call's pitch, everything else cut](docs/screenshot.png)

No build step, no dependencies: open `index.html` in a browser (works from `file://`).
Open `index.html#demo` to start with a generated test signal and example curves.

## Using it

1. **Open audio…** (or drop a file on the window). Anything the browser can decode works: WAV, MP3, FLAC, OGG, M4A.
2. Add a filter (**+ High-pass / + Low-pass / + Notch**), then click on the spectrogram to place cutoff points.
   The points form a line; the cutoff follows it over time (interpolated on a log-frequency scale).
   A single point with "Hold first/last cutoff" on is a static filter for the whole file.
3. The filtered audio re-renders automatically (`auto`), or press **Apply**. Toggle **Original / Filtered** (or `B`) while playing to A/B.
4. **Export WAV** (16-bit PCM or 32-bit float). **Save / Load curves** stores the filters as JSON.

| Action | Control |
|---|---|
| Add point to selected filter | Click |
| Move point | Drag it |
| Freehand curve (replaces points under the stroke) | Shift + drag |
| Delete point | Right-click it, select it and press Del, or ✕ in its table row |
| Type exact values | Edit Time / Freq in the selected filter's point table (accepts `1:02.5`, `3.2k`); ↑/↓ nudge (time ±10 ms, freq ±1 Hz; Shift: ±100 ms / ±1 semitone); Esc reverts |
| Band width at a point (notch / band-pass) | Type it in the point table's **Width** column (empty = filter default), **Ctrl + drag** the point up/down, or select it and press `[` / `]` |
| Add point at a precise time | Move the playhead there, then **+ Add at playhead** (lands on the current line) |
| Select a filter | Click its line or its card |
| Zoom time / frequency | Wheel / Shift + wheel |
| Pan | Right- or middle-drag |
| Set play position | Click the time ruler under the plot |
| Play/pause · go to start · A/B · fit whole file in view · undo/redo | Space · Home · B · F · Ctrl+Z / Ctrl+Shift+Z |

## Isolating a call with harmonics (e.g. a birdcall)

1. **+ Band-pass**, then click 2+ points roughly along the *fundamental* across one call.
2. Set **Harmonics** to how many you see (fundamental + 3 harmonics = 4), then press **Track pitch**.
   The line snaps to the real pitch frame by frame (searching ±*Search* % around your line, using all
   harmonics together). The harmonic bands follow automatically at 2f, 3f, …, so you never draw them.
3. Repeat with one band-pass per call. Band-pass filters are *keep* filters: everything outside their bands is
   cut, including the time between calls. Use **Max cut** to leave some background instead of silence.
4. Tune **Width** (bandwidth at the fundamental; with *Widen band at higher harmonics* it's n × width at harmonic n).
   Each point can also have its own width (interpolated between points, kept when you re-run Track pitch), e.g. wide at a note's
   attack where the pitch swoops, narrow on the steady part. **Clear widths** puts every point back on the default.

Notches take the same **Harmonics** and **Track pitch** options, for *removing* a harmonic sound instead.
Tip: set Display → Analysis size to 8192 to see low, closely spaced harmonics more sharply.

## Filter parameters

- **Slope** (HP/LP): Butterworth-shaped magnitude, 6 dB/oct per order.
- **Width** (notch / band-pass): −3 dB bandwidth in Hz at the fundamental. **Sharpness**: order of the band shape.
- **Harmonics** (notch / band-pass): also apply the band at 2×, 3×, … the line's frequency.
- **Max cut**: attenuation floor in dB (e.g. 20 dB for a gentle reduction instead of full removal).

## How it works

`js/dsp.js` filters by STFT overlap-add: sqrt-Hann windows at 75 % overlap. For each frame it evaluates every curve at the frame's time, builds a zero-phase gain mask, and multiplies the spectrum by it. Stereo pairs share one complex FFT. With no active filters the output is bit-for-bit the input (to float precision).

The processing **FFT size** sets the trade-off: larger sizes give finer frequency resolution (narrow notches work better), smaller sizes track fast-moving cutoffs more closely.

Note: the browser decodes audio at the audio device's sample rate, so files at other rates are resampled on load and exported at that rate.

## License

[BSD 3-Clause](LICENSE)
