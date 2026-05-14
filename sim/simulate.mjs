#!/usr/bin/env node
// Offline simulator for the LiveATC squelch userscript.
//
// Decodes an input audio file to mono 22050 Hz float32 PCM via ffmpeg, then
// runs the exact gate logic from the userscript frame-by-frame at the
// AudioContext's expected ~60 Hz rate. Emits:
//   <out>.wav    — filtered audio (gain-modulated by the gate)
//   <out>.tsv    — per-frame trace (time, rms, env, floor, openTh, closeTh, gate, gain)
//   <out>.json   — summary stats (transition count, % open time, etc.)
//
// Usage:
//   node simulate.mjs <input.mp3> [<out-prefix>] [--openOffset 3] [--hold 800] ...

import { spawn, spawnSync } from 'node:child_process';
import { createWriteStream, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, basename, extname, join } from 'node:path';

const FFMPEG = process.env.FFMPEG || 'ffmpeg';

// --- CLI ------------------------------------------------------------------
const args = process.argv.slice(2);
const positional = [];
const opts = {};
for (let i = 0; i < args.length; i++) {
  if (args[i].startsWith('--')) opts[args[i].slice(2)] = args[++i];
  else positional.push(args[i]);
}
if (!positional[0]) {
  console.error('usage: simulate.mjs <input> [<out-prefix>] [--openOffset N] [--closeOffset N] [--hold MS] [--release MS] [--envDecay DB_PER_SEC]');
  process.exit(2);
}
const inputPath = positional[0];
const outPrefix = positional[1] || join('sim_out', basename(inputPath, extname(inputPath)));
mkdirSync(dirname(outPrefix), { recursive: true });

// --- Settings (match v0.8.1 defaults) -------------------------------------
const settings = {
  openOffsetDb:        parseFloat(opts.openOffset  ?? 3.0),
  closeOffsetDb:       parseFloat(opts.closeOffset ?? 1.5),
  holdMs:              parseFloat(opts.hold        ?? 800),
  attackMs:            parseFloat(opts.attack      ?? 5),
  releaseMs:           parseFloat(opts.release     ?? 80),
  envReleaseDbPerSec:  parseFloat(opts.envDecay    ?? 15),
};
console.error('[sim] settings:', settings);

// --- Decode input to mono 22050 Hz f32 PCM via ffmpeg ---------------------
const probe = spawnSync(FFMPEG, ['-hide_banner', '-i', inputPath, '-f', 'null', '-'], { encoding: 'utf8' });
const durMatch = (probe.stderr || '').match(/Duration: (\d+):(\d+):(\d+\.\d+)/);
const inputDurationSec = durMatch
  ? (+durMatch[1]) * 3600 + (+durMatch[2]) * 60 + (+durMatch[3])
  : null;
console.error(`[sim] input duration: ${inputDurationSec?.toFixed(2)}s`);

const SR = 22050;
console.error('[sim] decoding to mono ' + SR + ' Hz f32le...');
const decode = spawn(FFMPEG, [
  '-hide_banner', '-loglevel', 'error',
  '-i', inputPath,
  '-ac', '1', '-ar', String(SR),
  '-f', 'f32le', '-c:a', 'pcm_f32le',
  '-',
], { stdio: ['ignore', 'pipe', 'inherit'] });

// Accumulate decoded PCM
const pcmChunks = [];
let pcmBytes = 0;
decode.stdout.on('data', (b) => { pcmChunks.push(b); pcmBytes += b.length; });
const decodeDone = new Promise((resolve, reject) => {
  decode.on('close', (code) => code === 0 ? resolve() : reject(new Error('ffmpeg exit ' + code)));
  decode.on('error', (err) => reject(new Error(
    err.code === 'ENOENT'
      ? `ffmpeg not found (looked for "${FFMPEG}"). Install it or set FFMPEG=<path>.`
      : 'ffmpeg spawn error: ' + err.message)));
});
await decodeDone;
const pcmBuf = Buffer.concat(pcmChunks, pcmBytes);
if (pcmBuf.length % 4 !== 0) {
  console.error(`[sim] WARNING: decoded PCM is not a multiple of 4 bytes (${pcmBuf.length}); truncating partial sample.`);
}
const pcm = new Float32Array(pcmBuf.buffer, pcmBuf.byteOffset, Math.floor(pcmBuf.length / 4));
console.error(`[sim] decoded ${pcm.length} samples (${(pcm.length / SR).toFixed(2)}s)`);

