#!/usr/bin/env node
// Hybrid simulator: RMS-based gate logic PLUS spectral voice-band check.
// OPEN requires:
//   rmsDb >= floor + openOffset   (level test)   AND
//   voiceExcessDb >= openExcess   (spectral test, optional via --useSpectral)
// CLOSE is level/envelope only (spectral could falsely close on noise that
// happens to have similar spectrum, so keep close-side simple).
//
// usage: simulate_hybrid.mjs <audio.mp3> <out-prefix> [--useSpectral 5] [--openOffset 3] [--hold 800] ...
import { spawn } from 'node:child_process';
import { createWriteStream, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, basename, extname } from 'node:path';

const FFMPEG = process.env.FFMPEG || 'ffmpeg';
const args = process.argv.slice(2);
const positional = [], opts = {};
for (let i = 0; i < args.length; i++) {
  if (args[i].startsWith('--')) opts[args[i].slice(2)] = args[++i];
  else positional.push(args[i]);
}
if (!positional[0]) { console.error('usage: simulate_hybrid.mjs <input> <out-prefix> [flags]'); process.exit(2); }
const inputPath = positional[0];
const outPrefix = positional[1] || `sim/runs/hybrid_${basename(inputPath, extname(inputPath))}`;
mkdirSync(dirname(outPrefix), { recursive: true });

const settings = {
  openOffsetDb:        parseFloat(opts.openOffset  ?? 3.0),
  closeOffsetDb:       parseFloat(opts.closeOffset ?? 1.5),
  holdMs:              parseFloat(opts.hold        ?? 800),
  attackMs:            parseFloat(opts.attack      ?? 5),
  releaseMs:           parseFloat(opts.release     ?? 80),
  envReleaseDbPerSec:  parseFloat(opts.envDecay    ?? 15),
  useSpectral:         parseFloat(opts.useSpectral ?? 0),  // dB excess required; 0 = pure RMS
};
console.error('[hybrid]', settings);

const SR = 22050, FPS = 60, FFT_SIZE = 2048;
const stride = Math.round(SR / FPS);

