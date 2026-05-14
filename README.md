# ATC Squelch

A Tampermonkey userscript that mutes the hiss between transmissions on LiveATC,
plus offline tooling for replaying captured streams through the gate logic.

![Squelch control panel overlaid on a LiveATC listen page](screenshots/panel.png)

## Install

1. Install [Tampermonkey](https://www.tampermonkey.net/) (Chrome / Edge / Firefox / Safari).
2. Open [`script/liveatc-squelch.user.js`](script/liveatc-squelch.user.js) and click **Raw** — Tampermonkey will prompt to install.
3. Open any LiveATC feed page (e.g. `https://www.liveatc.net/hlisten.php?mount=cyyz1_twr_south&icao=cyyz`) and click Listen. A panel appears bottom-right.

## Userscript

`script/liveatc-squelch.user.js` — Tampermonkey loads this on LiveATC's feed pages
(URLs matching `https://*.liveatc.net/hlisten.php*`). Floating panel bottom-right
with two main controls (Sensitivity, Tail) and an Advanced section.

How it works:
1. Patches `AudioContext.prototype.createMediaElementSource` so it can coexist
   with LiveATC's own peak meter, then routes any `source -> destination`
   connect through a gain node.
2. Tracks the noise floor as the rolling 50th-percentile of `>-30 dB` RMS
   samples over a 25 s window.
3. Opens the gate when instantaneous RMS exceeds `floor + Sensitivity`; closes
   when a peak-hold envelope (~15 dB/s release) stays below `floor + 1.5 dB`
   for `Tail` milliseconds.

## Offline simulator

`sim/simulate.mjs <audio.mp3> <out-prefix> [flags]`

Decodes audio to mono 22050 Hz PCM via ffmpeg, runs the exact same gate logic
frame-by-frame at 60 Hz, writes:

- `<out>.wav` — filtered audio (input multiplied by per-frame gate gain)
- `<out>.tsv` — per-frame trace: `t rms env floor openTh closeTh open gain`
- `<out>.json` — summary stats

Flags mirror the userscript settings (`--openOffset`, `--closeOffset`, `--hold`,
`--release`, `--envDecay`, `--attack`).

## Trace plotter

`sim/plot_trace.mjs <trace.tsv> [width]` — ASCII timeline showing the gate
state and RMS-vs-threshold density over time. Useful for visually diffing
two configurations.

## Spectral analyzer (experimental)

`sim/analyze_spectral.mjs <audio.mp3> [<out-prefix>]`

Per-frame FFT, then computes voice-band (80–250 Hz) RMS and the excess over
a slowly-tracked noise-band baseline. Emits a TSV with `t rms_full rms_voice
excess_db` and a JSON summary. Hypothesis from measurement: ATC speech has
+10–12 dB more energy in this band than the noise floor, while higher
frequencies are indistinguishable. Currently per-frame only — would need
the same hold/envelope smoothing to be production-quality.

## Hybrid simulator (experimental)

`sim/simulate_hybrid.mjs <audio.mp3> <out-prefix> [--useSpectral DB] [...]`

Same level-based gate as `simulate.mjs` plus an optional voice-band check:
`--useSpectral N` requires N dB of voice-band (80–250 Hz) excess over a
slowly-tracked baseline before the gate may open. Close logic stays
level/envelope only. Output columns add `voice voiceFloor excess`.

## Captures

`captures/` holds recorded streams. The 20-minute capture (`cytz4_20min.mp3`)
was pulled directly from the running Chrome page via a `fetch()` inside the
page plus a CDP-driven drain loop. The mp3 is the raw stream bytes — same
format LiveATC serves (32 kbps, 22050 Hz mono mp3).

### Running drain.mjs

`sim/drain.mjs [out.mp3]` connects to Chrome's remote-debugging endpoint at
`127.0.0.1:9222`, finds the LiveATC tab, and periodically calls
`window.__atcDrain()` to pull buffered stream bytes. Requires Chrome started
with `--remote-debugging-port=9222` and a page-side `__atcDrain` shim already
installed (the shim wraps `fetch()` of the underlying mp3 stream and buffers
bytes between drains). Default output is `captures/cytz4_fetch_<ISO>.mp3`.

## Environment

Set `FFMPEG=/path/to/ffmpeg` if it isn't on `PATH`. All simulator scripts
honor it.

## Re-running on a fresh capture

```sh
# Default settings (matches userscript defaults)
node sim/simulate.mjs captures/cytz4_20min.mp3 sim/runs/baseline

# Compare against alternative settings
node sim/simulate.mjs captures/cytz4_20min.mp3 sim/runs/tighter \
  --hold 500 --openOffset 4

# Visual diff
node sim/plot_trace.mjs sim/runs/baseline.tsv 120
node sim/plot_trace.mjs sim/runs/tighter.tsv 120
```

## License

[MIT](LICENSE). Bug reports: [issues](https://github.com/josangel555/atc_squelch_tampermokey/issues).
