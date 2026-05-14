#!/usr/bin/env node
// Run all test suites. Fast ones first (so we fail quickly on logic regressions
// before paying the 60s smoke-test bill). Exits non-zero if any suite fails.

import { spawn } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));

const SUITES = [
  { name: 'gate-unit       (pure-logic, <1s)', file: 'gate-unit.mjs' },
  { name: 'sim-equivalence (simulate vs hybrid, ~6s)', file: 'sim-equivalence.mjs' },
  { name: 'smoke           (headless Chrome scenarios, ~60s)', file: 'smoke.mjs' },
];

let anyFail = false;
for (const s of SUITES) {
  console.log(`\n========== ${s.name} ==========`);
  const code = await new Promise(res => {
    const p = spawn('node', [resolve(HERE, s.file)], { stdio: 'inherit' });
    p.on('close', res);
    p.on('error', () => res(1));
  });
  if (code !== 0) { anyFail = true; console.log(`# FAIL: ${s.file} exit ${code}`); }
}

console.log('\n========== summary ==========');
console.log(anyFail ? 'SOME SUITES FAILED' : 'ALL SUITES PASSED');
process.exit(anyFail ? 1 : 0);
