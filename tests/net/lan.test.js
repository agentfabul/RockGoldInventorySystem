'use strict';
/**
 * LAN mode end to end, in one process (ADR 0004):
 *   server = the default router + this test's database + a real HTTPS LAN server on 127.0.0.1
 *   client = a second router instance (createRouter) in client mode, with its own userData folder,
 *            talking to the server over HTTPS with the pinned certificate.
 * tests/net/electron-runtime.test.js runs this same file under Electron's Node (BoringSSL).
 */
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const net = require('net');
const path = require('path');
const { createEnv, rid, tempDir, ADMIN_PW, STAFF_PW } = require('../helpers');
const router = require('../../backend/api/router');
const connection = require('../../backend/db/connection');
const { registerNetActions } = require('../../backend/api/net-actions');
const { createNetMode } = require('../../backend/net/mode');
const { createLanClient, request } = require('../../backend/net/lanClient');
const { createLanServer } = require('../../backend/net/lanServer');
const identity = require('../../backend/net/identity');
const auth = require('../../backend/services/auth');
const Database = require('better-sqlite3');
const P = require('../../backend/net/protocol');

const VER = { appVersion: '1.3.0', schemaVersion: connection.latestVersion() };
const HOST = '127.0.0.1';
// Never touch UDP 4501 or the real network: servers answer discovery on a random loopback port, clients only ask 127.0.0.1.
const NO_UDP = { discoveryPort: 0, discoveryTargets: [HOST] };

const LOCAL_PW = 'Local-pass-123';
/** A database for a "client" PC that was used Offline before: one local administrator and one staff account. */
function makeLocalDb(dir) {
  const file = path.join(dir, 'data', 'canteen.db');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new Database(file);
  connection.applyPragmas(db);
  connection.migrate(db);
  const ts = '2026-12-01 08:00:00';
  const ins = db.prepare(`INSERT INTO users(user_id, full_name, username, role, status, password_hash, date_created, password_changed_at, last_login)
                          VALUES (?,?,?,?,?,?,?,?,?)`);
  ins.run('USR-9001', 'Lina Local', 'localadmin', 'ADMIN', 'ACTIVE', auth.hashPassword(LOCAL_PW), ts, ts, ts);
  ins.run('USR-9002', 'Sid Staff', 'localstaff', 'STAFF', 'ACTIVE', auth.hashPassword(LOCAL_PW), ts, ts, ts);
  db.close();
  return file;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, HOST, () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}

// Test-only actions, registered once on the shared catalogue (both routers see them).
router.register('test.localProbe', {
  access: router.ADMIN, local: true, async: true,
  fn: async (ctx) => ({
    isClient: ctx.isClient, dbIsNull: ctx.db === null, user: ctx.user.username, site: ctx.site,
    items: (await ctx.call('inventory.list', { month: 12, year: 2026 })).items.map((i) => i.item_name)
  })
});
router.register('test.localUser', { access: router.USER, local: true, fn: (ctx) => ({ user: ctx.user.username, site: ctx.site }) });
router.register('test.callFails', { access: router.USER, async: true, fn: (ctx) => ctx.call('no.such.action') });
router.register('test.serverOnly', { access: router.ADMIN, serverOnly: true, clientMessage: 'Backups are made on the server PC.', fn: () => ({ ran: true }) });

