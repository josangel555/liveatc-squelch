#!/usr/bin/env node
// Render a trace.tsv as a fixed-width ASCII timeline.
// Each column = ~bucketed time slice; one row showing gate state, one for RMS,
// one for floor/openTh.
import { readFileSync } from 'node:fs';

const trace = process.argv[2];
const width = parseInt(process.argv[3] || '100', 10);
if (!trace) { console.error('usage: plot_trace.mjs <trace.tsv> [width]'); process.exit(2); }

const lines = readFileSync(trace, 'utf8').trim().split('\n');
const header = lines.shift().split('\t');
const idx = Object.fromEntries(header.map((h, i) => [h, i]));

const rows = lines.map(l => l.split('\t').map(Number));
if (!rows.length) { console.error('empty trace'); process.exit(1); }
const T_end = rows[rows.length - 1][idx.t];
const buckets = Array.from({ length: width }, () => ({ open: 0, total: 0, sumRms: 0, sumEnv: 0, sumFloor: 0, sumOpenTh: 0 }));

for (const r of rows) {
  const t = r[idx.t];
  const bi = Math.min(width - 1, Math.floor(t / T_end * width));
  const b = buckets[bi];
  b.total++;
  if (r[idx.open]) b.open++;
  b.sumRms += r[idx.rms];
  b.sumEnv += r[idx.env];
  b.sumFloor += r[idx.floor];
  b.sumOpenTh += r[idx.openTh];
}

// Row 1: gate state (block character density by % open)
const blocks = ' ▁▂▃▄▅▆▇█';
let gateRow = '';
for (const b of buckets) {
  const f = b.total > 0 ? b.open / b.total : 0;
  gateRow += blocks[Math.min(8, Math.floor(f * 8 + 0.5))];
}

// Row 2: RMS-vs-openTh excess
const dbAt = (db, lo, hi) => Math.max(0, Math.min(1, (db - lo) / (hi - lo)));
let rmsRow = '';
for (const b of buckets) {
  const meanRms = b.total ? b.sumRms / b.total : -120;
  const meanOpenTh = b.total ? b.sumOpenTh / b.total : 0;
  const excess = meanRms - meanOpenTh; // positive = above threshold (would open)
  const f = dbAt(excess, -8, +8);
  rmsRow += blocks[Math.min(8, Math.floor(f * 8 + 0.5))];
}

const dur = T_end.toFixed(1);
const xlabel = `0s${' '.repeat(width - 4 - dur.length - 1)}${dur}s`;
console.log(`Trace: ${trace} (${rows.length} frames, ${dur}s, width=${width} cols)`);
console.log('Gate: ' + gateRow);
console.log('RMS:  ' + rmsRow);
console.log('      ' + xlabel);
console.log('');
console.log('  Gate row: density of frames OPEN in each time bucket (▇█ = mostly open, blank = muted)');
console.log('  RMS row:  mean RMS relative to openTh (mid = at threshold, ▇█ = strongly above)');
