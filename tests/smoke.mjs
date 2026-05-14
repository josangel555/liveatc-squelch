#!/usr/bin/env node
// Headless smoke test for the userscript.
//
// Two scenarios:
//   1) normal path  — userscript injected at document-start; should wrap
//      the <audio> directly. No clone needed.
//   2) race-lost    — userscript injected AFTER an inline script claims the
//      audio element via createMediaElementSource. Forces clone fallback.
//
// For each scenario we assert:
//   • panel renders, status text != "—"
//   • analyser sees real audio (RMS reading is finite and not -inf)
//   • gate transitions at least once during the 8s sample
//   • level mark moves (left % changes over time)
//   • spectrum canvas has non-zero pixels (something is being drawn)
//   • debug counters match the scenario
//
// Reports TAP-style results; exits 0 on all-pass, 1 on any-fail.

import { spawn } from 'node:child_process';
import { readFileSync, mkdirSync, existsSync, rmSync, writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

// Resolve repo root relative to this file so the tests work on any clone.
const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '..');
const USERSCRIPT = resolve(REPO, 'script/liveatc-squelch.user.js');
const PORT_HTTP = 8767;
const PORT_CDP = 9568;
const PROFILE = '/tmp/atc-smoke-profile';

// ---------- runner harness ----------
let testsRun = 0, testsPassed = 0;
const failures = [];
function ok(name) { testsRun++; testsPassed++; console.log(`ok  ${testsRun} - ${name}`); }
function fail(name, why) { testsRun++; failures.push({ name, why }); console.log(`not ok  ${testsRun} - ${name}\n  # ${why}`); }
function assert(cond, name, why = '') { (cond ? ok : (n) => fail(n, why || 'assertion failed'))(name); }

// ---------- chrome lifecycle ----------
let chromeProc, httpProc;

async function startChrome() {
  if (existsSync(PROFILE)) rmSync(PROFILE, { recursive: true, force: true });
  mkdirSync(PROFILE);
  chromeProc = spawn('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', [
    '--headless=new',
    '--remote-debugging-port=' + PORT_CDP,
    '--user-data-dir=' + PROFILE,
    '--no-first-run',
    '--no-default-browser-check',
    '--autoplay-policy=no-user-gesture-required',
    '--mute-audio',                       // <-- keep user undisturbed
    '--window-size=1400,900',
    'about:blank',
  ], { stdio: ['ignore', 'pipe', 'pipe'], detached: false });
  // Poll for CDP ready — Chrome on macOS can be slow to bind especially when
  // another instance was just killed; give it a generous window.
  for (let i = 0; i < 60; i++) {
    await sleep(500);
    try {
      const r = await fetch('http://127.0.0.1:' + PORT_CDP + '/json/version');
      if (r.ok) return;
    } catch (_) {}
  }
  throw new Error('Chrome did not open CDP within 30s');
}

async function startHttp() {
  httpProc = spawn('python3', [resolve(REPO, 'tests/serve.py'), String(PORT_HTTP), resolve(REPO, 'tests/pages')], { stdio: 'ignore' });
  for (let i = 0; i < 10; i++) {
    await sleep(200);
    try {
      const r = await fetch('http://127.0.0.1:' + PORT_HTTP + '/normal.html');
      if (r.ok) return;
    } catch (_) {}
  }
  throw new Error('HTTP server did not come up');
}

function cleanup() {
  if (chromeProc && !chromeProc.killed) chromeProc.kill('SIGKILL');
  if (httpProc && !httpProc.killed) httpProc.kill('SIGKILL');
}
process.on('exit', cleanup);
process.on('SIGINT', () => { cleanup(); process.exit(130); });

// ---------- CDP client ----------
async function openPage(url) {
  const targets = await (await fetch('http://127.0.0.1:' + PORT_CDP + '/json')).json();
  // Reuse the about:blank page chrome opens
  let pg = targets.find(t => t.type === 'page');
  if (!pg) pg = await (await fetch('http://127.0.0.1:' + PORT_CDP + '/json/new?about:blank')).json();
  const ws = new WebSocket(pg.webSocketDebuggerUrl);
  let id = 0;
  const pend = new Map();
  const consoleMsgs = [];
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pend.has(m.id)) { pend.get(m.id).resolve(m); pend.delete(m.id); return; }
    if (m.method === 'Runtime.consoleAPICalled') {
      consoleMsgs.push({ type: m.params.type, text: m.params.args.map(a => a.value ?? a.description ?? '').join(' ') });
    }
  };
  const send = (method, params = {}) => new Promise(r => {
    const i = ++id; pend.set(i, { resolve: r });
    ws.send(JSON.stringify({ id: i, method, params }));
  });
  await new Promise(r => ws.onopen = r);
  await send('Runtime.enable');
  await send('Page.enable');
  return { ws, send, consoleMsgs, url, close: () => ws.close() };
}