describe('LAN mode: server and client in one process', () => {
  let env;
  let serverDir;
  let serverMode;
  let port;
  let status;
  const clients = [];
  /** A client PC: its own router instance, userData folder and mode. */
  function makeClientPc(ver = VER, { localAdmin = false } = {}) {
    const dir = tempDir();
    if (localAdmin) makeLocalDb(dir);
    const r = router.createRouter();
    const calls = { open: 0, close: 0, reload: 0 };
    const mode = createNetMode({
      userData: dir, appVersion: ver.appVersion, schemaVersion: ver.schemaVersion, router: r, reloadDelayMs: 0, ...NO_UDP,
      hooks: { openDatabase: () => { calls.open++; }, closeDatabase: () => { calls.close++; }, reloadWindow: () => { calls.reload++; } }
    });
    mode.init();
    registerNetActions(r, mode);
    const pc = {
      dir, router: r, mode, calls, token: null,
      call: (action, payload = {}, token = pc.token) => r.dispatch(action, payload, { token }),
      ok: async (action, payload, token) => {
        const res = await pc.call(action, payload, token);
        if (!res.ok) throw new Error(`${action} failed: ${res.error.code} ${res.error.message}`);
        return res.data;
      }
    };
    clients.push(pc);
    return pc;
  }
  async function pairedClient(ver = VER) {
    const pc = makeClientPc(ver);
    const t = await pc.ok('connection.test', { host: HOST, port, pairingCode: status.pairingCode });
    await pc.ok('connection.useServer', { host: HOST, port, pairingCode: status.pairingCode, fingerprint: t.fingerprint });
    return pc;
  }
  const lastAudit = () => env.db().prepare('SELECT * FROM audit_log ORDER BY log_id DESC LIMIT 1').get();

  before(async () => {
    env = await createEnv();
    serverDir = tempDir();
    serverMode = createNetMode({ userData: serverDir, dbPath: env.dbPath, appVersion: VER.appVersion, schemaVersion: VER.schemaVersion, router, listenHost: HOST, serverName: 'Office PC', ...NO_UDP });
    serverMode.init();
    registerNetActions(router, serverMode);
    port = await freePort();
    const started = await env.ok('lan.start', { port, autoStart: true });
    assert.ok(!('pairingCode' in started), 'lan.start/lan.status never include the pairing code');
    status = Object.assign({}, started, await env.ok('lan.pairingCode'));
    await env.initial([{ name: 'Rice', qty: 10 }]);
  });

  after(async () => {
    await serverMode.shutdown();
    for (const pc of clients) await pc.mode.shutdown();
    env.close();
    for (const d of [serverDir, ...clients.map((c) => c.dir)]) fs.rmSync(d, { recursive: true, force: true });
  });

  test('lan.start: listening, pairing code and fingerprint shown to admins only, mode saved', async () => {
    assert.ok(env.db().prepare("SELECT 1 FROM audit_log WHERE action = 'LAN_SERVER_START' AND user LIKE '%(admin)'").get(), 'audited');
    assert.equal(status.running, true);
    assert.equal(status.port, port);
    assert.match(status.pairingCode, /^\w{4}-\w{4}-\w{4}$/);
    assert.match(status.fingerprint, /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(serverDir, 'network.json'), 'utf8')).mode, 'server');
    assert.ok(fs.existsSync(path.join(serverDir, 'lan', 'cert.pem')));
    assert.equal((await env.err('lan.status', {}, env.tokens.staff)).code, 'FORBIDDEN');
    assert.equal((await env.err('lan.start', {}, env.tokens.staff)).code, 'FORBIDDEN');
    assert.equal((await env.err('lan.pairingCode', {}, env.tokens.staff)).code, 'FORBIDDEN');
    assert.ok(!('pairingCode' in await env.ok('lan.status')));
    const info = await env.ok('connection.get', {}, null);
    assert.equal(info.mode, 'server');
    assert.equal(info.changeRequires, 'localAdmin', 'the server PC has administrators');
    assert.ok(!JSON.stringify(info).includes(status.pairingCode), 'connection.get never shows the pairing code');
  });

  test('hello is public and has no secrets; unknown paths 404; JSON only', async () => {
    const r = await request({ host: HOST, port, pin: status.fingerprint, method: 'GET', path: P.PATH_HELLO, timeoutMs: 5000 });
    assert.deepEqual(Object.keys(r.body.data).sort(), ['app', 'appVersion', 'fingerprint', 'schemaVersion', 'serverName']);
    assert.equal(r.body.data.serverName, 'Office PC');
    assert.ok(!JSON.stringify(r.body).includes(status.pairingCode));
    assert.ok(!('access-control-allow-origin' in (r.headers || {})));
    assert.equal((await request({ host: HOST, port, pin: status.fingerprint, method: 'GET', path: '/', timeoutMs: 5000 })).status, 404);
    assert.equal((await request({ host: HOST, port, pin: status.fingerprint, method: 'GET', path: P.PATH_CALL, timeoutMs: 5000 })).status, 404);
    const proof = identity.pairingProof(status.pairingCode, status.fingerprint);
    const noJson = await request({ host: HOST, port, pin: status.fingerprint, method: 'POST', path: P.PATH_CALL, headers: { [P.HEADER_PAIRING]: proof, 'Content-Type': 'text/plain' }, timeoutMs: 5000 });
    assert.equal(noJson.status, 415);
    const base = { [P.HEADER_PAIRING]: proof, [P.HEADER_VERSION]: VER.appVersion, [P.HEADER_SCHEMA]: String(VER.schemaVersion) };
    const mismatch = await request({ host: HOST, port, pin: status.fingerprint, method: 'POST', path: P.PATH_CALL, timeoutMs: 5000,
      headers: Object.assign({ [P.HEADER_ACTION]: 'setup.status' }, base), body: { action: 'auth.me', payload: {} } });
    assert.equal(mismatch.status, 400, 'X-RG-Action must match the body');
    const noHeader = await request({ host: HOST, port, pin: status.fingerprint, method: 'POST', path: P.PATH_CALL, timeoutMs: 5000, headers: base, body: { action: 'setup.status', payload: {} } });
    assert.equal(noHeader.status, 400);
  });

  test('pairing is required on every call', async () => {
    const r = await request({ host: HOST, port, pin: status.fingerprint, method: 'POST', path: P.PATH_CALL, body: { action: 'setup.status', payload: {} }, timeoutMs: 5000 });
    assert.equal(r.status, 403);
    assert.equal(r.body.error.code, 'PAIRING_FAILED');
    const wrong = createLanClient({ host: HOST, port, fingerprint: status.fingerprint, pairingCode: 'ZZZZ-ZZZZ-ZZZZ' }, VER);
    assert.equal((await wrong.call('setup.status', {}, null)).error.code, 'PAIRING_FAILED');
    // Test connection sends no pairing proof: 12 tests with a wrong code do not count toward the 10-failure block.
    const pc = makeClientPc();
    for (let i = 0; i < 12; i++) assert.equal((await pc.ok('connection.test', { host: HOST, port, pairingCode: 'ZZZZ-ZZZZ-ZZZZ' })).fingerprint, status.fingerprint);
    const good = createLanClient({ host: HOST, port, fingerprint: status.fingerprint, pairingCode: status.pairingCode }, VER);
    assert.equal((await good.call('setup.status', {}, null)).ok, true, 'not blocked: connection.test sent nothing secret');
    // The code is checked by useServer, after the fingerprint is confirmed.
    const e = await pc.call('connection.useServer', { host: HOST, port, pairingCode: 'ZZZZ-ZZZZ-ZZZZ', fingerprint: status.fingerprint });
    assert.equal(e.error.code, 'PAIRING_FAILED');
    assert.match(e.error.message, /Settings → Network/);
    assert.equal(pc.router.isClient(), false);
  });

  test('connection.test shows server facts; useServer switches the PC to client mode without its own database', async () => {
    const pc = makeClientPc();
    const t = await pc.ok('connection.test', { host: HOST, port, pairingCode: status.pairingCode.toLowerCase() });
    assert.deepEqual({ serverName: t.serverName, fingerprint: t.fingerprint, compatible: t.compatible, appVersion: t.appVersion },
      { serverName: 'Office PC', fingerprint: status.fingerprint, compatible: true, appVersion: VER.appVersion });
    assert.equal((await pc.call('connection.useServer', { host: HOST, port, pairingCode: status.pairingCode })).error.code, 'VALIDATION', 'fingerprint required');
    const u = await pc.ok('connection.useServer', { host: HOST, port, pairingCode: status.pairingCode, fingerprint: t.fingerprint });
    assert.deepEqual(u, { mode: 'client', serverName: 'Office PC', reloading: true });
    assert.equal(pc.router.isClient(), true);
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(pc.calls, { open: 0, close: 1, reload: 1 });
    const saved = JSON.parse(fs.readFileSync(path.join(pc.dir, 'network.json'), 'utf8'));
    assert.equal(saved.mode, 'client');
    assert.equal(saved.client.fingerprint, status.fingerprint);
    const info = await pc.ok('connection.get');
    assert.equal(info.mode, 'client');
    assert.ok(!JSON.stringify(info).includes(status.pairingCode));
    // A restart reads network.json and comes back in client mode.
    const again = createNetMode({ userData: pc.dir, appVersion: VER.appVersion, schemaVersion: VER.schemaVersion, router: router.createRouter(), ...NO_UDP });
    assert.equal(again.init(), 'client');
  });

  test('setup.status and auth.* go to the server; the session lives on the server', async () => {
    const pc = await pairedClient();
    const st = await pc.ok('setup.status');
    assert.equal(st.needsSetup, false);
    assert.equal(st.canteenName, 'Test Canteen');
    const bad = await pc.call('auth.login', { username: 'admin', password: 'wrong-pass-1' });
    assert.equal(bad.error.code, 'AUTH_FAILED');
    assert.match(lastAudit().details, /^\[LAN 127\.0\.0\.1\] Wrong password/);
    const login = await pc.ok('auth.login', { username: 'admin', password: ADMIN_PW });
    assert.equal(login.user.username, 'admin');
    pc.token = login.token;
    assert.equal(lastAudit().action, 'LOGIN');
    assert.match(lastAudit().details, /\[LAN 127\.0\.0\.1\]/, 'the audit log records the client IP');
    assert.equal((await pc.ok('auth.me')).user.username, 'admin');
    const items = (await pc.ok('inventory.list', { month: 12, year: 2026 })).items;
    assert.deepEqual(items.map((i) => i.item_name), ['Rice']);
    // The server PC lists the client with its user.
    const s = await env.ok('lan.status');
    const seen = s.clients.find((c) => c.ip === HOST);
    assert.equal(seen.user, 'admin');
    assert.match(seen.lastSeen, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    assert.equal(serverMode.recentClients(5 * 60 * 1000).length, 1);
    await pc.ok('auth.logout');
    assert.equal((await pc.call('inventory.list', { month: 12, year: 2026 })).error.code, 'SESSION_EXPIRED');
  });

  test('local and serverOnly actions are refused over the network', async () => {
    const remote = createLanClient({ host: HOST, port, fingerprint: status.fingerprint, pairingCode: status.pairingCode }, VER);
    for (const action of ['lan.status', 'lan.pairingCode', 'lan.stop', 'lan.newPairingCode', 'connection.useOffline', 'connection.useServer', 'connection.get',
      'test.localProbe', 'test.serverOnly', 'test.callFails', 'setup.complete', 'no.such.action']) {
      const r = await remote.call(action, {}, env.tokens.admin);
      assert.equal(r.ok, false, action);
      assert.equal(r.error.code, 'NOT_AVAILABLE_REMOTELY', action);
    }
    assert.equal((await env.ok('lan.status')).running, true, 'the server is still running');
    assert.equal((await env.ok('test.serverOnly')).ran, true, 'serverOnly runs on the server PC itself');
  });

  test('client mode: serverOnly -> NOT_AVAILABLE_ON_CLIENT; local actions check the token with the server', async () => {
    const pc = await pairedClient();
    pc.token = (await pc.ok('auth.login', { username: 'admin', password: ADMIN_PW })).token;
    const so = await pc.call('test.serverOnly');
    assert.deepEqual(so.error, { code: 'NOT_AVAILABLE_ON_CLIENT', message: 'Backups are made on the server PC.' });
    const probe = await pc.ok('test.localProbe');
    assert.deepEqual(probe, { isClient: true, dbIsNull: true, user: 'admin', site: 'CANTEEN', items: ['Rice'] });
    const staffToken = (await pc.ok('auth.login', { username: 'staff', password: STAFF_PW }, null)).token;
    assert.equal((await pc.call('test.localProbe', {}, staffToken)).error.code, 'FORBIDDEN', 'admin check uses the server role');
    assert.deepEqual(await pc.ok('test.localUser', {}, staffToken), { user: 'staff', site: 'CANTEEN' });
    assert.equal((await pc.call('test.localUser', { site: 'WAREHOUSE' }, staffToken)).error.code, 'FORBIDDEN', 'site lock for local actions');
    assert.equal((await pc.call('test.localUser', {}, 'not-a-token')).error.code, 'SESSION_EXPIRED');
    assert.equal((await pc.call('test.localUser', {}, null)).error.code, 'SESSION_EXPIRED');
    // lan.* on a client: status works, managing a server is refused.
    assert.equal((await pc.ok('lan.status')).mode, 'client');
    assert.equal((await pc.call('lan.start', {})).error.code, 'NOT_AVAILABLE_ON_CLIENT');
  });

  test('the canteen/warehouse lock is enforced on the server for remote staff', async () => {
    const pc = await pairedClient();
    const staff = (await pc.ok('auth.login', { username: 'staff', password: STAFF_PW })).token;
    const r = await pc.call('inventory.list', { month: 12, year: 2026, site: 'WAREHOUSE' }, staff);
    assert.equal(r.error.code, 'FORBIDDEN');
    const a = lastAudit();
    assert.equal(a.action, 'PERMISSION_DENIED');
    assert.equal(a.entity, 'SITE');
    assert.match(a.details, /^\[LAN 127\.0\.0\.1\] Tried to access site WAREHOUSE/);
    assert.equal((await pc.call('users.list', {}, staff)).error.code, 'FORBIDDEN', 'admin-only stays admin-only');
  });

  test('a repeated request ID over the network returns the original result and posts once', async () => {
    const pc = await pairedClient();
    pc.token = (await pc.ok('auth.login', { username: 'admin', password: ADMIN_PW })).token;
    const rice = await env.itemByName('Rice');
    const before = env.balance(rice.item_id);
    const payload = { requestId: rid(), consumptionDate: '2026-12-12', lines: [{ itemId: rice.item_id, quantity: 2, purpose: 'Lunch' }] };
    const first = await pc.call('stockOut.submit', payload);
    assert.equal(first.ok, true);
    const second = await pc.call('stockOut.submit', payload);
    assert.equal(second.ok, true);
    assert.equal(second.replayed, true);
    assert.deepEqual(second.data, first.data);
    assert.equal(env.balance(rice.item_id), before - 2);
    assert.equal((await pc.call('stockOut.submit', Object.assign({}, payload, { requestId: 'bad' }))).error.code, 'VALIDATION');
  });

  test('ctx.call: same user and site, AppError on failure', async () => {
    const r = await env.call('test.callFails');
    assert.equal(r.error.code, 'UNKNOWN_ACTION');
    const probe = await env.ok('test.localProbe');
    assert.deepEqual(probe, { isClient: false, dbIsNull: false, user: 'admin', site: 'CANTEEN', items: ['Rice'] });
  });

  test('connection switches are refused on the server PC (nobody at the sign-in screen can stop it)', async () => {
    assert.equal((await env.err('connection.useOffline', {}, null)).code, 'FORBIDDEN');
    assert.equal((await env.err('connection.useServer', { host: HOST, port, pairingCode: status.pairingCode, fingerprint: status.fingerprint }, null)).code, 'FORBIDDEN');
  });

  test('version mismatch -> SERVER_INCOMPATIBLE', async () => {
    const pc = makeClientPc({ appVersion: '1.4.0', schemaVersion: VER.schemaVersion });
    const t = await pc.ok('connection.test', { host: HOST, port, pairingCode: status.pairingCode });
    assert.equal(t.compatible, false);
    const u = await pc.call('connection.useServer', { host: HOST, port, pairingCode: status.pairingCode, fingerprint: t.fingerprint });
    assert.equal(u.error.code, 'SERVER_INCOMPATIBLE');
    assert.equal(u.error.message, 'Update RockGold Inventory on this PC and the server to the same version.');
    const oldSchema = createLanClient({ host: HOST, port, fingerprint: status.fingerprint, pairingCode: status.pairingCode }, { appVersion: VER.appVersion, schemaVersion: VER.schemaVersion - 1 });
    assert.equal((await oldSchema.call('setup.status', {}, null)).error.code, 'SERVER_INCOMPATIBLE');
  });

  test('client mode: unreachable server -> SERVER_UNREACHABLE; useOffline brings the local database back', async () => {
    const pc = await pairedClient();
    const dead = await freePort();
    const cfgFile = path.join(pc.dir, 'network.json');
    const cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
    cfg.client.port = dead;
    fs.writeFileSync(cfgFile, JSON.stringify(cfg));
    pc.mode.init();
    const r = await pc.call('setup.status');
    assert.equal(r.error.code, 'SERVER_UNREACHABLE');
    assert.equal(r.error.message, `Cannot reach the server at ${HOST}:${dead}. Check that the server PC is on and RockGold Inventory is open.`);
    assert.equal((await pc.ok('connection.get')).changeRequires, 'none', 'unreachable server and no local administrator');
    const off = await pc.ok('connection.useOffline');
    assert.deepEqual(off, { mode: 'offline', reloading: true });
    assert.equal(pc.router.isClient(), false);
    await new Promise((res) => setTimeout(res, 20));
    assert.equal(pc.calls.open, 1);
    const saved = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
    assert.equal(saved.mode, 'offline');
    assert.equal(saved.client.pairingCode, '', 'the pairing code is forgotten');
  });

  test('new pairing code: paired clients must pair again', async () => {
    const pc = await pairedClient();
    assert.equal((await pc.call('setup.status')).ok, true);
    const { pairingCode } = await env.ok('lan.newPairingCode');
    assert.notEqual(pairingCode, status.pairingCode);
    assert.equal((await pc.call('setup.status')).error.code, 'PAIRING_FAILED');
    assert.equal((await env.ok('lan.pairingCode')).pairingCode, pairingCode);
    status = Object.assign(await env.ok('lan.status'), { pairingCode });
  });

  test('a changed server certificate is detected (SERVER_CERT_CHANGED) and nothing is sent', async () => {
    const pc = await pairedClient();
    assert.equal((await pc.call('setup.status')).ok, true);
    await env.ok('lan.stop');
    assert.equal(JSON.parse(fs.readFileSync(path.join(serverDir, 'network.json'), 'utf8')).mode, 'offline');
    fs.rmSync(path.join(serverDir, 'lan', 'cert.pem'));
    status = Object.assign(await env.ok('lan.start', { port }), await env.ok('lan.pairingCode'));
    assert.notEqual(status.fingerprint, (await pc.mode.connectionInfo()).client.fingerprint);
    const auditRows = () => env.db().prepare('SELECT COUNT(*) c FROM audit_log').get().c;
    const rowsBefore = auditRows();
    const r = await pc.call('auth.login', { username: 'admin', password: ADMIN_PW });
    assert.equal(r.error.code, 'SERVER_CERT_CHANGED');
    assert.match(r.error.message, /Connection dialog/);
    assert.equal(auditRows(), rowsBefore, 'the request never reached the server (no login, no failed-login entry)');
    assert.equal(serverMode._server().clients().length, 0, 'the restarted server saw no call');
  });

  test('autoStart: a server PC listens at launch; with autoStart off it does not', async () => {
    const dir = tempDir();
    const p2 = await freePort();
    fs.writeFileSync(path.join(dir, 'network.json'), JSON.stringify({ mode: 'server', server: { port: p2, autoStart: true } }));
    const m = createNetMode({ userData: dir, appVersion: VER.appVersion, schemaVersion: VER.schemaVersion, router: router.createRouter(), listenHost: HOST, ...NO_UDP });
    assert.equal(m.init(), 'server');
    assert.equal(await m.autoStart(), true);
    assert.equal(m.lanStatus().running, true);
    const h = await request({ host: HOST, port: p2, pin: m.lanStatus().fingerprint, method: 'GET', path: P.PATH_HELLO, timeoutMs: 5000 });
    assert.equal(h.body.ok, true);
    await m.shutdown();
    fs.writeFileSync(path.join(dir, 'network.json'), JSON.stringify({ mode: 'server', server: { port: p2, autoStart: false } }));
    const m2 = createNetMode({ userData: dir, appVersion: VER.appVersion, schemaVersion: VER.schemaVersion, router: router.createRouter(), listenHost: HOST, ...NO_UDP });
    m2.init();
    assert.equal(await m2.autoStart(), false);
    assert.equal(m2.lanStatus().running, false);
    // Port already taken -> a clear error, mode not changed to server.
    const blocker = net.createServer().listen(p2, HOST);
    await new Promise((r) => blocker.once('listening', r));
    const m3 = createNetMode({ userData: tempDir(), appVersion: VER.appVersion, schemaVersion: VER.schemaVersion, router: router.createRouter(), listenHost: HOST, ...NO_UDP });
    m3.init();
    await assert.rejects(m3.startServer({ port: p2 }), (e) => e.code === 'PORT_IN_USE' && /Start LAN server/.test(e.message));
    assert.equal(m3.mode(), 'offline');
    await new Promise((r) => blocker.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('body limit: a 30 MiB import file (base64 in JSON) gets through; anything over 41 MiB is refused', { timeout: 60000 }, async () => {
    const cert = identity.loadOrCreateCertificate(path.join(tempDir(), 'lan'));
    let got = null;
    const srv = createLanServer({
      dispatch: async (action, payload) => { got = { action, size: payload.base64.length }; return { ok: true, data: { received: payload.base64.length } }; },
      keyPem: cert.keyPem, certPem: cert.certPem, fingerprint: cert.fingerprint, pairingCode: 'AAAA-BBBB-CCCC',
      appVersion: VER.appVersion, schemaVersion: VER.schemaVersion, serverName: 'x'
    });
    const p4 = await freePort();
    await srv.listen(p4, HOST);
    try {
      const c = createLanClient({ host: HOST, port: p4, fingerprint: cert.fingerprint, pairingCode: 'AAAA-BBBB-CCCC' }, VER);
      const file = Buffer.alloc(30 * 1024 * 1024, 7);
      const base64 = file.toString('base64');
      const r = await c.call('import.preview', { base64, fileName: 'stock.xlsx', site: 'CANTEEN', requestId: rid() }, 'x'.repeat(64));
      assert.equal(r.ok, true, JSON.stringify(r.error));
      assert.deepEqual(got, { action: 'import.preview', size: base64.length });
      assert.equal(srv._load().inflight, 0, 'in-flight bytes released');
      const tooBig = await c.call('import.preview', { base64: 'A'.repeat(P.MAX_IMPORT_BODY_BYTES) }, null);
      assert.equal(tooBig.ok, false);
      assert.equal(tooBig.error.code, 'VALIDATION');
      assert.match(tooBig.error.message, /30 MB/);
      // Every other action: 1 MiB.
      const big = await c.call('stockOut.submit', { note: 'A'.repeat(P.MAX_BODY_BYTES) }, null);
      assert.equal(big.error.code, 'VALIDATION');
      // The server refuses oversized bodies on its own too (a client that skips the check): 413 or a closed connection.
      const proof = identity.pairingProof('AAAA-BBBB-CCCC', cert.fingerprint);
      const rawCall = (action, length) => request({ host: HOST, port: p4, pin: cert.fingerprint, method: 'POST', path: P.PATH_CALL, timeoutMs: 20000,
        headers: { [P.HEADER_PAIRING]: proof, [P.HEADER_VERSION]: VER.appVersion, [P.HEADER_SCHEMA]: String(VER.schemaVersion), [P.HEADER_ACTION]: action,
          'Content-Type': 'application/json', 'Content-Length': String(length) } })
        .catch(() => ({ status: 'closed' }));
      for (const [action, length] of [['import.preview', P.MAX_IMPORT_BODY_BYTES + 1], ['stockOut.submit', P.MAX_BODY_BYTES + 1], ['import.commit', 2 * 1024 * 1024]]) {
        const raw = await rawCall(action, length);
        assert.ok(raw.status === 413 || raw.status === 'closed', `${action}: ${raw.status}`);
      }
      assert.equal(got.action, 'import.preview');
    } finally {
      await srv.close();
    }
  });

  test('at most 8 connections per IP (counted before the TLS handshake)', async () => {
    const cert = identity.loadOrCreateCertificate(path.join(tempDir(), 'lan'));
    const srv = createLanServer({
      dispatch: async () => ({ ok: true, data: 'served' }), keyPem: cert.keyPem, certPem: cert.certPem, fingerprint: cert.fingerprint,
      pairingCode: 'AAAA-BBBB-CCCC', appVersion: VER.appVersion, schemaVersion: VER.schemaVersion, serverName: 'x'
    });
    const p5 = await freePort();
    await srv.listen(p5, HOST);
    const open = [];
    try {
      for (let i = 0; i < P.MAX_CONNECTIONS_PER_IP; i++) {
        const sock = net.connect(p5, HOST);
        await new Promise((r) => sock.once('connect', r));
        open.push(sock);
      }
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(srv._load().perIp[HOST], P.MAX_CONNECTIONS_PER_IP);
      const ninth = net.connect(p5, HOST);
      const closed = await new Promise((r) => { ninth.once('close', () => r(true)); ninth.once('error', () => {}); setTimeout(() => r(false), 3000); });
      assert.equal(closed, true, 'the 9th connection is dropped');
      const c = createLanClient({ host: HOST, port: p5, fingerprint: cert.fingerprint, pairingCode: 'AAAA-BBBB-CCCC' }, VER);
      assert.equal((await c.call('x', {}, null)).error.code, 'SERVER_UNREACHABLE');
      for (const sock of open) sock.destroy();
      await new Promise((r) => setTimeout(r, 100));
      assert.deepEqual(srv._load().perIp, {});
      assert.equal((await c.call('x', {}, null)).data, 'served');
    } finally {
      for (const sock of open) sock.destroy();
      await srv.close();
    }
  });

  test('pinning fails closed: no pin or a malformed pin never connects', async () => {
    await assert.rejects(request({ host: HOST, port, method: 'GET', path: P.PATH_HELLO, timeoutMs: 5000 }), (e) => e.rg.code === 'SERVER_CERT_CHANGED');
    await assert.rejects(request({ host: HOST, port, pin: 'abc', method: 'GET', path: P.PATH_HELLO, timeoutMs: 5000 }), (e) => e.rg.code === 'SERVER_CERT_CHANGED');
    await assert.rejects(request({ host: HOST, port, pin: '', allowUnpinned: true, method: 'GET', path: P.PATH_HELLO, timeoutMs: 5000 }), (e) => e.rg.code === 'SERVER_CERT_CHANGED');
    const ok = await request({ host: HOST, port, pin: status.fingerprint.replace(/:/g, '').toLowerCase(), method: 'GET', path: P.PATH_HELLO, timeoutMs: 5000 });
    assert.equal(ok.status, 200, 'bare lower-case hex is the same pin');
    const bad = createLanClient({ host: HOST, port, fingerprint: 'not-a-fingerprint', pairingCode: status.pairingCode }, VER);
    assert.equal((await bad.call('setup.status', {}, null)).error.code, 'SERVER_CERT_CHANGED');
    const pc = makeClientPc();
    for (const fp of ['abc', status.fingerprint.slice(0, -3), `${status.fingerprint}:AB`, 'ZZ'.repeat(32)]) {
      assert.equal((await pc.call('connection.useServer', { host: HOST, port, pairingCode: status.pairingCode, fingerprint: fp })).error.code, 'VALIDATION', fp);
    }
    assert.equal(identity.canonicalFingerprint(status.fingerprint.toLowerCase()), status.fingerprint);
  });

  test('H1: a fresh PC needs nobody; a paired client needs a server administrator to switch', async () => {
    const fresh = makeClientPc();
    assert.equal((await fresh.ok('connection.get')).changeRequires, 'none');
    const pc = await pairedClient();
    const info = await pc.ok('connection.get');
    assert.equal(info.changeRequires, 'serverAdmin');
    assert.deepEqual(info.client, { host: HOST, port, serverName: 'Office PC', fingerprint: status.fingerprint, paired: 'code' });
    const none = await pc.call('connection.useOffline', {});
    assert.equal(none.error.code, 'FORBIDDEN');
    assert.equal(none.error.details.changeRequires, 'serverAdmin');
    assert.match(none.error.message, /administrator of the server/);
    assert.equal((await pc.call('connection.useOffline', { admin: { username: 'staff', password: STAFF_PW } })).error.code, 'FORBIDDEN', 'staff is not enough');
    const wrong = await pc.call('connection.useOffline', { admin: { username: 'admin', password: 'Wrong-pass-1' } });
    assert.equal(wrong.error.code, 'AUTH_FAILED');
    assert.match(lastAudit().details, /^\[LAN 127\.0\.0\.1\] Wrong password/, 'counted and audited on the server');
    const switchServer = await pc.call('connection.useServer', { host: HOST, port, pairingCode: status.pairingCode, fingerprint: status.fingerprint });
    assert.equal(switchServer.error.code, 'FORBIDDEN', 'pointing a client at another server needs the same confirmation');
    assert.equal(pc.router.isClient(), true, 'still a client');
    const off = await pc.ok('connection.useOffline', { admin: { username: 'admin', password: ADMIN_PW } });
    assert.equal(off.mode, 'offline');
    const last2 = env.db().prepare('SELECT action, details FROM audit_log ORDER BY log_id DESC LIMIT 2').all().map((a) => a.action);
    assert.deepEqual(last2, ['LOGOUT', 'LOGIN'], 'the confirmation signs in and out again on the server');
  });

  test('H1: a PC with its own administrator needs that administrator, checked against its own database', async () => {
    const pc = makeClientPc(VER, { localAdmin: true });
    const dbFile = path.join(pc.dir, 'data', 'canteen.db');
    const localRow = (sql, ...a) => { const db = new Database(dbFile, { readonly: true }); try { return db.prepare(sql).get(...a); } finally { db.close(); } };
    assert.equal((await pc.ok('connection.get')).changeRequires, 'localAdmin');
    const target = { host: HOST, port, pairingCode: status.pairingCode, fingerprint: status.fingerprint };
    assert.equal((await pc.call('connection.useServer', target)).error.details.changeRequires, 'localAdmin');
    const wrong = await pc.call('connection.useServer', Object.assign({ admin: { username: 'localadmin', password: 'Wrong-pass-1' } }, target));
    assert.equal(wrong.error.code, 'AUTH_FAILED');
    assert.equal(localRow("SELECT failed_attempts f FROM users WHERE username = 'localadmin'").f, 1, 'counts toward the local lockout');
    assert.ok(localRow("SELECT 1 FROM audit_log WHERE action = 'LOGIN_FAILED'"), 'audited locally');
    assert.equal((await pc.call('connection.useServer', Object.assign({ admin: { username: 'localstaff', password: LOCAL_PW } }, target))).error.code, 'FORBIDDEN');
    assert.equal((await pc.call('connection.useServer', Object.assign({ admin: { username: 'admin', password: ADMIN_PW } }, target))).error.code, 'AUTH_FAILED',
      'a server account does not count for this PC');
    const u = await pc.ok('connection.useServer', Object.assign({ admin: { username: 'localadmin', password: LOCAL_PW } }, target));
    assert.equal(u.mode, 'client');
    const change = localRow("SELECT * FROM audit_log WHERE action = 'CONNECTION_CHANGE'");
    assert.match(change.user, /localadmin/);
    assert.match(change.details, /confirmed by localadmin \(localAdmin\)/);
    // The local database is closed again: on Windows an open file cannot be renamed.
    fs.renameSync(dbFile, `${dbFile}.moved`);
    fs.renameSync(`${dbFile}.moved`, dbFile);
    // In client mode the local administrator still decides (it outranks the server's).
    assert.equal((await pc.ok('connection.get')).changeRequires, 'localAdmin');
    assert.equal((await pc.call('connection.useOffline', { admin: { username: 'admin', password: ADMIN_PW } })).error.code, 'AUTH_FAILED');
    assert.equal((await pc.ok('connection.useOffline', { admin: { username: 'localadmin', password: LOCAL_PW } })).mode, 'offline');
  });

  // Last: it blocks 127.0.0.1 on the shared server for 15 minutes.
  test('wrong pairing code lockout: 10 failures block the IP for 15 minutes, audited', async () => {
    let now = 1_000_000;
    const blocked = [];
    const cert = identity.loadOrCreateCertificate(path.join(tempDir(), 'lan'));
    const srv = createLanServer({
      dispatch: async () => ({ ok: true, data: 'served' }), keyPem: cert.keyPem, certPem: cert.certPem, fingerprint: cert.fingerprint,
      pairingCode: 'AAAA-BBBB-CCCC', appVersion: VER.appVersion, schemaVersion: VER.schemaVersion, serverName: 'x',
      onBlocked: (ip, n) => blocked.push([ip, n]), now: () => now
    });
    const p3 = await freePort();
    await srv.listen(p3, HOST);
    try {
      const good = createLanClient({ host: HOST, port: p3, fingerprint: cert.fingerprint, pairingCode: 'AAAA-BBBB-CCCC' }, VER);
      const bad = createLanClient({ host: HOST, port: p3, fingerprint: cert.fingerprint, pairingCode: 'AAAA-BBBB-CCCD' }, VER);
      for (let i = 0; i < 9; i++) assert.equal((await bad.call('x', {}, null)).error.code, 'PAIRING_FAILED');
      assert.equal((await good.call('x', {}, null)).data, 'served', 'a success resets the counter');
      for (let i = 0; i < 9; i++) await bad.call('x', {}, null);
      const tenth = await bad.call('x', {}, null);
      assert.equal(tenth.error.code, 'PAIRING_FAILED');
      assert.match(tenth.error.message, /blocks it for 15 minutes/);
      assert.deepEqual(blocked, [[HOST, 10]]);
      // While blocked, connections from that IP are dropped before the TLS handshake, even with the right code.
      const r = await good.call('x', {}, null);
      assert.equal(r.error.code, 'SERVER_UNREACHABLE');
      now += 15 * 60 * 1000 + 1;
      assert.equal((await good.call('x', {}, null)).data, 'served', 'unblocked after 15 minutes');
    } finally {
      await srv.close();
    }
    // The real server writes the block to the audit log.
    const wrongReal = createLanClient({ host: HOST, port, fingerprint: status.fingerprint, pairingCode: 'ZZZZ-ZZZZ-ZZZZ' }, VER);
    for (let i = 0; i < 10; i++) await wrongReal.call('setup.status', {}, null);
    const a = lastAudit();
    assert.equal(a.action, 'LAN_CLIENT_BLOCKED');
    assert.equal(a.entity_id, HOST);
  });
});
