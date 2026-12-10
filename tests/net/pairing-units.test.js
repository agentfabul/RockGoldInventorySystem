'use strict';
/* ADR 0005 units: match code and commit, PC-name sanitizing, the server's pairing limits, discovery packets,
 * responder filters and rate limits, broadcast targets, and the device registry (hashed keys). No sockets. */
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const pairing = require('../../backend/net/pairing');
const discovery = require('../../backend/net/discovery');
const { createDeviceRegistry, parseDeviceHeader, deviceHeader } = require('../../backend/net/devices');
const config = require('../../backend/net/config');
const P = require('../../backend/net/protocol');
const { tempDir } = require('../helpers');

const FP = 'AB:'.repeat(31) + 'AB';
const FP2 = 'CD:'.repeat(31) + 'CD';
const VER = { appVersion: '1.4.0', schemaVersion: 7 };

function store(clock) {
  return pairing.createPairingStore(Object.assign({ fingerprint: FP, serverName: 'Office PC', now: () => clock.t }, VER));
}
function startBody(nonce, extra = {}) {
  return Object.assign({ v: 1, commit: pairing.commitOf(nonce), pcName: 'Front desk', appVersion: VER.appVersion, schemaVersion: VER.schemaVersion }, extra);
}
const code = (fn) => { try { fn(); } catch (e) { return e.code; } return 'no error'; };

