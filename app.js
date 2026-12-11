'use strict';

/* ---------- Zustand ---------- */
const saved = JSON.parse(localStorage.getItem('metronome') || '{}');
const S = {
  bpm: saved.bpm || 120,
  beats: saved.beats || 4,
  subdiv: saved.subdiv || 1,
  volume: saved.volume ?? 0.8,
  theme: saved.theme || 'orbit',
  running: false,
};
const persist = () => {
  if (role === 'client') return;   // Vorgaben des Masters nicht als eigene Einstellungen speichern
  localStorage.setItem('metronome', JSON.stringify({
    bpm: S.bpm, beats: S.beats, subdiv: S.subdiv, volume: S.volume, theme: S.theme,
  }));
};

const $ = (id) => document.getElementById(id);
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

/* ---------- Audio-Engine: Lookahead-Scheduler auf der Audio-Uhr ---------- */
// Klicks werden ~120 ms im Voraus mit sample-genauer Startzeit (AudioContext.currentTime)
// eingeplant. Die Timer (Worker) müssen daher nicht exakt sein, nur regelmäßig genug.
const LOOKAHEAD = 0.12;   // s
const TICK_MS = 25;

let ctx = null, master = null, keepAlive = null;
let timer = null, engineRunning = false;
const queue = [];          // geplante Noten für die Visualisierung

/* Taktraster: Der Zeitpunkt jedes Schritts wird aus einem Anker berechnet (nicht inkrementell).
   Alle Zeiten sind "hörbare" Zeiten auf der performance.now()-Uhr (Ausgabelatenz eingerechnet).
   So läuft derselbe Code solo, als Master und als Client, der dem Raster des Masters folgt. */
let role = 'solo';                 // 'solo' | 'master' | 'client'
const peers = [];                  // Master: verbundene Clients
const clock = { offset: null };    // Client: Uhr des Masters minus eigene Uhr (ms)
const G = { run: false, bpm: 120, beats: 4, subdiv: 1, anchorPerf: 0, anchorStep: 0, anchorK: 0 };
let absStep = 0;                   // nächster einzuplanender Schritt
let lastPerf = 0;                  // Zeit des zuletzt behandelten Schritts (ms, lokal)
let M = null;                      // Abbildung: Audio-Zeit (s) = performance.now()/1000 + M
let calibN = 0, calibSum = 0;
let calibTicks = 6;                // Messphase nach dem Start (Ticks à 25 ms), bevor Klicks eingeplant werden
const SETTLE_TICKS = 40;           // danach (~1 s) wird die Abbildung unhörbar fein weiter zum Mittelwert geführt
// Direkt nach dem Erzeugen/Fortsetzen des AudioContext ist die Latenz-Auskunft ungenau: länger messen
const coldAudio = () => ctx.currentTime < 3;
const synced = () => role === 'client' || peers.length > 0;

const shift = () => (role === 'client' ? clock.offset || 0 : 0);
const stepMs = () => 60000 / G.bpm / G.subdiv;
const stepPerf = (s) => G.anchorPerf - shift() + (s - G.anchorStep) * stepMs();
const kOf = (s) => G.anchorK + Math.floor(s / G.subdiv) - Math.floor(G.anchorStep / G.subdiv);

// Nach jeder Rasteränderung: ersten Schritt wählen, der nach dem zuletzt behandelten kommt
function retarget() {
  const a = G.anchorPerf - shift();
  absStep = Math.max(G.anchorStep, G.anchorStep + Math.ceil((lastPerf + 1 - a) / stepMs()));
}

function sampleM() {
  const ts = ctx.getOutputTimestamp ? ctx.getOutputTimestamp() : null;
  if (ts && ts.performanceTime > 0 && ts.contextTime > 0) return ts.contextTime - ts.performanceTime / 1000;
  return ctx.currentTime - performance.now() / 1000 - (ctx.outputLatency || ctx.baseLatency || 0);
}

function makeTimer(cb, ms) {
  try {
    const src = `setInterval(()=>postMessage(0), ${ms})`;
    const w = new Worker(URL.createObjectURL(new Blob([src], { type: 'text/javascript' })));
    w.onmessage = cb;
    return { stop: () => w.terminate() };
  } catch {
    const id = setInterval(cb, ms);
    return { stop: () => clearInterval(id) };
  }
}

