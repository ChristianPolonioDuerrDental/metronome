'use strict';

/* Master/Client-Synchronisation per WebRTC-DataChannel (Peer-to-Peer, ohne eigenen Server).
   Der Verbindungsaufbau läuft über kurze Codes (QR oder Text), die zwischen den Geräten
   ausgetauscht werden. Danach sendet der Master nur das Taktraster (Tempo + Ankerzeitpunkt);
   die Clients berechnen Klicks und Animation selbst und gleichen ihre Uhr per Ping/Pong ab. */

const ICE = { iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] };

/* ---------- Kompakte Signalisierung ---------- */
// Statt der ganzen SDP (~500 Bytes+) wird nur ausgetauscht, was für eine DataChannel-Verbindung nötig ist.
const toB64u = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const fromB64u = (s) => [...atob(s.replace(/-/g, '+').replace(/_/g, '/'))].map((c) => c.charCodeAt(0));

function encodeSignal(sdp) {
  const get = (re) => (sdp.match(re) || [])[1];
  const u = get(/a=ice-ufrag:(\S+)/), p = get(/a=ice-pwd:(\S+)/), fp = get(/a=fingerprint:sha-256 (\S+)/);
  if (!u || !p || !fp) throw new Error('Unerwartetes Verbindungsformat');
  const cands = [...sdp.matchAll(/a=candidate:\S+ (\d+) (\S+) \d+ (\S+) (\d+) typ (host|srflx)/g)]
    .filter((m) => m[1] === '1' && m[2].toLowerCase() === 'udp' && !/^fe80/i.test(m[3]))
    .slice(0, 5)
    .map((m) => `${m[3]}/${m[4]}/${m[5] === 'host' ? 'h' : 's'}`);
  return ['M1', u, p, toB64u(fp.split(':').map((h) => parseInt(h, 16))), cands.join(',')].join('|');
}

function decodeSignal(text) {
  const parts = text.trim().split('|');
  if (parts[0] !== 'M1' || parts.length < 5) throw new Error('Ungültiger Code');
  const fp = fromB64u(parts[3]).map((b) => b.toString(16).padStart(2, '0').toUpperCase()).join(':');
  return { u: parts[1], p: parts[2], fp, c: parts[4] ? parts[4].split(',').map((x) => x.split('/')) : [] };
}

function buildSdp(type, d) {
  const cands = d.c.map(([ip, port, t], i) => (t === 'h'
    ? `a=candidate:${i + 1} 1 udp ${2122260223 - i} ${ip} ${port} typ host`
    : `a=candidate:${i + 1} 1 udp ${1686052607 - i} ${ip} ${port} typ srflx raddr 0.0.0.0 rport 0`));
  return [
    'v=0', 'o=- 1 2 IN IP4 127.0.0.1', 's=-', 't=0 0', 'a=group:BUNDLE 0', 'a=msid-semantic: WMS',
    'm=application 9 UDP/DTLS/SCTP webrtc-datachannel', 'c=IN IP4 0.0.0.0',
    `a=ice-ufrag:${d.u}`, `a=ice-pwd:${d.p}`, 'a=ice-options:trickle',
    `a=fingerprint:sha-256 ${d.fp}`, `a=setup:${type === 'offer' ? 'actpass' : 'active'}`,
    'a=mid:0', 'a=sctp-port:5000', 'a=max-message-size:262144', ...cands,
  ].join('\r\n') + '\r\n';
}

function gathered(pc) {
  return new Promise((resolve) => {
    if (pc.iceGatheringState === 'complete') return resolve();
    const done = () => { clearTimeout(t); pc.removeEventListener('icegatheringstatechange', on); resolve(); };
    const on = () => pc.iceGatheringState === 'complete' && done();
    const t = setTimeout(done, 3500);
    pc.addEventListener('icegatheringstatechange', on);
  });
}

function newLink() {
  const pc = new RTCPeerConnection(ICE);
  // Vorab vereinbarter Kanal: auf beiden Seiten identisch, kein ondatachannel nötig
  const ch = pc.createDataChannel('metronome', { negotiated: true, id: 0 });
  return { pc, ch };
}