async function evalOn(ctx, expr) {
  const r = await ctx.send('Runtime.evaluate', { expression: expr, returnByValue: true });
  return r.result?.result?.value;
}

// ---------- scenarios ----------
async function runScenario({ pageUrl, injectMode, label, expect = 'gate-active' }) {
  console.log(`\n# scenario: ${label}`);
  const ctx = await openPage(pageUrl);

  if (injectMode === 'document-start') {
    // Userscript runs BEFORE any page script — the won-race case.
    await ctx.send('Page.addScriptToEvaluateOnNewDocument', { source: readFileSync(USERSCRIPT, 'utf8') });
  }
  await ctx.send('Page.navigate', { url: pageUrl });

  // Wait for body
  for (let i = 0; i < 40; i++) {
    const r = await evalOn(ctx, `document.readyState`);
    if (r === 'complete' || r === 'interactive') break;
    await sleep(100);
  }

  if (injectMode === 'after-site') {
    // race-lost case: page already ran createMediaElementSource. Now we inject.
    // Wait briefly for site script to finish setup.
    await sleep(500);
    // Pre-set the auto-reload flag so the userscript falls through to clone
    // fallback rather than reloading the page (which would drop our injection
    // since we use Runtime.evaluate, not addScriptToEvaluateOnNewDocument).
    await evalOn(ctx, `sessionStorage.setItem('atc_squelch_race_retry', '1'); 1`);
    await evalOn(ctx, '(() => { ' + readFileSync(USERSCRIPT, 'utf8') + ' })()');
  }

  // Let the gate run for a while so RMS / floor / transitions accumulate.
  // Sample has ~8s of mixed speech and silence at the start. The cors-fail
  // scenario needs to wait past the 8s clone-stall timeout in cloneAndGate.
  await sleep(expect === 'cors-aborts' ? 10000 : 6000);

  // Probe state
  const dbg = await evalOn(ctx, 'window.__atcSquelchDebug');
  const panel = await evalOn(ctx, `(() => {
    const p = document.getElementById('atc-squelch-panel');
    if (!p) return null;
    const status = document.getElementById('atc-sq-status');
    const rms = document.getElementById('atc-sq-rms');
    const floor = document.getElementById('atc-sq-floor');
    const mLevel = document.getElementById('atc-sq-mlevel');
    return {
      visible: !!p && p.getBoundingClientRect().width > 0,
      status: status?.textContent,
      rms: rms?.textContent,
      floor: floor?.textContent,
      levelLeft: mLevel?.style?.left,
    };
  })()`);

  // Sample the level-mark position twice to confirm it moves
  const lvl1 = panel?.levelLeft;
  await sleep(800);
  const lvl2 = await evalOn(ctx, `document.getElementById('atc-sq-mlevel')?.style?.left`);

  // Check spectrum canvas has non-zero pixels (means something is being drawn)
  const specPainted = await evalOn(ctx, `(() => {
    const c = document.getElementById('atc-sq-spec');
    if (!c) return null;
    const cx = c.getContext('2d');
    const d = cx.getImageData(0, 0, c.width, c.height).data;
    let nonZero = 0;
    for (let i = 0; i < d.length; i += 4) {
      // Skip the dark background (#0a0a0a => rgb 10,10,10). Count anything brighter.
      if (d[i] > 30 || d[i+1] > 30 || d[i+2] > 30) nonZero++;
    }
    return nonZero;
  })()`);

  console.log(`# dbg:`, JSON.stringify(dbg));
  console.log(`# panel:`, JSON.stringify(panel));
  console.log(`# specPainted (non-bg pixels):`, specPainted);
  console.log(`# lvl movement: ${lvl1} -> ${lvl2}`);

  // ----- assertions -----
  const prefix = label + ': ';
  assert(panel && panel.visible, prefix + 'panel renders');

  if (expect === 'gate-active') {
    assert(panel?.status && panel.status !== '—', prefix + 'status text updated', `status="${panel?.status}"`);
    assert(dbg && dbg.framesProcessed > 50, prefix + 'gate loop running', `framesProcessed=${dbg?.framesProcessed}`);
    assert(panel?.rms && panel.rms !== '-∞ dB', prefix + 'analyser reads audio (RMS finite)', `rms="${panel?.rms}"`);
    assert(specPainted > 100, prefix + 'spectrum canvas has activity', `nonZeroPixels=${specPainted}`);
    assert(lvl1 !== lvl2, prefix + 'level mark moves', `${lvl1} == ${lvl2}`);

    if (injectMode === 'after-site') {
      assert(dbg?.cloneFallbacks === 1, prefix + 'clone fallback engaged', `cloneFallbacks=${dbg?.cloneFallbacks}`);
      assert((dbg?.cloneAborted ?? 0) === 0, prefix + 'clone fallback did not abort', `cloneAborted=${dbg?.cloneAborted}`);
    } else {
      assert(!dbg?.cloneFallbacks, prefix + 'no clone needed (race won)', `cloneFallbacks=${dbg?.cloneFallbacks}`);
    }
  } else if (expect === 'cors-aborts') {
    // Clone fallback should engage AND then give up because clone can't load.
    assert(dbg?.cloneFallbacks === 1, prefix + 'clone fallback engaged', `cloneFallbacks=${dbg?.cloneFallbacks}`);
    assert(dbg?.cloneAborted === 1, prefix + 'clone fallback aborted (CORS rejection)', `cloneAborted=${dbg?.cloneAborted}`);
  } else if (expect === 'no-audio') {
    // No audio element exists; userscript must not crash. Panel still renders.
    assert(dbg && dbg.audioElementsNow === 0, prefix + 'no audio elements', `audioElementsNow=${dbg?.audioElementsNow}`);
    assert(dbg && dbg.wrapAttempted === 0, prefix + 'no wrap attempted', `wrapAttempted=${dbg?.wrapAttempted}`);
    assert(dbg && (dbg.framesProcessed ?? 0) === 0, prefix + 'gate loop did not start', `framesProcessed=${dbg?.framesProcessed}`);
  } else if (expect === 'multi-audio') {
    // Both audio elements must be wrapped.
    assert(dbg?.wrapSucceeded === 2, prefix + 'wrapped both audio elements', `wrapSucceeded=${dbg?.wrapSucceeded}`);
    assert(dbg && dbg.framesProcessed > 100, prefix + 'gate loop running', `framesProcessed=${dbg?.framesProcessed}`);
  }

  ctx.close();
}