function silentWavUrl() {
  const n = 800, buf = new ArrayBuffer(44 + n * 2), v = new DataView(buf);
  const w = (o, s) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  w(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); w(8, 'WAVEfmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, 8000, true); v.setUint32(28, 16000, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  w(36, 'data'); v.setUint32(40, n * 2, true);
  return URL.createObjectURL(new Blob([buf], { type: 'audio/wav' }));
}

function initAudio() {
  if (ctx) return;
  ctx = new (window.AudioContext || window.webkitAudioContext)({ latencyHint: 'interactive' });
  master = ctx.createGain();
  master.gain.value = S.volume;
  master.connect(ctx.destination);
  // iOS: Ein (stummes) <audio>-Element schaltet Web Audio auch bei aktivem Stumm-Schalter hörbar.
  keepAlive = new Audio(silentWavUrl());
  keepAlive.loop = true;
  keepAlive.setAttribute('playsinline', '');
}

function click(time, kind) {
  const f = kind === 'accent' ? 1600 : kind === 'beat' ? 1100 : 800;
  const g = kind === 'accent' ? 1 : kind === 'beat' ? 0.75 : 0.35;
  const osc = ctx.createOscillator(), env = ctx.createGain();
  osc.type = 'triangle';
  osc.frequency.value = f;
  env.gain.setValueAtTime(0.0001, time);
  env.gain.exponentialRampToValueAtTime(g, time + 0.001);
  env.gain.exponentialRampToValueAtTime(0.0001, time + 0.05);
  osc.connect(env).connect(master);
  osc.start(time);
  osc.stop(time + 0.06);
}

function scheduler() {
  // Die Abbildung wird zuerst über mehrere Messungen gemittelt (Rauschen der Audio-Uhr) und danach
  // nur noch minimal nachgeführt, damit sie weder das Tempo verfälscht noch Jitter erzeugt.
  const m = sampleM();
  if (calibN < SETTLE_TICKS) {
    calibSum += m; calibN++;
    const mean = calibSum / calibN;
    // Solo genügt eine einzige Messung, damit der erste Klick sofort kommt; die Feinabstimmung läuft dann
    // in Schritten von höchstens 0,5 ms pro Tick nach, falls später Geräte dazukommen.
    if (calibN <= calibTicks) M = mean; else M += clamp(mean - M, -5e-4, 5e-4);
    if (calibN < calibTicks) return;
  } else if (synced()) {
    // Nur beim Synchronisieren der Systemuhr folgen; solo bleibt der Takt exakt auf der Audio-Uhr
    M += clamp((m - M) * 0.05, -5e-6, 5e-6);
  }
  const horizon = ctx.currentTime + LOOKAHEAD;
  for (;;) {
    const T = stepPerf(absStep), t = T / 1000 + M;
    if (t >= horizon) break;
    lastPerf = T;
    // Schritte, die schon deutlich vorbei sind (z. B. nach Tab-Einfrieren), werden übersprungen statt nachgeholt
    if (t > ctx.currentTime - 0.03) {
      const sub = absStep % G.subdiv;
      const beatInBar = Math.floor(absStep / G.subdiv) % G.beats;
      const kind = sub ? 'sub' : (beatInBar === 0 && G.beats > 1 ? 'accent' : 'beat');
      click(Math.max(t, ctx.currentTime), kind);
      queue.push({ time: t, sub, beatInBar, kind, k: kOf(absStep), interval: 60 / G.bpm });
    }
    absStep++;
  }
}

let wakeLock = null;
async function requestWake() {
  try { wakeLock = await navigator.wakeLock?.request('screen'); } catch { /* optional */ }
}

function engineStart() {
  if (engineRunning) return;
  engineRunning = true;
  M = null; calibN = 0; calibSum = 0; calibTicks = !synced() ? 1 : coldAudio() ? 24 : 6; lastPerf = performance.now();
  queue.length = 0; V.cur = null; V.ripples.length = 0;
  document.body.classList.add('running');
  keepAlive.play().catch(() => {});
  requestWake();
  retarget();
  scheduler();
  timer = makeTimer(scheduler, TICK_MS);
}

function engineStop() {
  if (!engineRunning) return;
  engineRunning = false;
  timer?.stop(); timer = null;
  if (role !== 'client') keepAlive?.pause();   // Client hält das Audio dauerhaft "entsperrt" (iOS)
  queue.length = 0; V.cur = null;
  document.body.classList.remove('running');
  wakeLock?.release?.().catch(() => {}); wakeLock = null;
}

async function start() {
  if (role === 'client' || S.running) return;
  initAudio();
  await ctx.resume();
  // Solo: praktisch sofort. Mit verbundenen Clients Vorlauf, damit das Raster rechtzeitig dort ankommt
  // (bei kaltem AudioContext mehr, damit die Kalibrierung abgeschlossen ist).
  const lead = !peers.length ? 40 : coldAudio() ? 900 : 300;
  Object.assign(G, { run: true, bpm: S.bpm, beats: S.beats, subdiv: S.subdiv,
    anchorPerf: performance.now() + lead, anchorStep: 0, anchorK: 0 });
  S.running = true;
  engineStart();
  broadcast();
}

function stop() {
  if (role === 'client') return;
  S.running = false; G.run = false;
  engineStop();
  broadcast();
}

function snapshot() {
  return S.running
    ? { t: 's', run: true, bpm: G.bpm, beats: G.beats, subdiv: G.subdiv, a: G.anchorPerf, as: G.anchorStep, ak: G.anchorK }
    : { t: 's', run: false, bpm: S.bpm, beats: S.beats, subdiv: S.subdiv };
}
function broadcast() {
  if (!peers.length) return;
  const msg = JSON.stringify(snapshot());
  peers.forEach((p) => p.ch.readyState === 'open' && p.ch.send(msg));
}

// Änderungen am laufenden Raster einarbeiten: Tempo ab dem nächsten Schritt, Taktart/Unterteilung ab dem nächsten Schlag
function commit() {
  if (role === 'client') return;
  if (S.running) {
    if (S.beats !== G.beats || S.subdiv !== G.subdiv) {
      const nb = Math.ceil(absStep / G.subdiv), s0 = nb * G.subdiv;
      const bib = S.beats === G.beats ? nb % G.beats : 0;
      Object.assign(G, { bpm: S.bpm, beats: S.beats, subdiv: S.subdiv,
        anchorPerf: stepPerf(s0), anchorK: kOf(s0), anchorStep: bib * S.subdiv });
    } else if (S.bpm !== G.bpm) {
      Object.assign(G, { bpm: S.bpm, anchorPerf: stepPerf(absStep), anchorStep: absStep, anchorK: kOf(absStep) });
    }
    retarget();
  }
  broadcast();
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && S.running) requestWake();
});

