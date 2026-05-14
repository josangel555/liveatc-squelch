#!/usr/bin/env node
// Periodically calls window.__atcDrain() on the liveatc page via CDP and
// appends the returned base64 bytes to an mp3 file. Exits when the page
// reports `done: true` (auto-abort after 20 min) or when the file reaches
// the target byte count.
//
// Requires Chrome started with --remote-debugging-port=9222 and a tab on
// liveatc.net that has had __atcDrain installed (see notes in README).

import { writeFileSync, appendFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_OUT = resolve(HERE, '..', 'captures',
  `cytz4_fetch_${new Date().toISOString().replace(/[:.]/g, '-')}.mp3`);
const OUT = process.argv[2] || DEFAULT_OUT;
const INTERVAL_MS = 30000;
const SEND_TIMEOUT_MS = 15000;

console.error('[drain] target:', OUT);

const targets = await (await fetch('http://127.0.0.1:9222/json')).json();
const pg = targets.find(t => t.type === 'page' && t.url.includes('liveatc'));
if (!pg) { console.error('no liveatc page'); process.exit(1); }

const ws = new WebSocket(pg.webSocketDebuggerUrl);
let id = 0;
const pend = new Map();
let socketClosed = false;

function rejectAllPending(reason) {
  for (const [, { reject, timer }] of pend) {
    clearTimeout(timer);
    reject(new Error(reason));
  }
  pend.clear();
}

ws.onmessage = (e) => {
  const m = JSON.parse(e.data);
  if (m.id && pend.has(m.id)) {
    const { resolve, timer } = pend.get(m.id);
    clearTimeout(timer);
    pend.delete(m.id);
    resolve(m);
  }
};
ws.onerror = (e) => {
  console.error('[drain] ws error:', e?.message || e);
};
ws.onclose = () => {
  socketClosed = true;
  rejectAllPending('websocket closed');
};

const send = (method, params = {}) => new Promise((resolve, reject) => {
  if (socketClosed) return reject(new Error('websocket closed'));
  const i = ++id;
  const timer = setTimeout(() => {
    pend.delete(i);
    reject(new Error(`CDP timeout: ${method}`));
  }, SEND_TIMEOUT_MS);
  pend.set(i, { resolve, reject, timer });
  ws.send(JSON.stringify({ id: i, method, params }));
});

await new Promise((res, rej) => {
  ws.onopen = res;
  ws.addEventListener('error', rej, { once: true });
});
await send('Runtime.enable');

mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(OUT, Buffer.alloc(0));

let totalAppended = 0;
let drainCount = 0;
let stopRequested = false;

const stop = (sig) => {
  if (stopRequested) return;
  stopRequested = true;
  console.error(`[drain] ${sig} received, finishing up...`);
};
process.on('SIGINT', () => stop('SIGINT'));
process.on('SIGTERM', () => stop('SIGTERM'));

try {
  while (!stopRequested && !socketClosed) {
    let r;
    try {
      r = await send('Runtime.evaluate', {
        expression: 'window.__atcDrain ? window.__atcDrain() : null',
        returnByValue: true,
        awaitPromise: false,
      });
    } catch (err) {
      console.error('[drain] CDP send failed:', err.message);
      break;
    }
    const v = r.result?.result?.value;
    if (!v) {
      console.error('[drain] __atcDrain not installed; retrying...');
    } else if (v.err) {
      console.error('[drain] capture error:', v.err);
      break;
    } else {
      if (v.bytes > 0) {
        const out = Buffer.from(v.base64, 'base64');
        appendFileSync(OUT, out);
        totalAppended += out.length;
        drainCount++;
        const mins = (v.elapsedMs / 60000).toFixed(2);
        console.log(`drain #${drainCount}: +${out.length} B (total ${totalAppended}, page total ${v.total}, t+${mins}min)`);
      }
      if (v.done) {
        console.log(`drain done. final size ${totalAppended} bytes`);
        break;
      }
    }
    // Interruptible sleep so SIGINT exits promptly.
    await new Promise(r => {
      const t = setTimeout(r, INTERVAL_MS);
      const tick = setInterval(() => {
        if (stopRequested) { clearTimeout(t); clearInterval(tick); r(); }
      }, 250);
      // Ensure interval is cleared when the timeout fires normally too.
      setTimeout(() => clearInterval(tick), INTERVAL_MS + 10);
    });
  }
} finally {
  if (!socketClosed) ws.close();
  console.error(`[drain] exit. wrote ${totalAppended} bytes to ${OUT}`);
}
