'use strict';

/*
 * app.js — morse-key-demo UI.
 * Three input paths, one decoder:
 *   - Keyboard key: hold the SPACEBAR as a straight key, zero hardware
 *   - Connect board: edges arrive over serial (wired key, or wireless bridge)
 *   - Try without hardware: the simulator keys "SOS HI"
 * Switching source (or a board rebooting) resets the decoder and the strip:
 * each source has its own clock, and mixing them makes stray letters.
 * Shows a timing strip, live dit/dah symbols, decoded letters, and an
 * alphabet chart that highlights the current pattern.
 */

import { Bridge } from './bridge.js';
import { SimBridge } from './sim.js';
import { MorseDecoder, MORSE } from './decoder.js';
import { initViews } from './views.js';
import { initInstall } from './install.js';
import { initPresenter } from './presenter.js';
import { CaptureLogger, bindLogPanel } from './logger.js';
import { createIdent, hex2 } from './ident.js';

const $ = s => document.querySelector(s);
const logEl = $('#log');
function log(t) { logEl.textContent += t; if (logEl.textContent.length > 20000) logEl.textContent = logEl.textContent.slice(-15000); logEl.scrollTop = logEl.scrollHeight; }
function cssVar(n) { return getComputedStyle(document.documentElement).getPropertyValue(n).trim(); }

let bridge = null, simulated = false, keyboardMode = false, role = null;

// ---- wireless filter: magic byte + key ID (only the bridge uses them) ----
const ident = createIdent('morse-key-demo', { anyNode: true });
ident.bind($('#identMagic'), $('#identNode'));
ident.bind($('#fwMagic'), $('#fwNode'));
ident.onChange(async () => {
  if (!bridge || role !== 'bridge') return;
  try { await ident.sendToBridge(bridge); log(`→ MAGIC ${ident.get().magic} / NODE ${ident.get().node}\n`); } catch (e) { log('[error] ' + e.message + '\n'); }
});
function keyHeard(yes) { const el = $('#keyheard'); el.textContent = yes == null ? '' : yes ? '● key heard' : '○ key not heard (off, out of range, or other magic/ID)'; el.className = 'inline ' + (yes ? 'ok' : 'warn'); }
let decoder = new MorseDecoder(Number($('#dit').value));
let decoded = '';
let currentSymbols = '';

// ---- timing strip: a scrolling trace of key up/down over time ----
const strip = $('#strip'), sctx = strip.getContext('2d');
const trace = []; // {ms, down}
let keyState = false, baseMs = null;
// The board's (or simulator's) clock and the page's clock are unrelated, so
// "now on the board's clock" is extrapolated from the last edge we saw.
let lastEdgeMs = null, lastEdgePerf = null;
function boardNow() { return lastEdgeMs == null ? 0 : lastEdgeMs + (performance.now() - lastEdgePerf); }
// Size the canvas bitmap to its on-screen size × devicePixelRatio so text and
// lines stay crisp. CSS controls the layout size; this just follows it.
function fitStrip() {
  const dpr = window.devicePixelRatio || 1;
  const w = Math.max(1, Math.round(strip.clientWidth * dpr));
  const h = Math.max(1, Math.round(strip.clientHeight * dpr));
  if (strip.width !== w || strip.height !== h) { strip.width = w; strip.height = h; }
  sctx.setTransform(dpr, 0, 0, dpr, 0, 0);   // draw in CSS pixels from here on
  return { W: strip.clientWidth, H: strip.clientHeight };
}
new ResizeObserver(() => drawStrip()).observe(strip);
function pushEdge(down, ms) {
  if (baseMs == null) baseMs = ms;
  lastEdgeMs = ms; lastEdgePerf = performance.now();
  logger.push('edges', [new Date().toISOString(), down ? 1 : 0, ms]);
  trace.push({ t: ms - baseMs, down });
  while (trace.length > 4000) trace.shift();
  keyState = down;
}
function drawStrip() {
  const { W, H } = fitStrip();
  sctx.clearRect(0, 0, W, H);
  const windowMs = 6000; // show last 6 s
  const nowT = trace.length ? trace[trace.length - 1].t : 0;
  const t0 = nowT - windowMs;
  sctx.strokeStyle = cssVar('--accent'); sctx.lineWidth = 2;
  sctx.beginPath();
  const hi = H * 0.3, lo = H * 0.75;
  let started = false, prevState = false;
  // start from current-ish
  for (let i = 0; i < trace.length; i++) {
    const e = trace[i];
    if (e.t < t0) { prevState = e.down; continue; }
    const x = (e.t - t0) / windowMs * W;
    const yPrev = prevState ? hi : lo;
    const yNew = e.down ? hi : lo;
    if (!started) { sctx.moveTo(0, yPrev); started = true; }
    sctx.lineTo(x, yPrev);  // horizontal to the edge
    sctx.lineTo(x, yNew);   // vertical at the edge
    prevState = e.down;
  }
  // extend to right edge at the last state
  const yEnd = (keyState) ? hi : lo;
  if (started) sctx.lineTo(W, yEnd); else { sctx.moveTo(0, lo); sctx.lineTo(W, lo); }
  sctx.stroke();
  sctx.fillStyle = cssVar('--muted'); sctx.font = '11px system-ui, sans-serif';
  sctx.fillText('key down', 4, hi - 4);
  sctx.fillText('key up', 4, lo + 12);
}