/* ---------- UI ---------- */
const TEMPO_NAMES = [[40, 'Grave'], [60, 'Largo'], [66, 'Larghetto'], [76, 'Adagio'], [108, 'Andante'],
  [120, 'Moderato'], [156, 'Allegro'], [176, 'Vivace'], [200, 'Presto'], [Infinity, 'Prestissimo']];

function renderUI() {
  $('bpmValue').textContent = S.bpm;
  $('bpmSlider').value = S.bpm;
  $('tempoName').textContent = TEMPO_NAMES.find(([m]) => S.bpm < m)[1];
  $('beatsValue').textContent = S.beats;
  document.querySelectorAll('#subdiv button').forEach((b) => b.classList.toggle('active', +b.dataset.v === S.subdiv));
}
function change() { renderUI(); persist(); commit(); }

function setBpm(v) {
  if (role === 'client') return;
  S.bpm = clamp(Math.round(v), 20, 300);
  change();
}
function setBeats(v) {
  if (role === 'client') return;
  S.beats = clamp(v, 1, 12);
  change();
}
function setSubdiv(v) {
  if (role === 'client') return;
  S.subdiv = v;
  change();
}
function setTheme(t) {
  S.theme = t;
  document.body.dataset.theme = t;
  document.querySelectorAll('#themes .chip').forEach((b) => b.classList.toggle('active', b.dataset.theme === t));
  V.ripples.length = 0;
  persist();
}

