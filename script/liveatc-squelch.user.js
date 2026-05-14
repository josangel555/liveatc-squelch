// ==UserScript==
// @name         LiveATC Noise Squelch
// @namespace    https://github.com/josangel555/liveatc-squelch
// @version      0.9.11
// @description  Mute the hiss between transmissions on LiveATC. Self-calibrates a noise floor from the running median, opens on instantaneous RMS, closes on a peak-hold envelope (fast attack, slow release) so brief pauses inside speech don't chop the audio.
// @author       Jos
// @license      MIT
// @match        https://www.liveatc.net/hlisten.php*
// @match        https://*.liveatc.net/hlisten.php*
// @homepageURL  https://github.com/josangel555/liveatc-squelch
// @supportURL   https://github.com/josangel555/liveatc-squelch/issues
// @updateURL    https://raw.githubusercontent.com/josangel555/liveatc-squelch/main/script/liveatc-squelch.user.js
// @downloadURL  https://raw.githubusercontent.com/josangel555/liveatc-squelch/main/script/liveatc-squelch.user.js
// @run-at       document-start
// @grant        none
// ==/UserScript==

(function () {
  'use strict';

  const LS_KEY = 'liveatc_squelch_v1';

  // Defaults chosen from offline measurement of LiveATC mp3 streams:
  //   noise floor RMS ≈ -15 dB; speech ≈ -10 dB; very brief inter-syllable gaps
  //   may drop ~3-4 dB. Open at floor+4 catches speech cleanly; close at floor+1
  //   reasserts mute as soon as speech tail decays.
  const DEFAULTS = Object.freeze({
    enabled: true,
    openOffsetDb: 3.0,           // open when RMS > floor + openOffset
    // Close threshold must sit ABOVE the noise floor: the envelope settles
    // at the floor when only noise is present (since envDb = max(rms, decay))
    // so a close threshold AT the floor would never be undercut and the gate
    // would never close.
    closeOffsetDb: 1.5,
    holdMs: 800,                 // envelope must stay below closeTh for this long
    attackMs: 5,
    releaseMs: 80,
    envReleaseDbPerSec: 15,      // slow envelope release: takes ~1 s to drop 15 dB
    showPanel: true,
    minimized: false,
    showSpectrumWhenMuted: true,
  });

  // Numeric ranges for stored settings — clamp on load so a hostile/legacy
  // localStorage payload can't put the gate in a stuck state (huge holdMs,
  // negative volume, etc).
  const RANGES = {
    openOffsetDb:       [-12, 24],
    closeOffsetDb:      [-12, 24],
    holdMs:             [0,   60000],
    attackMs:           [0,   2000],
    releaseMs:          [0,   2000],
    envReleaseDbPerSec: [0.1, 200],
  };
  function safeParse(s) { try { return JSON.parse(s) || {}; } catch (_) { return {}; } }
  function loadSettings() {
    const raw = safeParse(localStorage.getItem(LS_KEY));
    const out = Object.assign({}, DEFAULTS);
    // Only copy keys present in DEFAULTS — drop unknown keys from older versions.
    for (const k of Object.keys(DEFAULTS)) {
      if (!(k in raw)) continue;
      const v = raw[k];
      if (typeof DEFAULTS[k] === 'boolean') { out[k] = !!v; continue; }
      if (typeof DEFAULTS[k] === 'number' && typeof v === 'number' && isFinite(v)) {
        const r = RANGES[k];
        out[k] = r ? Math.max(r[0], Math.min(r[1], v)) : v;
      }
    }
    return out;
  }
  const settings = loadSettings();
  function save() { try { localStorage.setItem(LS_KEY, JSON.stringify(settings)); } catch (_) {} }

  // Coexist with LiveATC's own peak meter by patching createMediaElementSource.
  // (If the site uses Web Audio itself, we hook its node. If it doesn't —
  // current LiveATC seems to be plain-`<audio>` — the wrapAudioElements()
  // scan below creates our own AudioContext for each `<audio>` instead.)
  const AC = window.AudioContext || window.webkitAudioContext;
  if (!AC) return; // No Web Audio: nothing to gate.
  const ACProto = AC.prototype;
  const origCreateMES = ACProto.createMediaElementSource;
  ACProto.createMediaElementSource = function (el) {
    const src = origCreateMES.call(this, el);
    dbg.siteCreateMES++;
    wrappedAudioEls.add(el);
    installGate(src);
    return src;
  };

  const gatedSources = new WeakSet();
  const wrappedAudioEls = new WeakSet();
  const liveIntervals = new Set();
  // Listeners installed on page audio elements; cleared on pagehide so
  // SPA-style navigations don't leak handlers.
  const ownedListeners = [];
  let ownCtx = null;

  // Diagnostic counters, surfaced via window.__atcSquelchDebug
  const dbg = {
    scans: 0,
    audioFound: 0,
    wrapAttempted: 0,
    wrapSucceeded: 0,
    wrapFailed: 0,
    lastError: null,
    siteCreateMES: 0, // times the page called createMediaElementSource
    framesProcessed: 0,
  };
  Object.defineProperty(window, '__atcSquelchDebug', {
    get() {
      return {
        ...dbg,
        ownCtxState: ownCtx?.state || null,
        ownCtxSampleRate: ownCtx?.sampleRate || null,
        audioElementsNow: document.querySelectorAll('audio').length,
        iframes: document.querySelectorAll('iframe').length,
        embeds: document.querySelectorAll('embed,object').length,
        panelExists: !!document.getElementById('atc-squelch-panel'),
      };
    },
  });
  // Best-effort cleanup so reloads / nav don't leak timers or contexts.
  addEventListener('pagehide', () => {
    for (const id of liveIntervals) clearInterval(id);
    liveIntervals.clear();
    for (const { el, type, fn } of ownedListeners) {
      try { el.removeEventListener(type, fn); } catch (_) {}
    }
    ownedListeners.length = 0;
    if (ownCtx && ownCtx.state !== 'closed') {
      try { ownCtx.close(); } catch (_) {}
    }
  });
  const addOwnedListener = (el, type, fn) => {
    el.addEventListener(type, fn);
    ownedListeners.push({ el, type, fn });
  };

  // For pages that never call createMediaElementSource themselves: actively
  // wrap any `<audio>` element with our own AudioContext. The spec only
  // allows one MediaElementSourceNode per HTMLMediaElement, so calling
  // createMediaElementSource on an element the page already wrapped throws
  // InvalidStateError — we swallow that, because the ACProto patch above
  // would already have caught the site's call.
  function wrapAudioElements() {
    dbg.scans++;
    // Scan top doc AND any same-origin iframes.
    const docs = [document];
    for (const f of document.querySelectorAll('iframe')) {
      try { if (f.contentDocument) docs.push(f.contentDocument); } catch (_) {}
    }
    let total = 0;
    for (const d of docs) {
      const els = d.querySelectorAll('audio');
      total += els.length;
      for (const el of els) {
        if (wrappedAudioEls.has(el)) continue;
        dbg.wrapAttempted++;
        if (!ownCtx) { try { ownCtx = new AC(); } catch (_) { break; } }
        if (ownCtx.state === 'suspended') ownCtx.resume().catch(() => {});
        try {
          const src = ownCtx.createMediaElementSource(el);
          wrappedAudioEls.add(el);
          installGate(src);
          try { src.connect(ownCtx.destination); } catch (_) {}
          dbg.wrapSucceeded++;
          console.log('[atc-squelch] wrapped <audio>', { src: el.currentSrc || el.src });
        } catch (err) {
          // "HTMLMediaElement already connected previously to a different
          // MediaElementSourceNode" — the page called createMediaElementSource
          // before our @run-at document-start patch was in place (Tampermonkey
          // timing race). Spec only allows one MES per element, so we can't
          // attach.
          if (err.name === 'InvalidStateError' && (el.currentSrc || el.src)) {
            // First time we lose the race this session: reload once to retry.
            // Tampermonkey injection timing varies between page loads, so a
            // single reload usually flips us into a race-won state. Use
            // sessionStorage so we don't reload-loop if the race is somehow
            // permanently lost (in which case fall through to the clone path).
            const RELOAD_KEY = 'atc_squelch_race_retry';
            const alreadyTried = sessionStorage.getItem(RELOAD_KEY);
            if (!alreadyTried) {
              try { sessionStorage.setItem(RELOAD_KEY, '1'); } catch (_) {}
              console.warn('[atc-squelch] race lost — reloading once to retry');
              location.reload();
              return; // page is reloading; abort the scan
            }
            // Already retried once and still lost; fall through to clone path.
            try {
              cloneAndGate(el);
              wrappedAudioEls.add(el);
              dbg.wrapSucceeded++;
              console.log('[atc-squelch] cloned <audio> (race lost twice; using clone fallback)');
            } catch (e2) {
              wrappedAudioEls.add(el);
              dbg.wrapFailed++;
              dbg.lastError = 'clone fallback: ' + e2.name + ': ' + e2.message;
              console.warn('[atc-squelch] clone fallback failed', e2);
            }
          } else {
            wrappedAudioEls.add(el);
            dbg.wrapFailed++;
            dbg.lastError = err.name + ': ' + err.message;
            console.warn('[atc-squelch] wrap failed', err);
          }
        }
      }
    }
    dbg.audioFound = total;
  }

  // Fallback when the page already owns the element's MediaElementSourceNode.
  // We can't insert into its Web Audio graph, so make a parallel `<audio>`
  // pointing at the same stream, gate that one, and silence the original by
  // setting its volume to 0 (which kills audio through every downstream path
  // including the site's analyser, peak meter, and speakers).
  function cloneAndGate(orig) {
    if (!ownCtx) {
      try { ownCtx = new AC(); }
      catch (e) { throw new Error('AudioContext construction failed: ' + e.message); }
    }
    const url = orig.currentSrc || orig.src;
    const clone = document.createElement('audio');
    clone.crossOrigin = 'anonymous'; // required for non-zero analyser data
    clone.preload = 'auto';
    clone.src = url;
    clone.style.display = 'none';
    document.body.appendChild(clone);

    // Mirror playback state. We register these so we can detach them on
    // giveUp() — otherwise a later orig.play() event would try clone.play()
    // on a removed element.
    const sync = () => {
      if (cloneFailed) return;
      if (!orig.paused) {
        clone.play().catch(err => {
          // AbortError fires when play() is interrupted by an immediate
          // pause() — normal during LiveATC's init play/pause flicker.
          // Not a real failure; don't log or give up.
          if (err.name !== 'AbortError') {
            console.warn('[atc-squelch] clone play rejected:', err.name, err.message);
          }
        });
      } else {
        clone.pause();
      }
    };
    const onEnded = () => { if (!cloneFailed) clone.pause(); };
    addOwnedListener(orig, 'play',  sync);
    addOwnedListener(orig, 'pause', sync);
    addOwnedListener(orig, 'ended', onEnded);
    if (!orig.paused) sync();

    let cloneFailed = false;

    // Sync model: the ORIGINAL element's volume/muted is the user's intent.
    // Clone plays at that level; the original is held at ORIG_LEAK*userVolume
    // so LiveATC's peak meter still sees activity. Race-safe guard: track
    // exactly the value we wrote to orig.volume and treat anything else as a
    // user/site change (using a stored value beats the previous boolean-flag
    // approach, which lost re-entry races when volumechange queued as a task).
    const ORIG_LEAK = 0.05;
    let userVolume = (orig.volume > 0) ? orig.volume : 1;
    let lastWrittenLeak = null;
    const applyLeak = () => {
      lastWrittenLeak = ORIG_LEAK * userVolume;
      orig.volume = lastWrittenLeak;
    };
    clone.volume = userVolume;
    clone.muted = orig.muted;
    applyLeak();

    addOwnedListener(orig, 'volumechange', () => {
      if (cloneFailed) return;
      // If the new value isn't exactly the leak we last set, treat as user/site change.
      if (orig.volume !== lastWrittenLeak) {
        userVolume = orig.volume;
        clone.volume = userVolume;
        applyLeak();
      }
      clone.muted = orig.muted;
    });

    let stallTimer = null;
    const giveUp = (why) => {
      if (cloneFailed) return;
      cloneFailed = true;
      if (stallTimer) { clearTimeout(stallTimer); stallTimer = null; }
      console.warn('[atc-squelch] clone fallback failed (' + why + ')');
      // Detailed clone state for debugging future failures.
      console.warn('[atc-squelch] clone state at failure:', {
        networkState: clone.networkState,
        readyState: clone.readyState,
        errorCode: clone.error?.code,
        errorMessage: clone.error?.message,
        currentTime: clone.currentTime,
        paused: clone.paused,
        src: clone.src,
      });
      // Detach orig listeners so we don't drive the removed clone on next event.
      try { orig.removeEventListener('play',  sync); } catch (_) {}
      try { orig.removeEventListener('pause', sync); } catch (_) {}
      try { orig.removeEventListener('ended', onEnded); } catch (_) {}
      // Restore passthrough so the user keeps hearing LiveATC's audio normally.
      orig.volume = userVolume;
      try { clone.pause(); clone.remove(); } catch (_) {}
      dbg.cloneAborted = (dbg.cloneAborted || 0) + 1;

      // Last-chance analysis: orig.captureStream() returns a MediaStream of
      // the element's played-out audio. We can pipe that into our own
      // AudioContext via createMediaStreamSource for analysis (spectrum,
      // level, gate decisions), even though we can't insert a gain node
      // into site's audio output. So the panel becomes a passive monitor:
      // spectrum + level work, but the gate doesn't actually mute the
      // audio (the user hears whatever LiveATC's chain produces).
      // captureStream may produce silent data if the source is CORS-
      // restricted, in which case we'll see -inf in the panel — that's
      // strictly more useful than a frozen UI.
      if (typeof orig.captureStream === 'function' && ownCtx) {
        try {
          const stream = orig.captureStream();
          if (stream && stream.getAudioTracks().length > 0) {
            const src2 = ownCtx.createMediaStreamSource(stream);
            installGate(src2);
            console.log('[atc-squelch] captureStream fallback installed — spectrum should resume (gating inactive on this feed)');
            dbg.captureStreamFallback = true;
          } else {
            console.warn('[atc-squelch] captureStream returned no audio tracks');
          }
        } catch (e) {
          console.warn('[atc-squelch] captureStream fallback also failed:', e.name, e.message);
        }
      }
    };
    // Only treat genuine media errors as fatal. The `stalled` event fires
    // during normal startup buffering — using it as a give-up trigger
    // (as v0.9.5–0.9.8 did) caused false failures on LiveATC where the
    // browser briefly stalls during the play/pause flicker. The 8 s
    // "never started" timer below is the real safety net for CORS rejection.
    addOwnedListener(clone, 'error', () => giveUp('clone load error ' + (clone.error?.code || '?')));
    addOwnedListener(clone, 'playing', () => { if (stallTimer) { clearTimeout(stallTimer); stallTimer = null; } });
    stallTimer = setTimeout(() => {
      if (!cloneFailed && !clone.paused && clone.currentTime === 0) giveUp('clone never started (CORS rejection?)');
    }, 8000);

    const src = ownCtx.createMediaElementSource(clone);
    installGate(src);
    // installGate's patched src.connect routes destination calls through the gate.
    src.connect(ownCtx.destination);
    dbg.cloneFallbacks = (dbg.cloneFallbacks || 0) + 1;
  }

  function startAudioScan() {
    wrapAudioElements();
    if (dbg.wrapSucceeded > 0) return; // wrapped on the first pass; nothing else needed

    // Re-scan on DOM changes — LiveATC may inject the `<audio>` lazily when
    // the user clicks Listen. Debounce so we don't run a full scan on every
    // text-node mutation, and only re-check when an audio/iframe/element node
    // appears (most mutations are unrelated to us).
    let pending = false;
    const debouncedScan = () => {
      if (pending) return;
      pending = true;
      setTimeout(() => {
        pending = false;
        wrapAudioElements();
        if (dbg.wrapSucceeded > 0) {
          mo.disconnect();
          if (id) { clearInterval(id); liveIntervals.delete(id); }
        }
      }, 200);
    };
    const mo = new MutationObserver((muts) => {
      for (const m of muts) {
        for (const node of m.addedNodes) {
          if (node.nodeType !== 1) continue; // ELEMENT only
          if (node.tagName === 'AUDIO' || node.tagName === 'IFRAME' ||
              node.querySelector?.('audio')) {
            debouncedScan();
            return;
          }
        }
      }
    });
    mo.observe(document.documentElement, { childList: true, subtree: true });
    // Low-frequency poll as a belt-and-braces; also stops itself on success.
    const id = setInterval(() => {
      wrapAudioElements();
      if (dbg.wrapSucceeded > 0) {
        mo.disconnect();
        clearInterval(id);
        liveIntervals.delete(id);
      }
    }, 1000);
    liveIntervals.add(id);
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', startAudioScan, { once: true });
  } else {
    startAudioScan();
  }

  function installGate(src) {
    if (gatedSources.has(src)) return;
    gatedSources.add(src);
    const ctx = src.context;

    const analyser = ctx.createAnalyser();
    analyser.fftSize = 2048;
    analyser.smoothingTimeConstant = 0;

    const origConnect = src.connect.bind(src);
    origConnect(analyser);

    const gate = ctx.createGain();
    gate.gain.value = settings.enabled ? 0 : 1;
    origConnect(gate);

    // Route any destination connect through our gate.
    src.connect = function (dest, output, input) {
      if (dest instanceof AudioDestinationNode || dest === ctx.destination) {
        try { gate.connect(dest); } catch (_) {}
        return dest;
      }
      return origConnect(dest, output, input);
    };

    // Ring buffer for floor history (cap-sized, O(1) push).
    const HIST_CAP = 1500; // ~25 s at 60 fps
    const state = {
      ctx, src, gate, analyser,
      timeBuf: new Float32Array(analyser.fftSize),
      gateOpen: false,
      lastEnvAboveAt: 0,
      lastRmsDb: -120,
      envDb: -120,       // peak-hold envelope of RMS (fast attack, slow release)
      floorDb: -20,
      hist: new Float32Array(HIST_CAP),
      histLen: 0,
      histHead: 0,
      framesSinceFloor: 0,
      lastFrameTime: 0,
      bypassRamped: false, // tracks whether we've already ramped to 1 for bypass
    };
    pumpLoop(state, HIST_CAP);
  }

  function pumpLoop(state, HIST_CAP) {
    const { analyser, timeBuf, gate, ctx, hist } = state;
    const sortBuf = new Float32Array(HIST_CAP);
    const sample = () => {
      const now = ctx.currentTime;
      const ctxRunning = ctx.state === 'running';
      // Clamp dt: ctx.currentTime freezes while suspended, then resumes; a
      // huge dt would collapse the envelope and slam the gate shut mid-talk.
      let dt = state.lastFrameTime ? now - state.lastFrameTime : 1 / 60;
      state.lastFrameTime = now;
      if (dt > 0.2) dt = 1 / 60;
      // When the AC is suspended (autoplay-blocked, between transmissions),
      // currentTime is frozen and the analyser returns the same buffer over
      // and over. We don't want to pollute the floor median or run gate logic
      // on frozen data — but we DO still want the panel to update so the user
      // sees the spectrum, level mark, and status pill (regression in v0.9.7
      // when this short-circuited the whole frame including panel.update()).
      if (!ctxRunning || !(dt > 0)) {
        dbg.framesProcessed++;
        if (window.__atcSquelchPanel) window.__atcSquelchPanel.update(state);
        return;
      }

      analyser.getFloatTimeDomainData(timeBuf);
      let s = 0;
      for (let i = 0; i < timeBuf.length; i++) s += timeBuf[i] * timeBuf[i];
      const rms = Math.sqrt(s / timeBuf.length);
      const rmsDb = rms > 0 ? 20 * Math.log10(rms) : -120;
      state.lastRmsDb = rmsDb;

      // Envelope follower: peak attack, slow release.
      // The envelope rises to any new peak instantly, then decays at a fixed
      // rate (dB/sec). It represents the "loudest RMS in recent memory" — a
      // small inter-syllable dip doesn't drop it, but real speech-end does.
      const release = settings.envReleaseDbPerSec * dt;
      state.envDb = (rmsDb > state.envDb) ? rmsDb : Math.max(rmsDb, state.envDb - release);

      // Noise-floor tracker: median of "non-silent" samples over a long
      // sliding window. We ignore frames below -30 dB so that brief deep
      // dips between mp3 packets (which can hit -45 dB) don't drag the
      // estimate down. With a ~25 s window the median sits squarely on
      // the noise level even when several transmissions occur, because
      // noise still dominates the sample count.
      if (rmsDb > -30) {
        hist[state.histHead] = rmsDb;
        state.histHead = (state.histHead + 1) % HIST_CAP;
        if (state.histLen < HIST_CAP) state.histLen++;
      }
      if (state.framesSinceFloor++ >= 30 && state.histLen >= 60) {
        state.framesSinceFloor = 0;
        for (let i = 0; i < state.histLen; i++) sortBuf[i] = hist[i];
        // Use subarray + sort for in-place numeric sort.
        const view = sortBuf.subarray(0, state.histLen);
        view.sort();
        state.floorDb = view[Math.floor(state.histLen * 0.50)];
      }
      // Upper clamp keeps a runaway median from disabling the gate entirely.
      // Lower clamp is unnecessary: hist only receives values > -30 dB.
      if (state.floorDb > -5) state.floorDb = -5;

      const openTh  = state.floorDb + settings.openOffsetDb;
      const closeTh = state.floorDb + settings.closeOffsetDb;
      state.lastOpenTh = openTh;
      state.lastCloseTh = closeTh;
      const calibrated = state.histLen >= 60;

      if (settings.enabled) {
        state.bypassRamped = false;
        // Open on instantaneous RMS (fast response to onset).
        // Close on envelope (anti-chop: brief mid-speech dips don't pull it
        // below closeTh, so the hold timer doesn't get started).
        // Skip the open test until the floor estimator has enough samples,
        // otherwise the default floor=-20 lets typical noise punch through.
        if (!state.gateOpen) {
          if (calibrated && rmsDb >= openTh) {
            state.gateOpen = true;
            state.lastEnvAboveAt = now;
            gate.gain.cancelScheduledValues(now);
            gate.gain.setValueAtTime(gate.gain.value, now);
            gate.gain.linearRampToValueAtTime(1, now + settings.attackMs / 1000);
          }
        } else {
          if (state.envDb >= closeTh) {
            state.lastEnvAboveAt = now;
          } else if ((now - state.lastEnvAboveAt) * 1000 >= settings.holdMs) {
            state.gateOpen = false;
            gate.gain.cancelScheduledValues(now);
            gate.gain.setValueAtTime(gate.gain.value, now);
            gate.gain.linearRampToValueAtTime(0, now + settings.releaseMs / 1000);
          }
        }
      } else if (!state.bypassRamped) {
        gate.gain.cancelScheduledValues(now);
        gate.gain.setValueAtTime(gate.gain.value, now);
        gate.gain.linearRampToValueAtTime(1, now + 0.05);
        state.bypassRamped = true;
        state.gateOpen = false;
      }

      dbg.framesProcessed++;
      if (window.__atcSquelchPanel) window.__atcSquelchPanel.update(state);
    };
    // Use setInterval (not rAF) so the gate keeps working when the tab is in
    // the background — browsers throttle rAF heavily off-screen.
    const id = setInterval(sample, 1000 / 60);
    liveIntervals.add(id);
  }

  // ---------- UI ----------
  function bootstrap() { if (settings.showPanel) buildPanel(); }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bootstrap, { once: true });
  else bootstrap();

  function buildPanel() {
    if (document.getElementById('atc-squelch-panel')) return;
    const panel = document.createElement('div');
    panel.id = 'atc-squelch-panel';
    panel.innerHTML = `
      <style>
        #atc-squelch-panel{position:fixed;right:12px;bottom:12px;z-index:2147483647;
          background:#111;color:#eee;font:12px/1.3 system-ui,-apple-system,sans-serif;
          padding:10px 12px;border-radius:8px;box-shadow:0 4px 16px rgba(0,0,0,.4);
          width:280px;user-select:none}
        #atc-squelch-panel h3{margin:0 0 6px;font-size:12px;font-weight:600;
          display:flex;justify-content:space-between;align-items:center;color:#9fdcff}
        #atc-squelch-panel label{display:flex;justify-content:space-between;
          align-items:center;margin:4px 0;gap:8px;font-size:11px}
        #atc-squelch-panel input[type=range]{flex:1;min-width:0}
        #atc-squelch-panel canvas{display:block;width:100%;height:80px;
          background:#0a0a0a;border-radius:4px;margin:3px 0 5px;
          image-rendering:pixelated}
        #atc-squelch-panel .status{font-size:13px;font-weight:600;padding:5px 8px;
          margin:4px 0;border-radius:4px;background:#222;text-align:center;
          letter-spacing:.03em}
        #atc-squelch-panel .status.open{background:#0c4;color:#021}
        #atc-squelch-panel .status.muted{background:#222;color:#888}
        #atc-squelch-panel .status.closing{background:#653;color:#fda}
        #atc-squelch-panel details{margin-top:6px;border-top:1px solid #2a2a2a;padding-top:4px}
        #atc-squelch-panel details summary{cursor:pointer;font-size:10px;color:#888;
          margin:2px 0}
        #atc-squelch-panel details[open] summary{color:#aaa}
        #atc-squelch-panel .meter{position:relative;height:12px;background:#222;
          border-radius:4px;overflow:hidden;margin:3px 0 5px}
        #atc-squelch-panel .meter .bar{height:100%;width:0%;transition:width 30ms linear;background:#3a7}
        #atc-squelch-panel .meter .mark{position:absolute;top:0;bottom:0;width:1px}
        #atc-squelch-panel .mark.floor{background:#888}
        #atc-squelch-panel .mark.open{background:#3f9}
        #atc-squelch-panel .mark.close{background:#fc3}
        #atc-squelch-panel .mark.level{background:#3af;width:2px;margin-left:-1px;z-index:2;box-shadow:0 0 3px #3af}
        #atc-squelch-panel .row{display:flex;gap:6px;align-items:center;justify-content:space-between;font-size:11px}
        #atc-squelch-panel button{background:#333;color:#eee;border:1px solid #555;
          border-radius:4px;padding:2px 8px;cursor:pointer;font-size:11px;min-height:22px}
        #atc-squelch-panel button.on{background:#2a6}
        #atc-squelch-panel button:hover{background:#444}
        #atc-squelch-panel button.on:hover{background:#3a7}
        #atc-squelch-panel button:focus-visible,
        #atc-squelch-panel input[type=range]:focus-visible,
        #atc-squelch-panel summary:focus-visible{outline:2px solid #9fdcff;outline-offset:2px}
        #atc-squelch-panel .num{min-width:48px;text-align:right;font-variant-numeric:tabular-nums;font-size:11px}
        #atc-squelch-panel .gate{font-weight:600}
        #atc-squelch-panel .gate.open{color:#3f9}
        #atc-squelch-panel .gate.closed{color:#f86}
        #atc-squelch-panel .lbl{color:#aaa;font-size:10px;letter-spacing:.03em;margin-top:2px}
        #atc-squelch-panel .footer{display:flex;justify-content:space-between;margin-top:6px;gap:6px}
        #atc-squelch-panel .legend{display:flex;gap:8px;font-size:9.5px;color:#999;margin-top:-2px;justify-content:flex-end}
        #atc-squelch-panel .legend span::before{content:"";display:inline-block;width:8px;height:8px;margin-right:3px;border-radius:1px;vertical-align:-1px}
        #atc-squelch-panel .legend .l-floor::before{background:#888}
        #atc-squelch-panel .legend .l-open::before{background:#3f9}
        #atc-squelch-panel .legend .l-close::before{background:#fc3}
        #atc-squelch-panel .legend .l-level::before{background:#3af}
        #atc-squelch-panel .spec-row{display:flex;justify-content:space-between;align-items:center;gap:6px}
        #atc-squelch-panel .spec-row button{font-size:10px;padding:1px 6px}
        #atc-squelch-panel.minimized{width:auto;min-width:170px;padding:8px 10px}
        #atc-squelch-panel.minimized > *:not(h3):not(.status):not(.footer){display:none}
        #atc-squelch-panel.minimized h3{margin:0 0 4px}
        #atc-squelch-panel.minimized .status{margin:0;font-size:11px;padding:3px 6px}
        #atc-squelch-panel.minimized .footer{display:flex;justify-content:flex-end;margin-top:4px;gap:6px}
        #atc-squelch-panel.minimized .footer #atc-sq-reset{display:none}
      </style>
      <h3><span>ATC Squelch</span><button id="atc-sq-toggle" aria-label="Toggle squelch enabled"></button></h3>
      <div class="status" id="atc-sq-status" role="status" aria-live="polite">waiting for audio — press LiveATC's play button</div>
      <div class="lbl spec-row">
        <span>Spectrum (bars=live, line=noise floor when muted)</span>
        <button id="atc-sq-spec-toggle" aria-label="Show spectrum bars during muted periods" title="Show spectrum bars during muted periods"></button>
      </div>
      <canvas id="atc-sq-spec" width="280" height="80" aria-label="Frequency spectrum"></canvas>
      <div class="meter" aria-label="Level meter with floor, close, open and current thresholds">
        <div class="bar" id="atc-sq-bar"></div>
        <div class="mark floor" id="atc-sq-mfloor"></div>
        <div class="mark close" id="atc-sq-mclose"></div>
        <div class="mark open"  id="atc-sq-mopen"></div>
        <div class="mark level" id="atc-sq-mlevel"></div>
      </div>
      <div class="row">
        <span class="num" id="atc-sq-rms">-∞ dB</span>
        <span class="num" id="atc-sq-floor">floor —</span>
      </div>

      <label title="Lower = catches quieter speech (and more noise spikes); higher = only loud speech opens the gate">
        Sensitivity <input type="range" id="atc-sq-sens" min="0" max="12" step="0.5" aria-label="Sensitivity (dB above noise floor required to open the gate)"><span class="num" id="atc-sq-sensv"></span>
      </label>
      <label title="How long to keep the gate open after the speaker stops. Higher = less chopping during normal pauses, but more trailing hiss after a transmission ends.">
        Tail (ms) <input type="range" id="atc-sq-tail" min="100" max="2000" step="50" aria-label="Tail in milliseconds — how long to hold the gate open after speech ends"><span class="num" id="atc-sq-tailv"></span>
      </label>

      <details id="atc-sq-adv">
        <summary class="lbl">Advanced</summary>
        <label title="How much below noise the envelope must drop before the close timer starts.">
          Close margin <input type="range" id="atc-sq-close" min="-4" max="10" step="0.5" aria-label="Close margin in dB above noise floor"><span class="num" id="atc-sq-closev"></span>
        </label>
        <label title="Fade-out duration when the gate closes.">
          Release (ms) <input type="range" id="atc-sq-rel" min="10" max="500" step="10" aria-label="Release fade-out duration in milliseconds"><span class="num" id="atc-sq-relv"></span>
        </label>
        <label title="Envelope-follower release rate. Lower = gate rides through longer pauses, longer tail.">
          Env decay (dB/s) <input type="range" id="atc-sq-env" min="5" max="60" step="1" aria-label="Envelope decay rate in dB per second"><span class="num" id="atc-sq-envv"></span>
        </label>
      </details>

      <div class="footer">
        <button id="atc-sq-reset" title="Restore default tuning" aria-label="Reset tuning to defaults">Reset defaults</button>
        <button id="atc-sq-min"   title="Collapse to a status-only strip" aria-label="Minimize panel"></button>
      </div>
    `;
    document.body.appendChild(panel);

    const q = (s) => panel.querySelector(s);
    const toggle = q('#atc-sq-toggle');
    const status = q('#atc-sq-status');
    const specCanvas = q('#atc-sq-spec');
    const specCtx = specCanvas.getContext('2d');
    let noiseBaselineDb = null;
    let specBuf = null;
    const bar = q('#atc-sq-bar');
    const mFloor = q('#atc-sq-mfloor');
    const mOpen  = q('#atc-sq-mopen');
    const mClose = q('#atc-sq-mclose');
    const mLevel = q('#atc-sq-mlevel');
    const specToggle = q('#atc-sq-spec-toggle');
    function reflectSpecToggle() {
      specToggle.textContent = settings.showSpectrumWhenMuted ? 'muted: ON' : 'muted: OFF';
      specToggle.classList.toggle('on', settings.showSpectrumWhenMuted);
    }
    specToggle.addEventListener('click', () => {
      settings.showSpectrumWhenMuted = !settings.showSpectrumWhenMuted;
      save(); reflectSpecToggle();
    });
    reflectSpecToggle();
    const rms = q('#atc-sq-rms');
    const fl  = q('#atc-sq-floor');
    const sSl = q('#atc-sq-sens'),  sV = q('#atc-sq-sensv');
    const tSl = q('#atc-sq-tail'),  tV = q('#atc-sq-tailv');
    const cSl = q('#atc-sq-close'), cV = q('#atc-sq-closev');
    const rSl = q('#atc-sq-rel'),   rV = q('#atc-sq-relv');
    const eSl = q('#atc-sq-env'),   eV = q('#atc-sq-envv');

    const dbToPct = (db) => Math.max(0, Math.min(100, (db + 50) / 50 * 100));

    function reflect() {
      toggle.textContent = settings.enabled ? 'ON' : 'OFF';
      toggle.classList.toggle('on', settings.enabled);
      sSl.value = settings.openOffsetDb;       sV.textContent = '+' + settings.openOffsetDb + ' dB';
      tSl.value = settings.holdMs;             tV.textContent = settings.holdMs;
      cSl.value = settings.closeOffsetDb;      cV.textContent = (settings.closeOffsetDb >= 0 ? '+' : '') + settings.closeOffsetDb + ' dB';
      rSl.value = settings.releaseMs;          rV.textContent = settings.releaseMs;
      eSl.value = settings.envReleaseDbPerSec; eV.textContent = settings.envReleaseDbPerSec;
    }
    reflect();

    // Use 'input' (fires while dragging) so the user sees and hears changes in real time.
    toggle.addEventListener('click', () => { settings.enabled = !settings.enabled; save(); reflect(); });
    sSl.addEventListener('input', () => { settings.openOffsetDb       = +sSl.value; save(); reflect(); });
    tSl.addEventListener('input', () => { settings.holdMs             = +tSl.value; save(); reflect(); });
    cSl.addEventListener('input', () => { settings.closeOffsetDb      = +cSl.value; save(); reflect(); });
    rSl.addEventListener('input', () => { settings.releaseMs          = +rSl.value; save(); reflect(); });
    eSl.addEventListener('input', () => { settings.envReleaseDbPerSec = +eSl.value; save(); reflect(); });
    const minBtn = q('#atc-sq-min');
    function reflectMinimized() {
      panel.classList.toggle('minimized', settings.minimized);
      minBtn.textContent = settings.minimized ? 'Expand' : 'Minimize';
      minBtn.title = settings.minimized ? 'Show full controls' : 'Collapse to status-only strip';
    }
    minBtn.addEventListener('click', () => { settings.minimized = !settings.minimized; save(); reflectMinimized(); });
    reflectMinimized();
    q('#atc-sq-reset').addEventListener('click', () => {
      Object.assign(settings, DEFAULTS, {
        enabled: settings.enabled,
        showPanel: settings.showPanel,
        minimized: settings.minimized,
      });
      save(); reflect();
    });

    function drawSpectrum(state) {
      const a = state.analyser;
      if (!a) return;
      if (!specBuf || specBuf.length !== a.frequencyBinCount) {
        specBuf = new Float32Array(a.frequencyBinCount);
      }
      a.getFloatFrequencyData(specBuf);
      const sr = state.ctx.sampleRate;
      const fft = a.fftSize;
      const w = specCanvas.width, h = specCanvas.height;

      // Frequency axis: log 80 Hz to 5 kHz.
      const fLo = 80, fHi = 5000;
      const logLo = Math.log(fLo), logHi = Math.log(fHi);
      const xOf = (f) => (Math.log(f) - logLo) / (logHi - logLo) * w;
      // dB axis: -90 (bottom) to -10 (top)
      const dbLo = -90, dbHi = -10;
      const yOf = (db) => h - (Math.max(dbLo, Math.min(dbHi, db)) - dbLo) / (dbHi - dbLo) * h;

      specCtx.fillStyle = '#0a0a0a';
      specCtx.fillRect(0, 0, w, h);

      // Grid lines at 100, 500, 1k, 2k, 5k
      specCtx.strokeStyle = '#222';
      specCtx.lineWidth = 1;
      [100, 500, 1000, 2000, 5000].forEach((f) => {
        const x = xOf(f);
        specCtx.beginPath(); specCtx.moveTo(x, 0); specCtx.lineTo(x, h); specCtx.stroke();
      });
      specCtx.fillStyle = '#444';
      specCtx.font = '8px system-ui, sans-serif';
      ['100', '500', '1k', '2k', '5k'].forEach((lbl, i) => {
        const f = [100, 500, 1000, 2000, 5000][i];
        specCtx.fillText(lbl, xOf(f) + 2, h - 2);
      });

      // Current spectrum as bars. Optionally hide bars during muted state
      // for a quieter visual when you only care about the gate-open spectrum.
      const firstBin = Math.max(1, Math.floor(fLo * fft / sr));
      const lastBin = Math.min(specBuf.length - 1, Math.ceil(fHi * fft / sr));
      const showBars = state.gateOpen || settings.showSpectrumWhenMuted;
      if (showBars) {
        specCtx.fillStyle = state.gateOpen ? '#3f9' : '#5a8';
        for (let i = firstBin; i <= lastBin; i++) {
          const f = i * sr / fft;
          const fNext = (i + 1) * sr / fft;
          const x = xOf(f);
          const xn = xOf(Math.min(fHi, fNext));
          const bw = Math.max(1, xn - x);
          const y = yOf(specBuf[i]);
          specCtx.fillRect(x, y, bw, h - y);
        }
      }

      // Update / draw the noise-baseline line (averaged when gate is closed)
      if (!state.gateOpen) {
        if (!noiseBaselineDb || noiseBaselineDb.length !== specBuf.length) {
          noiseBaselineDb = new Float32Array(specBuf.length);
          for (let i = 0; i < specBuf.length; i++) noiseBaselineDb[i] = specBuf[i];
        } else {
          const alpha = 0.05;
          for (let i = 0; i < specBuf.length; i++) {
            const v = specBuf[i];
            if (isFinite(v)) {
              noiseBaselineDb[i] = (1 - alpha) * noiseBaselineDb[i] + alpha * v;
            }
          }
        }
      }
      if (noiseBaselineDb) {
        specCtx.strokeStyle = '#fc3';
        specCtx.lineWidth = 1.2;
        specCtx.beginPath();
        let started = false;
        for (let i = firstBin; i <= lastBin; i++) {
          const f = i * sr / fft;
          const x = xOf(f);
          const y = yOf(noiseBaselineDb[i]);
          if (!started) { specCtx.moveTo(x, y); started = true; }
          else specCtx.lineTo(x, y);
        }
        specCtx.stroke();
      }
    }

    window.__atcSquelchPanel = {
      update(state) {
        const db = state.lastRmsDb;
        bar.style.width = dbToPct(db) + '%';
        bar.style.background = (settings.enabled && state.gateOpen) ? '#3f9' : '#a55';
        mFloor.style.left = dbToPct(state.floorDb) + '%';
        mOpen.style.left  = dbToPct(state.lastOpenTh ?? (state.floorDb + settings.openOffsetDb)) + '%';
        mClose.style.left = dbToPct(state.lastCloseTh ?? (state.floorDb + settings.closeOffsetDb)) + '%';
        mLevel.style.left = dbToPct(db) + '%';
        // -120 dB is our zero-signal floor (silence). Display as -∞ rather
        // than the bare number so it doesn't look like a real reading.
        rms.textContent = (!isFinite(db) || db <= -100) ? '-∞ dB' : `${db.toFixed(1)} dB`;
        fl.textContent  = `floor ${state.floorDb.toFixed(1)}`;

        // Live status line
        let cls = 'status', txt;
        if (!settings.enabled) { txt = 'GATE BYPASSED (audio passes through)'; }
        else if (state.gateOpen) {
          const closeTh = state.floorDb + settings.closeOffsetDb;
          if (state.envDb < closeTh) {
            const msLeft = Math.max(0, settings.holdMs - (state.ctx.currentTime - state.lastEnvAboveAt) * 1000);
            txt = `OPEN — closing in ${msLeft.toFixed(0)} ms`;
            cls += ' closing';
          } else {
            txt = 'OPEN — transmission active';
            cls += ' open';
          }
        } else { txt = 'muted (noise)'; cls += ' muted'; }
        status.textContent = txt;
        status.className = cls;

        drawSpectrum(state);
      },
    };
  }
})();