// ---- alphabet chart ----
// Everything the decoder can produce, grouped: letters, digits, punctuation.
function buildAlphabet() {
  const el = $('#alphabet');
  const chip = ([pat, c]) => `<span class="al" data-pat="${pat}"><b>${c}</b> ${pat.replace(/\./g, '·').replace(/-/g, '–')}</span>`;
  const groups = [
    ['Letters', ([, c]) => /^[A-Z]$/.test(c)],
    ['Digits', ([, c]) => /^[0-9]$/.test(c)],
    ['Punctuation', ([, c]) => !/^[A-Z0-9]$/.test(c)],
  ];
  el.innerHTML = groups.map(([name, test]) => {
    const items = Object.entries(MORSE).filter(test);
    return items.length ? `<div class="algroup"><span class="alname">${name}</span>${items.map(chip).join('')}</div>` : '';
  }).join('');
}
function highlightPattern(pat) {
  document.querySelectorAll('.al').forEach(s => s.classList.toggle('hot', s.dataset.pat === pat && pat));
}

// ---- handle a decoder event list ----
function applyEvents(evs) {
  for (const ev of evs) {
    if (ev.symbol) { logger.push('symbols', [new Date().toISOString(), ev.symbol]); currentSymbols += ev.symbol; $('#symbols').textContent = currentSymbols.replace(/\./g, '·').replace(/-/g, '–'); highlightPattern(currentSymbols); }
    if (ev.letter) { logger.push('decoded', [new Date().toISOString(), ev.letter]); decoded += ev.letter; currentSymbols = ''; $('#symbols').textContent = ''; highlightPattern(''); $('#decoded').textContent = decoded; }
    if (ev.space) { logger.push('decoded', [new Date().toISOString(), ' ']); decoded += ' '; $('#decoded').textContent = decoded; }
  }
}

// ---- start over: a new source has its own clock ----
function resetTiming() {
  decoder = new MorseDecoder(Number($('#dit').value));
  currentSymbols = ''; $('#symbols').textContent = ''; highlightPattern('');
  trace.length = 0; keyState = false; baseMs = null; lastEdgeMs = null; lastEdgePerf = null;
  silence();
  drawStrip();
}

// ---- sidetone audio (Web Audio): beep while the key is down ----
let audioCtx = null, osc = null, gain = null;
function ensureAudio() {
  if (audioCtx) return;
  const AC = window.AudioContext || window.webkitAudioContext;
  if (!AC) return;
  audioCtx = new AC();
  osc = audioCtx.createOscillator();
  gain = audioCtx.createGain();
  osc.type = 'sine';
  osc.frequency.value = 600;          // classic CW sidetone
  gain.gain.value = 0;                // silent until keyed
  osc.connect(gain).connect(audioCtx.destination);
  osc.start();
}
let toneOnSince = null;             // performance.now() when the tone started, or null
function tone(on) {
  if (!on) { silence(); return; }
  if (!$('#audio').checked) return;
  ensureAudio();
  if (!audioCtx) return;
  if (audioCtx.state === 'suspended') audioCtx.resume();
  const t = audioCtx.currentTime;
  gain.gain.cancelScheduledValues(t);
  gain.gain.setTargetAtTime(0.15, t, 0.005);   // short ramp avoids clicks
  toneOnSince = performance.now();
}
// Cut the sidetone no matter what state the key logic thinks it's in. Called
// on key-up, Clear, Disconnect, bridge close, and by the watchdog below.
function silence() {
  toneOnSince = null;
  if (!audioCtx || !gain) return;
  const t = audioCtx.currentTime;
  gain.gain.cancelScheduledValues(t);
  gain.gain.setTargetAtTime(0, t, 0.005);
}
const TONE_WATCHDOG_MS = 3000;      // longest plausible key-down; a dah at the slowest dit is ~1.2 s

// ---- edge entry point (from serial, sim, or keyboard) ----
function onEdge(down, ms) {
  pushEdge(down, ms);
  tone(down);
  applyEvents(decoder.feedEdge(down, ms));
}