describe('Pairing units (ADR 0005)', () => {
  test('match code: 6 digits of SHA-256(fingerprint ‖ clientNonce ‖ serverNonce); any change gives another code', () => {
    const c = pairing.newNonce();
    const s = pairing.newNonce();
    const fpBytes = Buffer.from(FP.replace(/:/g, ''), 'hex');
    const d = crypto.createHash('sha256').update(Buffer.concat([fpBytes, Buffer.from(c, 'base64url'), Buffer.from(s, 'base64url')])).digest();
    assert.equal(pairing.codeFor(FP, c, s), String(d.readUInt32BE(0) % 1000000).padStart(6, '0'));
    assert.match(pairing.codeFor(FP, c, s), /^\d{6}$/);
    assert.equal(pairing.codeFor(FP.toLowerCase().replace(/:/g, ''), c, s), pairing.codeFor(FP, c, s), 'fingerprint format does not matter');
    assert.notEqual(pairing.codeFor(FP2, c, s), pairing.codeFor(FP, c, s), 'a man-in-the-middle certificate gives another code');
    assert.equal(pairing.commitOf(c), crypto.createHash('sha256').update(Buffer.from(c, 'base64url')).digest('base64url'));
    assert.match(c, pairing.NONCE_RE);
  });

  test('PC name: printable only, spaces collapsed, at most 40 characters', () => {
    assert.equal(pairing.sanitizePcName('  FRONT\tDESK\n PC  '), 'FRONT DESK PC');
    assert.equal(pairing.sanitizePcName('evil‮gpj.exe\u0000\u0007'), 'evilgpj.exe', 'bidi override and control characters removed');
    assert.equal(pairing.sanitizePcName('x'.repeat(100)).length, 40);
    assert.equal([...pairing.sanitizePcName('😀'.repeat(50))].length, 40, 'counted in characters, not UTF-16 units');
    for (const v of ['', '   ', '\u0000‮', null, 42, { a: 1 }]) assert.equal(pairing.sanitizePcName(v), 'Unnamed PC');
  });

  test('store: start, reveal (commit check), approve once, key handed out once', () => {
    const clock = { t: 1_000_000 };
    const s = store(clock);
    const n = pairing.newNonce();
    const st = s.start('192.168.1.20', startBody(n));
    assert.match(st.requestId, pairing.REQUEST_ID_RE);
    assert.equal(st.serverName, 'Office PC');
    assert.equal(st.expiresInMs, P.PAIR_EXPIRES_MS);
    assert.deepEqual(s.list(), [], 'not shown before the reveal');
    assert.equal(s.status('192.168.1.20', { requestId: st.requestId, clientNonce: n }).status !== 'approved', true);
    assert.equal(code(() => s.reveal('192.168.1.21', { requestId: st.requestId, clientNonce: n })), 'PAIR_EXPIRED', 'reveal from another IP');
    assert.deepEqual(s.reveal('192.168.1.20', { requestId: st.requestId, clientNonce: n }), { status: 'waiting', expiresInMs: P.PAIR_EXPIRES_MS });
    const listed = s.list();
    assert.equal(listed.length, 1);
    assert.deepEqual(listed[0], { requestId: st.requestId, pcName: 'Front desk', ip: '192.168.1.20', code: pairing.codeFor(FP, n, st.serverNonce), requestedAt: 1_000_000, expiresAt: 1_000_000 + P.PAIR_EXPIRES_MS });
    let made = 0;
    const mk = () => { made += 1; return { deviceId: 'AAAAAAAAAAAA', deviceKey: 'k'.repeat(43) }; };
    assert.deepEqual(s.approve(st.requestId, mk), { deviceId: 'AAAAAAAAAAAA', pcName: 'Front desk', ip: '192.168.1.20', code: listed[0].code, again: false });
    assert.equal(s.approve(st.requestId, mk).again, true, 'approving again returns the same device');
    assert.equal(made, 1, 'only one device is made');
    assert.equal(code(() => s.status('192.168.1.20', { requestId: st.requestId, clientNonce: pairing.newNonce() })), 'PAIR_MISMATCH', 'only the holder of clientNonce gets the key');
    assert.deepEqual(s.status('192.168.1.20', { requestId: st.requestId, clientNonce: n }), { status: 'approved', deviceId: 'AAAAAAAAAAAA', deviceKey: 'k'.repeat(43) });
    assert.deepEqual(s.status('192.168.1.20', { requestId: st.requestId, clientNonce: n }), { status: 'expired' }, 'the key is given once');
  });

  test('store: a wrong reveal is PAIR_MISMATCH and ends the request', () => {
    const clock = { t: 5_000 };
    const s = store(clock);
    const st = s.start('10.0.0.5', startBody(pairing.newNonce()));
    assert.equal(code(() => s.reveal('10.0.0.5', { requestId: st.requestId, clientNonce: pairing.newNonce() })), 'PAIR_MISMATCH');
    assert.equal(s._size(), 0);
    assert.equal(code(() => s.approve(st.requestId, () => ({}))), 'PAIR_EXPIRED');
    assert.equal(code(() => s.start('10.0.0.5', { v: 1, commit: 'short' })), 'VALIDATION');
    assert.equal(code(() => s.start('10.0.0.5', startBody(pairing.newNonce(), { appVersion: '1.3.9' }))), 'SERVER_INCOMPATIBLE');
  });

  test('store limits: 1 pending per IP, 5 in total, 10 starts per IP per 15 minutes, 3-minute expiry, 15 s to reveal', () => {
    const clock = { t: 0 };
    const s = store(clock);
    const nonces = {};
    const begin = (ip) => { const n = pairing.newNonce(); const st = s.start(ip, startBody(n)); s.reveal(ip, { requestId: st.requestId, clientNonce: n }); nonces[st.requestId] = n; return st; };
    const first = begin('192.168.1.1');
    assert.equal(code(() => s.start('192.168.1.1', startBody(pairing.newNonce()))), 'PAIR_BUSY', 'one pending request per IP');
    for (let i = 2; i <= 5; i++) begin(`192.168.1.${i}`);
    assert.equal(code(() => s.start('192.168.1.6', startBody(pairing.newNonce()))), 'PAIR_BUSY', 'five pending in total');
    s.deny(first.requestId);
    begin('192.168.1.6'); // a denied request no longer counts as pending
    // Expiry after 3 minutes.
    clock.t += P.PAIR_EXPIRES_MS;
    assert.deepEqual(s.list(), []);
    assert.deepEqual(s.status('192.168.1.1', { requestId: first.requestId, clientNonce: nonces[first.requestId] }), { status: 'expired' });
    // Not revealed within 15 s: the slot is freed.
    s.start('192.168.1.7', startBody(pairing.newNonce()));
    assert.equal(code(() => s.start('192.168.1.7', startBody(pairing.newNonce()))), 'PAIR_BUSY');
    clock.t += P.PAIR_REVEAL_MS;
    assert.ok(s.start('192.168.1.7', startBody(pairing.newNonce())).requestId);
    // 10 starts per IP per 15 minutes (this IP has made 2).
    const ip = '192.168.1.7';
    for (let i = 0; i < 8; i++) {
      clock.t += P.PAIR_REVEAL_MS;
      s.start(ip, startBody(pairing.newNonce()));
    }
    clock.t += P.PAIR_REVEAL_MS;
    assert.equal(code(() => s.start(ip, startBody(pairing.newNonce()))), 'PAIR_BUSY');
    assert.match((() => { try { s.start(ip, startBody(pairing.newNonce())); } catch (e) { return e.message; } return ''; })(), /15 minutes/);
    clock.t += P.PAIR_STARTS_WINDOW_MS;
    assert.ok(s.start(ip, startBody(pairing.newNonce())).requestId, 'allowed again after 15 minutes');
  });

  test('store: deny, cancel by the holder only, approve after deny is PAIR_DENIED', () => {
    const clock = { t: 0 };
    const s = store(clock);
    const n = pairing.newNonce();
    const st = s.start('192.168.0.9', startBody(n));
    s.reveal('192.168.0.9', { requestId: st.requestId, clientNonce: n });
    assert.equal(s.deny(st.requestId).again, false);
    assert.equal(s.deny(st.requestId).again, true);
    assert.equal(code(() => s.approve(st.requestId, () => ({}))), 'PAIR_DENIED');
    assert.deepEqual(s.status('192.168.0.9', { requestId: st.requestId, clientNonce: n }), { status: 'denied' });
    const n2 = pairing.newNonce();
    const st2 = s.start('192.168.0.10', startBody(n2));
    s.reveal('192.168.0.10', { requestId: st2.requestId, clientNonce: n2 });
    assert.equal(code(() => s.cancel('192.168.0.11', { requestId: st2.requestId, clientNonce: pairing.newNonce() })), 'PAIR_MISMATCH');
    assert.deepEqual(s.cancel('192.168.0.10', { requestId: st2.requestId, clientNonce: n2 }), { cancelled: true });
    assert.deepEqual(s.list().map((r) => r.requestId), []);
  });

  test('discovery packets: padded query; the answer is never longer than the query and carries no secret', () => {
    const q = discovery.buildQuery();
    assert.equal(q.length, P.DISCOVERY_MIN_REQUEST);
    const nonce = discovery.parseQuery(q);
    assert.ok(nonce);
    assert.equal(discovery.parseQuery(q.subarray(0, P.DISCOVERY_MIN_REQUEST - 1)), null, 'too short');
    assert.equal(discovery.parseQuery(Buffer.concat([q, Buffer.alloc(P.DISCOVERY_MAX_REQUEST)])), null, 'too long');
    assert.equal(discovery.parseQuery(Buffer.alloc(P.DISCOVERY_MIN_REQUEST)), null, 'no magic');
    const info = { serverName: '🙂'.repeat(200), port: 4500, fingerprint: FP, appVersion: '1.4.0', schemaVersion: 7 };
    const reply = discovery.buildReply(info, nonce, q.length);
    assert.ok(reply.length <= q.length);
    const parsed = discovery.parseReply(reply, nonce, '192.168.1.10');
    assert.deepEqual(Object.keys(parsed).sort(), ['appVersion', 'fingerprint', 'host', 'name', 'port', 'schemaVersion']);
    assert.equal(parsed.fingerprint, FP);
    assert.ok([...parsed.name].length <= 40);
    assert.equal(discovery.parseReply(reply, 'other-nonce', '192.168.1.10'), null, 'answers to another query are ignored');
    assert.equal(discovery.parseReply(reply, nonce, '8.8.8.8'), null, 'public source addresses are ignored');
  });

  test('responder: private sources only, only while serving, 20 answers per IP and 300 in total per 10 s', () => {
    const clock = { t: 0 };
    let serving = true;
    const r = discovery.createDiscoveryResponder({ port: 0, now: () => clock.t, getInfo: () => (serving ? { serverName: 'S', port: 4500, fingerprint: FP, appVersion: '1.4.0', schemaVersion: 7 } : null) });
    const q = discovery.buildQuery();
    assert.equal(r.handle(q, { address: '8.8.8.8', port: 5000 }), null);
    assert.equal(r.handle(q, { address: '::ffff:100.64.0.1', port: 5000 }), null);
    assert.equal(r.handle(q.subarray(0, 100), { address: '192.168.1.5', port: 5000 }), null, 'unpadded queries are ignored');
    serving = false;
    assert.equal(r.handle(q, { address: '192.168.1.5', port: 5000 }), null, 'silent while the LAN server is stopped');
    serving = true;
    for (let i = 0; i < P.DISCOVERY_RATE_PER_IP; i++) assert.ok(r.handle(q, { address: '192.168.1.5', port: 5000 }));
    assert.equal(r.handle(q, { address: '192.168.1.5', port: 5000 }), null, 'per-IP limit');
    assert.ok(r.handle(q, { address: '::ffff:192.168.1.6', port: 5000 }), 'another IP still gets an answer');
    clock.t += P.DISCOVERY_RATE_WINDOW_MS;
    assert.ok(r.handle(q, { address: '192.168.1.5', port: 5000 }), 'a new window');
    let answered = 0;
    for (let i = 0; i < 400; i++) if (r.handle(q, { address: `10.0.${i >> 8}.${i & 255}`, port: 5000 })) answered += 1;
    assert.equal(answered, P.DISCOVERY_RATE_TOTAL - 1, 'total limit');
  });

  test('broadcast targets: 255.255.255.255 plus each private interface\'s directed broadcast', () => {
    const t = discovery.broadcastTargets({
      Ethernet: [{ family: 'IPv4', address: '192.168.1.23', netmask: '255.255.255.0', internal: false }, { family: 'IPv6', address: 'fe80::1', netmask: 'ffff:ffff:ffff:ffff::', internal: false }],
      'Wi-Fi': [{ family: 'IPv4', address: '10.1.2.3', netmask: '255.255.0.0', internal: false }],
      Loopback: [{ family: 'IPv4', address: '127.0.0.1', netmask: '255.0.0.0', internal: true }],
      Public: [{ family: 'IPv4', address: '8.8.8.8', netmask: '255.255.255.0', internal: false }],
      Host: [{ family: 'IPv4', address: '192.168.5.5', netmask: '255.255.255.255', internal: false }]
    });
    assert.deepEqual(t, ['255.255.255.255', '192.168.1.255', '10.1.255.255']);
  });

  test('device registry: only the SHA-256 of the key is stored; removed devices are remembered', () => {
    const dir = tempDir();
    const lan = path.join(dir, 'lan');
    let t = 1_000;
    const reg = createDeviceRegistry(lan, { now: () => t });
    const d = reg.add({ pcName: 'Front desk', ip: '192.168.1.20', approvedBy: 'Ada Admin (admin)' });
    assert.match(d.deviceId, /^[A-Za-z0-9_-]{12}$/);
    assert.match(d.deviceKey, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(Buffer.from(d.deviceKey, 'base64url').length, 32);
    const text = fs.readFileSync(path.join(lan, 'devices.json'), 'utf8');
    assert.ok(!text.includes(d.deviceKey), 'the key itself is never written');
    assert.equal(JSON.parse(text).devices[0].keyHash, crypto.createHash('sha256').update(Buffer.from(d.deviceKey, 'base64url')).digest('hex'));
    assert.equal(reg.check(d.deviceId, d.deviceKey), 'ok');
    assert.equal(reg.check(d.deviceId, crypto.randomBytes(32).toString('base64url')), 'invalid');
    assert.equal(reg.check('BBBBBBBBBBBB', d.deviceKey), 'invalid');
    assert.equal(reg.check(d.deviceId, 'nope'), 'invalid');
    t = 2_000;
    reg.touch(d.deviceId, '192.168.1.21');
    // A new instance reads the same file (restart).
    const again = createDeviceRegistry(lan);
    assert.equal(again.check(d.deviceId, d.deviceKey), 'ok');
    assert.deepEqual(again.get(d.deviceId), { deviceId: d.deviceId, pcName: 'Front desk', lastIp: '192.168.1.21', approvedAt: 1_000, approvedBy: 'Ada Admin (admin)', lastSeen: 2_000 });
    assert.equal(again.remove(d.deviceId).pcName, 'Front desk');
    assert.equal(again.remove(d.deviceId), null);
    assert.equal(again.check(d.deviceId, d.deviceKey), 'removed');
    assert.equal(createDeviceRegistry(lan).check(d.deviceId, d.deviceKey), 'removed', 'remembered across restarts');
    assert.deepEqual(parseDeviceHeader(deviceHeader(d.deviceId, d.deviceKey)), { deviceId: d.deviceId, deviceKey: d.deviceKey });
    for (const bad of ['', 'v2.x.y', `v1.${d.deviceId}`, `v1.${d.deviceId}.${d.deviceKey}x`, `v1.short.${d.deviceKey}`]) assert.equal(parseDeviceHeader(bad), null, bad);
    // A damaged file means no devices (fail closed).
    fs.writeFileSync(path.join(lan, 'devices.json'), '{oops');
    assert.equal(createDeviceRegistry(lan).list().length, 0);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('network.json: a device-paired client is a complete client; a half device credential is not', () => {
    const dir = tempDir();
    const base = { host: '192.168.1.10', port: 4500, fingerprint: FP };
    fs.writeFileSync(config.file(dir), JSON.stringify({ mode: 'client', client: Object.assign({ deviceId: 'AAAAAAAAAAAA', deviceKey: 'k'.repeat(43) }, base) }));
    const c = config.load(dir);
    assert.equal(c.mode, 'client');
    assert.equal(config.pairedBy(c.client), 'device');
    fs.writeFileSync(config.file(dir), JSON.stringify({ mode: 'client', client: Object.assign({ deviceId: 'AAAAAAAAAAAA' }, base) }));
    assert.equal(config.load(dir).mode, 'offline');
    fs.writeFileSync(config.file(dir), JSON.stringify({ mode: 'client', client: Object.assign({ deviceId: 'bad id', deviceKey: 'k'.repeat(43) }, base) }));
    assert.equal(config.load(dir).mode, 'offline');
    fs.writeFileSync(config.file(dir), JSON.stringify({ mode: 'client', client: Object.assign({ pairingCode: 'AAAA-BBBB-CCCC' }, base) }));
    assert.equal(config.pairedBy(config.load(dir).client), 'code');
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