/* ---------- Master ---------- */
let pending = null;

async function masterOffer() {
  pending?.pc.close();
  const link = pending = newLink();
  link.ch.onopen = () => masterOpened(link);
  link.ch.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.t === 'p') link.ch.send(JSON.stringify({ t: 'o', c: m.c, m: performance.now() }));
  };
  link.ch.onclose = () => masterDropped(link);
  link.pc.onconnectionstatechange = () => {
    if (['failed', 'closed'].includes(link.pc.connectionState)) masterDropped(link);
  };
  await link.pc.setLocalDescription(await link.pc.createOffer());
  await gathered(link.pc);
  if (pending !== link) return null;
  return encodeSignal(link.pc.localDescription.sdp);
}

async function masterAnswer(text) {
  if (!pending) throw new Error('Kein offener Code – bitte neu erzeugen');
  await pending.pc.setRemoteDescription({ type: 'answer', sdp: buildSdp('answer', decodeSignal(text)) });
}

function masterOpened(link) {
  if (pending === link) pending = null;
  peers.push(link);
  link.ch.send(JSON.stringify(snapshot()));
  updateSyncUI();
  if (dlg.open) showMaster();   // sofort Code für das nächste Gerät bereitstellen
}

function masterDropped(link) {
  const i = peers.indexOf(link);
  if (i >= 0) peers.splice(i, 1);
  link.pc.close();
  updateSyncUI();
}

function masterEnd() {
  pending?.pc.close(); pending = null;
  peers.splice(0).forEach((l) => l.pc.close());
  role = 'solo';
  updateSyncUI();
}

/* ---------- Client ---------- */
let link = null, clockTimer = null, pingCount = 0, samples = [];

async function clientJoin(text) {
  initAudio();                       // innerhalb der Nutzergeste: Audio entsperren (auch iOS)
  await ctx.resume();
  keepAlive.play().catch(() => {});
  const d = decodeSignal(text);
  leaveClient(true);
  const l = link = newLink();
  l.ch.onopen = () => clientOpened(l);
  l.ch.onclose = () => clientClosed(l);
  l.ch.onmessage = (e) => clientMessage(JSON.parse(e.data));
  l.pc.onconnectionstatechange = () => {
    if (['failed', 'closed'].includes(l.pc.connectionState)) clientClosed(l);
  };
  await l.pc.setRemoteDescription({ type: 'offer', sdp: buildSdp('offer', d) });
  await l.pc.setLocalDescription(await l.pc.createAnswer());
  await gathered(l.pc);
  return encodeSignal(l.pc.localDescription.sdp);
}

function clientOpened(l) {
  if (link !== l) return;
  role = 'client';
  clock.offset = null; samples = []; pingCount = 0;
  lockControls(true);
  clockTimer = makeTimer(() => {
    if (l.ch.readyState !== 'open') return;
    // Anfangs schnell (alle 250 ms) für einen raschen ersten Abgleich, danach jede Sekunde
    if (pingCount < 12 || pingCount % 4 === 0) l.ch.send(JSON.stringify({ t: 'p', c: performance.now() }));
    pingCount++;
  }, 250);
  updateSyncUI();
  if (dlg.open) show('client-on');
}

function clientMessage(m) {
  if (m.t === 'o') return onPong(m);
  if (m.t !== 's') return;
  S.bpm = m.bpm; S.beats = m.beats; S.subdiv = m.subdiv;
  renderUI();
  if (m.run) {
    Object.assign(G, { run: true, bpm: m.bpm, beats: m.beats, subdiv: m.subdiv, anchorPerf: m.a, anchorStep: m.as, anchorK: m.ak });
    S.running = true;
    clientApply();
  } else {
    G.run = false; S.running = false;
    engineStop();
  }
}

function clientApply() {
  if (clock.offset === null || !G.run) return;
  if (engineRunning) retarget(); else engineStart();
}