// --- Decode
const dec = spawn(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-i', inputPath, '-ac', '1', '-ar', String(SR), '-f', 'f32le', '-c:a', 'pcm_f32le', '-'], { stdio: ['ignore', 'pipe', 'inherit'] });
const bufs = []; let total = 0;
dec.stdout.on('data', b => { bufs.push(b); total += b.length; });
await new Promise((res, rej) => {
  dec.on('close', c => c === 0 ? res() : rej(new Error('ffmpeg ' + c)));
  dec.on('error', err => rej(new Error(
    err.code === 'ENOENT'
      ? `ffmpeg not found (looked for "${FFMPEG}"). Install or set FFMPEG=<path>.`
      : 'ffmpeg spawn error: ' + err.message)));
});
const buf = Buffer.concat(bufs, total);
if (buf.length % 4 !== 0) console.error(`[hybrid] WARNING: PCM length ${buf.length} not multiple of 4`);
const pcm = new Float32Array(buf.buffer, buf.byteOffset, Math.floor(buf.length / 4));
console.error(`[hybrid] decoded ${pcm.length} samples (${(pcm.length/SR).toFixed(1)}s)`);

// --- FFT
function fft(re, im) {
  const n = re.length;
  let j = 0;
  for (let i = 0; i < n - 1; i++) {
    if (i < j) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
    let k = n >> 1; while (k <= j) { j -= k; k >>= 1; } j += k;
  }
  for (let m = 2; m <= n; m <<= 1) {
    const half = m >> 1, phaseStep = -2 * Math.PI / m;
    for (let k = 0; k < n; k += m) for (let l = 0; l < half; l++) {
      const phase = phaseStep * l, c = Math.cos(phase), s = Math.sin(phase);
      const ie = k + l + half, ii = k + l;
      const re_t = re[ie]*c - im[ie]*s, im_t = re[ie]*s + im[ie]*c;
      re[ie] = re[ii] - re_t; im[ie] = im[ii] - im_t;
      re[ii] += re_t; im[ii] += im_t;
    }
  }
}
const win = new Float32Array(FFT_SIZE);
for (let i = 0; i < FFT_SIZE; i++) win[i] = 0.5 * (1 - Math.cos(2 * Math.PI * i / (FFT_SIZE - 1)));
const re_buf = new Float32Array(FFT_SIZE);
const im_buf = new Float32Array(FFT_SIZE);
const binHz = SR / FFT_SIZE;
const voiceLo = Math.max(1, Math.floor(80 / binHz));
const voiceHi = Math.min(FFT_SIZE/2 - 1, Math.ceil(250 / binHz));

// --- Gate state
const state = {
  gateOpen: false,
  envDb: -120,
  floorDb: -20,
  hist: [],
  framesSinceFloor: 0,
  lastEnvAboveAt: 0,
  voiceFloorDb: -50,
  voiceFloorInit: false,
  gain: 0,
  rampTarget: 0, rampStartGain: 0, rampStartT: 0, rampDurT: 0,
};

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
const totalFrames = Math.floor(pcm.length / stride);

for (let f = 0; f < totalFrames; f++) {
  const t = f / FPS;
  const start = Math.max(0, f * stride - FFT_SIZE + stride);

  // Time-domain RMS
  let sq = 0, n2 = 0;
  for (let i = 0; i < FFT_SIZE; i++) {
    const idx = start + i;
    if (idx < pcm.length) { const v = pcm[idx]; sq += v*v; n2++; }
  }
  const rms = n2 ? Math.sqrt(sq / n2) : 0;
  const rmsDb = rms > 0 ? 20 * Math.log10(rms) : -120;

  // FFT for voice band
  for (let i = 0; i < FFT_SIZE; i++) {
    const idx = start + i;
    re_buf[i] = idx < pcm.length ? pcm[idx] * win[i] : 0;
    im_buf[i] = 0;
  }
  fft(re_buf, im_buf);
  let bandPower = 0;
  for (let k = voiceLo; k <= voiceHi; k++) bandPower += re_buf[k]*re_buf[k] + im_buf[k]*im_buf[k];
  const voiceMag = Math.sqrt(bandPower) / (FFT_SIZE / 2);
  const voiceDb = voiceMag > 0 ? 20 * Math.log10(voiceMag) : -120;

  // Envelope (level)
  const dt = 1 / FPS;
  const release = settings.envReleaseDbPerSec * dt;
  state.envDb = (rmsDb > state.envDb) ? rmsDb : Math.max(rmsDb, state.envDb - release);

  // Floor tracker (median of >-30 dB)
  if (rmsDb > -30) {
    state.hist.push(rmsDb);
    if (state.hist.length > 1500) state.hist.shift();
  }
  if (state.framesSinceFloor++ >= 30 && state.hist.length >= 60) {
    state.framesSinceFloor = 0;
    const sorted = state.hist.slice().sort((a,b) => a - b);
    state.floorDb = sorted[Math.floor(sorted.length * 0.5)];
  }
  // Upper clamp only — see simulate.mjs.
  if (state.floorDb > -5) state.floorDb = -5;
  const calibrated = state.hist.length >= 60;

  // Voice-band floor (EMA when level says we're in noise)
  if (!state.voiceFloorInit) { state.voiceFloorDb = voiceDb; state.voiceFloorInit = true; }
  else if (rmsDb < state.floorDb + 2) {
    state.voiceFloorDb = 0.995 * state.voiceFloorDb + 0.005 * voiceDb;
  }
  const voiceExcess = voiceDb - state.voiceFloorDb;

  const openTh = state.floorDb + settings.openOffsetDb;
  const closeTh = state.floorDb + settings.closeOffsetDb;

  // Hybrid OPEN test
  const levelOpens = rmsDb >= openTh;
  const specOpens = settings.useSpectral <= 0 || voiceExcess >= settings.useSpectral;
  const wantsOpen = calibrated && levelOpens && specOpens;

  if (!state.gateOpen) {
    if (wantsOpen) {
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
  state.gain = evalGain(t);

  trace.push([t, rmsDb, state.envDb, state.floorDb, voiceDb, state.voiceFloorDb, voiceExcess, state.gateOpen ? 1 : 0, state.gain]);

  // Linearly interpolate gain across each frame's samples to avoid 60-Hz
  // zipper noise at gate transitions (matches simulate.mjs).
  const from = f * stride, to = Math.min(pcm.length, from + stride);
  const prev = state.lastGainApplied ?? 0;
  const span = to - from;
  for (let i = from; i < to; i++) {
    const a = span > 0 ? (i - from) / span : 1;
    filtered[i] = pcm[i] * (prev + (state.gain - prev) * a);
  }
  state.lastGainApplied = state.gain;
}

// Outputs
function writeWav(path, samples) {
  const byteLen = samples.length * 4;
  const header = Buffer.alloc(44);
  header.write('RIFF', 0); header.writeUInt32LE(36 + byteLen, 4); header.write('WAVE', 8);
  header.write('fmt ', 12); header.writeUInt32LE(16, 16);
  header.writeUInt16LE(3, 20); header.writeUInt16LE(1, 22);
  header.writeUInt32LE(SR, 24); header.writeUInt32LE(SR * 4, 28);
  header.writeUInt16LE(4, 32); header.writeUInt16LE(32, 34);
  header.write('data', 36); header.writeUInt32LE(byteLen, 40);
  const ws = createWriteStream(path);
  ws.write(header);
  ws.write(Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength));
  ws.end();
  return new Promise(r => ws.on('finish', r));
}
await writeWav(outPrefix + '.wav', filtered);

const tsv = createWriteStream(outPrefix + '.tsv');
tsv.write('t\trms\tenv\tfloor\tvoice\tvoiceFloor\texcess\topen\tgain\n');
for (const r of trace) tsv.write(r.map((v,i) => i===0 ? v.toFixed(3) : (typeof v==='number' ? v.toFixed(2) : v)).join('\t') + '\n');
tsv.end();

let transitions = 0, openFrames = 0, lastOpen = false;
for (const r of trace) {
  const isOpen = r[7] === 1;
  if (isOpen !== lastOpen) transitions++;
  if (isOpen) openFrames++;
  lastOpen = isOpen;
}
const summary = {
  input: inputPath,
  frames: trace.length,
  transitions,
  pctOpen: +(openFrames / trace.length * 100).toFixed(2),
  finalFloor: +state.floorDb.toFixed(2),
  finalVoiceFloor: +state.voiceFloorDb.toFixed(2),
  settings,
};
writeFileSync(outPrefix + '.json', JSON.stringify(summary, null, 2));
console.log(JSON.stringify(summary, null, 2));