// periodic flush so a trailing letter resolves, plus redraw
setInterval(() => {
  applyEvents(decoder.flush(boardNow()));
  // If a key-up edge was lost (unplugged mid-press, sim stopped, etc.), don't
  // leave the beep running forever.
  if (toneOnSince != null && performance.now() - toneOnSince > TONE_WATCHDOG_MS) { silence(); keyState = false; }
  drawStrip();
}, 60);
let perfBase = performance.now();

// ---- line handler ----
function setMode(text) { $('#mode').textContent = text; }
function setRole(r) {
  role = r;
  setMode(r === 'bridge' ? 'Wireless' : r === 'key' ? 'Wired' : r || '—');
  $('#identwrap').hidden = r !== 'bridge';
  $('#logcmd').disabled = $('#logsend').disabled = r !== 'bridge' || simulated;
}
function onLine(obj) {
  if (obj.t === 'hello') {
    // A hello means a (re)booted board: its clock restarted, so start the decoder over.
    resetTiming();
    setRole(obj.simulated ? 'Simulator' : obj.role);
    log(`[board] role ${obj.role}${obj.proto ? ', proto ' + obj.proto : ''}${obj.simulated ? ' (sim)' : ''}\n`);
    if (obj.role === 'bridge' && !simulated) {
      if (!(obj.proto >= 2)) log('[warn] older bridge firmware (no key ID filter, no heartbeat). Reinstall both boards from the Firmware tab.\n');
      if (obj.magic != null) $('#identline').textContent = `bridge listens for magic ${hex2(obj.magic)}, ${obj.node ? 'key ' + obj.node : 'any key'}`;
      const v = ident.get();
      if (obj.magic !== v.magic || obj.node !== v.node) ident.sendToBridge(bridge).catch(() => {});
    }
    return;
  }
  if (obj.t === 'cfg') {
    if (role !== 'bridge') setRole('bridge');    // a bridge that was already running answers CFG? instead of hello
    $('#identline').textContent = `bridge listens for magic ${hex2(obj.magic)}, ${obj.node ? 'key ' + obj.node : 'any key'}`;
    return;
  }
  if (obj.t === 'error') { log(`[bridge error] ${obj.msg}\n`); return; }
  if (obj.t === 'stats') { if (obj.lost > lostSeen) log(`[bridge] ${obj.lost - lostSeen} key edge(s) lost on the air\n`); lostSeen = obj.lost; return; }
  if (obj.t === 'idle') { keyHeard(false); if (keyState) onEdge(false, boardNow()); return; }
  if (obj.t === 'edge') {
    if (role === 'bridge') keyHeard(true);
    if (obj.late) log('[bridge] a key edge was lost; the key\'s heartbeat put it right\n');
    onEdge(!!obj.down, typeof obj.ms === 'number' ? obj.ms : Date.now());
  }
}
let lostSeen = 0;

// ---- keyboard mode: spacebar as a straight key ----
let spaceDown = false;
// Typing in a text box (the mark label, the serial box) is not keying.
const typing = e => e.target instanceof HTMLElement && e.target.matches('input:not([type=checkbox]):not([type=range]), textarea, select');
function kbDown(e) {
  if (!keyboardMode || e.code !== 'Space' || e.repeat || views.current || typing(e)) return;
  e.preventDefault(); if (spaceDown) return; spaceDown = true;
  onEdge(true, performance.now() - perfBase);
}
function kbUp(e) {
  if (!keyboardMode || e.code !== 'Space' || views.current || !spaceDown) return;
  e.preventDefault(); spaceDown = false;
  onEdge(false, performance.now() - perfBase);
}
window.addEventListener('keydown', kbDown);
window.addEventListener('keyup', kbUp);
// Alt-tab with the spacebar held: the keyup never comes, so release it here.
window.addEventListener('blur', () => { if (spaceDown) { spaceDown = false; onEdge(false, performance.now() - perfBase); } });

// Browsers only allow sound after a click or keypress; unlock it on the first one.
const unlockAudio = () => { if ($('#audio').checked) { ensureAudio(); if (audioCtx?.state === 'suspended') audioCtx.resume(); } };
window.addEventListener('pointerdown', unlockAudio, { once: true });
window.addEventListener('keydown', unlockAudio, { once: true });

// ---- controls ----
function setStatus(t, c) { if (!c && !keyboardMode && logger.recording) logger.stop(); paintLog(logger); $('#status').textContent = t; $('#status').className = c ? 'ok' : ''; $('#connect').disabled = c || keyboardMode; $('#sim').disabled = c || keyboardMode; $('#disconnect').disabled = !c; }