// Uhrenabgleich: Stichprobe mit der kürzesten Laufzeit ist am wenigsten durch Netzwerkjitter verfälscht
function onPong(m) {
  const r = performance.now(), rtt = r - m.c, off = m.m - (m.c + r) / 2;
  samples.push({ rtt, off });
  if (samples.length > 8) samples.shift();
  const best = samples.reduce((a, b) => (b.rtt <= a.rtt ? b : a));
  if (clock.offset === null) {
    if (samples.length < 4) return;
    clock.offset = best.off;
    clientApply();
  } else {
    clock.offset += clamp(best.off - clock.offset, -0.5, 0.5);   // langsam nachführen, kein Sprung
  }
  clock.rtt = best.rtt;
  updateSyncUI();
}

function clientClosed(l) {
  if (link !== l) return;
  const wasConnected = role === 'client';
  leaveClient();
  if (wasConnected) setMsg('Verbindung zum Master getrennt.');
}

function leaveClient(keepAudio) {
  const l = link; link = null;
  if (l) { l.ch.onclose = null; l.pc.close(); }
  clockTimer?.stop(); clockTimer = null;
  const was = role === 'client';
  role = 'solo';
  clock.offset = null;
  if (was) {
    S.running = false; G.run = false;
    engineStop();
    if (!keepAudio) keepAlive?.pause();
    lockControls(false);
    Object.assign(S, JSON.parse(localStorage.getItem('metronome') || '{}'));   // eigene Einstellungen zurück
    S.bpm = S.bpm || 120; S.beats = S.beats || 4; S.subdiv = S.subdiv || 1;
    renderUI();
  }
  updateSyncUI();
}

function lockControls(on) {
  document.body.classList.toggle('client', on);
  document.querySelectorAll('.panel button, .panel input:not(#volume)').forEach((el) => { el.disabled = on; });
}

/* ---------- Dialog ---------- */
const dlg = $('syncDlg');
let scanStream = null, scanning = false, scanBack = 'home';

function show(view) {
  dlg.querySelectorAll('.view').forEach((v) => v.classList.toggle('active', v.dataset.view === view));
  $('syncTitle').textContent = { home: 'Geräte synchronisieren', master: 'Master', client: 'Client', scan: 'Code scannen', 'client-on': 'Client' }[view];
  setMsg('');
}
function setMsg(t) { $('syncMsg').textContent = t; }

function updateSyncUI() {
  const b = $('syncBtn');
  b.classList.toggle('on', role !== 'solo');
  b.textContent = role === 'master' ? `⇄ Master · ${peers.length}` : role === 'client' ? '⇄ Client' : '⇄ Sync';
  $('masterCount').textContent = peers.length
    ? `${peers.length} Gerät${peers.length > 1 ? 'e' : ''} verbunden. Weitere können jederzeit dazukommen.`
    : 'Noch kein Gerät verbunden.';
  if (role === 'client') {
    $('clientInfo').textContent = clock.offset === null
      ? 'Verbunden – Uhren werden abgeglichen …'
      : `Verbunden. Tempo und Start kommen vom Master. Laufzeit ${Math.round(clock.rtt)} ms.`;
  }
}

function drawQr(canvasEl, text) {
  const q = qrcode(0, 'L');
  q.addData(text); q.make();
  const n = q.getModuleCount(), px = 6, quiet = 4, size = (n + quiet * 2) * px;
  canvasEl.width = canvasEl.height = size;
  const c = canvasEl.getContext('2d');
  c.fillStyle = '#fff'; c.fillRect(0, 0, size, size);
  c.fillStyle = '#000';
  for (let r = 0; r < n; r++) for (let k = 0; k < n; k++) if (q.isDark(r, k)) c.fillRect((k + quiet) * px, (r + quiet) * px, px, px);
}

async function copyText(text) {
  try { await navigator.clipboard.writeText(text); setMsg('Code kopiert.'); }
  catch { setMsg('Kopieren nicht möglich – bitte Code manuell übertragen.'); }
}

let offerCode = '', answerCode = '';

