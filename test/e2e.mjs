/* GhostLine test suite.
 * The app is opened from disk (file://) exactly as a user would. Signaling goes to
 * a real MQTT broker (aedes) started in this process, because the public brokers
 * are not reachable from here.
 *  1. file:// environment
 *  2. the MQTT client: connect, subscribe, publish both ways
 *  3. crypto: key -> room, sealing, ephemeral pair keys
 *  4. message pipeline: text and voice through two engines
 *  5. two pages, same key, automatic pairing through the broker
 *  6. UI at phone and desktop size
 */
import { setTimeout as sleep } from 'node:timers/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { WebSocketServer, createWebSocketStream } from 'ws';
import puppeteer from 'puppeteer-core';

const require = createRequire(import.meta.url);
const Aedes = require('aedes').Aedes;
const aedes = await Aedes.createBroker();

const BROKER_PORT = 8899;
const BROKER = `ws://127.0.0.1:${BROKER_PORT}/mqtt`;
const FILE = 'file://' + resolve('www/index.html');
const KEY = 'correct horse battery staple';

/* ---------------------------------------------------------- test broker */
const httpServer = createServer((req, res) => res.end('mqtt'));
const wss = new WebSocketServer({ server: httpServer, path: '/mqtt', handleProtocols: () => 'mqtt' });
wss.on('connection', (ws) => aedes.handle(createWebSocketStream(ws)));
await new Promise((r) => httpServer.listen(BROKER_PORT, '127.0.0.1', r));

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' :: ' + detail : ''}`);
};

const browser = await puppeteer.launch({
  executablePath: process.env.PUPPETEER_EXECUTABLE_PATH || '/usr/bin/chromium',
  headless: true,
  args: [
    '--no-sandbox',
    '--disable-dev-shm-usage',
    '--allow-file-access-from-files',
    '--use-fake-ui-for-media-stream',
    '--use-fake-device-for-media-stream',
    '--autoplay-policy=no-user-gesture-required'
  ]
});

const errors = [];
async function openPageFresh(tag) {
  const ctx = await browser.createBrowserContext();
  const page = await ctx.newPage();
  page.__ctx = ctx;
  await page.setViewport({ width: 900, height: 800 });
  page.on('pageerror', (e) => errors.push(`${tag} pageerror: ${e.message}`));
  await page.goto(FILE, { waitUntil: 'load' });
  return page;
}

async function openPage(tag, viewport, instrument) {
  const page = await browser.newPage();
  if (viewport) await page.setViewport(viewport);
  page.on('pageerror', (e) => errors.push(`${tag} pageerror: ${e.message}`));
  page.on('console', (m) => {
    const text = m.text();
    // A blocked public broker is expected in this container, and the room-rekey
    // test reconnects on purpose.
    const expected = /127\.0\.0\.1:9\/|Establishing a tunnel via proxy|ERR_CONNECTION_CLOSED|broker\.(hivemq|emqx)|test\.mosquitto|mqtt\.eclipseprojects/.test(text);
    if (m.type() === 'error' && !expected) errors.push(`${tag} console: ${text}`);
  });
  if (instrument) {
    await page.evaluateOnNewDocument(() => {
      window.__pcs = [];
      const Orig = window.RTCPeerConnection;
      window.RTCPeerConnection = function (...args) {
        const pc = new Orig(...args);
        window.__pcs.push(pc);
        return pc;
      };
      window.RTCPeerConnection.prototype = Orig.prototype;
    });
  }
  await page.goto(FILE, { waitUntil: 'load' });
  return page;
}

async function enter(page, key) {
  await page.evaluate((b) => {
    document.getElementById('broker').value = b;
  }, BROKER);
  await page.type('#key', key);
  await page.click('#enter');
  await page.waitForFunction(() => !document.getElementById('chat').classList.contains('hidden'), { timeout: 30000 });
}

try {
  /* ------------------------------------------------ 1. file:// environment */
  const page = await openPage('phone', { width: 390, height: 844, isMobile: true, hasTouch: true });
  const env = await page.evaluate(() => ({
    secure: window.isSecureContext,
    subtle: !!window.crypto.subtle,
    rtc: typeof RTCPeerConnection,
    rec: typeof MediaRecorder,
    gum: !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia),
    ws: typeof WebSocket,
    protocol: location.protocol
  }));
  check('file:// page is a secure context', env.secure && env.protocol === 'file:', JSON.stringify(env));
  check('file:// page has WebCrypto, WebRTC, recording, mic and WebSocket',
    env.subtle && env.rtc === 'function' && env.rec === 'function' && env.gum && env.ws === 'function');

  /* --------------------------------------------------- 2. the MQTT client */
  const mqtt = await page.evaluate(async (broker) => {
    const a = new window.PSC.Mqtt(broker);
    const b = new window.PSC.Mqtt(broker);
    const got = [];
    b.on('message', (topic, text) => got.push({ topic, text }));
    await a.open();
    await b.open();
    b.subscribe('test/topic');
    await new Promise((r) => setTimeout(r, 200));
    const published = a.publish('test/topic', 'hello over mqtt');
    await new Promise((r) => setTimeout(r, 400));
    const acked = a.publish('test/other', 'ignored');
    await new Promise((r) => setTimeout(r, 200));
    a.close();
    b.close();
    return { got, published, acked, connected: true };
  }, BROKER);
  check('mqtt: client connects to the broker', mqtt.connected);
  check('mqtt: publish reaches a subscriber on the same topic',
    mqtt.got.length === 1 && mqtt.got[0].text === 'hello over mqtt' && mqtt.got[0].topic === 'test/topic',
    JSON.stringify(mqtt.got));
  check('mqtt: a publish to another topic is not delivered', mqtt.got.length === 1);

  /* ------------------------------------------------------------ 3. crypto */
  const cryptoCheck = await page.evaluate(async (key) => {
    const C = window.PSC.crypto;
    const a = await C.deriveSecret(key);
    const b = await C.deriveSecret(key);
    const other = await C.deriveSecret(key + '!');
    const sealed = await C.seal(a.key, { t: 'msg', text: 'CANARY_PLAINTEXT' });
    const opened = await C.open(a.key, sealed);
    let wrongKeyFails = false;
    try { await C.open(other.key, sealed); } catch (e) { wrongKeyFails = true; }
    const p1 = await C.newPairKeys();
    const p2 = await C.newPairKeys();
    const p3 = await C.newPairKeys();
    const k1 = await C.pairKey(p1.privateKey, p2.publicKey, a.roomId);
    const k2 = await C.pairKey(p2.privateKey, p1.publicKey, a.roomId);
    const k3 = await C.pairKey(p3.privateKey, p2.publicKey, a.roomId);
    const pairMsg = await C.seal(k1, { hi: 'there' });
    const pairOpens = (await C.open(k2, pairMsg)).hi === 'there';
    let strangerFails = false;
    try { await C.open(k3, pairMsg); } catch (e) { strangerFails = true; }
    return {
      sameRoom: a.roomId === b.roomId && a.roomId.length === 32,
      otherRoom: a.roomId !== other.roomId,
      sameFp: a.fingerprint === b.fingerprint && /^[0-9A-F]{4}(-[0-9A-F]{4}){3}$/.test(a.fingerprint),
      roundTrip: opened.text === 'CANARY_PLAINTEXT',
      wrongKeyFails,
      noPlaintext: !sealed.includes('CANARY_PLAINTEXT'),
      pairOpens,
      strangerFails,
      fp: a.fingerprint,
      roomId: a.roomId
    };
  }, KEY);
  check('crypto: same key -> same 32-char room id', cryptoCheck.sameRoom);
  check('crypto: different key -> different room', cryptoCheck.otherRoom);
  check('crypto: fingerprint is XXXX-XXXX-XXXX-XXXX', cryptoCheck.sameFp, cryptoCheck.fp);
  check('crypto: AES-256-GCM round trip', cryptoCheck.roundTrip);
  check('crypto: wrong key cannot open it', cryptoCheck.wrongKeyFails);
  check('crypto: no plaintext in the sealed blob', cryptoCheck.noPlaintext);
  check('crypto: ephemeral pair keys match on both sides', cryptoCheck.pairOpens);
  check('crypto: a third keypair cannot open a pair message', cryptoCheck.strangerFails);

  /* ---------------------------------------------------------- 4. pipeline */
  const pipe = await page.evaluate(async (key) => {
    const PSC = window.PSC;
    const s = await PSC.crypto.deriveSecret(key);
    const e1 = new PSC.Engine({});
    const e2 = new PSC.Engine({});
    e1.secret = s;
    e2.secret = s;
    const seen = { texts: [], voices: [] };
    e2.on('packet', (p) => {
      if (p.t === 'msg' && p.kind === 'text') seen.texts.push(p.text);
      if (p.t === 'msg' && p.kind === 'voice') seen.voices.push({ ms: p.ms, len: p.audio.length });
    });
    const frames = [];
    function chan() {
      return {
        readyState: 'open', peer: null,
        send(d) {
          frames.push(d);
          const o = this.peer;
          setTimeout(() => o.onmessage && o.onmessage({ data: d }), 0);
        },
        close() {}
      };
    }
    const chA = chan();
    const chB = chan();
    chA.peer = chB;
    chB.peer = chA;
    const mk = (dc) => ({ id: 'peer-1', polite: false, pc: null, dc, open: true, queue: [], keys: null, pairKey: null, pairConfirmed: false, helloSent: false });
    const pA = mk(chA);
    const pB = mk(chB);
    e1.peers.set('peer-1', pA);
    e2.peers.set('peer-1', pB);
    chA.onmessage = (ev) => e1.onFrame(pA, ev.data);
    chB.onmessage = (ev) => e2.onFrame(pB, ev.data);
    e1.sendHello(pA);
    e2.sendHello(pB);
    await new Promise((r) => setTimeout(r, 500));
    const handshake = { keys: !!pA.pairKey && !!pB.pairKey, confirmed: pA.pairConfirmed && pB.pairConfirmed };
    frames.length = 0;
    await e1.sendText('hello over the pair key');
    await new Promise((r) => setTimeout(r, 250));
    let roomKeyCanRead = false;
    for (const f of frames) {
      try {
        const o = await PSC.crypto.open(s.key, f);
        if (o && o.text) roomKeyCanRead = true;
      } catch (e) {}
    }
    await e1.sendVoice('data:audio/webm;base64,AAAA', 4200);
    await new Promise((r) => setTimeout(r, 250));
    return { handshake, texts: seen.texts, voices: seen.voices, roomKeyCanRead };
  }, KEY);
  check('pipeline: pair handshake completes on both sides', pipe.handshake.keys && pipe.handshake.confirmed, JSON.stringify(pipe.handshake));
  check('pipeline: text arrives and decrypts', pipe.texts[0] === 'hello over the pair key', JSON.stringify(pipe.texts));
  check('pipeline: after the handshake the room key alone cannot read messages', pipe.roomKeyCanRead === false);
  check('pipeline: voice note arrives with length and duration', pipe.voices[0] && pipe.voices[0].ms === 4200 && pipe.voices[0].len > 0);

  /* -------------------------------------- 5. automatic pairing, two pages */
  const one = await openPage('one', { width: 1200, height: 900 }, true);
  await enter(one, KEY);
  await one.waitForFunction(() => /Waiting for someone/.test(document.getElementById('wait-title').textContent), { timeout: 15000 });
  const waiting = await one.evaluate(() => ({
    panel: !document.getElementById('waitpanel').classList.contains('hidden'),
    title: document.getElementById('wait-title').textContent,
    sub: document.getElementById('room-sub').textContent,
    fp: document.getElementById('wait-fp').textContent
  }));
  check('pairing: first device waits, no code to exchange', waiting.panel && /Waiting for someone/.test(waiting.title), JSON.stringify(waiting));
  check('pairing: the room shows the key fingerprint', /^[0-9A-F]{4}-/.test(waiting.fp), waiting.fp);

  const two = await openPage('two', { width: 390, height: 844, isMobile: true, hasTouch: true }, true);
  await enter(two, KEY);

  const bothTalked = async () =>
    (await one.evaluate(() => window.__pcs.some((pc) => pc.remoteDescription && pc.signalingState === 'stable'))) &&
    (await two.evaluate(() => window.__pcs.some((pc) => pc.remoteDescription && pc.signalingState === 'stable')));
  let talked = false;
  for (let i = 0; i < 60 && !talked; i++) {
    talked = await bothTalked();
    if (!talked) await sleep(250);
  }
  const states = await one.evaluate(() => window.__pcs.map((pc) => ({ s: pc.signalingState, r: pc.remoteDescription && pc.remoteDescription.type })));
  check('pairing: the two devices found each other and swapped sealed offer/answer automatically', talked, JSON.stringify(states));

  // with a working network, the data channel itself must open between the two pages
  const channelOpen = async () =>
    (await one.evaluate(() => window.__ghostline.state.engine.openPeerIds().length)) > 0 &&
    (await two.evaluate(() => window.__ghostline.state.engine.openPeerIds().length)) > 0;
  let opened = false;
  for (let i = 0; i < 80 && !opened; i++) {
    opened = await channelOpen();
    if (!opened) await sleep(250);
  }
  check('pairing: the peer-to-peer data channel really opens', opened);

  const secondFp = await two.evaluate(() => document.getElementById('wait-fp').textContent);
  check('pairing: both devices derive the same room fingerprint', secondFp === waiting.fp, `${waiting.fp} vs ${secondFp}`);

  const connectingUi = await one.evaluate(() => ({
    title: document.getElementById('wait-title').textContent,
    sub: document.getElementById('room-sub').textContent
  }));
  check('pairing: the first device shows it found a peer', /Connecting|Connexion|Conectando|कनेक्ट/.test(connectingUi.title), JSON.stringify(connectingUi));

  // A third device with a different key must stay alone in its own room.
  const three = await openPage('three', { width: 390, height: 844, isMobile: true, hasTouch: true }, true);
  await enter(three, 'a completely different secret');
  await sleep(1500);
  const isolated = await three.evaluate(() => ({
    pcs: window.__pcs.length,
    title: document.getElementById('wait-title').textContent
  }));
  check('pairing: a different key stays in a different room', isolated.pcs === 0 && /Waiting for someone/.test(isolated.title), JSON.stringify(isolated));

  /* ------------------------------- 5b. the failures that used to break pairing */

  // A dead broker first in the list must not delay the connection.
  const race = await page.evaluate(async (broker, key) => {
    const s = await window.PSC.crypto.deriveSecret(key);
    const e = new window.PSC.Engine({});
    const t0 = Date.now();
    const url = await e.connect(s, ['ws://127.0.0.1:9/mqtt', broker]);
    const ms = Date.now() - t0;
    e.leave();
    return { url, ms };
  }, BROKER, KEY);
  check('signaling: a dead broker does not block the live one', race.url === BROKER && race.ms < 4000, `${race.ms} ms`);

  // Two people who open the app at the same moment must still find each other.
  const a1 = await openPage('race-a', { width: 900, height: 800 }, true);
  const a2 = await openPage('race-b', { width: 900, height: 800 }, true);
  for (const pg of [a1, a2]) {
    await pg.evaluate((b) => { document.getElementById('broker').value = b; }, BROKER);
    await pg.type('#key', 'simultaneous start phrase');
  }
  await Promise.all([a1.click('#enter'), a2.click('#enter')]);
  let met = false;
  for (let i = 0; i < 60 && !met; i++) {
    met =
      (await a1.evaluate(() => window.__pcs.some((pc) => pc.remoteDescription && pc.signalingState === 'stable'))) &&
      (await a2.evaluate(() => window.__pcs.some((pc) => pc.remoteDescription && pc.signalingState === 'stable')));
    if (!met) await sleep(250);
  }
  check('signaling: two devices opening at the same instant still pair', met);

  // The hello is repeated, so one lost announcement cannot deadlock the room.
  const announce = await page.evaluate(async (broker, key) => {
    const s = await window.PSC.crypto.deriveSecret(key);
    const e = new window.PSC.Engine({});
    await e.connect(s, [broker]);
    const spy = new window.PSC.Mqtt(broker);
    await spy.open();
    let hellos = 0;
    spy.on('message', (t, text) => {
      try {
        const m = JSON.parse(text);
        if (m.p === 'hi') hellos++;
      } catch (err) {}
    });
    spy.subscribe('ghostline/v1/' + s.roomId);
    await new Promise((r) => setTimeout(r, 9000));
    spy.close();
    e.leave();
    return hellos;
  }, BROKER, KEY);
  check('signaling: the hello is repeated while waiting', announce >= 2, announce + ' hellos in 9 s');

  /* ------------------------------------------------------------- 6. the UI */
  const stamp = await one.evaluate(() => document.getElementById('build').textContent);
  check('ui: build stamp is on screen', /xline 10\.3\.0/.test(stamp), stamp);

  const short = await openPage('short');
  await short.type('#key', 'abc');
  await short.click('#enter');
  await sleep(300);
  const refused = await short.evaluate(() => ({
    status: document.getElementById('unlock-status').textContent,
    still: !document.getElementById('unlock').classList.contains('hidden')
  }));
  check('ui: a 3-character key is refused', refused.still && /at least 6/.test(refused.status), refused.status);

  // the built-in device test must run and report something, pass or fail
  const selfTest = await one.evaluate(async () => {
    document.getElementById('btn-selftest').click();
    for (let i = 0; i < 60; i++) {
      const t = document.getElementById('selftest-out').textContent;
      if (/works on this device|No network candidates|Candidates were found/.test(t)) return t;
      await new Promise((r) => setTimeout(r, 250));
    }
    return 'timeout: ' + document.getElementById('selftest-out').textContent;
  });
  check('ui: the device self-test reports a result', /works on this device|No network candidates|Candidates were found/.test(selfTest), selfTest);
  const helpShown = await one.evaluate(() => !document.getElementById('rtc-help').classList.contains('hidden'));
  const helpText = await one.evaluate(() =>
    [...document.querySelectorAll('#rtc-help li')].map((li) => li.textContent.trim()).filter(Boolean).length
  );
  check('ui: the WebRTC help lists real steps', helpText >= 6, helpText + ' items');
  check('ui: a failed self-test shows how to turn WebRTC on', /No network candidates|Candidates were found/.test(selfTest) === helpShown, String(helpShown));

  const diag = await one.evaluate(() => document.getElementById('wait-foot').textContent);
  check('ui: the waiting panel shows the signaling server and peers', /server /.test(diag) && /peers \d/.test(diag), diag);

  // the TCP-only retry must not quietly put the UDP servers back in
  const cfg = await page.evaluate(() => {
    document.getElementById('custom-ice').value = 'turn:udp.example:80|u|p';
    let seen = null;
    const Orig = window.RTCPeerConnection;
    window.RTCPeerConnection = function (c) { if (!seen) seen = c; return new Orig(c); };
    window.RTCPeerConnection.prototype = Orig.prototype;
    window.__ghostline.deviceTest({ relayOnly: true, servers: [{ urls: 'turns:only.example:443?transport=tcp', username: 'u', credential: 'p' }] });
    window.RTCPeerConnection = Orig;
    return seen;
  });
  check(
    'diagnostics: an explicit server list is used exactly as given',
    cfg && cfg.iceServers.length === 1 && cfg.iceServers[0].urls === 'turns:only.example:443?transport=tcp' && cfg.iceTransportPolicy === 'relay',
    JSON.stringify(cfg && cfg.iceServers)
  );

  const desktop = await openPage('desktop', { width: 1440, height: 900 });
  await desktop.type('#key', KEY);
  await desktop.screenshot({ path: join(tmpdir(), 'ghostline-unlock-desktop.png') });
  await enter(desktop, '');
  const layout = await desktop.evaluate(() => {
    const shell = document.querySelector('.app-shell').getBoundingClientRect();
    const card = document.querySelector('.wait-card').getBoundingClientRect();
    return {
      w: Math.round(shell.width),
      left: Math.round(shell.left),
      radius: getComputedStyle(document.querySelector('.app-shell')).borderTopLeftRadius,
      card: Math.round(card.width)
    };
  });
  check('ui: desktop centres the app in a bounded panel', layout.w >= 700 && layout.w <= 800 && layout.left > 200 && layout.radius === '20px', JSON.stringify(layout));
  await desktop.screenshot({ path: join(tmpdir(), 'ghostline-wait-desktop.png') });

  const phoneShot = await openPage('phoneshot', { width: 390, height: 844, isMobile: true, hasTouch: true });
  await phoneShot.evaluate((b) => { document.getElementById('broker').value = b; }, BROKER);
  await phoneShot.type('#key', KEY);
  await phoneShot.screenshot({ path: join(tmpdir(), 'ghostline-unlock-phone.png') });
  await phoneShot.click('#enter');
  await phoneShot.waitForFunction(() => !document.getElementById('chat').classList.contains('hidden'), { timeout: 30000 });
  await sleep(600);
  await phoneShot.screenshot({ path: join(tmpdir(), 'ghostline-wait-phone.png') });

  await phoneShot.click('#exit');
  await sleep(250);
  const left = await phoneShot.evaluate(() => ({
    unlock: !document.getElementById('unlock').classList.contains('hidden'),
    keyEmpty: document.getElementById('key').value === '',
    logEmpty: document.getElementById('log').children.length === 0
  }));
  check('ui: leaving returns to the key screen and clears the room', left.unlock && left.keyEmpty && left.logEmpty, JSON.stringify(left));

  /* --------------------------------------------- 6b. files and documents */
  const files = await page.evaluate(async (key) => {
    const PSC = window.PSC;
    const s = await PSC.crypto.deriveSecret(key);
    const e1 = new PSC.Engine({});
    const e2 = new PSC.Engine({});
    e1.secret = s;
    e2.secret = s;
    const got = { start: null, complete: null, progress: 0 };
    e2.on('file-start', (f) => { got.start = { name: f.name, size: f.size, mime: f.mime }; });
    e2.on('file-progress', () => { got.progress++; });
    e2.on('file-complete', (f) => { got.complete = f; });

    function chan() {
      return {
        readyState: 'open', peer: null, bufferedAmount: 0,
        send(d) { const o = this.peer; setTimeout(() => o.onmessage && o.onmessage({ data: d }), 0); },
        close() {}
      };
    }
    const chA = chan();
    const chB = chan();
    chA.peer = chB;
    chB.peer = chA;
    const mk = (dc) => ({ id: 'peer-1', polite: false, pc: null, dc, open: true, queue: [], keys: null, pairKey: null, pairConfirmed: false, helloSent: false });
    const pA = mk(chA);
    const pB = mk(chB);
    e1.peers.set('peer-1', pA);
    e2.peers.set('peer-1', pB);
    chA.onmessage = (ev) => e1.onFrame(pA, ev.data);
    chB.onmessage = (ev) => e2.onFrame(pB, ev.data);
    e1.sendHello(pA);
    e2.sendHello(pB);
    await new Promise((r) => setTimeout(r, 400));

    // a 90 KB "document", big enough to need several chunks
    const bytes = new Uint8Array(90 * 1024);
    for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 31 + 7) & 0xff;
    const file = new File([bytes], 'notes.pdf', { type: 'application/pdf' });
    await e1.sendFile(file, 'f1');
    await new Promise((r) => setTimeout(r, 1200));

    let same = false;
    if (got.complete && got.complete.blob) {
      const back = new Uint8Array(await got.complete.blob.arrayBuffer());
      same = back.length === bytes.length && back.every((v, i) => v === bytes[i]);
    }
    return { got: got.start, name: got.complete && got.complete.name, size: got.complete && got.complete.size, same, progress: got.progress };
  }, KEY);
  check('files: the receiving side is told what is coming', files.got && files.got.name === 'notes.pdf' && files.got.mime === 'application/pdf', JSON.stringify(files.got));
  check('files: a 90 KB document arrives byte for byte', files.same && files.size === 90 * 1024, files.size + ' bytes');
  check('files: progress is reported while it arrives', files.progress > 1, files.progress + ' updates');

  /* ------------------------------------------ 6d. fixed numbers per person */
  const seats = await page.evaluate(async (key) => {
    const PSC = window.PSC;
    const s = await PSC.crypto.deriveSecret(key);
    const mk = () => { const e = new PSC.Engine({}); e.secret = s; return e; };
    const nets = [];
    const join = (e) => {
      nets.push(e);
      e.publish = function (obj) {
        nets.filter((o) => o !== e).forEach((o) => setTimeout(() => o.onMqtt(JSON.stringify(obj)), 0));
      };
      return e;
    };

    function link(x, y, xId, yId) {
      const chX = { readyState: 'open', bufferedAmount: 0, peer: null, send(d) { const o = this.peer; setTimeout(() => o.onmessage && o.onmessage({ data: d }), 0); }, close() {} };
      const chY = { readyState: 'open', bufferedAmount: 0, peer: null, send(d) { const o = this.peer; setTimeout(() => o.onmessage && o.onmessage({ data: d }), 0); }, close() {} };
      chX.peer = chY; chY.peer = chX;
      const rec = (id, dc) => ({ id, polite: false, pc: { signalingState: 'stable', getTransceivers() { return []; }, addTrack() {}, removeTrack() {}, getSenders() { return []; }, close() {} }, dc, open: true, queue: [], keys: null, pairKey: null, pairConfirmed: false, helloSent: false });
      const pX = rec(yId, chX);
      const pY = rec(xId, chY);
      x.peers.set(yId, pX);
      y.peers.set(xId, pY);
      chX.onmessage = (ev) => x.onFrame(pX, ev.data);
      chY.onmessage = (ev) => y.onFrame(pY, ev.data);
      x.sendHello(pX);
      y.sendHello(pY);
    }
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));

    // people join one after another, the way it happens in real life
    const A = join(mk());
    A.announce();
    await wait(100);

    const B = join(mk());
    link(A, B, 'A', 'B');
    B.announce();
    await wait(600);
    const afterB = { A: A.myNum, B: B.myNum };

    const C = join(mk());
    link(A, C, 'A', 'C');
    C.announce();
    await wait(600);
    const afterC = { A: A.myNum, B: B.myNum, C: C.myNum };

    // B leaves; nobody is renumbered and B's number is not reused
    A.removePeer('B'); B.removePeer('A');
    await wait(300);
    const afterLeave = { A: A.myNum, C: C.myNum };

    const D = join(mk());
    link(A, D, 'A', 'D');
    D.announce();
    await wait(600);

    return { afterB, afterC, afterLeave, D: D.myNum };
  }, KEY);
  check('numbers: the first person in the room is 0 and the next is 1',
    seats.afterB.A === 0 && seats.afterB.B === 1, JSON.stringify(seats.afterB));
  check('numbers: the third person gets 2', seats.afterC.C === 2, JSON.stringify(seats.afterC));
  check('numbers: nobody is renumbered when someone leaves',
    seats.afterLeave.A === 0 && seats.afterLeave.C === 2, JSON.stringify(seats.afterLeave));
  check('numbers: a newcomer never reuses a number', seats.D === 3, 'D=' + seats.D);

  /* ------------------------------- 6c. a call invite reaches late joiners */
  const invite = await page.evaluate(async (key) => {
    const PSC = window.PSC;
    const s = await PSC.crypto.deriveSecret(key);
    const host = new PSC.Engine({});
    const early = new PSC.Engine({});
    const late = new PSC.Engine({});
    [host, early, late].forEach((e) => { e.secret = s; });
    const seen = { early: null, late: null };
    early.on('packet', (p) => { if (p.t === 'call') seen.early = p; });
    late.on('packet', (p) => { if (p.t === 'call') seen.late = p; });

    function link(a, b, aId, bId) {
      const chA = { readyState: 'open', bufferedAmount: 0, peer: null, send(d) { const o = this.peer; setTimeout(() => o.onmessage && o.onmessage({ data: d }), 0); }, close() {} };
      const chB = { readyState: 'open', bufferedAmount: 0, peer: null, send(d) { const o = this.peer; setTimeout(() => o.onmessage && o.onmessage({ data: d }), 0); }, close() {} };
      chA.peer = chB; chB.peer = chA;
      const mk = (id, dc) => ({ id, polite: false, pc: { signalingState: 'stable', getTransceivers() { return []; }, addTrack() {}, removeTrack() {}, getSenders() { return []; }, close() {} }, dc, open: true, queue: [], keys: null, pairKey: null, pairConfirmed: false, helloSent: false });
      const pA = mk(bId, chA);
      const pB = mk(aId, chB);
      a.peers.set(bId, pA);
      b.peers.set(aId, pB);
      chA.onmessage = (ev) => a.onFrame(pA, ev.data);
      chB.onmessage = (ev) => b.onFrame(pB, ev.data);
      a.sendHello(pA);
      b.sendHello(pB);
      return pA;
    }

    link(host, early, 'host', 'early');
    await new Promise((r) => setTimeout(r, 300));

    // the host starts a video call: the peer already in the room hears about it
    await host.startCall({ video: true });
    await new Promise((r) => setTimeout(r, 300));

    // somebody connects afterwards and must be told the call is running
    link(host, late, 'host', 'late');
    await new Promise((r) => setTimeout(r, 300));
    await host.sendCallState('late');
    await new Promise((r) => setTimeout(r, 300));

    host.endCall();
    return { early: seen.early, late: seen.late };
  }, KEY);
  check('call: starting a call invites the people already connected', invite.early && invite.early.on === true && invite.early.video === true, JSON.stringify(invite.early));
  check('call: someone who connects mid-call is invited too', invite.late && invite.late.on === true, JSON.stringify(invite.late));

  /* ------------------------- 6e. no direct path? the chat still has to work */
  const ra = await openPage('relay-a', { width: 900, height: 800 }, true);
  const rb = await openPage('relay-b', { width: 900, height: 800 }, true);
  await enter(ra, 'relay fallback room');
  await enter(rb, 'relay fallback room');

  const liveOnBoth = async () =>
    (await ra.evaluate(() => window.__ghostline.state.engine.livePeerIds().length)) > 0 &&
    (await rb.evaluate(() => window.__ghostline.state.engine.livePeerIds().length)) > 0;
  let live = false;
  for (let i = 0; i < 90 && !live; i++) {
    live = await liveOnBoth();
    if (!live) await sleep(300);
  }
  check('fallback: with no direct link the peers still become reachable', live);

  await ra.type('#message', 'this goes through the broker');
  await ra.click('#send');
  let delivered = false;
  for (let i = 0; i < 40 && !delivered; i++) {
    delivered = await rb.evaluate(() => document.body.textContent.includes('this goes through the broker'));
    if (!delivered) await sleep(250);
  }
  check('fallback: the message arrives even without a peer-to-peer connection', delivered);

  // the room must not churn "peer left / peer joined" while the direct link is dead
  await ra.evaluate(() => {
    const e = window.__ghostline.state.engine;
    window.__closes = 0;
    const orig = e.emit.bind(e);
    e.emit = function (ev) {
      if (ev === 'peer-close') window.__closes++;
      return orig.apply(null, arguments);
    };
  });
  await sleep(16000);
  const stability = await ra.evaluate(() => ({
    closes: window.__closes,
    live: window.__ghostline.state.engine.livePeerIds().length
  }));
  check('fallback: the room stays up instead of churning peer left/joined',
    stability.closes === 0 && stability.live === 1, JSON.stringify(stability));

  const relayedFlag = await ra.evaluate(() => {
    const e = window.__ghostline.state.engine;
    return { open: e.openPeerIds().length, live: e.livePeerIds().length, status: document.getElementById('room-sub').textContent };
  });
  check(
    'fallback: the room reports a working path (direct here, relayed where P2P is blocked)',
    relayedFlag.open > 0 ? !/relayed/.test(relayedFlag.status) : /relayed/.test(relayedFlag.status),
    JSON.stringify(relayedFlag)
  );

  /* ----------------------------- 6f. a real call between the two pages */
  const callA = await openPage('calla', { width: 900, height: 800 }, true);
  const callB = await openPage('callb', { width: 900, height: 800 }, true);
  await enter(callA, 'real call room');
  await enter(callB, 'real call room');
  const linked = async () =>
    (await callA.evaluate(() => window.__ghostline.state.engine.openPeerIds().length)) > 0 &&
    (await callB.evaluate(() => window.__ghostline.state.engine.openPeerIds().length)) > 0;
  let up = false;
  for (let i = 0; i < 80 && !up; i++) {
    up = await linked();
    if (!up) await sleep(250);
  }
  check('call: the two pages are linked before calling', up);

  await callA.click('#call');            // real click: fake mic, real WebRTC
  let ringing = false;
  for (let i = 0; i < 60 && !ringing; i++) {
    ringing = await callB.evaluate(() => !document.getElementById('call-invite').classList.contains('hidden'));
    if (!ringing) await sleep(250);
  }
  check('call: the other side is invited, not dragged in', ringing);
  const notIn = await callB.evaluate(() => ({
    callui: !document.getElementById('callui').classList.contains('hidden'),
    sending: window.__ghostline.call.sending
  }));
  check('call: the invited side stays out until it accepts', notIn.callui === false && notIn.sending === false, JSON.stringify(notIn));

  let heard = false;
  for (let i = 0; i < 120 && !heard; i++) {
    heard = await callB.evaluate(() => {
      const e = window.__ghostline.state.engine;
      const ids = e.livePeerIds();
      const peer = ids.length ? e.peers.get(ids[0]) : null;
      const st = peer && peer.stream;
      return !!(st && st.getAudioTracks().some((tr) => !tr.muted && tr.readyState === 'live'));
    });
    if (!heard) await sleep(250);
  }
  check('call: the far side receives live audio from the caller', heard);

  await callB.click('#call-invite-join');
  await sleep(2500);
  const both = await callB.evaluate(() => ({
    tiles: document.querySelectorAll('#call-stage .tile').length,
    sending: window.__ghostline.call.sending
  }));
  check('call: joining adds my own tile to the call', both.tiles === 2 && both.sending, JSON.stringify(both));

  // the remote media element must really be playing, not silently paused
  let playing = null;
  for (let i = 0; i < 40; i++) {
    playing = await callB.evaluate(() => {
      const tile = document.querySelector('#call-stage .tile:not([data-id="self"])');
      const a = tile && tile.querySelector('audio');
      return a ? { paused: a.paused, hasStream: !!a.srcObject, muted: a.muted } : null;
    });
    if (playing && playing.hasStream && !playing.paused) break;
    await sleep(250);
  }
  check('call: the far side plays the audio element', playing && playing.hasStream && playing.paused === false && playing.muted === false, JSON.stringify(playing));

  /* ------------------ 6g. camera during a call, and video from the start */
  async function pair(ka, kb) {
    const a = await openPage(ka, { width: 900, height: 800 }, true);
    const b = await openPage(kb, { width: 900, height: 800 }, true);
    await enter(a, 'camera room ' + ka);
    await enter(b, 'camera room ' + ka);
    for (let i = 0; i < 80; i++) {
      const ok =
        (await a.evaluate(() => window.__ghostline.state.engine.openPeerIds().length)) > 0 &&
        (await b.evaluate(() => window.__ghostline.state.engine.openPeerIds().length)) > 0;
      if (ok) break;
      await sleep(250);
    }
    return { a, b };
  }
  const liveVideo = (pg) =>
    pg.evaluate(() => {
      const e = window.__ghostline.state.engine;
      const ids = e.livePeerIds();
      if (!ids.length) return false;
      const peer = e.peers.get(ids[0]);
      const st = peer && peer.stream;
      return !!(st && st.getVideoTracks().some((t) => !t.muted && t.readyState === 'live'));
    });

  const cam = await pair('cam-a', 'cam-b');
  await cam.a.click('#call');            // audio call first
  for (let i = 0; i < 60; i++) {
    const shown = await cam.b.evaluate(() => !document.getElementById('call-invite').classList.contains('hidden'));
    if (shown) break;
    await sleep(250);
  }
  await cam.b.click('#call-invite-join'); // B joins while it is still an audio call
  for (let i = 0; i < 40; i++) {
    if (await cam.b.evaluate(() => window.__ghostline.call.sending)) break;
    await sleep(250);
  }
  await sleep(1200);

  const audioFirst = await cam.b.evaluate(() => ({
    mode: document.getElementById('call-stage').className,
    tiles: document.querySelectorAll('#call-stage .tile').length
  }));
  check('call: two people with no camera are circles', /audio-mode/.test(audioFirst.mode) && audioFirst.tiles === 2, JSON.stringify(audioFirst));

  await cam.a.click('#btn-cam');         // camera on
  let squares = null;
  let isVideo = false;
  for (let i = 0; i < 60 && !isVideo; i++) {
    squares = await cam.b.evaluate(() => ({
      mode: document.getElementById('call-stage').className,
      noVideo: document.querySelectorAll('#call-stage .tile.no-video').length,
      camOff: [...window.__ghostline.call.parts.values()].map((p) => p.camOff)
    }));
    isVideo = /video-mode/.test(squares.mode);
    if (!isVideo) await sleep(250);
  }
  check('call: one camera turns every tile into a square', isVideo && squares.noVideo >= 1, JSON.stringify(squares));

  // going back to the chat and returning must not shrink the grid
  await cam.a.click('#call-min');
  await sleep(1200);
  await cam.a.click('#video');
  await sleep(900);
  const back = await cam.a.evaluate(() => {
    const t = document.querySelector('#call-stage .tile');
    const r = t && t.getBoundingClientRect();
    return {
      mode: document.getElementById('call-stage').className,
      w: r ? Math.round(r.width) : 0,
      videoIcon: document.getElementById('video').classList.contains('active'),
      callIcon: document.getElementById('call').classList.contains('active')
    };
  });
  check('call: returning to the call keeps the squares at full size',
    /video-mode/.test(back.mode) && back.w > 150, JSON.stringify(back));
  check('call: the camera icon lights up, not the phone icon', back.videoIcon === true && back.callIcon === false, JSON.stringify(back));

  await cam.a.click('#btn-cam');         // camera off again
  let backToAudio = false;
  let why = null;
  for (let i = 0; i < 60 && !backToAudio; i++) {
    why = await cam.b.evaluate(() => ({
      mode: document.getElementById('call-stage').className,
      sending: window.__ghostline.call.sending,
      camOff: [...window.__ghostline.call.parts.values()].map((p) => p.camOff)
    }));
    backToAudio = /audio-mode/.test(why.mode);
    if (!backToAudio) await sleep(250);
  }
  check('call: with the camera off the room goes back to circles', backToAudio, JSON.stringify(why));
  const phoneIcon = await cam.a.evaluate(() => ({
    call: document.getElementById('call').classList.contains('active'),
    video: document.getElementById('video').classList.contains('active')
  }));
  check('call: the phone icon lights up when the camera is off', phoneIcon.call === true && phoneIcon.video === false, JSON.stringify(phoneIcon));

  const vid = await pair('vid-a', 'vid-b');
  await vid.a.click('#video');           // video call from the start
  let vidOn = false;
  for (let i = 0; i < 80 && !vidOn; i++) {
    vidOn = await liveVideo(vid.b);
    if (!vidOn) await sleep(250);
  }
  check('call: a video call sends video from the first second', vidOn);

  /* ------------------------------------ 5c. no duplicated messages, any screen size */
  const dupPage = await openPage('dup', { width: 390, height: 844 }, true);
  await enter(dupPage, 'dup room');
  const dup = await dupPage.evaluate(() => {
    const e = window.__ghostline.state.engine;
    const msg = { t: 'msg', mid: 'abc:1:123', text: 'hello' };
    const first = e.alreadySeen(msg);
    const second = e.alreadySeen(msg);
    const other = e.alreadySeen({ t: 'msg', mid: 'abc:2:124', text: 'hello' });
    return { first, second, other };
  });
  check('messages: the same packet is only accepted once', dup.first === false && dup.second === true && dup.other === false, JSON.stringify(dup));

  const sizes = [
    { width: 320, height: 480 }, { width: 360, height: 640 },
    { width: 390, height: 844 }, { width: 412, height: 915 }, { width: 640, height: 360 }
  ];
  const fits = [];
  for (const vp of sizes) {
    await dupPage.setViewport(vp);
    await sleep(250);
    fits.push(await dupPage.evaluate(() => {
      const doc = document.documentElement;
      const composer = document.getElementById('composer').getBoundingClientRect();
      const header = document.querySelector('.topbar').getBoundingClientRect();
      return {
        w: innerWidth, h: innerHeight,
        overflowX: doc.scrollWidth - innerWidth,
        composerBottom: Math.round(composer.bottom),
        headerTop: Math.round(header.top)
      };
    }));
  }
  const allFit = fits.every((f) => f.overflowX <= 0 && f.composerBottom <= f.h + 1 && f.headerTop >= -1);
  check('layout: the app fits every phone size without overflowing', allFit, JSON.stringify(fits));
  await dupPage.setViewport({ width: 900, height: 800 });

  /* ------------------------------------------- 5b. every label follows the language */
  const langPage = await openPage('lang', { width: 900, height: 800 }, true);
  const french = await langPage.evaluate(async () => {
    document.getElementById('btn-lang').click();
    await new Promise((r) => setTimeout(r, 150));
    const btn = [...document.querySelectorAll('#lang-list button')].find((b) => /Fran/.test(b.textContent));
    if (btn) btn.click();
    await new Promise((r) => setTimeout(r, 200));
    return {
      people: document.getElementById('people-title').textContent,
      done: document.getElementById('people-close').textContent,
      advanced: document.getElementById('adv-close').textContent,
      join: document.getElementById('call-invite-join').textContent,
      save: document.getElementById('viewer-save').textContent,
      close: document.getElementById('viewer-close').textContent,
      key: document.getElementById('enter-label').textContent
    };
  });
  const allFrench = french.people === 'Participants' && french.done === 'Terminé' &&
    french.advanced === 'Terminé' && french.join === 'Rejoindre' &&
    french.save === 'Enregistrer' && french.close === 'Fermer' && french.key === 'Entrer';
  check('language: every visible label switches to French', allFrench, JSON.stringify(french));

  /* ------------------------------------- 6f2. the image viewer fits the screen */
  const viewerPage = await openPage('viewer', { width: 390, height: 844 }, true);
  const viewed = await viewerPage.evaluate(async () => {
    const c = document.createElement('canvas');
    c.width = 3000; c.height = 2000;          // a phone photo
    const g = c.getContext('2d');
    g.fillStyle = '#37a'; g.fillRect(0, 0, 3000, 2000);
    const url = c.toDataURL('image/png');
    window.__ghostline.openViewer(url, 'photo.png');
    await new Promise((r) => setTimeout(r, 300));
    const img = document.getElementById('viewer-img');
    const r = img.getBoundingClientRect();
    return {
      open: !document.getElementById('viewer').classList.contains('hidden'),
      w: Math.round(r.width), h: Math.round(r.height),
      vw: innerWidth, vh: innerHeight
    };
  });
  check('viewer: a photo opens full screen and fits', viewed.open && viewed.w <= viewed.vw && viewed.h <= viewed.vh, JSON.stringify(viewed));
  const closedView = await viewerPage.evaluate(() => {
    document.getElementById('viewer-close').click();
    return document.getElementById('viewer').classList.contains('hidden');
  });
  check('viewer: it closes again', closedView === true);

  /* ------------------------------ 6i2. a returning user keeps their number */
  const sa = await openPageFresh('seat-a');
  const sb = await openPageFresh('seat-b');
  const sc = await openPageFresh('seat-c');
  for (const pg of [sa, sb, sc]) {
    await pg.evaluate((b) => { document.getElementById('broker').value = b; }, BROKER);
    await pg.type('#key', 'seat room');
    await pg.click('#enter');
    await pg.waitForFunction(() => !document.getElementById('chat').classList.contains('hidden'), { timeout: 30000 });
  }
  for (let i = 0; i < 100; i++) {
    const n = await Promise.all(
      [sa, sb, sc].map((pg) => pg.evaluate(() => window.__ghostline.state.engine.openPeerIds().length))
    );
    if (n.every((x) => x >= 2)) break;
    await sleep(300);
  }
  const numbers = async () =>
    Promise.all([sa, sb, sc].map((pg) => pg.evaluate(() => window.__ghostline.state.engine.myNum)));
  const first = await numbers();
  check('numbers: first in the room is 0, then 1, then 2', JSON.stringify(first) === '[0,1,2]', JSON.stringify(first));

  const sbCtx = sb.__ctx;
  await sb.close();                    // B closes the app
  await sleep(1500);
  const sb2 = await (await sbCtx).newPage();
  sb2.on('pageerror', (e) => errors.push(`seat-b2 pageerror: ${e.message}`));
  await sb2.goto(FILE, { waitUntil: 'load' });
  await sb2.evaluate((b) => { document.getElementById('broker').value = b; }, BROKER);
  await sb2.type('#key', 'seat room');
  await sb2.click('#enter');
  await sb2.waitForFunction(() => !document.getElementById('chat').classList.contains('hidden'), { timeout: 30000 });
  await sleep(5000);
  const returned = await sb2.evaluate(() => window.__ghostline.state.engine.myNum);
  check('numbers: someone who leaves and comes back keeps their number', returned === 1, String(returned));
  const others = [await sa.evaluate(() => window.__ghostline.state.engine.myNum), await sc.evaluate(() => window.__ghostline.state.engine.myNum)];
  check('numbers: the others keep theirs', others[0] === 0 && others[1] === 2, JSON.stringify(others));

  // free the pages: the rest of the suite needs the machine
  for (const pg of [sa, sc, sb2]) { try { await pg.close(); } catch (e) {} }
  for (const ctx of [sa.__ctx, sc.__ctx, sbCtx]) { try { await (await ctx).close(); } catch (e) {} }

  /* ------------------- 6h2. a real removal: who actually gets disconnected */
  const ka = await openPageFresh('kick-a');
  const kb = await openPageFresh('kick-b');
  const kc = await openPageFresh('kick-c');
  for (const pg of [ka, kb, kc]) {
    await pg.evaluate((b) => { document.getElementById('broker').value = b; }, BROKER);
    await enter(pg, 'kick room');
  }
  for (let i = 0; i < 100; i++) {
    const counts = await Promise.all(
      [ka, kb, kc].map((pg) => pg.evaluate(() => window.__ghostline.state.engine.openPeerIds().length))
    );
    if (counts.every((n) => n >= 2)) break;
    await sleep(300);
  }
  for (const pg of [ka, kb]) {
    const target = await pg.evaluate(() => {
      const e = window.__ghostline.state.engine;
      return e.peerIds().find((id) => e.seatOf(id) === 2) || null;
    });
    await pg.evaluate((t) => window.__ghostline.state.engine.voteKick(t), target);
    await sleep(500);
  }
  await sleep(4500);
  const afterKick = async (pg) =>
    pg.evaluate(() => ({
      unlock: !document.getElementById('unlock').classList.contains('hidden'),
      chat: !document.getElementById('chat').classList.contains('hidden'),
      wait: !document.getElementById('waitpanel').classList.contains('hidden'),
      peers: window.__ghostline.state.engine ? window.__ghostline.state.engine.peerIds().length : -1,
      room: window.__ghostline.state.secret ? window.__ghostline.state.secret.roomId : null
    }));
  const [kaS, kbS, kcS] = [await afterKick(ka), await afterKick(kb), await afterKick(kc)];
  check('removal: the two who voted stay in the room', kaS.peers === 1 && kbS.peers === 1, JSON.stringify([kaS, kbS]));
  check('removal: they move to the same new room', kaS.room === kbS.room && !!kaS.room, kaS.room);
  check('removal: the removed person is disconnected, not the others', kcS.unlock === true && kcS.peers === -1, JSON.stringify(kcS));
  // The removed device tries the same code again — on its own storage, the way a
  // different phone would.
  const returner = await openPageFresh('kick-return');
  await returner.evaluate((b) => { document.getElementById('broker').value = b; }, BROKER);
  await returner.type('#key', 'kick room');
  await returner.click('#enter');
  await returner.waitForFunction(() => !document.getElementById('chat').classList.contains('hidden'), { timeout: 30000 });
  await sleep(4000);
  const returnerState = await returner.evaluate(() => ({
    room: window.__ghostline.state.secret ? window.__ghostline.state.secret.roomId : null,
    peers: window.__ghostline.state.engine ? window.__ghostline.state.engine.peerIds().length : -1
  }));
  check('removal: the same code does not bring the removed person back',
    returnerState.room !== kaS.room && returnerState.peers === 0, JSON.stringify(returnerState));

  check('removal: the chat of the others is untouched — no waiting screen',
    kaS.chat === true && kaS.wait === false && kbS.chat === true && kbS.wait === false,
    JSON.stringify([kaS, kbS]));

  /* ------------------------ 6g2. leaving a call and coming back into it */
  const ja = await openPage('rejoin-a', { width: 900, height: 800 }, true);
  const jb = await openPage('rejoin-b', { width: 900, height: 800 }, true);
  const jc = await openPage('rejoin-c', { width: 900, height: 800 }, true);
  for (const pg of [ja, jb, jc]) await enter(pg, 'rejoin room');
  const threeLinked = async () => {
    for (const pg of [ja, jb, jc]) {
      const n = await pg.evaluate(() => window.__ghostline.state.engine.openPeerIds().length);
      if (n < 2) return false;
    }
    return true;
  };
  for (let i = 0; i < 100; i++) {
    if (await threeLinked()) break;
    await sleep(300);
  }
  const tilesOn = (pg) => pg.evaluate(() => document.querySelectorAll('#call-stage .tile').length);
  const inCall = (pg) => pg.evaluate(() => !document.getElementById('callui').classList.contains('hidden'));

  await ja.click('#call');
  for (let i = 0; i < 60; i++) {
    const shown = await jb.evaluate(() => !document.getElementById('call-invite').classList.contains('hidden'));
    if (shown) break;
    await sleep(250);
  }
  await jb.click('#call-invite-join');
  await sleep(1800);
  await jc.click('#call-invite-join');
  await sleep(2200);
  const allIn = [await tilesOn(ja), await tilesOn(jb), await tilesOn(jc)];

  await jc.click('#btn-hang');            // C leaves
  await sleep(1500);
  await jc.click('#call');                // and comes stjaight back
  await sleep(3500);
  const afterRejoin = [await tilesOn(ja), await tilesOn(jb), await tilesOn(jc)];
  const aSeesC = await ja.evaluate(() => window.__ghostline.call.parts.size);

  check('call: three people each see three tiles', allIn.every((n) => n === 3), JSON.stringify(allIn));
  check('call: someone who leaves and rejoins sees everyone again', afterRejoin.every((n) => n === 3), JSON.stringify(afterRejoin));
  check('call: the others see the person who rejoined', aSeesC === 3, String(aSeesC));

  // a brand-new person, who was never in the call, joins the room mid-call
  const jd = await openPage('rejoin-d', { width: 900, height: 800 }, true);
  await enter(jd, 'rejoin room');
  let invited = false;
  for (let i = 0; i < 60 && !invited; i++) {
    invited = await jd.evaluate(() => !document.getElementById('call-invite').classList.contains('hidden'));
    if (!invited) await sleep(250);
  }
  check('call: a newcomer to the room is shown the running call', invited);
  await jd.click('#call-invite-join');
  // the grid fills itself; wait for it rather than assuming a fixed delay
  let four = [0, 0];
  for (let i = 0; i < 60; i++) {
    four = [await tilesOn(ja), await tilesOn(jd)];
    if (four[0] === 4 && four[1] === 4) break;
    await sleep(250);
  }
  check('call: joining mid-call shows everyone', four[0] === 4 && four[1] === 4, JSON.stringify(four));

  /* -------------------------------- 6h. removing someone needs half the room */
  const kick = await page.evaluate(async (key) => {
    const PSC = window.PSC;
    const s = await PSC.crypto.deriveSecret(key);
    const mk = () => { const e = new PSC.Engine({}); e.secret = s; e.passphrase = key; return e; };
    const A = mk(), B = mk(), C = mk();
    const nets = [A, B, C];
    nets.forEach((e) => {
      e.publish = (obj) => nets.filter((o) => o !== e).forEach((o) => setTimeout(() => o.onMqtt(JSON.stringify(obj)), 0));
    });
    function link(x, y, xId, yId) {
      const chX = { readyState: 'open', bufferedAmount: 0, peer: null, send(d) { const o = this.peer; setTimeout(() => o.onmessage && o.onmessage({ data: d }), 0); }, close() {} };
      const chY = { readyState: 'open', bufferedAmount: 0, peer: null, send(d) { const o = this.peer; setTimeout(() => o.onmessage && o.onmessage({ data: d }), 0); }, close() {} };
      chX.peer = chY; chY.peer = chX;
      const rec = (id, dc) => ({ id, polite: false, pc: { signalingState: 'stable', getTransceivers() { return []; }, addTrack() {}, removeTrack() {}, getSenders() { return []; }, close() {} }, dc, open: true, queue: [], keys: null, pairKey: null, pairConfirmed: false, helloSent: false });
      const pX = rec(yId, chX);
      const pY = rec(xId, chY);
      x.peers.set(yId, pX);
      y.peers.set(xId, pY);
      chX.onmessage = (ev) => x.onFrame(pX, ev.data);
      chY.onmessage = (ev) => y.onFrame(pY, ev.data);
      x.sendHello(pX);
      y.sendHello(pY);
    }
    link(A, B, A.selfId, B.selfId); link(A, C, A.selfId, C.selfId); link(B, C, B.selfId, C.selfId);
    A.myNum = 0; B.myNum = 1; C.myNum = 2;
    let kicked = false;
    C.on('kicked-out', () => { kicked = true; });
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    await wait(900); // let the key handshake settle before voting

    A.voteKick(C.selfId);
    await wait(400);
    const afterOne = { aRoom: A.secret.roomId, cRoom: C.secret.roomId, oldRoom: s.roomId };
    B.voteKick(C.selfId);       // second vote: half of three
    // the new key is derived with PBKDF2, so wait for both sides rather than guessing
    for (let i = 0; i < 60; i++) {
      if (A.secret.roomId !== s.roomId && B.secret.roomId !== s.roomId) break;
      await wait(200);
    }
    await wait(300);

    return {
      afterOne,
      aRoom: A.secret.roomId,
      bRoom: B.secret.roomId,
      cRoom: C.secret.roomId,
      oldRoom: s.roomId,
      kicked,
      aPeers: A.peerIds().length,
      bPeers: B.peerIds().length
    };
  }, KEY);
  check('removal: one vote is not enough', kick.afterOne.aRoom === kick.oldRoom, JSON.stringify(kick.afterOne));
  check('removal: half the room removes the person', kick.aPeers === 1 && kick.bPeers === 1, kick.aPeers + '/' + kick.bPeers);
  check('removal: the room re-keys and the two who stayed agree', kick.aRoom === kick.bRoom && kick.aRoom !== kick.oldRoom, kick.aRoom);
  check('removal: the removed device keeps the old room and cannot follow', kick.cRoom === kick.oldRoom, kick.cRoom);
  check('removal: the removed device is told', kick.kicked === true);

  /* ------------------------------------------- 7. the multi-party call UI */
  const callUi = await openPage('callui', { width: 390, height: 844, isMobile: true, hasTouch: true });
  await enter(callUi, 'call ui test room phrase');
  await callUi.evaluate(() => {
    // a stand-in peer so the local preview can start without a live connection
    const stubPc = {
      signalingState: 'stable',
      localDescription: null,
      createOffer: async () => ({ type: 'offer', sdp: 'v=0\r\n' }),
      setLocalDescription: async function (d) { this.localDescription = d || { type: 'offer', sdp: 'v=0' }; },
      getTransceivers() { return []; },
      addTrack() {}, removeTrack() {}, getSenders() { return []; }, close() {}
    };
    window.__ghostline.state.engine.peers.set('peer-stub', {
      id: 'peer-stub', open: true, pc: stubPc, dc: { readyState: 'open', send() {}, close() {} }
    });
  });
  await callUi.click('#video');            // a real click, so the audio context may start
  await callUi
    .waitForFunction(() => !!document.querySelector('#call-stage [data-id="self"]'), { timeout: 20000 })
    .catch(() => {});
  await sleep(800);

  const call = await callUi.evaluate(async () => {
    const out = {};
    const g = window.__ghostline;
    const stage = document.getElementById('call-stage');
    out.toast = document.getElementById('toast').textContent;

    await new Promise((r) => setTimeout(r, 100));

    const selfTile = stage.querySelector('[data-id="self"]');
    out.selfTile = !!selfTile;
    out.selfVideo = !!(selfTile && selfTile.querySelector('video').srcObject);
    out.mode = stage.classList.contains('video-mode') ? 'video' : 'audio';
    out.cols1 = stage.style.gridTemplateColumns;

    // three more people join with video + audio
    function fakeStream(loud, hue) {
      const c = document.createElement('canvas');
      c.width = 320; c.height = 240;
      const ctx = c.getContext('2d');
      ctx.fillStyle = 'hsl(' + hue + ',60%,45%)';
      ctx.fillRect(0, 0, 320, 240);
      const vs = c.captureStream(8);
      const ac = new AudioContext();
      const osc = ac.createOscillator();
      const gain = ac.createGain();
      gain.gain.value = loud ? 0.7 : 0.0;
      osc.frequency.value = 220;
      const dest = ac.createMediaStreamDestination();
      osc.connect(gain); gain.connect(dest); osc.start();
      vs.addTrack(dest.stream.getAudioTracks()[0]);
      return vs;
    }
    const s2 = fakeStream(true, 200);
    const s3 = fakeStream(false, 120);
    const s4 = fakeStream(false, 40);
    g.state.engine.emit('peer-stream', 'p2', s2);
    g.state.engine.emit('peer-stream', 'p3', s3);
    g.state.engine.emit('peer-stream', 'p4', s4);
    for (let i = 0; i < 50; i++) {
      const t = document.querySelector('[data-id="p2"]');
      if (t && t.classList.contains('speaking')) break;
      await new Promise((r) => setTimeout(r, 200));
    }
    await new Promise((r) => setTimeout(r, 300));

    out.tiles = stage.querySelectorAll('.tile').length;
    out.cols = stage.style.gridTemplateColumns;
    out.rows = stage.style.gridTemplateRows;
    out.numbers = [...stage.querySelectorAll('.tile .num')].map((n) => n.textContent).sort();
    out.title = document.getElementById('call-title').textContent;
    out.micButtons = stage.querySelectorAll('.tile-mic').length;

    // the loud peer must be marked as speaking, the quiet ones must not
    const speaking = [...stage.querySelectorAll('.tile.speaking')].map((t) => t.dataset.id);
    out.speaking = speaking;
    out.lvl = stage.querySelector('[data-id="p2"]').style.getPropertyValue('--lvl');

    // silencing one person is local to this device
    const tile2 = stage.querySelector('[data-id="p2"]');
    tile2.querySelector('.tile-mic').click();
    await new Promise((r) => setTimeout(r, 200));
    out.silenced = tile2.classList.contains('silenced');
    out.mutedElement = tile2.querySelector('video').muted;
    out.stillSpeaking = tile2.classList.contains('speaking');

    // one leaves: the grid re-flows
    g.state.engine.emit('peer-close', 'p4');
    await new Promise((r) => setTimeout(r, 300));
    out.tilesAfterLeave = stage.querySelectorAll('.tile').length;

    // hang up
    document.getElementById('btn-hang').click();
    await new Promise((r) => setTimeout(r, 300));
    out.closed = document.getElementById('callui').classList.contains('hidden');
    out.tilesAfterHang = stage.querySelectorAll('.tile').length;
    out.partsAfterHang = g.call.parts.size;
    return out;
  });

  check('call: my own camera tile appears when I start a video call', call.selfTile && call.selfVideo && call.mode === 'video', JSON.stringify({ self: call.selfTile, video: call.selfVideo, mode: call.mode, toast: call.toast }));
  check('call: everyone gets a numbered tile', call.tiles === 4 && JSON.stringify(call.numbers) === JSON.stringify(['1', '2', '3', '4']), call.numbers.join(','));
  check(
    'call: the screen splits into a centred 2x2 grid for four people',
    /^repeat\(2, \d+px\)$/.test(call.cols) && /^repeat\(2, \d+px\)$/.test(call.rows),
    call.cols + ' / ' + call.rows
  );
  check('call: each remote tile has a mic button', call.micButtons === 3, String(call.micButtons));
  check(
    'call: only the person talking is marked in real time',
    call.speaking.includes('p2') && !call.speaking.includes('p3') && !call.speaking.includes('p4'),
    JSON.stringify(call.speaking) + ' lvl=' + call.lvl
  );
  check('call: the mic button silences that person on this device', call.silenced && call.mutedElement && !call.stillSpeaking, JSON.stringify({ silenced: call.silenced, muted: call.mutedElement }));
  check('call: a leaving peer removes their tile', call.tilesAfterLeave === 3, String(call.tilesAfterLeave));
  check('call: hanging up clears the call', call.closed && call.tilesAfterHang === 0 && call.partsAfterHang === 0, JSON.stringify(call));

  check('no page errors during the run', errors.length === 0, errors.slice(0, 5).join(' | '));
} catch (e) {
  check('suite ran to the end', false, e.message);
} finally {
  await browser.close();
  try { aedes.close(); } catch (e) {}
  httpServer.close();
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  process.exit(failed.length ? 1 : 0);
}