// Gedrückt halten wiederholt die Aktion
function holdRepeat(el, fn) {
  let t1, t2;
  const end = () => { clearTimeout(t1); clearInterval(t2); };
  el.addEventListener('pointerdown', (e) => {
    e.preventDefault(); fn();
    t1 = setTimeout(() => { t2 = setInterval(fn, 70); }, 350);
  });
  ['pointerup', 'pointerleave', 'pointercancel'].forEach((ev) => el.addEventListener(ev, end));
}

holdRepeat($('bpmMinus'), () => setBpm(S.bpm - 1));
holdRepeat($('bpmPlus'), () => setBpm(S.bpm + 1));
$('bpmSlider').addEventListener('input', (e) => setBpm(+e.target.value));
$('beatsMinus').addEventListener('click', () => setBeats(S.beats - 1));
$('beatsPlus').addEventListener('click', () => setBeats(S.beats + 1));
$('subdiv').addEventListener('click', (e) => { if (e.target.dataset.v) setSubdiv(+e.target.dataset.v); });
$('themes').addEventListener('click', (e) => { if (e.target.dataset.theme) setTheme(e.target.dataset.theme); });
$('volume').addEventListener('input', (e) => {
  S.volume = +e.target.value;
  if (master) master.gain.value = S.volume;
  persist();
});
$('play').addEventListener('click', () => (S.running ? stop() : start()));
// Audio schon bei der ersten Berührung wecken, damit der erste Play-Klick ohne Kaltstart sofort anspringt
document.addEventListener('pointerdown', () => {
  initAudio();
  if (ctx.state === 'suspended') ctx.resume().catch(() => {});
}, { once: true });

/* Tap-Tempo: robust gegen Ausreißer.
   - Schätzung per Theil-Sen (Median aller paarweisen Schlag-Abstände) über die letzten 12 Taps:
     ein einzelner zu früher/später Tap verschiebt das Ergebnis kaum.
   - Doppeltipps (viel zu kurzer Abstand) werden ignoriert, ein ausgelassener Schlag wird als
     zwei Schläge gezählt, eine lange Pause startet neu. */
const TAP_WINDOW = 12, TAP_MIN = 3;
let taps = [];   // { t: Zeit in ms, n: Schlagnummer }

function tapEstimate(list) {
  const slopes = [];
  for (let i = 0; i < list.length; i++) {
    for (let j = i + 1; j < list.length; j++) slopes.push((list[j].t - list[i].t) / (list[j].n - list[i].n));
  }
  slopes.sort((a, b) => a - b);
  const m = slopes.length >> 1;
  return slopes.length % 2 ? slopes[m] : (slopes[m - 1] + slopes[m]) / 2;
}

function tapRegister(now) {
  let n = 0;
  if (taps.length) {
    const last = taps[taps.length - 1], gap = now - last.t;
    const ref = taps.length >= TAP_MIN ? tapEstimate(taps) : null;
    if (gap > 2500 || (ref && gap / ref > 3.5)) taps = [];
    else if (ref && gap / ref < 0.45) return;                       // versehentlicher Doppeltipp
    else n = last.n + (ref && gap / ref > 1.5 ? Math.round(gap / ref) : 1);
  }
  taps.push({ t: now, n });
  taps = taps.slice(-TAP_WINDOW);
  if (taps.length >= TAP_MIN) setBpm(60000 / tapEstimate(taps));
}

$('tap').addEventListener('pointerdown', (e) => {
  e.preventDefault();
  tapRegister(e.timeStamp);   // Ereigniszeit statt Zeit im Handler: unabhängig von Verzögerungen
});