async function showMaster() {
  role = 'master';
  show('master');
  updateSyncUI();
  $('answerIn').value = '';
  $('offerBusy').hidden = false;
  offerCode = '';
  try {
    const code = await masterOffer();
    if (code === null) return;
    offerCode = code;
    drawQr($('offerQr'), code);
    $('offerBusy').hidden = true;
  } catch (e) { setMsg('Fehler: ' + e.message); }
}

async function loadJsQr() {
  if (window.jsQR) return;
  await new Promise((res, rej) => {
    const s = document.createElement('script');
    s.src = 'vendor/jsQR.js'; s.onload = res; s.onerror = () => rej(new Error('Scanner nicht verfügbar'));
    document.head.appendChild(s);
  });
}

async function scanCode(back, onCode) {
  scanBack = back;
  try {
    await loadJsQr();
    scanStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false });
  } catch (e) {
    setMsg('Kamera nicht verfügbar (' + (e.message || e.name) + '). Bitte Code einfügen.');
    return;
  }
  show('scan');
  const v = $('scanVideo');
  v.srcObject = scanStream;
  await v.play();
  scanning = true;
  const cv = document.createElement('canvas'), cx = cv.getContext('2d', { willReadFrequently: true });
  const loop = () => {
    if (!scanning) return;
    if (v.videoWidth) {
      const s = Math.min(1, 640 / v.videoWidth);
      cv.width = v.videoWidth * s; cv.height = v.videoHeight * s;
      cx.drawImage(v, 0, 0, cv.width, cv.height);
      const r = jsQR(cx.getImageData(0, 0, cv.width, cv.height).data, cv.width, cv.height, { inversionAttempts: 'dontInvert' });
      if (r && r.data.startsWith('M1|')) { stopScan(); onCode(r.data); return; }
    }
    setTimeout(loop, 90);
  };
  loop();
}

function stopScan() {
  scanning = false;
  scanStream?.getTracks().forEach((t) => t.stop());
  scanStream = null;
}

async function doAnswer(code) {
  try {
    show('master');
    await masterAnswer(code);
    setMsg('Verbinde …');
  } catch (e) { setMsg('Fehler: ' + e.message); }
}

async function doOffer(code) {
  show('client');
  $('clientStep1').hidden = true;
  $('clientStep2').hidden = false;
  $('clientWait').textContent = 'Antwort-Code wird erzeugt …';
  try {
    answerCode = await clientJoin(code);
    drawQr($('answerQr'), answerCode);
    $('clientWait').textContent = 'Warte auf den Master …';
  } catch (e) {
    $('clientStep1').hidden = false; $('clientStep2').hidden = true;
    setMsg('Fehler: ' + e.message);
  }
}

$('syncBtn').addEventListener('click', () => {
  dlg.showModal();
  if (role === 'master') showMaster();
  else if (role === 'client') show('client-on');
  else show('home');
  updateSyncUI();
});
$('syncClose').addEventListener('click', () => dlg.close());
dlg.addEventListener('close', stopScan);
dlg.addEventListener('click', (e) => { if (e.target === dlg) dlg.close(); });

$('roleMaster').addEventListener('click', showMaster);
$('roleClient').addEventListener('click', () => {
  show('client');
  $('clientStep1').hidden = false; $('clientStep2').hidden = true;
  $('offerIn').value = '';
});
$('clientBack').addEventListener('click', () => { leaveClient(); show('home'); });
$('offerCopy').addEventListener('click', () => copyText(offerCode));
$('answerCopy').addEventListener('click', () => copyText(answerCode));
$('answerGo').addEventListener('click', () => doAnswer($('answerIn').value));
$('offerGo').addEventListener('click', () => doOffer($('offerIn').value));
$('answerScan').addEventListener('click', () => scanCode('master', doAnswer));
$('offerScan').addEventListener('click', () => scanCode('client', doOffer));
$('scanCancel').addEventListener('click', () => { stopScan(); show(scanBack); });
$('masterEnd').addEventListener('click', () => { masterEnd(); show('home'); });
$('clientLeave').addEventListener('click', () => { leaveClient(); dlg.close(); });

updateSyncUI();