async function start(useSim) {
  simulated = useSim;
  resetTiming(); lostSeen = 0; keyHeard(null);
  bridge = useSim ? new SimBridge() : new Bridge();
  bridge.onLine = onLine;
  bridge.onRaw = t => { if (!useSim) log(t); };
  bridge.onClose = e => { silence(); keyState = false; log(`\n[closed] ${e?.message || ''}\n`); setStatus('Disconnected', false); bridge = null; };
  try {
    log(useSim ? '[sim] starting\n' : '[serial] requesting port\n'); await bridge.connect(); setStatus(useSim ? 'Simulator running' : 'Board connected', true);
    // A board that was already running never says hello. A bridge answers CFG? (and
    // learns our filter); a key board ignores both lines.
    if (!useSim) { await ident.sendToBridge(bridge); await bridge.send('CFG?'); }
  }
  catch (e) { log(`[error] ${e.message}\n`); setStatus(e.message, false); bridge = null; }
}
async function stop() { silence(); keyState = false; if (bridge) { try { await bridge.disconnect(); } catch {} } bridge = null; setRole(null); keyHeard(null); setStatus('Not connected', false); log('[disconnected]\n'); }

$('#connect').addEventListener('click', () => start(false));
$('#sim').addEventListener('click', () => start(true));
$('#disconnect').addEventListener('click', stop);
$('#clear').addEventListener('click', () => {
  decoded = ''; $('#decoded').textContent = '';
  resetTiming();     // also clears the timing waveform and stops any tone
});

$('#dit').addEventListener('input', () => { $('#ditval').textContent = $('#dit').value; decoder.setDit(Number($('#dit').value)); });

$('#audio').addEventListener('change', () => {
  if ($('#audio').checked) { ensureAudio(); if (audioCtx?.state === 'suspended') audioCtx.resume(); }
  else silence();
});

async function sendRaw() {
  const cmd = $('#logcmd').value.trim(); if (!cmd || !bridge) return;
  $('#logcmd').value = '';
  try { await bridge.send(cmd); log('→ ' + cmd + '\n'); } catch (e) { log('[error] ' + e.message + '\n'); }
}
$('#logsend').addEventListener('click', sendRaw);
$('#logcmd').addEventListener('keydown', e => { if (e.key === 'Enter') sendRaw(); });

$('#kbmode').addEventListener('click', async () => {
  keyboardMode = !keyboardMode;
  $('#kbmode').setAttribute('aria-pressed', String(keyboardMode));
  $('#kbmode').classList.toggle('on', keyboardMode);
  $('#kbmode').blur();          // so the spacebar doesn't "click" the button again
  if (keyboardMode && bridge) await stop();
  resetTiming();
  unlockAudio();
  if (keyboardMode) document.body.dataset.nohotkey = '1'; else delete document.body.dataset.nohotkey;   // spacebar keys; P must not flip presenter
  setMode(keyboardMode ? 'Keyboard' : '—');
  $('#kbhint').hidden = !keyboardMode;
  setStatus(keyboardMode ? 'hold SPACE' : 'Not connected', false);
});

// ---- doc views + firmware install ----
const views = initViews(
  $('#instrument'),
  { hardware: $('#hardware'), firmware: $('#firmware'), about: $('#about') },
  [...document.querySelectorAll('nav a[data-view]')],
);
initInstall({
  ident,
  installBridge: $('#fwInstallBridge'), installKey: $('#fwInstallKey'), status: $('#fwStatus'), bar: $('#fwBar'), log: $('#fwLog'), noRepl: $('#fwNoRepl'),
  cpFile: $('#cpFile'), cpLoad: $('#cpLoad'), cpName: $('#cpName'), cpFlash: $('#cpFlash'),
}, { releaseSerial: async () => { if (bridge && !simulated) await stop(); } });

// ---- presenter mode + data logging ----
initPresenter($('#presenter'));
const logger = new CaptureLogger({
  edges:   ['iso_time', 'down', 'ms'],
  symbols: ['iso_time', 'symbol'],
  decoded: ['iso_time', 'char'],
}, 'morse-key-demo');
const paintLog = bindLogPanel(logger, $, {
  isConnected: () => !!bridge || keyboardMode,
  meta: () => ({ source: keyboardMode ? 'keyboard' : simulated ? 'simulator' : 'board', notes: 'edges.csv: one row per key edge; down=1 press, 0 release; ms = board clock.\nsymbols.csv: . or - as the page decoded them. decoded.csv: letters, with a space row at word gaps.' }),
  log,
});

if (!navigator.serial) $('#nowebserial').hidden = false;
buildAlphabet();
setStatus('Not connected', false);
setMode('—');
log('Ready. Click ⌨ Keyboard key and hold SPACE, or connect a board, or try the simulator.\n');