// --- Frame at "AudioContext rate" (60 Hz) ---------------------------------
// The browser pumps the analyser ~60 times per second via requestAnimationFrame.
// Each frame reads 2048 samples of the time-domain buffer (the FFT window size).
// We replicate that: every 1/60 s we look at the most recent 2048 samples.
const FPS = 60;
const FFT_SIZE = 2048;
const frameStepSamples = Math.round(SR / FPS); // 367 samples per frame at 22050/60

// --- Gate state (matches userscript) --------------------------------------
const state = {
  gateOpen: false,
  envDb: -120,
  floorDb: -20,
  lastEnvAboveAt: 0,
  hist: [],            // recent RMS samples for floor median
  framesSinceFloor: 0,
  gain: 0,             // current gate gain (0..1)
  // Ramp state for attack/release
  rampTarget: 0,       // 0 or 1
  rampStartGain: 0,
  rampStartT: 0,
  rampDurT: 0,
};

const FLOOR_HIST_CAP = 1500;     // ~25 s of frames at 60 fps
const FLOOR_PERCENTILE = 0.50;
const FLOOR_PUSH_THRESHOLD = -30;

function rmsOfFrame(start) {
  // Pad with zeros if at end
  let sum = 0, n = 0;
  for (let i = 0; i < FFT_SIZE; i++) {
    const idx = start + i;
    if (idx >= pcm.length) break;
    const v = pcm[idx];
    sum += v * v;
    n++;
  }
  if (n === 0) return -120;
  const r = Math.sqrt(sum / n);
  return r > 0 ? 20 * Math.log10(r) : -120;
}

function startRamp(target, attackMs, t) {
  state.rampStartGain = state.gain;
  state.rampTarget = target;
  state.rampStartT = t;
  state.rampDurT = attackMs / 1000;
}

function evalGain(t) {
  if (state.rampDurT <= 0) return state.rampTarget;
  const r = Math.min(1, (t - state.rampStartT) / state.rampDurT);
  return state.rampStartGain + (state.rampTarget - state.rampStartGain) * r;
}

const trace = [];
const filtered = new Float32Array(pcm.length);

const totalFrames = Math.floor(pcm.length / frameStepSamples);
console.error(`[sim] running ${totalFrames} frames…`);

