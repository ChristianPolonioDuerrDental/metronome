'use strict';

/* Master/Client-Synchronisation per WebRTC-DataChannel (Peer-to-Peer).
   Der Master zeigt einen QR-Code mit seinen Verbindungsdaten und einem zufälligen Geheim-Topic.
   Der Client scannt ihn und schickt seine Antwort über einen öffentlichen Relay (ntfy.sh) an dieses
   Topic zurück; der Master wartet dort darauf. Es ist also nur ein Scan nötig. Der Relay sieht nur
   technische Verbindungsdaten. Ohne Internet/Relay gibt es den manuellen Austausch beider Codes.
   Danach sendet der Master nur das Taktraster (Tempo + Ankerzeitpunkt); die Clients berechnen Klicks
   und Animation selbst und gleichen ihre Uhr per Ping/Pong ab. */

const ICE = { iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] };
const RELAY = 'https://ntfy.sh/';

/* ---------- Kompakte Signalisierung ---------- */
// Statt der ganzen SDP (~500 Bytes+) wird nur ausgetauscht, was für eine DataChannel-Verbindung nötig ist.
const toB64u = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const fromB64u = (s) => [...atob(s.replace(/-/g, '+').replace(/_/g, '/'))].map((c) => c.charCodeAt(0));
const newTopic = () => 'metronome-' + toB64u(crypto.getRandomValues(new Uint8Array(16)));

// Format: M1|ufrag|pwd|fingerprint|kandidaten   bzw.   M2|topic|ufrag|pwd|fingerprint|kandidaten
function encodeSignal(sdp, topic) {
  const get = (re) => (sdp.match(re) || [])[1];
  const u = get(/a=ice-ufrag:(\S+)/), p = get(/a=ice-pwd:(\S+)/), fp = get(/a=fingerprint:sha-256 (\S+)/);
  if (!u || !p || !fp) throw new Error('Unerwartetes Verbindungsformat');
  const cands = [...sdp.matchAll(/a=candidate:\S+ (\d+) (\S+) \d+ (\S+) (\d+) typ (host|srflx)/g)]
    .filter((m) => m[1] === '1' && m[2].toLowerCase() === 'udp' && !/^fe80/i.test(m[3]))
    .slice(0, 5)
    .map((m) => `${m[3]}/${m[4]}/${m[5] === 'host' ? 'h' : 's'}`);
  return [...(topic ? ['M2', topic] : ['M1']), u, p, toB64u(fp.split(':').map((h) => parseInt(h, 16))), cands.join(',')].join('|');
}