// Tempo per Ziehen auf der BPM-Zahl: nach oben schneller, nach unten langsamer.
// Bewusst fein abgestuft (ein BPM pro DRAG_PX Pixel), deutlich langsamer als der Regler.
const DRAG_PX = 14, DRAG_DEADZONE = 4;
(() => {
  const el = $('bpmValue');
  let start = null;
  el.addEventListener('pointerdown', (e) => {
    if (role === 'client') return;
    start = { y: e.clientY, bpm: S.bpm, active: false, id: e.pointerId };
    el.setPointerCapture(e.pointerId);
  });
  el.addEventListener('pointermove', (e) => {
    if (!start || e.pointerId !== start.id) return;
    const dy = start.y - e.clientY;
    if (!start.active) {
      if (Math.abs(dy) < DRAG_DEADZONE) return;
      start.active = true;
      el.classList.add('dragging');
    }
    setBpm(start.bpm + Math.trunc(dy / DRAG_PX));
  });
  const end = (e) => {
    if (!start || e.pointerId !== start.id) return;
    start = null;
    el.classList.remove('dragging');
  };
  ['pointerup', 'pointercancel'].forEach((ev) => el.addEventListener(ev, end));
})();

document.addEventListener('keydown', (e) => {
  if (e.code === 'Space') { e.preventDefault(); S.running ? stop() : start(); }
  else if (e.key === 'ArrowUp' || e.key === 'ArrowRight') setBpm(S.bpm + (e.shiftKey ? 10 : 1));
  else if (e.key === 'ArrowDown' || e.key === 'ArrowLeft') setBpm(S.bpm - (e.shiftKey ? 10 : 1));
});

/* ---------- Visualisierung ---------- */
// Alle Zeichnungen leiten ihre Position aus der Audio-Uhr ab (nicht aus eigenen Timern),
// daher bleiben Bild und Klang synchron.
const canvas = $('canvas'), g = canvas.getContext('2d');
let W = 0, H = 0, dpr = 1;
const V = { cur: null, last: null, ripples: [], p: 0, vt: 0 };

function resize() {
  dpr = Math.min(window.devicePixelRatio || 1, 3);
  const r = canvas.getBoundingClientRect();
  W = r.width; H = r.height;
  canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr);
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
}
new ResizeObserver(resize).observe(canvas);

