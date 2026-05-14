#!/usr/bin/env node
// Frame-by-frame FFT of a captured stream. For each ~16 ms frame, compute
// RMS in two bands: full-band (default 80-8000 Hz) and "voice fingerprint"
// (80-250 Hz). The hypothesis from earlier measurement was that ATC speech
// has +10..+12 dB more energy in the 80-250 Hz band than the noise floor in
// the same band, while at higher frequencies (>1 kHz) the two are nearly
// indistinguishable.
//
// Output TSV columns:
//   t                — frame time in seconds
//   rms_full         — RMS dB of full audio frame (time-domain)
//   rms_voiceband    — RMS dB of energy in the voice-fingerprint band
//   excess_db        — rms_voiceband minus EMA of voiceband-during-noise
//
// usage: analyze_spectral.mjs <audio.mp3> [<out-prefix>]

import { spawn } from 'node:child_process';
import { createWriteStream, mkdirSync } from 'node:fs';
import { dirname, basename, extname } from 'node:path';

const FFMPEG = process.env.FFMPEG || 'ffmpeg';
const inputPath = process.argv[2];
const outPrefix = process.argv[3] || `sim/runs/spec_${basename(inputPath, extname(inputPath))}`;
mkdirSync(dirname(outPrefix), { recursive: true });
if (!inputPath) { console.error('usage: analyze_spectral.mjs <audio.mp3> [out-prefix]'); process.exit(2); }

const SR = 22050;
const FFT_SIZE = 2048;
const FPS = 60;
const stride = Math.round(SR / FPS);

// --- Decode to PCM ---
const dec = spawn(FFMPEG, [
  '-hide_banner', '-loglevel', 'error',
  '-i', inputPath,
  '-ac', '1', '-ar', String(SR),
  '-f', 'f32le', '-c:a', 'pcm_f32le', '-',
], { stdio: ['ignore', 'pipe', 'inherit'] });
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
if (buf.length % 4 !== 0) console.error(`[spec] WARNING: PCM length ${buf.length} not multiple of 4`);
const pcm = new Float32Array(buf.buffer, buf.byteOffset, Math.floor(buf.length / 4));
console.error(`[spec] decoded ${pcm.length} samples (${(pcm.length / SR).toFixed(1)}s)`);

// --- FFT (in-place radix-2) ---
function fft(re, im) {
  const n = re.length;
  let j = 0;
  for (let i = 0; i < n - 1; i++) {
    if (i < j) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
    let k = n >> 1;
    while (k <= j) { j -= k; k >>= 1; }
    j += k;
  }
  for (let m = 2; m <= n; m <<= 1) {
    const half = m >> 1;
    const phaseStep = -2 * Math.PI / m;
    for (let k = 0; k < n; k += m) {
      for (let l = 0; l < half; l++) {
        const phase = phaseStep * l;
        const c = Math.cos(phase), s = Math.sin(phase);
        const ie = k + l + half;
        const ii = k + l;
        const re_t = re[ie] * c - im[ie] * s;
        const im_t = re[ie] * s + im[ie] * c;
        re[ie] = re[ii] - re_t;
        im[ie] = im[ii] - im_t;
        re[ii] += re_t;
        im[ii] += im_t;
      }
    }
  }
}

// Hann window (precomputed)
const win = new Float32Array(FFT_SIZE);
for (let i = 0; i < FFT_SIZE; i++) win[i] = 0.5 * (1 - Math.cos(2 * Math.PI * i / (FFT_SIZE - 1)));

const re = new Float32Array(FFT_SIZE);
const im = new Float32Array(FFT_SIZE);

const binHz = SR / FFT_SIZE; // ~10.77 Hz
const voiceBandLoBin = Math.max(1, Math.floor(80 / binHz));
const voiceBandHiBin = Math.min(FFT_SIZE / 2 - 1, Math.ceil(250 / binHz));
console.error(`[spec] voice band bins ${voiceBandLoBin}..${voiceBandHiBin} (${(voiceBandLoBin*binHz).toFixed(0)}-${(voiceBandHiBin*binHz).toFixed(0)} Hz)`);

const totalFrames = Math.floor(pcm.length / stride);
const tsv = createWriteStream(outPrefix + '.tsv');
tsv.write('t\trms_full\trms_voice\texcess_db\n');

let noiseVoiceFloor = -60; // EMA estimate of voice-band RMS during noise
let noiseInit = false;

let frameSpeechBuckets = { speechLike: 0, noiseLike: 0, transitions: 0 };
let lastVerdict = null;

for (let f = 0; f < totalFrames; f++) {
  const start = Math.max(0, f * stride - FFT_SIZE + stride);
  // copy windowed
  for (let i = 0; i < FFT_SIZE; i++) {
    const idx = start + i;
    re[i] = idx < pcm.length ? pcm[idx] * win[i] : 0;
    im[i] = 0;
  }
  fft(re, im);

  // Full RMS (time domain — already have it as Parseval-equivalent in FFT)
  // Use direct time-domain RMS for accuracy
  let s = 0, n2 = 0;
  for (let i = 0; i < FFT_SIZE; i++) {
    const idx = start + i;
    if (idx < pcm.length) { s += pcm[idx] * pcm[idx]; n2++; }
  }
  const rmsFull = n2 ? Math.sqrt(s / n2) : 0;
  const rmsFullDb = rmsFull > 0 ? 20 * Math.log10(rmsFull) : -120;

  // Voice band energy from FFT magnitudes
  // Sum |X[k]|^2 over bins in band. Then convert to equivalent RMS.
  let bandPower = 0;
  for (let k = voiceBandLoBin; k <= voiceBandHiBin; k++) bandPower += re[k]*re[k] + im[k]*im[k];
  // Normalize: divide by FFT_SIZE * sum(window^2) for proper Parseval
  // (we just want a relative measure though, so a constant factor is fine)
  const voiceMag = Math.sqrt(bandPower) / (FFT_SIZE / 2); // rough scale
  const voiceDb = voiceMag > 0 ? 20 * Math.log10(voiceMag) : -120;

  // Update noise-band floor: EMA when full-band RMS is low (i.e., when we're
  // probably in noise, not speech). Use rmsFullDb < -13 as proxy.
  const isNoiseLike = rmsFullDb < -13.5;
  if (!noiseInit) { noiseVoiceFloor = voiceDb; noiseInit = true; }
  else if (isNoiseLike) {
    noiseVoiceFloor = 0.995 * noiseVoiceFloor + 0.005 * voiceDb;
  }

  const excess = voiceDb - noiseVoiceFloor;
  const speechLike = excess > 6; // 6 dB above noise-band floor = probably speech
  if (lastVerdict !== null && lastVerdict !== speechLike) frameSpeechBuckets.transitions++;
  if (speechLike) frameSpeechBuckets.speechLike++; else frameSpeechBuckets.noiseLike++;
  lastVerdict = speechLike;

  tsv.write(`${(f / FPS).toFixed(3)}\t${rmsFullDb.toFixed(2)}\t${voiceDb.toFixed(2)}\t${excess.toFixed(2)}\n`);
}
tsv.end();

console.error('[spec] done.');
console.log(JSON.stringify({
  frames: totalFrames,
  speechFrames: frameSpeechBuckets.speechLike,
  noiseFrames: frameSpeechBuckets.noiseLike,
  transitions: frameSpeechBuckets.transitions,
  pctSpeech: (frameSpeechBuckets.speechLike / totalFrames * 100).toFixed(2),
  finalVoiceBaseline: noiseVoiceFloor.toFixed(2),
}, null, 2));