for (let f = 0; f < totalFrames; f++) {
  // Frame timestamp (seconds)
  const t = f / FPS;
  const sampleStart = Math.max(0, f * frameStepSamples - FFT_SIZE + frameStepSamples);
  const rmsDb = rmsOfFrame(sampleStart);

  // Envelope follower
  const dt = 1 / FPS;
  const release = settings.envReleaseDbPerSec * dt;
  state.envDb = (rmsDb > state.envDb) ? rmsDb : Math.max(rmsDb, state.envDb - release);

  // Noise-floor (rolling median of >-30 dB samples)
  if (rmsDb > FLOOR_PUSH_THRESHOLD) {
    state.hist.push(rmsDb);
    if (state.hist.length > FLOOR_HIST_CAP) state.hist.shift();
  }
  if (state.framesSinceFloor++ >= 30 && state.hist.length >= 60) {
    state.framesSinceFloor = 0;
    const sorted = state.hist.slice().sort((a, b) => a - b);
    state.floorDb = sorted[Math.floor(sorted.length * FLOOR_PERCENTILE)];
  }
  // Upper clamp only — hist holds values >-30 by construction, so the lower
  // clamp is unreachable. Matches the userscript (don't drift).
  if (state.floorDb >  -5) state.floorDb =  -5;

  const openTh  = state.floorDb + settings.openOffsetDb;
  const closeTh = state.floorDb + settings.closeOffsetDb;
  const calibrated = state.hist.length >= 60;

  // Gate logic
  if (!state.gateOpen) {
    // Don't open until floor estimate has converged: with default floor=-20
    // and openOffset=3, real noise around -15 dB would punch through during
    // the first second otherwise.
    if (calibrated && rmsDb >= openTh) {
      state.gateOpen = true;
      state.lastEnvAboveAt = t;
      startRamp(1, settings.attackMs, t);
    }
  } else {
    if (state.envDb >= closeTh) {
      state.lastEnvAboveAt = t;
    } else if ((t - state.lastEnvAboveAt) * 1000 >= settings.holdMs) {
      state.gateOpen = false;
      startRamp(0, settings.releaseMs, t);
    }
  }
  // Current gain (interpolated through any ramp)
  state.gain = evalGain(t);

  trace.push([t, rmsDb, state.envDb, state.floorDb, openTh, closeTh, state.gateOpen ? 1 : 0, state.gain]);

  // Apply gain to output samples — linearly interpolate from last frame's gain
  // to this frame's gain so we don't get 60 Hz zipper noise on transitions.
  const from = f * frameStepSamples;
  const to = Math.min(pcm.length, from + frameStepSamples);
  const prev = state.lastGainApplied ?? 0;
  const span = to - from;
  for (let i = from; i < to; i++) {
    const a = span > 0 ? (i - from) / span : 1;
    filtered[i] = pcm[i] * (prev + (state.gain - prev) * a);
  }
  state.lastGainApplied = state.gain;
}

// --- Write outputs --------------------------------------------------------
const outWav = outPrefix + '.wav';
const outTsv = outPrefix + '.tsv';
const outJson = outPrefix + '.json';

// WAV header for 22050 Hz mono float32
function writeWav(path, samples) {
  const numSamples = samples.length;
  const byteLen = numSamples * 4;
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + byteLen, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(3, 20);            // format = float
  header.writeUInt16LE(1, 22);            // channels
  header.writeUInt32LE(SR, 24);
  header.writeUInt32LE(SR * 4, 28);
  header.writeUInt16LE(4, 32);
  header.writeUInt16LE(32, 34);
  header.write('data', 36);
  header.writeUInt32LE(byteLen, 40);
  const ws = createWriteStream(path);
  ws.write(header);
  ws.write(Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength));
  ws.end();
  return new Promise(r => ws.on('finish', r));
}
await writeWav(outWav, filtered);
console.error(`[sim] wrote filtered audio: ${outWav}`);

// TSV trace
const tsv = createWriteStream(outTsv);
tsv.write('t\trms\tenv\tfloor\topenTh\tcloseTh\topen\tgain\n');
for (const row of trace) tsv.write(row.map((v, i) => i === 0 ? v.toFixed(3) : (typeof v === 'number' ? v.toFixed(3) : v)).join('\t') + '\n');
tsv.end();
console.error(`[sim] wrote trace: ${outTsv}`);

// Stats
let transitions = 0;
let openFrames = 0;
let lastOpen = false;
for (const row of trace) {
  const isOpen = row[6] === 1;
  if (isOpen !== lastOpen) transitions++;
  if (isOpen) openFrames++;
  lastOpen = isOpen;
}
const summary = {
  input: inputPath,
  inputDurationSec,
  framesProcessed: trace.length,
  transitions,
  pctOpen: +(openFrames / trace.length * 100).toFixed(2),
  finalFloor: +state.floorDb.toFixed(2),
  settings,
};
writeFileSync(outJson, JSON.stringify(summary, null, 2));
console.error('[sim] summary:', summary);