const css = (n) => getComputedStyle(document.body).getPropertyValue(n).trim();
const alpha = (hex, a) => {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${n >> 16},${(n >> 8) & 255},${n & 255},${a})`;
};
const decay = (p, k = 4) => Math.exp(-p * k);

function advance() {
  V.vt = M !== null ? performance.now() / 1000 + M : 0;
  while (queue.length && queue[0].time <= V.vt) {
    const n = queue.shift();
    if (n.sub === 0) {
      V.cur = n;
      V.ripples.push({ t0: n.time, accent: n.kind === 'accent' });
      if (V.ripples.length > 8) V.ripples.shift();
    }
  }
  V.p = V.cur ? clamp((V.vt - V.cur.time) / V.cur.interval, 0, 1) : 0;
}

/* Orbit: Ring mit kreisendem Komet, ein Umlauf = ein Takt */
function drawOrbit(a1, a2) {
  const cx = W / 2, cy = H / 2, R = Math.min(W, H) * 0.42;
  const n = S.beats, beat = V.cur ? V.cur.beatInBar : -1;
  const pos = beat < 0 ? 0 : beat + V.p;
  g.lineWidth = 2; g.strokeStyle = 'rgba(255,255,255,0.1)';
  g.beginPath(); g.arc(cx, cy, R, 0, Math.PI * 2); g.stroke();

  // Schweif
  const ang = (pos / n) * Math.PI * 2 - Math.PI / 2;
  if (S.running) {
    const trail = Math.min(1.4, Math.PI * 2 / n);
    for (let i = 0; i < 40; i++) {
      const t = i / 40;
      g.strokeStyle = alpha(a1, (1 - t) * 0.5);
      g.lineWidth = 6 * (1 - t) + 1;
      g.beginPath(); g.arc(cx, cy, R, ang - (t + 0.025) * trail, ang - t * trail); g.stroke();
    }
  }
  // Schlag-Punkte
  for (let i = 0; i < n; i++) {
    const a = (i / n) * Math.PI * 2 - Math.PI / 2;
    const x = cx + Math.cos(a) * R, y = cy + Math.sin(a) * R;
    const on = i === beat, col = i === 0 && n > 1 ? a2 : a1;
    const glow = on ? decay(V.p, 3) : 0;
    g.fillStyle = alpha(col, on ? 1 : 0.35);
    g.shadowColor = col; g.shadowBlur = 8 + glow * 30;
    g.beginPath(); g.arc(x, y, 6 + glow * 8, 0, Math.PI * 2); g.fill();
  }
  g.shadowBlur = 0;
  // Komet
  if (S.running) {
    g.shadowColor = a1; g.shadowBlur = 24; g.fillStyle = '#fff';
    g.beginPath(); g.arc(cx + Math.cos(ang) * R, cy + Math.sin(ang) * R, 7, 0, Math.PI * 2); g.fill();
    g.shadowBlur = 0;
  }
  // Puls im Zentrum
  const pu = V.cur ? decay(V.p, 5) : 0, col = V.cur?.kind === 'accent' ? a2 : a1;
  const gr = g.createRadialGradient(cx, cy, 0, cx, cy, R * 0.8);
  gr.addColorStop(0, alpha(col, 0.28 * pu)); gr.addColorStop(1, alpha(col, 0));
  g.fillStyle = gr; g.beginPath(); g.arc(cx, cy, R * 0.8, 0, Math.PI * 2); g.fill();
}

/* Pendel: Klassisches Metronom, neu interpretiert */
function drawPendulum(a1, a2) {
  const px = W / 2, py = H * 0.96, L = Math.min(H * 0.8, W * 1.1), maxA = 0.42;
  const k = V.cur ? V.cur.k : 0;
  const ph = V.cur ? k + V.p : 0;
  const ang = S.running ? Math.cos(Math.PI * ph) * maxA : maxA;
  // Bogen und Endmarken
  g.lineWidth = 2; g.strokeStyle = 'rgba(255,255,255,0.1)';
  g.beginPath(); g.arc(px, py, L, -Math.PI / 2 - maxA, -Math.PI / 2 + maxA); g.stroke();
  const rightHit = V.cur && V.cur.k % 2 === 0, hit = V.cur ? decay(V.p, 5) : 0;
  [[-1, !rightHit], [1, rightHit]].forEach(([s, active]) => {
    const a = -Math.PI / 2 + s * maxA;
    const col = V.cur?.kind === 'accent' ? a2 : a1;
    g.fillStyle = alpha(col, active ? 0.3 + 0.7 * hit : 0.25);
    g.shadowColor = col; g.shadowBlur = active ? 30 * hit : 0;
    g.beginPath(); g.arc(px + Math.cos(a) * L, py + Math.sin(a) * L, 9 + (active ? 8 * hit : 0), 0, Math.PI * 2); g.fill();
  });
  g.shadowBlur = 0;
  // Stab
  const a = -Math.PI / 2 + ang, ex = px + Math.cos(a) * L, ey = py + Math.sin(a) * L;
  const grad = g.createLinearGradient(px, py, ex, ey);
  grad.addColorStop(0, 'rgba(255,255,255,0.1)'); grad.addColorStop(1, alpha(a1, 0.9));
  g.strokeStyle = grad; g.lineWidth = 5; g.lineCap = 'round';
  g.beginPath(); g.moveTo(px, py); g.lineTo(ex, ey); g.stroke();
  // Gewicht
  g.shadowColor = a1; g.shadowBlur = 28; g.fillStyle = a1;
  g.beginPath(); g.arc(ex, ey, 20, 0, Math.PI * 2); g.fill();
  g.shadowBlur = 0; g.fillStyle = '#fff';
  g.beginPath(); g.arc(ex, ey, 7, 0, Math.PI * 2); g.fill();
  g.fillStyle = 'rgba(255,255,255,0.8)';
  g.beginPath(); g.arc(px, py, 8, 0, Math.PI * 2); g.fill();
  drawDots(a1, a2, H * 0.3);
}

/* Pulse: Ripples breiten sich bei jedem Schlag aus */
function drawPulse(a1, a2) {
  const cx = W / 2, cy = H * 0.5, R = Math.min(W, H) * 0.46;
  const rise = 1.4;
  for (const r of V.ripples) {
    const age = (V.vt - r.t0) / rise;
    if (age < 0 || age > 1) continue;
    const col = r.accent ? a2 : a1, e = 1 - Math.pow(1 - age, 3);
    g.strokeStyle = alpha(col, (1 - age) * 0.8);
    g.lineWidth = 3 + (1 - age) * 6;
    g.beginPath(); g.arc(cx, cy, R * 0.25 + R * 0.85 * e, 0, Math.PI * 2); g.stroke();
  }
  const pu = V.cur ? decay(V.p, 6) : 0, col = V.cur?.kind === 'accent' ? a2 : a1;
  const r0 = R * (0.3 + 0.07 * pu);
  const gr = g.createRadialGradient(cx, cy, 0, cx, cy, r0 * 2.2);
  gr.addColorStop(0, alpha(col, 0.5 + 0.4 * pu)); gr.addColorStop(0.45, alpha(col, 0.18)); gr.addColorStop(1, alpha(col, 0));
  g.fillStyle = gr; g.beginPath(); g.arc(cx, cy, r0 * 2.2, 0, Math.PI * 2); g.fill();
  g.strokeStyle = alpha(col, 0.9); g.lineWidth = 2;
  g.beginPath(); g.arc(cx, cy, r0, 0, Math.PI * 2); g.stroke();
  drawDots(a1, a2, H - 14);
}

/* Beam: LED-Leiste mit durchlaufendem Lichtstrahl */
function drawBeam(a1, a2) {
  const n = S.beats, gap = 8, bw = (W - gap * (n - 1)) / n, y = H * 0.58, h = Math.min(H * 0.3, 150);
  const beat = V.cur ? V.cur.beatInBar : -1;
  for (let i = 0; i < n; i++) {
    const x = i * (bw + gap), on = i === beat, col = i === 0 && n > 1 ? a2 : a1;
    const glow = on ? decay(V.p, 3) : 0;
    g.shadowColor = col; g.shadowBlur = glow * 30;
    g.fillStyle = on ? alpha(col, 0.18 + 0.82 * glow) : 'rgba(255,255,255,0.07)';
    g.beginPath(); g.roundRect(x, y - h / 2, bw, h, Math.min(14, bw / 2)); g.fill();
    g.shadowBlur = 0;
    // Unterteilungs-Ticks
    for (let s = 1; s < S.subdiv; s++) {
      g.fillStyle = 'rgba(255,255,255,0.18)';
      g.fillRect(x + (bw * s) / S.subdiv - 1, y + h / 2 + 8, 2, 8);
    }
  }
  if (S.running && beat >= 0) {
    const x = ((beat + V.p) / n) * (W + gap) - gap / 2;
    const lg = g.createLinearGradient(x - 50, 0, x, 0);
    lg.addColorStop(0, alpha(a1, 0)); lg.addColorStop(1, alpha(a1, 0.35));
    g.fillStyle = lg; g.fillRect(x - 50, y - h / 2 - 12, 50, h + 24);
    g.shadowColor = '#fff'; g.shadowBlur = 16; g.fillStyle = '#fff';
    g.fillRect(x - 1.5, y - h / 2 - 12, 3, h + 24);
    g.shadowBlur = 0;
  }
}

/* Gemeinsame Schlagpunkte */
function drawDots(a1, a2, y) {
  const n = S.beats, sp = Math.min(34, (W - 40) / n), x0 = W / 2 - (sp * (n - 1)) / 2;
  const beat = V.cur ? V.cur.beatInBar : -1;
  for (let i = 0; i < n; i++) {
    const on = i === beat, col = i === 0 && n > 1 ? a2 : a1, glow = on ? decay(V.p, 3) : 0;
    g.fillStyle = alpha(col, on ? 1 : 0.3);
    g.shadowColor = col; g.shadowBlur = glow * 20;
    g.beginPath(); g.arc(x0 + i * sp, y, 5 + glow * 4, 0, Math.PI * 2); g.fill();
  }
  g.shadowBlur = 0;
}

const DRAW = { orbit: drawOrbit, pendulum: drawPendulum, pulse: drawPulse, beam: drawBeam };

function frame() {
  advance();
  g.clearRect(0, 0, W, H);
  g.save();
  DRAW[S.theme](css('--accent'), css('--accent2'));
  g.restore();
  requestAnimationFrame(frame);
}

/* ---------- Start ---------- */
setBpm(S.bpm); setBeats(S.beats); setSubdiv(S.subdiv); setTheme(S.theme);
$('volume').value = S.volume;
resize();
requestAnimationFrame(frame);

if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}