function decodeSignal(text) {
  // Akzeptiert auch einen kompletten Beitritts-Link (…#join=<Code>)
  const link = text.match(/[#&?]join=([^&\s]+)/);
  if (link) text = decodeURIComponent(link[1]);
  const parts = text.trim().split('|');
  const topic = parts[0] === 'M2' ? parts[1] : null;
  const rest = parts.slice(parts[0] === 'M2' ? 2 : 1);
  if (!['M1', 'M2'].includes(parts[0]) || rest.length < 4) throw new Error('Ungültiger Code');
  const fp = fromB64u(rest[2]).map((b) => b.toString(16).padStart(2, '0').toUpperCase()).join(':');
  return { topic, u: rest[0], p: rest[1], fp, c: rest[3] ? rest[3].split(',').map((x) => x.split('/')) : [] };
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
  return { pc, ch, es: null };
}

function closeLink(l) {
  l.es?.close(); l.es = null;
  l.pc.close();
}

const relaySend = async (topic, text) => {
  const r = await fetch(RELAY + topic, { method: 'POST', body: text });
  if (!r.ok) throw new Error('Relay-Fehler ' + r.status);
};

/* ---------- Master ---------- */
let pending = null;

async function masterOffer() {
  if (pending) closeLink(pending);
  const link = pending = newLink();
  link.topic = newTopic();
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
  listenForAnswer(link);
  return encodeSignal(link.pc.localDescription.sdp, link.topic);
}

// Wartet auf die Antwort des Clients über den Relay (Ein-Scan-Verfahren)
function listenForAnswer(link) {
  if (typeof EventSource === 'undefined') return;
  const es = link.es = new EventSource(`${RELAY}${link.topic}/sse`);
  es.onopen = () => { $('masterWait').textContent = 'Warte auf den Client …'; };
  es.onerror = () => {
    $('masterWait').textContent = 'Relay nicht erreichbar – bitte manuell verbinden (unten).';
    $('manualBox').open = true;
  };
  es.onmessage = async (e) => {
    let msg;
    try { msg = JSON.parse(e.data); } catch { return; }
    if (msg.event !== 'message' || !msg.message || link.pc.signalingState !== 'have-local-offer') return;
    try {
      setMsg('Antwort erhalten – verbinde …');
      await link.pc.setRemoteDescription({ type: 'answer', sdp: buildSdp('answer', decodeSignal(msg.message)) });
      es.close();   // Antwort angenommen, Relay wird nicht mehr gebraucht
    } catch (err) { setMsg('Fehler: ' + err.message); }
  };
}

async function masterAnswer(text) {
  if (!pending) throw new Error('Kein offener Code – bitte neu erzeugen');
  await pending.pc.setRemoteDescription({ type: 'answer', sdp: buildSdp('answer', decodeSignal(text)) });
}

function masterOpened(link) {
  link.es?.close();
  if (pending === link) pending = null;
  peers.push(link);
  link.ch.send(JSON.stringify(snapshot()));
  updateSyncUI();
  if (dlg.open) showMaster();   // sofort Code für das nächste Gerät bereitstellen
}

function masterDropped(link) {
  const i = peers.indexOf(link);
  if (i >= 0) peers.splice(i, 1);
  closeLink(link);
  updateSyncUI();
}

function masterEnd() {
  if (pending) closeLink(pending);
  pending = null;
  peers.splice(0).forEach(closeLink);
  role = 'solo';
  updateSyncUI();
}

/* ---------- Client ---------- */
let link = null, clockTimer = null, pingCount = 0, samples = [], manualTimer = null;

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
  return { code: encodeSignal(l.pc.localDescription.sdp), topic: d.topic };
}

function clientOpened(l) {
  if (link !== l) return;
  clearTimeout(manualTimer);
  role = 'client';
  clock.offset = null; samples = []; pingCount = 0;
  lockControls(true);
  clockTimer = makeTimer(() => {
    if (l.ch.readyState !== 'open') return;
    // Anfangs schnell (alle 250 ms, 16 Messungen) für einen belastbaren ersten Abgleich, danach jede Sekunde
    if (pingCount < 16 || pingCount % 4 === 0) l.ch.send(JSON.stringify({ t: 'p', c: performance.now() }));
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

// Uhrenabgleich: Stichproben mit kurzer Laufzeit sind am wenigsten durch Netzwerkjitter verfälscht.
// Der Offset ist der Median der schnellsten Hälfte; so beeinflusst ein einzelner asymmetrischer Ausreißer ihn kaum.
const MIN_SAMPLES = 8, MAX_SAMPLES = 16, JUMP_MS = 4;
function estimate() {
  const best = [...samples].sort((a, b) => a.rtt - b.rtt).slice(0, Math.max(3, samples.length >> 1));
  const offs = best.map((s) => s.off).sort((a, b) => a - b);
  return { off: offs[offs.length >> 1], rtt: best[0].rtt };
}

function onPong(m) {
  const r = performance.now();
  samples.push({ rtt: r - m.c, off: m.m - (m.c + r) / 2 });
  if (samples.length > MAX_SAMPLES) samples.shift();
  if (samples.length < MIN_SAMPLES && clock.offset === null) return;
  const best = estimate();
  if (clock.offset === null) {
    clock.offset = best.off;
    clientApply();
  } else if (Math.abs(best.off - clock.offset) > JUMP_MS) {
    // Großer Fehler (z. B. aus der Anlaufphase der Verbindung): sofort korrigieren statt minutenlang nachzuführen
    clock.offset = best.off;
    if (engineRunning) retarget();
  } else {
    clock.offset += clamp(best.off - clock.offset, -0.5, 0.5);   // kleine Drift langsam nachführen, kein Sprung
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
  clearTimeout(manualTimer);
  if (l) { l.ch.onclose = null; closeLink(l); }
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
  $('syncTitle').textContent = { home: 'Geräte synchronisieren', master: 'Master', client: 'Client', scan: 'Code scannen', 'client-on': 'Client', join: 'Einladung' }[view];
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

// Adresse der laufenden App (ohne Parameter), relativ zur aktuellen Seite – unabhängig vom Hosting-Ort
const appUrl = () => new URL('./', location.href).href;

async function shareLink() {
  const url = appUrl();
  if (navigator.share) {
    try { await navigator.share({ title: 'Metronom', text: 'Metronom – hier öffnen und als Client beitreten:', url }); return; }
    catch (e) { if (e.name === 'AbortError') return; }
  }
  await copyText(url);
  setMsg('Link kopiert: ' + url);
}

let offerCode = '', offerUrl = '', answerCode = '';

// Der Master-QR ist ein normaler Link: Die Kamera-App öffnet die App und diese startet den Beitritt.
// Die Verbindungsdaten stehen im #-Teil und werden dadurch nie an einen Server gesendet.
const joinUrl = (code) => `${appUrl()}#join=${encodeURIComponent(code)}`;

async function showMaster(reuse) {
  role = 'master';
  show('master');
  updateSyncUI();
  $('answerIn').value = '';
  // Noch offenen, unbenutzten Code beim erneuten Öffnen des Dialogs weiterverwenden
  if (reuse === true && offerCode && pending?.pc.signalingState === 'have-local-offer') {
    $('offerBusy').hidden = true;
    return;
  }
  $('offerBusy').hidden = false;
  offerCode = '';
  try {
    const code = await masterOffer();
    if (code === null) return;
    offerCode = code;
    offerUrl = joinUrl(code);
    drawQr($('offerQr'), offerUrl);
    $('offerBusy').hidden = true;
    $('masterWait').textContent = 'Warte auf den Client …';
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
      if (r && (/^M[12]\|/.test(r.data) || /[#&?]join=/.test(r.data))) { stopScan(); onCode(r.data); return; }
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

function unlockAudio() {
  initAudio();
  ctx.resume();
  keepAlive.play().catch(() => {});
}

async function doOffer(code) {
  show('client');
  $('clientStep1').hidden = true;
  $('clientStep2').hidden = false;
  $('clientManual').hidden = true;
  $('clientWait').textContent = 'Verbindung wird vorbereitet …';
  try {
    const { code: ans, topic } = await clientJoin(code);
    answerCode = ans;
    drawQr($('answerQr'), answerCode);
    let sent = false;
    if (topic) {
      try { await relaySend(topic, answerCode); sent = true; } catch { /* manueller Rückfall unten */ }
    }
    if (sent) {
      $('clientWait').textContent = 'Verbinde mit dem Master …';
      // Falls es nicht klappt: Antwort-Code zum manuellen Einlesen anbieten
      manualTimer = setTimeout(revealManual, 12000);
    } else {
      revealManual();
    }
  } catch (e) {
    $('clientStep1').hidden = false; $('clientStep2').hidden = true;
    setMsg('Fehler: ' + e.message);
  }
}

function revealManual() {
  $('clientWait').textContent = 'Keine automatische Verbindung. Bitte den Antwort-Code beim Master einlesen (manuell):';
  $('clientManual').hidden = false;
}

$('syncBtn').addEventListener('click', () => {
  dlg.showModal();
  if (role === 'master') showMaster(true);
  else if (role === 'client') show('client-on');
  else show('home');
  updateSyncUI();
});
$('syncClose').addEventListener('click', () => dlg.close());
dlg.addEventListener('close', stopScan);
dlg.addEventListener('click', (e) => { if (e.target === dlg) dlg.close(); });

$('roleMaster').addEventListener('click', () => showMaster());
$('shareHome').addEventListener('click', shareLink);
$('shareMaster').addEventListener('click', shareLink);
$('roleClient').addEventListener('click', () => {
  unlockAudio();   // Nutzergeste: Audio schon jetzt entsperren, der Scan dauert evtl. länger
  show('client');
  $('clientStep1').hidden = false; $('clientStep2').hidden = true;
  $('offerIn').value = '';
});
$('clientBack').addEventListener('click', () => { leaveClient(); show('home'); });
$('offerCopy').addEventListener('click', () => copyText(offerUrl));
$('answerCopy').addEventListener('click', () => copyText(answerCode));
$('answerGo').addEventListener('click', () => doAnswer($('answerIn').value));
$('offerGo').addEventListener('click', () => doOffer($('offerIn').value));
$('answerScan').addEventListener('click', () => scanCode('master', doAnswer));
$('offerScan').addEventListener('click', () => { unlockAudio(); scanCode('client', doOffer); });
$('scanCancel').addEventListener('click', () => { stopScan(); show(scanBack); });
$('masterEnd').addEventListener('click', () => { masterEnd(); show('home'); });
$('clientLeave').addEventListener('click', () => { leaveClient(); dlg.close(); });

// Einladung per Link/QR (Kamera-App): Beitritt vorbereiten. Ein Tippen ist nötig, weil Browser
// Audio nur nach einer Nutzergeste freigeben.
let inviteCode = '';
$('joinGo').addEventListener('click', () => { unlockAudio(); doOffer(inviteCode); });
$('joinCancel').addEventListener('click', () => { inviteCode = ''; dlg.close(); });
function handleInvite() {
  const m = location.hash.match(/[#&]join=([^&]+)/);
  if (!m) return;
  history.replaceState(null, '', location.pathname + location.search);   // Code nicht in der Adresszeile/Historie belassen
  stopScan();
  if (!dlg.open) dlg.showModal();
  try {
    inviteCode = decodeURIComponent(m[1]);
    decodeSignal(inviteCode);
    show('join');
  } catch {
    inviteCode = '';
    show('home');
    setMsg('Der Einladungslink ist ungültig.');
  }
}
handleInvite();
// Ist die App schon geöffnet, lädt der Browser sie beim Scannen nicht neu, sondern ändert nur den Hash
window.addEventListener('hashchange', handleInvite);

updateSyncUI();
