'use strict';
/**
 * ADR 0005 end to end, in one process: discovery, approve-on-server pairing, device keys, removal, re-discovery
 * and net.onChange.
 *   server = the default router + this test's database + a real HTTPS LAN server on 127.0.0.1, answering discovery
 *            on a random UDP port on 127.0.0.1 (never 4501)
 *   client PCs = createRouter() instances with their own userData folders; discovery asks only 127.0.0.1.
 */
const { test, describe, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const net = require('net');
const path = require('path');
const crypto = require('crypto');
const { createEnv, tempDir, ADMIN_PW, STAFF_PW } = require('../helpers');
const router = require('../../backend/api/router');
const connection = require('../../backend/db/connection');
const { registerNetActions } = require('../../backend/api/net-actions');
const { createNetMode } = require('../../backend/net/mode');
const { createLanClient, pairPost, request } = require('../../backend/net/lanClient');
const { createLanServer } = require('../../backend/net/lanServer');
const { createDeviceRegistry, deviceHeader } = require('../../backend/net/devices');
const { createDiscoveryResponder } = require('../../backend/net/discovery');
const pairing = require('../../backend/net/pairing');
const identity = require('../../backend/net/identity');
const auth = require('../../backend/services/auth');
const P = require('../../backend/net/protocol');

const VER = { appVersion: '1.4.0', schemaVersion: connection.latestVersion() };
const HOST = '127.0.0.1';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, HOST, () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}

