#!/usr/bin/env node
// Verify that simulate.mjs and simulate_hybrid.mjs --useSpectral 0 produce
// the same gate transitions on the same input. They share gate logic; this
// test catches divergent rewrites.

import { spawn } from 'node:child_process';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '..');
const SAMPLE = resolve(REPO, 'sample/atc_90s.wav');

function run(cmd, args) {
  return new Promise((res, rej) => {
    const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let err = '';
    p.stderr.on('data', d => err += d);
    p.on('close', code => code === 0 ? res() : rej(new Error(cmd + ' exit ' + code + '\n' + err)));
    p.on('error', e => rej(e));
  });
}

const tmp = mkdtempSync(join(tmpdir(), 'atc-equiv-'));
const a = join(tmp, 'simA');
const b = join(tmp, 'simB');

try {
  await run('node', [resolve(REPO, 'sim/simulate.mjs'),        SAMPLE, a]);
  await run('node', [resolve(REPO, 'sim/simulate_hybrid.mjs'), SAMPLE, b, '--useSpectral', '0']);

  const tsvA = readFileSync(a + '.tsv', 'utf8').trim().split('\n');
  const tsvB = readFileSync(b + '.tsv', 'utf8').trim().split('\n');

  const headerA = tsvA.shift().split('\t');
  const headerB = tsvB.shift().split('\t');
  const openColA = headerA.indexOf('open');
  const openColB = headerB.indexOf('open');

  if (openColA < 0 || openColB < 0) {
    console.error('not ok 1 - both TSVs contain an "open" column');
    process.exit(1);
  }

  if (tsvA.length !== tsvB.length) {
    console.error(`not ok 1 - same row count (a=${tsvA.length} b=${tsvB.length})`);
    process.exit(1);
  }

  // Parse as numbers — simulate.mjs writes "0.000" and "1.000" while
  // simulate_hybrid uses "0.00"/"1.00", so a string compare would always
  // disagree even when the gate state is identical.
  let diffs = 0;
  for (let i = 0; i < tsvA.length; i++) {
    const oa = +tsvA[i].split('\t')[openColA];
    const ob = +tsvB[i].split('\t')[openColB];
    if (oa !== ob) diffs++;
  }

  console.log(`# rows compared: ${tsvA.length}`);
  console.log(`# diffs in 'open' column: ${diffs}`);

  if (diffs === 0) {
    console.log('ok 1 - simulate.mjs and simulate_hybrid.mjs --useSpectral 0 produce identical gate trace');
    console.log('\n# 1/1 passed');
  } else {
    console.log(`not ok 1 - ${diffs} rows differ in gate state`);
    console.log('\n# 0/1 passed');
    process.exit(1);
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