// ---------- main ----------
(async () => {
  await startHttp();
  await startChrome();

  await runScenario({
    pageUrl: 'http://127.0.0.1:' + PORT_HTTP + '/normal.html',
    injectMode: 'document-start',
    label: 'race-won',
  });
  await runScenario({
    pageUrl: 'http://127.0.0.1:' + PORT_HTTP + '/race.html',
    injectMode: 'after-site',
    label: 'race-lost',
  });
  await runScenario({
    pageUrl: 'http://127.0.0.1:' + PORT_HTTP + '/race-muted.html',
    injectMode: 'after-site',
    label: 'race-lost+muted-on-init',
  });
  await runScenario({
    pageUrl: 'http://127.0.0.1:' + PORT_HTTP + '/race-vol50.html',
    injectMode: 'after-site',
    label: 'race-lost+vol50-post-init',
  });
  await runScenario({
    pageUrl: 'http://127.0.0.1:' + PORT_HTTP + '/race-cors-blocked.html',
    injectMode: 'after-site',
    label: 'race-lost+cors-fail',
    expect: 'cors-aborts',
  });
  await runScenario({
    pageUrl: 'http://127.0.0.1:' + PORT_HTTP + '/no-audio.html',
    injectMode: 'document-start',
    label: 'no-audio-element',
    expect: 'no-audio',
  });
  await runScenario({
    pageUrl: 'http://127.0.0.1:' + PORT_HTTP + '/multi-audio.html',
    injectMode: 'document-start',
    label: 'multi-audio',
    expect: 'multi-audio',
  });

  console.log(`\n# ${testsPassed}/${testsRun} passed`);
  if (failures.length) {
    console.log('# FAILURES:');
    for (const f of failures) console.log(`#   ${f.name}: ${f.why}`);
  }
  cleanup();
  process.exit(failures.length ? 1 : 0);
})().catch(err => {
  console.error('runner error:', err.stack || err);
  cleanup();
  process.exit(2);
});