describe('ADR 0005: discovery, approve-on-server pairing, devices, re-discovery', () => {
  let env;
  let serverDir;
  let serverMode;
  let port;
  let udpPort;
  let fingerprint;
  const skew = { ms: 0 }; // server clock offset, only ever moved forward (expiry, and a fresh 15-minute start window per test)
  const events = [];
  let unsubscribe;
  const pcs = [];

  /** A client PC: its own router, userData folder and mode. Discovery asks 127.0.0.1 only. */
  function makePc(o = {}) {
    const dir = tempDir();
    const r = router.createRouter();
    const calls = { open: 0, close: 0, reload: 0 };
    const clock = { ms: 0 };
    const mode = createNetMode(Object.assign({
      userData: dir, appVersion: VER.appVersion, schemaVersion: VER.schemaVersion, router: r, reloadDelayMs: 0,
      discoveryPort: udpPort, discoveryTargets: [HOST], pcName: o.pcName || 'Front desk', now: () => Date.now() + clock.ms,
      hooks: { openDatabase: () => { calls.open++; }, closeDatabase: () => { calls.close++; }, reloadWindow: () => { calls.reload++; } }
    }, o.mode || {}));
    mode.init();
    registerNetActions(r, mode);
    const pc = {
      dir, router: r, mode, calls, clock, token: null,
      call: (action, payload = {}, token = pc.token) => r.dispatch(action, payload, { token }),
      ok: async (action, payload, token) => {
        const res = await pc.call(action, payload, token);
        if (!res.ok) throw new Error(`${action} failed: ${res.error.code} ${res.error.message}`);
        return res.data;
      },
      err: async (action, payload, token) => {
        const res = await pc.call(action, payload, token);
        if (res.ok) throw new Error(`${action} unexpectedly succeeded`);
        return res.error;
      },
      saved: () => JSON.parse(fs.readFileSync(path.join(dir, 'network.json'), 'utf8'))
    };
    pcs.push(pc);
    return pc;
  }

  /** Starts pairing from a new PC; returns { pc, start }. */
  async function requestJoin(o = {}) {
    const pc = makePc(o);
    const start = await pc.ok('lan.pairStart', { host: HOST, port, fingerprint });
    return { pc, start };
  }

  /** A PC approved on the server and switched to client mode. */
  async function approvedPc(o = {}) {
    const { pc, start } = await requestJoin(o);
    const a = await env.ok('lan.pairApprove', { requestId: start.requestId });
    assert.equal((await pc.ok('lan.pairStatus', { requestId: start.requestId })).status, 'approved');
    pc.deviceId = a.deviceId;
    return pc;
  }

  const lastAudit = () => env.db().prepare('SELECT * FROM audit_log ORDER BY log_id DESC LIMIT 1').get();
  const audits = (action) => env.db().prepare('SELECT * FROM audit_log WHERE action = ? ORDER BY log_id').all(action);

  before(async () => {
    env = await createEnv();
    serverDir = tempDir();
    serverMode = createNetMode({
      userData: serverDir, dbPath: env.dbPath, appVersion: VER.appVersion, schemaVersion: VER.schemaVersion, router,
      listenHost: HOST, serverName: 'Office PC', discoveryPort: 0, discoveryTargets: [HOST], now: () => Date.now() + skew.ms
    });
    serverMode.init();
    registerNetActions(router, serverMode);
    unsubscribe = serverMode.onChange((s) => events.push(s));
    port = await freePort();
    const st = await env.ok('lan.start', { port, autoStart: true });
    fingerprint = st.fingerprint;
    udpPort = serverMode._responder().port();
    assert.ok(udpPort > 0 && udpPort !== P.DISCOVERY_PORT, 'tests never use UDP 4501');
    await env.initial([{ name: 'Rice', qty: 10 }]);
  });

  // Every pairing start here comes from 127.0.0.1: give each test its own 15-minute start window (10 starts per IP).
  beforeEach(() => { skew.ms += P.PAIR_STARTS_WINDOW_MS; });

  after(async () => {
    if (unsubscribe) unsubscribe();
    await serverMode.shutdown();
    for (const pc of pcs) await pc.mode.shutdown();
    env.close();
    for (const d of [serverDir, ...pcs.map((p) => p.dir)]) fs.rmSync(d, { recursive: true, force: true });
  });

  /* ------------------------------------------------------------ discovery */
  test('discovery: the running server answers; results are deduplicated by fingerprint', async () => {
    assert.equal(P.DISCOVERY_PORT, 4501);
    const st = await env.ok('lan.status');
    assert.deepEqual(st.discovery, { running: true, error: null });
    const pc = makePc({ mode: { discoveryTargets: [HOST, HOST, HOST] } });
    const found = await pc.ok('lan.discover', { timeoutMs: 400 });
    assert.deepEqual(found, [{ name: 'Office PC', host: HOST, port, fingerprint, appVersion: VER.appVersion, schemaVersion: VER.schemaVersion, compatible: true }]);
    assert.equal((await pc.err('lan.discover', { timeoutMs: 50 })).code, 'VALIDATION');
    const old = makePc({ mode: { appVersion: '1.3.0' } });
    assert.equal((await old.ok('lan.discover', { timeoutMs: 300 }))[0].compatible, false);
    assert.equal((await env.err('lan.discover', {}, null)).code, 'NOT_CLIENT', 'refused on the server PC');
  });

  test('discovery: an offline PC answers nothing; a stopped server answers nothing', async () => {
    const pc = makePc();
    assert.equal(pc.mode._responder(), null, 'no UDP socket in Offline mode');
    // A second server (own router) that is stopped again: its responder closes with it.
    const dir = tempDir();
    const m = createNetMode({ userData: dir, appVersion: VER.appVersion, schemaVersion: VER.schemaVersion, router: router.createRouter(), listenHost: HOST, discoveryPort: 0, discoveryTargets: [HOST] });
    m.init();
    await m.startServer({ port: await freePort() });
    const p2 = m._responder().port();
    const asker = makePc({ mode: { discoveryPort: p2 } });
    assert.equal((await asker.ok('lan.discover', { timeoutMs: 300 })).length, 1);
    await m.stopServer();
    assert.equal(m._responder(), null);
    assert.deepEqual(await asker.ok('lan.discover', { timeoutMs: 300 }), []);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /* ------------------------------------------------------------ pairing */
  test('pairing: both screens show the same 6-digit code; approve gives the PC its own device key', async () => {
    const { pc, start } = await requestJoin();
    assert.match(start.code, /^\d{6}$/);
    assert.equal(start.pcName, 'Front desk');
    assert.equal(start.serverName, 'Office PC');
    assert.ok(start.expiresAt > Date.now() && start.expiresInMs <= P.PAIR_EXPIRES_MS);
    const reqs = await env.ok('lan.pairRequests', {}, null);
    assert.equal(reqs.length, 1);
    assert.deepEqual({ requestId: reqs[0].requestId, pcName: reqs[0].pcName, ip: reqs[0].ip, code: reqs[0].code },
      { requestId: start.requestId, pcName: 'Front desk', ip: HOST, code: start.code }, 'the server shows the same code');
    assert.equal((await env.ok('lan.status')).pairRequests, 1);
    assert.equal((await pc.ok('lan.pairStatus', { requestId: start.requestId })).status, 'waiting');
    const approved = await env.ok('lan.pairApprove', { requestId: start.requestId });
    assert.equal(approved.pcName, 'Front desk');
    assert.match(approved.deviceId, /^[A-Za-z0-9_-]{12}$/);
    assert.deepEqual(await env.ok('lan.pairApprove', { requestId: start.requestId }), approved, 'approving again returns the same device');
    assert.equal(audits('LAN_DEVICE_APPROVED').length, 1, 'audited once');
    assert.match(audits('LAN_DEVICE_APPROVED')[0].details, new RegExp(`"Front desk" \\(127\\.0\\.0\\.1\\).*match code ${start.code}`));
    assert.match(audits('LAN_DEVICE_APPROVED')[0].user, /\(admin\)/);
    const done = await pc.ok('lan.pairStatus', { requestId: start.requestId });
    assert.deepEqual(done, { status: 'approved', serverName: 'Office PC', reloading: true });
    // Saved and switched exactly like connection.useServer.
    assert.equal(pc.router.isClient(), true);
    await sleep(20);
    assert.deepEqual(pc.calls, { open: 0, close: 1, reload: 1 });
    const saved = pc.saved();
    assert.equal(saved.mode, 'client');
    assert.equal(saved.client.deviceId, approved.deviceId);
    assert.equal(saved.client.pairingCode, '', 'no pairing code needed');
    assert.equal(saved.client.fingerprint, fingerprint);
    const devicesJson = fs.readFileSync(path.join(serverDir, 'lan', 'devices.json'), 'utf8');
    assert.ok(!devicesJson.includes(saved.client.deviceKey), 'the server stores only the key hash');
    assert.ok(devicesJson.includes(crypto.createHash('sha256').update(Buffer.from(saved.client.deviceKey, 'base64url')).digest('hex')));
    const info = await pc.ok('connection.get');
    assert.equal(info.client.paired, 'device');
    assert.ok(!JSON.stringify(info).includes(saved.client.deviceKey), 'connection.get never shows the device key');
    assert.equal(info.changeRequires, 'serverAdmin');
    // The key was handed out once: asking again gives nothing.
    assert.deepEqual(await pc.ok('lan.pairStatus', { requestId: start.requestId }), { status: 'expired' });
    // It works: sign in and read data on the server, through the device key.
    pc.token = (await pc.ok('auth.login', { username: 'admin', password: ADMIN_PW })).token;
    assert.deepEqual((await pc.ok('inventory.list', { month: 12, year: 2026 })).items.map((i) => i.item_name), ['Rice']);
    const dev = (await env.ok('lan.devices')).find((d) => d.deviceId === approved.deviceId);
    assert.equal(dev.pcName, 'Front desk');
    assert.equal(dev.lastIp, HOST);
    assert.equal(dev.approvedBy, 'Ada Admin (admin)');
    assert.equal(dev.online, true);
    assert.match(dev.approvedAt, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    assert.equal((await env.ok('lan.status')).clients.find((c) => c.ip === HOST).pcName, 'Front desk');
    // "New pairing code" affects only code-paired clients.
    await env.ok('lan.newPairingCode');
    assert.equal((await pc.call('auth.me')).ok, true, 'approved devices keep working');
    assert.deepEqual(await env.ok('lan.pairRequests'), []);
  });

  test('pairing: deny', async () => {
    const { pc, start } = await requestJoin({ pcName: 'Store room' });
    assert.equal((await env.err('lan.pairDeny', { requestId: start.requestId }, null)).code, 'FORBIDDEN', 'nobody signed in, no administrator given');
    assert.deepEqual(await env.ok('lan.pairDeny', { requestId: start.requestId, admin: { username: 'admin', password: ADMIN_PW } }, null), { ok: true });
    const last3 = env.db().prepare('SELECT action FROM audit_log ORDER BY log_id DESC LIMIT 3').all().map((r) => r.action);
    assert.deepEqual(last3, ['LAN_PAIR_DENIED', 'LOGOUT', 'LOGIN'], 'the confirmation signed in and out again');
    const denied = audits('LAN_PAIR_DENIED');
    assert.equal(denied.length, 1);
    assert.match(denied[0].details, /"Store room" \(127\.0\.0\.1\)/);
    assert.deepEqual(await pc.ok('lan.pairStatus', { requestId: start.requestId }), { status: 'denied' });
    assert.equal(pc.router.isClient(), false);
    assert.equal(fs.existsSync(path.join(pc.dir, 'network.json')), false, 'nothing saved');
    assert.equal((await env.err('lan.pairApprove', { requestId: start.requestId })).code, 'PAIR_DENIED');
    assert.deepEqual(await pc.ok('lan.pairStatus', { requestId: start.requestId }), { status: 'expired' }, 'forgotten on the client');
  });

  test('pairing: requests expire after 3 minutes', async () => {
    const { pc, start } = await requestJoin();
    skew.ms += P.PAIR_EXPIRES_MS + 1000;
    {
      assert.deepEqual(await env.ok('lan.pairRequests'), []);
      assert.equal((await env.err('lan.pairApprove', { requestId: start.requestId })).code, 'PAIR_EXPIRED');
      assert.equal((await env.err('lan.pairDeny', { requestId: start.requestId })).code, 'PAIR_EXPIRED');
      assert.deepEqual(await pc.ok('lan.pairStatus', { requestId: start.requestId }), { status: 'expired' });
      assert.equal(pc.router.isClient(), false);
    }
  });

  test('pairing: cancel frees the slot; starting again from the same PC replaces its request', async () => {
    const { pc, start } = await requestJoin();
    assert.deepEqual(await pc.ok('lan.pairCancel', { requestId: start.requestId }), { ok: true });
    assert.deepEqual(await env.ok('lan.pairRequests'), []);
    assert.deepEqual(await pc.ok('lan.pairStatus', { requestId: start.requestId }), { status: 'expired' });
    assert.deepEqual(await pc.ok('lan.pairCancel', { requestId: 'unknown' }), { ok: true }, 'cancel is idempotent');
    const s1 = await pc.ok('lan.pairStart', { host: HOST, port, fingerprint });
    const s2 = await pc.ok('lan.pairStart', { host: HOST, port, fingerprint });
    assert.notEqual(s1.requestId, s2.requestId);
    assert.deepEqual((await env.ok('lan.pairRequests')).map((r) => r.requestId), [s2.requestId], 'the earlier request was cancelled');
    // Another PC from the same IP while this one waits: PAIR_BUSY (one pending request per IP).
    const other = makePc();
    const busy = await other.err('lan.pairStart', { host: HOST, port, fingerprint });
    assert.equal(busy.code, 'PAIR_BUSY');
    assert.equal(busy.message, P.MESSAGES.PAIR_BUSY_IP);
    await pc.ok('lan.pairCancel', { requestId: s2.requestId });
  });

  test('pairing: commit check over the wire (a wrong reveal is PAIR_MISMATCH and ends the request)', async () => {
    const n = pairing.newNonce();
    const st = await pairPost(HOST, port, fingerprint, P.PATH_PAIR_START, { v: 1, commit: pairing.commitOf(n), pcName: 'x', appVersion: VER.appVersion, schemaVersion: VER.schemaVersion });
    assert.equal(st.ok, true);
    assert.deepEqual(Object.keys(st.data).sort(), ['expiresInMs', 'requestId', 'serverName', 'serverNonce'], 'no code before the reveal');
    assert.deepEqual(await env.ok('lan.pairRequests'), [], 'not shown before the reveal');
    const bad = await pairPost(HOST, port, fingerprint, P.PATH_PAIR_REVEAL, { requestId: st.data.requestId, clientNonce: pairing.newNonce() });
    assert.deepEqual(bad.error.code, 'PAIR_MISMATCH');
    const late = await pairPost(HOST, port, fingerprint, P.PATH_PAIR_REVEAL, { requestId: st.data.requestId, clientNonce: n });
    assert.equal(late.error.code, 'PAIR_EXPIRED', 'the request ended at the failed check');
    // Status / cancel need the clientNonce.
    const n2 = pairing.newNonce();
    const st2 = await pairPost(HOST, port, fingerprint, P.PATH_PAIR_START, { v: 1, commit: pairing.commitOf(n2), pcName: 'x', appVersion: VER.appVersion, schemaVersion: VER.schemaVersion });
    await pairPost(HOST, port, fingerprint, P.PATH_PAIR_REVEAL, { requestId: st2.data.requestId, clientNonce: n2 });
    assert.equal((await pairPost(HOST, port, fingerprint, P.PATH_PAIR_STATUS, { requestId: st2.data.requestId, clientNonce: pairing.newNonce() })).error.code, 'PAIR_MISMATCH');
    assert.equal((await pairPost(HOST, port, fingerprint, P.PATH_PAIR_CANCEL, { requestId: st2.data.requestId, clientNonce: pairing.newNonce() })).error.code, 'PAIR_MISMATCH');
    assert.equal((await env.ok('lan.pairRequests')).length, 1, 'still waiting');
    assert.deepEqual((await pairPost(HOST, port, fingerprint, P.PATH_PAIR_CANCEL, { requestId: st2.data.requestId, clientNonce: n2 })).data, { cancelled: true });
    // Wrong version, oversized and non-JSON bodies.
    const old = await pairPost(HOST, port, fingerprint, P.PATH_PAIR_START, { v: 1, commit: pairing.commitOf(pairing.newNonce()), appVersion: '1.3.0', schemaVersion: VER.schemaVersion });
    assert.equal(old.error.code, 'SERVER_INCOMPATIBLE');
    const huge = await request({ host: HOST, port, pin: fingerprint, method: 'POST', path: P.PATH_PAIR_START, body: { v: 1, pad: 'x'.repeat(P.MAX_PAIR_BODY_BYTES) }, maxBodyBytes: 1e6, timeoutMs: 5000 }).catch(() => ({ status: 'closed' }));
    assert.ok(huge.status === 413 || huge.status === 'closed', String(huge.status));
    const text = await request({ host: HOST, port, pin: fingerprint, method: 'POST', path: P.PATH_PAIR_START, headers: { 'Content-Type': 'text/plain' }, timeoutMs: 5000 });
    assert.equal(text.status, 415);
  });

  test('pairing: the client pins the certificate (a wrong fingerprint never pairs); versions must match', async () => {
    const pc = makePc();
    const wrong = await pc.err('lan.pairStart', { host: HOST, port, fingerprint: 'CD:'.repeat(31) + 'CD' });
    assert.equal(wrong.code, 'SERVER_CERT_CHANGED');
    assert.equal((await pc.err('lan.pairStart', { host: HOST, port, fingerprint: 'abc' })).code, 'VALIDATION');
    assert.equal((await pc.err('lan.pairStart', { host: '8.8.8.8', port, fingerprint })).code, 'VALIDATION', 'LAN addresses only');
    assert.deepEqual(await env.ok('lan.pairRequests'), []);
    // Typed address without a fingerprint: the certificate seen is pinned and covered by the code.
    const s = await pc.ok('lan.pairStart', { host: HOST, port });
    assert.equal((await env.ok('lan.pairRequests'))[0].code, s.code);
    await pc.ok('lan.pairCancel', { requestId: s.requestId });
    const old = makePc({ mode: { appVersion: '1.3.0' } });
    assert.equal((await old.err('lan.pairStart', { host: HOST, port, fingerprint })).code, 'SERVER_INCOMPATIBLE');
  });

  test('pairing: approving needs an administrator; wrong passwords count toward the lockout', async () => {
    const { pc, start } = await requestJoin();
    const none = await env.err('lan.pairApprove', { requestId: start.requestId }, null);
    assert.equal(none.code, 'FORBIDDEN');
    assert.deepEqual(none.details, { adminRequired: true });
    const deniedBefore = audits('PERMISSION_DENIED').length;
    assert.equal((await env.err('lan.pairApprove', { requestId: start.requestId }, env.tokens.staff)).code, 'FORBIDDEN', 'signed-in staff is not enough');
    assert.equal((await env.err('lan.pairDeny', { requestId: start.requestId }, env.tokens.staff)).code, 'FORBIDDEN');
    const staffTries = audits('PERMISSION_DENIED').slice(deniedBefore);
    assert.deepEqual(staffTries.map((a) => a.details), ['Tried to approve a PC without the administrator role', 'Tried to decline a PC without the administrator role'],
      'a signed-in non-administrator\'s attempt is audited (security review)');
    assert.equal(audits('PERMISSION_DENIED').length, deniedBefore + 2, 'nobody signed in and no password: just the prompt, no audit entry');
    await env.err('lan.pairApprove', { requestId: start.requestId }, null);
    assert.equal(audits('PERMISSION_DENIED').length, deniedBefore + 2);
    const staffCreds = await env.err('lan.pairApprove', { requestId: start.requestId, admin: { username: 'staff', password: STAFF_PW } }, null);
    assert.equal(staffCreds.code, 'FORBIDDEN');
    assert.ok(audits('PERMISSION_DENIED').some((a) => /approve a PC without the administrator role/.test(a.details)));
    const failed = () => env.db().prepare("SELECT failed_attempts f FROM users WHERE username = 'admin'").get().f;
    const wrong = await env.err('lan.pairApprove', { requestId: start.requestId, admin: { username: 'admin', password: 'Wrong-pass-1' } }, null);
    assert.equal(wrong.code, 'AUTH_FAILED');
    assert.equal(failed(), 1, 'counts toward the normal lockout');
    assert.match(lastAudit().details, /Wrong password \(attempt 1 of 5\)/);
    assert.equal((await pc.ok('lan.pairStatus', { requestId: start.requestId })).status, 'waiting', 'still waiting after the failures');
    const ok = await env.ok('lan.pairApprove', { requestId: start.requestId, admin: { username: 'admin', password: ADMIN_PW } }, env.tokens.staff);
    assert.ok(ok.deviceId);
    assert.equal(failed(), 0, 'a correct password resets the count');
    assert.match(audits('LAN_DEVICE_APPROVED').pop().user, /Ada Admin \(admin\)/);
    assert.equal((await pc.ok('lan.pairStatus', { requestId: start.requestId })).status, 'approved');
  });

  test('pairStart follows connection.useServer\'s administrator rule (changeRequires)', async () => {
    const pc = await approvedPc({ pcName: 'Rule check' });
    const e = await pc.err('lan.pairStart', { host: HOST, port, fingerprint });
    assert.equal(e.code, 'FORBIDDEN');
    assert.equal(e.details.changeRequires, 'serverAdmin');
    const s = await pc.ok('lan.pairStart', { host: HOST, port, fingerprint, admin: { username: 'admin', password: ADMIN_PW } });
    await pc.ok('lan.pairCancel', { requestId: s.requestId });
  });

  test('wrong mode: server actions on a client or offline PC -> NOT_SERVER; client actions on the server -> NOT_CLIENT', async () => {
    const pc = makePc();
    for (const a of ['lan.pairRequests', 'lan.pairApprove', 'lan.pairDeny']) assert.equal((await pc.err(a, { requestId: 'x' })).code, 'NOT_SERVER', a);
    for (const a of ['lan.pairStart', 'lan.pairStatus', 'lan.discover']) assert.equal((await env.err(a, { host: HOST, port, requestId: 'x' }, null)).code, 'NOT_CLIENT', a);
    assert.equal((await env.err('lan.devices', {}, env.tokens.staff)).code, 'FORBIDDEN');
    assert.equal((await env.err('lan.removeDevice', { deviceId: 'AAAAAAAAAAAA' }, env.tokens.staff)).code, 'FORBIDDEN');
    assert.equal((await env.err('lan.removeDevice', { deviceId: 'AAAAAAAAAAAA' })).code, 'NOT_FOUND');
  });

  test('every new action is local: refused over the network, with a pairing code or a device key', async () => {
    const actions = ['lan.discover', 'lan.pairStart', 'lan.pairStatus', 'lan.pairCancel', 'lan.pairRequests', 'lan.pairApprove', 'lan.pairDeny', 'lan.devices', 'lan.removeDevice'];
    const pc = await approvedPc({ pcName: 'Remote check' });
    const saved = pc.saved().client;
    const byDevice = createLanClient(saved, VER);
    const code = (await env.ok('lan.pairingCode')).pairingCode;
    const byCode = createLanClient({ host: HOST, port, fingerprint, pairingCode: code }, VER);
    for (const c of [byDevice, byCode]) {
      for (const a of actions) {
        const r = await c.call(a, { requestId: 'x', deviceId: pc.deviceId }, env.tokens.admin);
        assert.equal(r.error && r.error.code, 'NOT_AVAILABLE_REMOTELY', a);
      }
    }
    assert.ok((await env.ok('lan.devices')).some((d) => d.deviceId === pc.deviceId), 'nothing was removed');
  });

  test('removing a device: its key stops working at once and its sessions end', async () => {
    const pc = await approvedPc({ pcName: 'Old laptop' });
    pc.token = (await pc.ok('auth.login', { username: 'staff', password: STAFF_PW })).token;
    assert.equal((await pc.call('auth.me')).ok, true);
    assert.ok(auth.sessions.has(pc.token));
    // A session made through this device is refused from anywhere else (here: the pairing-code path).
    const code = (await env.ok('lan.pairingCode')).pairingCode;
    const byCode = createLanClient({ host: HOST, port, fingerprint, pairingCode: code }, VER);
    assert.equal((await byCode.call('auth.me', {}, pc.token)).error.code, 'SESSION_EXPIRED');
    assert.equal((await pc.call('auth.me')).ok, true, 'still fine from its own device');
    const before = await env.ok('lan.devices');
    assert.ok(before.some((d) => d.deviceId === pc.deviceId && d.online));
    assert.deepEqual(await env.ok('lan.removeDevice', { deviceId: pc.deviceId }), { ok: true });
    const a = audits('LAN_DEVICE_REMOVED').pop();
    assert.equal(a.entity_id, pc.deviceId);
    assert.match(a.details, /"Old laptop".*1 session\(s\) ended/);
    assert.match(a.user, /\(admin\)/);
    assert.equal(auth.sessions.has(pc.token), false, 'the session is gone on the server');
    assert.ok(!(await env.ok('lan.devices')).some((d) => d.deviceId === pc.deviceId));
    // Every request from it now fails with DEVICE_REMOVED; this does not count toward the IP block.
    for (let i = 0; i < P.MAX_PAIRING_FAILURES + 2; i++) {
      const r = await pc.call('setup.status');
      assert.equal(r.error.code, 'DEVICE_REMOVED', `call ${i}`);
    }
    assert.equal((await pc.call('auth.me')).error.code, 'DEVICE_REMOVED');
    assert.equal((await byCode.call('setup.status', {}, null)).ok, true, 'this IP is not blocked');
    assert.equal((await env.err('lan.removeDevice', { deviceId: pc.deviceId })).code, 'NOT_FOUND');
    // The PC can ask to join again (no administrator needed on it: its server refuses it).
    assert.equal((await pc.ok('connection.get')).changeRequires, 'none');
    const again = await pc.ok('lan.pairStart', { host: HOST, port, fingerprint });
    await pc.ok('lan.pairCancel', { requestId: again.requestId });
  });

  test('wrong device keys count toward the 15-minute IP block (separate server instance)', async () => {
    const dir = tempDir();
    const cert = identity.loadOrCreateCertificate(path.join(dir, 'lan'));
    const devices = createDeviceRegistry(path.join(dir, 'lan'));
    const d = devices.add({ pcName: 'pc', ip: HOST, approvedBy: 'x' });
    const blocked = [];
    const srv = createLanServer({
      dispatch: async () => ({ ok: true, data: 'served' }), keyPem: cert.keyPem, certPem: cert.certPem, fingerprint: cert.fingerprint,
      pairingCode: 'AAAA-BBBB-CCCC', appVersion: VER.appVersion, schemaVersion: VER.schemaVersion, serverName: 'x', devices,
      onBlocked: (ip, n) => blocked.push([ip, n])
    });
    const p = await freePort();
    await srv.listen(p, HOST);
    try {
      const good = createLanClient({ host: HOST, port: p, fingerprint: cert.fingerprint, deviceId: d.deviceId, deviceKey: d.deviceKey }, VER);
      assert.equal(good.paired, 'device');
      assert.equal((await good.call('x', {}, null)).data, 'served');
      const bad = createLanClient({ host: HOST, port: p, fingerprint: cert.fingerprint, deviceId: d.deviceId, deviceKey: crypto.randomBytes(32).toString('base64url') }, VER);
      for (let i = 0; i < P.MAX_PAIRING_FAILURES - 1; i++) assert.equal((await bad.call('x', {}, null)).error.code, 'DEVICE_REMOVED');
      const tenth = await bad.call('x', {}, null);
      assert.equal(tenth.error.code, 'PAIRING_FAILED');
      assert.match(tenth.error.message, /15 minutes/);
      assert.deepEqual(blocked, [[HOST, P.MAX_PAIRING_FAILURES]]);
      // The IP is blocked now: even the right key is dropped before the TLS handshake.
      const raw = await request({ host: HOST, port: p, pin: cert.fingerprint, method: 'POST', path: P.PATH_CALL, headers: { [P.HEADER_DEVICE]: deviceHeader(d.deviceId, d.deviceKey) }, body: {}, timeoutMs: 3000 }).catch((e) => e.rg);
      assert.equal(raw.code, 'SERVER_UNREACHABLE');
    } finally {
      await srv.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  /* ------------------------------------------------------------ re-discovery */
  test('re-discovery: a paired client whose server moved finds the same fingerprint and saves the new address', async () => {
    const pc = await approvedPc({ pcName: 'Moving PC' });
    // The server "moved": the saved address no longer answers (127.0.0.2 has nothing listening; the server is on 127.0.0.1).
    const cfgFile = path.join(pc.dir, 'network.json');
    const cfg = pc.saved();
    cfg.client.host = '127.0.0.2';
    fs.writeFileSync(cfgFile, JSON.stringify(cfg));
    pc.mode.init();
    const first = await pc.call('setup.status');
    assert.equal(first.ok, true, `the call never reached the old address, so it was sent to the new one: ${JSON.stringify(first.error)}`);
    assert.equal(pc.saved().client.host, HOST, 'saved');
    assert.equal(pc.saved().client.deviceId, cfg.client.deviceId, 'still the same device');
    const info = await pc.ok('connection.get');
    assert.equal(info.client.host, HOST);
    assert.equal(info.client.movedFrom, '127.0.0.2', 'one toast');
    assert.equal((await pc.ok('connection.get')).client.movedFrom, undefined, 'only once');
    // At most once per 30 s.
    cfg.client.host = '127.0.0.3';
    fs.writeFileSync(cfgFile, JSON.stringify(cfg));
    pc.mode.init();
    assert.equal((await pc.call('setup.status')).error.code, 'SERVER_UNREACHABLE', 'throttled');
    assert.equal(pc.saved().client.host, '127.0.0.3');
    pc.clock.ms += P.REDISCOVER_INTERVAL_MS;
    assert.equal((await pc.call('setup.status')).ok, true);
    assert.equal(pc.saved().client.host, HOST);
    assert.equal((await pc.ok('connection.get')).client.movedFrom, '127.0.0.3');
  });

  test('re-discovery: a UDP answer alone is not trusted (an impostor with the same fingerprint claim is ignored)', async () => {
    // An impostor server with its own certificate, announced by a fake responder claiming the real fingerprint.
    const dir = tempDir();
    const cert = identity.loadOrCreateCertificate(path.join(dir, 'lan'));
    const impostor = createLanServer({ dispatch: async () => ({ ok: true, data: 'impostor' }), keyPem: cert.keyPem, certPem: cert.certPem, fingerprint: cert.fingerprint, pairingCode: 'AAAA-BBBB-CCCC', appVersion: VER.appVersion, schemaVersion: VER.schemaVersion, serverName: 'x' });
    const ip = await freePort();
    await impostor.listen(ip, HOST);
    const fake = createDiscoveryResponder({ port: 0, host: HOST, getInfo: () => ({ serverName: 'Office PC', port: ip, fingerprint, appVersion: VER.appVersion, schemaVersion: VER.schemaVersion }) });
    await fake.start();
    try {
      const pc = await approvedPc({ pcName: 'Careful PC', mode: { discoveryPort: fake.port() } });
      const cfg = pc.saved();
      cfg.client.host = '127.0.0.2';
      fs.writeFileSync(path.join(pc.dir, 'network.json'), JSON.stringify(cfg));
      pc.mode.init();
      assert.equal((await pc.call('setup.status')).error.code, 'SERVER_UNREACHABLE');
      assert.equal(pc.saved().client.host, '127.0.0.2', 'not moved to the impostor');
      assert.equal(impostor.clients().length, 0, 'nothing was sent to the impostor');
    } finally {
      await fake.close();
      await impostor.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  /* ------------------------------------------------------------ net.onChange */
  test('net.onChange: start, connected client count, stop; the listener can unsubscribe', async () => {
    assert.equal(events[0].reason, 'start', 'lan.start fired');
    assert.equal(events[0].running, true);
    assert.ok(events.some((e) => e.reason === 'clients' && e.clients >= 1), 'a client PC connecting changed the count');
    const dir = tempDir();
    const m = createNetMode({ userData: dir, appVersion: VER.appVersion, schemaVersion: VER.schemaVersion, router: router.createRouter(), listenHost: HOST, discoveryPort: 0 });
    m.init();
    const seen = [];
    const off = m.onChange((s) => seen.push(s));
    assert.equal(typeof off, 'function');
    assert.throws(() => m.onChange('nope'), TypeError);
    const p = await freePort();
    await m.startServer({ port: p });
    assert.deepEqual(seen.map((s) => [s.reason, s.mode, s.running, s.clients]), [['start', 'server', true, 0]]);
    assert.equal(seen[0].port, p);
    const code = JSON.parse(fs.readFileSync(path.join(dir, 'lan', 'pairing.json'), 'utf8')).code;
    const c = createLanClient({ host: HOST, port: p, fingerprint: m.lanStatus().fingerprint, pairingCode: code }, VER);
    await c.call('setup.status', {}, null);
    await c.call('setup.status', {}, null);
    assert.deepEqual(seen.slice(1).map((s) => [s.reason, s.clients]), [['clients', 1]], 'fires on a change only');
    await m.stopServer();
    assert.deepEqual(seen.slice(2).map((s) => [s.reason, s.mode, s.running, s.clients]), [['stop', 'offline', false, 0]]);
    off();
    await m.startServer({ port: p });
    assert.equal(seen.length, 3, 'unsubscribed');
    await m.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
