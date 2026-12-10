'use strict';
/**
 * The PC's connection mode (ADR 0004, ADR 0005): Offline, LAN server or LAN client.
 *
 * One instance lives in the Electron main process (electron/main.js). It
 *   - reads userData/network.json at launch (init) and, in client mode, points the router at the server,
 *   - starts the LAN server at launch when mode is "server" and autoStart is on (autoStart),
 *   - while the LAN server runs, also answers discovery on UDP 4501 (discovery.js),
 *   - backs the connection.* and lan.* actions (backend/api/net-actions.js), including approve-on-server pairing
 *     (client: lan.discover / pairStart / pairStatus / pairCancel; server: lan.pairRequests / pairApprove /
 *     pairDeny / devices / removeDevice),
 *   - on a client, looks for its server again (same fingerprint) when it cannot be reached, at most every 30 s,
 *   - tells listeners (onChange) about start / stop / mode changes and the connected client count.
 * Offline mode never creates a listener (TCP or UDP).
 *
 * hooks (provided by main.js; stubs in tests):
 *   openDatabase()   open this PC's database (client -> offline)
 *   closeDatabase()  close it (offline -> client)
 *   reloadWindow()   reload the UI after a mode switch
 */
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const Database = require('better-sqlite3');
const connection = require('../db/connection');
const audit = require('../services/audit');
const auth = require('../services/auth');
const { ROLES } = require('../services/constants');
const { AppError, fmtStamp } = require('../services/util');
const config = require('./config');
const identity = require('./identity');
const { createLanServer } = require('./lanServer');
const { createLanClient, probe, request, pairPost, hostPort } = require('./lanClient');
const { createDeviceRegistry, validDeviceId } = require('./devices');
const pairing = require('./pairing');
const discovery = require('./discovery');
const { isPrivateAddress } = require('./ipFilter');
const P = require('./protocol');

const MSG_IS_SERVER = 'This PC is the LAN server. Stop the LAN server first (Settings → Network → Stop LAN server).';
const MSG_IS_CLIENT = 'This PC is connected to a LAN server. Switch it to Offline first (Connection on the sign-in screen).';
const MSG_NOT_SERVER = 'This is done on the LAN server PC (Settings → Network → Start LAN server).';
const MSG_NOT_CLIENT = 'This PC is the LAN server, so it cannot join another server. Stop the LAN server first (Settings → Network).';

function rgError(e) {
  if (e && e.rg) return new AppError(e.rg.code, e.rg.message);
  return e;
}

/**
 * @param o.userData       Electron userData folder (network.json, lan/)
 * @param o.appVersion     this app's version
 * @param o.schemaVersion  database schema version this code uses (connection.latestVersion())
 * @param o.router         the router instance to point at the server in client mode
 * @param o.hooks          { openDatabase, closeDatabase, reloadWindow }
 * @param o.serverName     shown to clients (default: the PC name)
 * @param o.dbPath         this PC's database file (default userData/data/canteen.db, as in electron/main.js)
 * @param o.listenHost     tests only: bind address (default: all interfaces)
 * @param o.reloadDelayMs  delay before reloadWindow (lets the action's response reach the page)
 * @param o.discoveryPort  UDP discovery port, answered while serving and queried by clients (default 4501; tests: 0 = random)
 * @param o.discoveryHost  bind address of the discovery responder (default: listenHost when it is IPv4, else 0.0.0.0)
 * @param o.discoveryTargets  tests only: addresses lan.discover / re-discovery send to (default: the broadcast addresses)
 * @param o.pcName         this PC's name sent when asking to join (default: the PC name)
 * @param o.now            () => ms   clock for tests (pairing, re-discovery throttle, online window)
 */
function createNetMode(o) {
  const hooks = Object.assign({ openDatabase() {}, closeDatabase() {}, reloadWindow() {} }, o.hooks || {});
  const ver = { appVersion: o.appVersion, schemaVersion: o.schemaVersion };
  const lanDir = path.join(o.userData, 'lan');
  const dbPath = o.dbPath || path.join(o.userData, 'data', 'canteen.db');
  const serverName = String(o.serverName || os.hostname() || 'Server').slice(0, 100);
  const pcName = pairing.sanitizePcName(o.pcName || os.hostname());
  const reloadDelay = o.reloadDelayMs === undefined ? 300 : o.reloadDelayMs;
  const now = o.now || (() => Date.now());
  const discoveryPort = o.discoveryPort === undefined ? P.DISCOVERY_PORT : o.discoveryPort;
  const discoveryHost = o.discoveryHost || (o.listenHost && net.isIPv4(o.listenHost) ? o.listenHost : '0.0.0.0');
  let cfg = config.defaults();
  let client = null;
  let server = null;
  let responder = null; // UDP discovery, only while the LAN server runs
  let discoveryError = null;
  let lastError = null;
  let devices = null; // lan/devices.json registry (server PC), loaded on first use
  const listeners = new Set();
  let clientCount = 0;
  let countTimer = null;
  const pendingPairs = new Map(); // client side: requestId -> { host, port, fingerprint, clientNonce, serverName, who, required }
  let lastRediscover = -Infinity;
  let rediscovering = null;
  let movedFrom = null;

  /* ------------------------------------------------------------ net.onChange (tray, stay awake) */
  function state(reason) {
    const running = !!(server && server.isRunning());
    return { reason, mode: cfg.mode, running, port: running ? server.port() : cfg.server.port, clients: clientCount };
  }

  /**
   * listener(state) runs after the LAN server starts or stops, after the PC's mode changes, and when the number of
   * connected clients (client IPs seen in the last 5 minutes) changes. state = { reason: 'start' | 'stop' | 'mode' |
   * 'clients', mode, running, port, clients }. Returns a function that removes the listener.
   */
  function onChange(listener) {
    if (typeof listener !== 'function') throw new TypeError('onChange needs a function');
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  }

  function emit(reason) {
    const s = state(reason);
    for (const l of [...listeners]) {
      try { l(Object.assign({}, s)); } catch (e) { console.error('[lan] onChange listener failed', e); }
    }
  }

  /** Recounts connected clients; emits 'clients' when the number changed. */
  function recount() {
    const n = server && server.isRunning() ? new Set(server.recentClients(P.CONNECTED_WINDOW_MS).map((c) => c.ip)).size : 0;
    if (n !== clientCount) {
      clientCount = n;
      emit('clients');
    }
  }

  /* ------------------------------------------------------------ sessions made through a device */
  const deviceTokens = new Map(); // deviceId -> Set(token)
  const tokenDevice = new Map(); // token -> deviceId
  const deviceSessions = {
    bind(token, deviceId) {
      if (tokenDevice.size > 5000) for (const t of tokenDevice.keys()) if (!auth.sessions.has(t)) deviceSessions.unbind(t);
      tokenDevice.set(token, deviceId);
      if (!deviceTokens.has(deviceId)) deviceTokens.set(deviceId, new Set());
      deviceTokens.get(deviceId).add(token);
    },
    unbind(token) {
      const d = tokenDevice.get(token);
      tokenDevice.delete(token);
      if (d && deviceTokens.has(d)) { deviceTokens.get(d).delete(token); if (!deviceTokens.get(d).size) deviceTokens.delete(d); }
    },
    deviceOf: (token) => tokenDevice.get(token) || null
  };

  /** Ends every session made through a device. Returns how many were still open. */
  function endDeviceSessions(deviceId) {
    let n = 0;
    for (const t of [...(deviceTokens.get(deviceId) || [])]) {
      if (auth.sessions.delete(t)) n += 1;
      deviceSessions.unbind(t);
    }
    return n;
  }

  function registry() {
    if (!devices) devices = createDeviceRegistry(lanDir, { now });
    return devices;
  }

  function auditLocal(user, action, entityId, details) {
    try { if (connection.isOpen()) audit.log(connection.get(), user, action, 'LAN', entityId, details); } catch (e) { console.error('[lan] audit failed', e); }
  }

  function useClient(c) {
    client = createLanClient(c, ver);
    o.router.setTransport({ isClient: true, forward });
  }

  /**
   * Client mode: sends an action to the server. When the server cannot be reached, looks for the same
   * fingerprint on the network (at most every 30 s); if it answers at a new address, that address is saved and the
   * call is sent there once, but only when it certainly never reached the old address.
   */
  async function forward(action, payload, token) {
    const cur = client;
    if (!cur) return { ok: false, error: { code: 'SERVER_UNREACHABLE', message: 'This PC is not connected to a LAN server.' } };
    const r = await cur.callDetailed(action, payload, token);
    if (r.res.ok || !r.res.error || r.res.error.code !== 'SERVER_UNREACHABLE') return r.res;
    const moved = await rediscover();
    if (moved && !r.sent && client && client !== cur) return client.call(action, payload, token);
    return r.res;
  }

  /** Re-discovery (ADR 0005 decision 3). Resolves true when the saved host was updated. Never throws. */
  function rediscover() {
    if (rediscovering) return rediscovering;
    const c = cfg.client;
    if (cfg.mode !== 'client' || !c || !c.fingerprint) return Promise.resolve(false);
    if (now() - lastRediscover < P.REDISCOVER_INTERVAL_MS) return Promise.resolve(false);
    lastRediscover = now();
    rediscovering = (async () => {
      try {
        const found = await discovery.discover({ port: discoveryPort, targets: o.discoveryTargets, timeoutMs: P.REDISCOVER_TIMEOUT_MS });
        const same = found.find((f) => f.fingerprint === c.fingerprint);
        if (!same || (same.host === c.host && same.port === c.port)) return false;
        // Only an address a client may be saved with (else config.save would drop the whole client entry and its credential).
        if (config.validHost(same.host) !== same.host || config.validPort(same.port) !== same.port) return false;
        // A UDP answer is never trusted on its own: the new address must present the pinned certificate.
        const r = await request({ host: same.host, port: same.port, pin: c.fingerprint, method: 'GET', path: P.PATH_HELLO, timeoutMs: P.REACHABLE_TIMEOUT_MS });
        if (!(r.body && r.body.ok && r.body.data && r.body.data.app === P.APP_ID)) return false;
        if (cfg.mode !== 'client' || cfg.client !== c) return false; // the connection was changed meanwhile
        cfg = config.save(o.userData, Object.assign({}, cfg, { client: Object.assign({}, c, { host: same.host, port: same.port }) }));
        movedFrom = same.port === c.port ? c.host : hostPort(c.host, c.port);
        useClient(cfg.client);
        console.log(`[lan] the server moved from ${hostPort(c.host, c.port)} to ${hostPort(same.host, same.port)}`);
        return true;
      } catch (e) {
        if (!(e && e.rg)) console.error('[lan] re-discovery failed', e);
        return false;
      } finally {
        rediscovering = null;
      }
    })();
    return rediscovering;
  }

  function dropClient() {
    client = null;
    o.router.setTransport(null);
  }

  function scheduleReload() {
    setTimeout(() => { try { hooks.reloadWindow(); } catch (e) { console.error('[lan] reload failed', e); } }, reloadDelay);
  }

  /** Reads network.json and applies client mode. Returns 'offline' | 'server' | 'client'. */
  function init() {
    cfg = config.load(o.userData);
    if (cfg.mode === 'client') useClient(cfg.client);
    else dropClient();
    return cfg.mode;
  }

  const mode = () => cfg.mode;
  const isClient = () => cfg.mode === 'client';

  function readFingerprint() {
    try { return identity.fingerprintOf(fs.readFileSync(path.join(lanDir, 'cert.pem'), 'utf8')); } catch (e) { return null; }
  }
  function readPairingCode() {
    try { return JSON.parse(fs.readFileSync(path.join(lanDir, 'pairing.json'), 'utf8')).code || null; } catch (e) { return null; }
  }

  /**
   * This PC's LAN IPv4 addresses, most likely reachable first. Virtual adapters (WSL / Hyper-V "vEthernet",
   * VirtualBox, VMware, Docker, VPN tunnels) are left out when a real adapter exists, so staff don't copy an
   * address the other PCs cannot reach (BUG-003).
   */
  function addresses() {
    const VIRTUAL = /vethernet|wsl|hyper-v|virtualbox|vmware|vmnet|docker|loopback|bluetooth|\btap\b|\btun\b|zerotier|tailscale|hamachi|vpn/i;
    const PHYSICAL = /^(wi-?fi|wlan|wireless|ethernet|eth|en|local area connection)/i;
    const found = [];
    for (const [name, list] of Object.entries(os.networkInterfaces())) {
      for (const a of list || []) {
        if (a.family === 'IPv4' && !a.internal && isPrivateAddress(a.address)) found.push({ name, ip: a.address, virtual: VIRTUAL.test(name) });
      }
    }
    const real = found.filter((x) => !x.virtual);
    const rank = (x) => (PHYSICAL.test(x.name) ? 0 : 2) + (/^192\.168\./.test(x.ip) ? 0 : /^10\./.test(x.ip) ? 1 : 2);
    return (real.length ? real : found).sort((a, b) => rank(a) - rank(b)).map((x) => x.ip);
  }

  /* ------------------------------------------------------------ who may change the connection (H1) */
  /** This PC's own database: the open connection when it is this PC's file, else nothing. */
  function liveDb() {
    return connection.isOpen() && connection.file() && path.resolve(connection.file()) === path.resolve(dbPath) ? connection.get() : null;
  }

  /**
   * Runs fn(db) with this PC's database, or fn(null) when there is none. In client mode the database is
   * closed: it is opened only for this call (read-only when possible) and closed again. It is never created
   * or migrated here.
   */
  function withLocalDb(readonly, fn) {
    const live = liveDb();
    if (live) return fn(live);
    if (!fs.existsSync(dbPath)) return fn(null);
    let db;
    try {
      db = new Database(dbPath, { readonly, fileMustExist: true });
    } catch (e) {
      if (!readonly) throw e;
      db = new Database(dbPath, { fileMustExist: true }); // a WAL database may need write access to its -shm file
    }
    try {
      db.pragma('busy_timeout = 5000');
      return fn(db);
    } finally {
      db.close();
    }
  }

  function localAdminCount() {
    try {
      return withLocalDb(true, (db) => (db ? db.prepare("SELECT COUNT(*) c FROM users WHERE role = ? AND status = 'ACTIVE'").get(ROLES.ADMIN).c : 0));
    } catch (e) {
      console.error('[lan] could not read this PC\'s users', e.message);
      return 0;
    }
  }

  /**
   * Who must confirm connection.useServer / useOffline:
   *   'localAdmin'   this PC has a database with an active administrator
   *   'serverAdmin'  otherwise, in client mode while the server answers
   *   'none'         a fresh PC, or a client whose server cannot be reached and that has no local administrator
   */
  async function changeRequires() {
    if (localAdminCount() > 0) return 'localAdmin';
    if (cfg.mode === 'client' && client) {
      const r = await client.call('setup.status', {}, null, { timeoutMs: P.REACHABLE_TIMEOUT_MS });
      if (r.ok) return 'serverAdmin';
    }
    return 'none';
  }

  const MSG_ADMIN = {
    localAdmin: 'An administrator of this PC must confirm this change. Enter the username and password of an administrator account on this PC.',
    serverAdmin: 'An administrator of the server must confirm this change. Enter the username and password of an administrator account on the server.'
  };
  const MSG_NOT_ADMIN = {
    localAdmin: 'Only an administrator of this PC can change its connection.',
    serverAdmin: 'Only an administrator of the server can change this PC\'s connection.'
  };

  /**
   * Checks admin = { username, password } for the requirement. Uses the normal sign-in (same password check,
   * same 5-try lockout, audited where the account lives) and signs out again at once.
   * Returns { full_name, username } of the confirming administrator, or null when nothing is required.
   */
  async function verifyAdmin(admin, required) {
    if (required === 'none') return null;
    const username = admin && typeof admin.username === 'string' ? admin.username : '';
    const password = admin && typeof admin.password === 'string' ? admin.password : '';
    if (!username || !password) throw new AppError('FORBIDDEN', MSG_ADMIN[required], { changeRequires: required });
    if (required === 'localAdmin') {
      return withLocalDb(false, (db) => {
        if (!db) throw new AppError('FORBIDDEN', MSG_ADMIN.localAdmin, { changeRequires: required });
        const r = auth.login(db, { username, password }); // throws AUTH_FAILED / ACCOUNT_LOCKED / ACCOUNT_INACTIVE
        try {
          if (r.user.role !== ROLES.ADMIN) {
            audit.log(db, r.user, 'PERMISSION_DENIED', 'LAN', 'connection', 'Tried to change this PC\'s connection without the administrator role');
            throw new AppError('FORBIDDEN', MSG_NOT_ADMIN.localAdmin, { changeRequires: required });
          }
          return { full_name: r.user.full_name, username: r.user.username };
        } finally {
          auth.logout(db, r.token, 'LOGOUT');
        }
      });
    }
    const r = await client.call('auth.login', { username, password }, null);
    if (!r.ok) throw new AppError(r.error.code, r.error.message, Object.assign({}, r.error.details, { changeRequires: required }));
    try {
      if (!r.data.user || r.data.user.role !== ROLES.ADMIN) throw new AppError('FORBIDDEN', MSG_NOT_ADMIN.serverAdmin, { changeRequires: required });
      return { full_name: r.data.user.full_name, username: r.data.user.username };
    } finally {
      await client.call('auth.logout', {}, r.data.token);
    }
  }

  /** Audit entry in this PC's database, if it has one (never creates it). */
  function auditChange(who, entityId, details) {
    try {
      withLocalDb(false, (db) => { if (db) audit.log(db, who || 'SYSTEM', 'CONNECTION_CHANGE', 'LAN', entityId, details); });
    } catch (e) { console.error('[lan] audit failed', e.message); }
  }

  /* ------------------------------------------------------------ connection.* */
  /**
   * client.paired: 'device' | 'code' | null (an address remembered from before, not paired).
   * client.movedFrom: the old address, only in the first answer after re-discovery saved a new one (one toast).
   */
  async function connectionInfo() {
    const c = cfg.client;
    const info = {
      mode: cfg.mode,
      appVersion: ver.appVersion,
      schemaVersion: ver.schemaVersion,
      changeRequires: await changeRequires(),
      server: cfg.mode === 'server' ? { running: !!(server && server.isRunning()), port: server ? server.port() : cfg.server.port } : null,
      client: c ? { host: c.host, port: c.port, serverName: c.serverName, fingerprint: c.fingerprint || '', paired: config.pairedBy(c) } : null
    };
    if (info.client && movedFrom && cfg.mode === 'client') {
      info.client.movedFrom = movedFrom;
      movedFrom = null;
    }
    return info;
  }

  function validHostPort(p) {
    const host = config.validHost(p.host);
    if (!host) throw new AppError('VALIDATION', 'Enter the server PC\'s IP address on this network, for example 192.168.1.10.');
    const port = p.port === undefined || p.port === null || p.port === '' ? config.DEFAULT_PORT : config.validPort(p.port);
    if (!port) throw new AppError('VALIDATION', 'The port must be a number from 1024 to 65535 (default 4500).');
    return { host, port };
  }

  function validPairingCode(p) {
    const code = identity.normalizePairingCode(p.pairingCode);
    if (code.length < 10 || code.length > 32) throw new AppError('VALIDATION', 'Enter the pairing code shown on the server PC (Settings → Network).');
    return String(p.pairingCode).trim();
  }

  /**
   * "Test connection": reads the server's public facts for the user to check. Sends nothing secret; the
   * pairing code is checked only by useServer, against the fingerprint the user confirmed.
   */
  async function testConnection(p) {
    const t = validHostPort(p);
    let h;
    try { h = await probe(t.host, t.port); } catch (e) { throw rgError(e); }
    return {
      serverName: String(h.hello.serverName || ''), appVersion: String(h.hello.appVersion || ''), schemaVersion: Number(h.hello.schemaVersion) || null,
      fingerprint: identity.canonicalFingerprint(h.fingerprint), compatible: P.compatible(ver, h.hello), thisAppVersion: ver.appVersion
    };
  }

  /** Saves the server (pinned to the fingerprint the user checked) and switches this PC to client mode. */
  async function useServer(p) {
    if (cfg.mode === 'server') throw new AppError('FORBIDDEN', MSG_IS_SERVER);
    const t = validHostPort(p);
    const pairingCode = validPairingCode(p);
    const fingerprint = identity.canonicalFingerprint(p.fingerprint);
    if (!fingerprint) throw new AppError('VALIDATION', 'Click Test connection first and check that the fingerprint matches the server screen.');
    const required = await changeRequires();
    const who = await verifyAdmin(p.admin, required);
    const pinned = { host: t.host, port: t.port, pairingCode, fingerprint };
    let hello;
    try {
      const r = await request({ host: t.host, port: t.port, pin: fingerprint, method: 'GET', path: P.PATH_HELLO, timeoutMs: P.CALL_TIMEOUT_MS });
      hello = r.body && r.body.ok ? r.body.data : null;
    } catch (e) { throw rgError(e); }
    if (!hello || hello.app !== P.APP_ID) throw new AppError('SERVER_UNREACHABLE', 'That computer is not a RockGold Inventory LAN server.');
    if (!P.compatible(ver, hello)) throw new AppError('SERVER_INCOMPATIBLE', P.MESSAGES.INCOMPATIBLE, { serverVersion: hello.appVersion, thisAppVersion: ver.appVersion });
    // The pairing code is sent (as a proof bound to the confirmed fingerprint) only now.
    const res = await createLanClient(pinned, ver).call('setup.status', {}, null);
    if (!res.ok) throw new AppError(res.error.code, res.error.message, res.error.details);
    const serverNameSeen = String(hello.serverName || '').slice(0, 100);
    auditChange(who, `${t.host}:${t.port}`, `This PC now uses the LAN server "${serverNameSeen}" (fingerprint ${fingerprint}); confirmed by ${who ? `${who.username} (${required})` : 'nobody (no administrator required)'}`);
    cfg = config.save(o.userData, Object.assign({}, cfg, { mode: 'client', client: Object.assign({}, pinned, { serverName: serverNameSeen }) }));
    hooks.closeDatabase();
    useClient(cfg.client);
    movedFrom = null;
    scheduleReload();
    emit('mode');
    return { mode: 'client', serverName: serverNameSeen, reloading: true };
  }

  /** Switches back to this PC's own database. */
  async function useOffline(p = {}) {
    if (cfg.mode === 'offline') return { mode: 'offline', reloading: false };
    if (cfg.mode === 'server') throw new AppError('FORBIDDEN', MSG_IS_SERVER);
    const required = await changeRequires();
    const who = await verifyAdmin(p.admin, required);
    const before = cfg;
    const c = cfg.client;
    // Keep the address for next time, but forget the pairing code / device key and the pinned certificate.
    cfg = config.save(o.userData, Object.assign({}, cfg, { mode: 'offline', client: c ? { host: c.host, port: c.port, serverName: c.serverName } : null }));
    dropClient();
    try {
      hooks.openDatabase();
    } catch (e) {
      cfg = config.save(o.userData, before);
      useClient(cfg.client);
      throw new AppError('DATABASE_ERROR', `This PC's database could not be opened, so it stays connected to the server: ${e.message}`);
    }
    auditChange(who, c ? `${c.host}:${c.port}` : '', `This PC is back in Offline mode (was connected to "${c ? c.serverName : ''}"); confirmed by ${who ? `${who.username} (${required})` : 'nobody (no administrator required)'}`);
    movedFrom = null;
    scheduleReload();
    emit('mode');
    return { mode: 'offline', reloading: true };
  }

  /* ------------------------------------------------------------ client PC: discovery and pairing (ADR 0005) */
  function requireNotServer() {
    if (cfg.mode === 'server') throw new AppError('NOT_CLIENT', MSG_NOT_CLIENT);
  }

  /** lan.discover: the LAN servers that answer, one per fingerprint. */
  async function discover(p = {}) {
    requireNotServer();
    const t = p.timeoutMs === undefined || p.timeoutMs === null || p.timeoutMs === '' ? P.DISCOVERY_DEFAULT_TIMEOUT_MS : Number(p.timeoutMs);
    if (!Number.isFinite(t) || t < 200 || t > 10000) throw new AppError('VALIDATION', 'timeoutMs must be from 200 to 10000.');
    const found = await discovery.discover({ port: discoveryPort, targets: o.discoveryTargets, timeoutMs: Math.round(t) });
    return found
      .map((f) => ({ name: f.name, host: f.host, port: f.port, fingerprint: f.fingerprint, appVersion: f.appVersion, schemaVersion: f.schemaVersion, compatible: P.compatible(ver, f) }))
      .sort((a, b) => a.name.localeCompare(b.name) || a.host.localeCompare(b.host));
  }

  /** Throws the server's pairing error, or the transport error, as an AppError. */
  async function pairCall(host, port, pin, pathName, body) {
    let r;
    try { r = await pairPost(host, port, pin, pathName, body); } catch (e) { throw rgError(e); }
    if (!r.ok) throw new AppError(r.error.code, r.error.message);
    return r.data || {};
  }

  /** Cancels this PC's earlier requests (one request at a time). Never throws. */
  async function cancelPending() {
    for (const [id, x] of [...pendingPairs]) {
      pendingPairs.delete(id);
      try { await pairPost(x.host, x.port, x.fingerprint, P.PATH_PAIR_CANCEL, { requestId: id, clientNonce: x.clientNonce }, { timeoutMs: P.REACHABLE_TIMEOUT_MS }); } catch (e) { /* best effort */ }
    }
  }

  /**
   * lan.pairStart: asks the server to approve this PC. Same administrator rule as connection.useServer.
   * Returns { requestId, code, pcName, serverName, expiresAt (ms, this PC's clock), expiresInMs }.
   */
  async function pairStart(p = {}) {
    requireNotServer();
    const t = validHostPort(p);
    let pin = null;
    if (p.fingerprint !== undefined && p.fingerprint !== null && p.fingerprint !== '') {
      pin = identity.canonicalFingerprint(p.fingerprint);
      if (!pin) throw new AppError('VALIDATION', 'The server fingerprint is not valid. Choose the server from the list again.');
    }
    const required = await changeRequires();
    const who = await verifyAdmin(p.admin, required);
    await cancelPending();
    // Read the server's public facts. Pinned to the fingerprint from discovery when there is one; otherwise the
    // certificate seen now is pinned for the rest of pairing (the match code covers it).
    let hello;
    let seen;
    try {
      const r = await request({ host: t.host, port: t.port, pin, allowUnpinned: !pin, method: 'GET', path: P.PATH_HELLO, timeoutMs: P.CALL_TIMEOUT_MS });
      hello = r.body && r.body.ok ? r.body.data : null;
      seen = identity.canonicalFingerprint(r.fingerprint);
    } catch (e) { throw rgError(e); }
    if (!hello || hello.app !== P.APP_ID || !seen) throw new AppError('SERVER_UNREACHABLE', 'That computer is not a RockGold Inventory LAN server.');
    if (!P.compatible(ver, hello)) throw new AppError('SERVER_INCOMPATIBLE', P.MESSAGES.INCOMPATIBLE, { serverVersion: hello.appVersion, thisAppVersion: ver.appVersion });
    const clientNonce = pairing.newNonce();
    const started = await pairCall(t.host, t.port, seen, P.PATH_PAIR_START, {
      v: 1, commit: pairing.commitOf(clientNonce), pcName, appVersion: ver.appVersion, schemaVersion: ver.schemaVersion
    });
    if (typeof started.requestId !== 'string' || !pairing.REQUEST_ID_RE.test(started.requestId) || typeof started.serverNonce !== 'string' || !pairing.NONCE_RE.test(started.serverNonce)) {
      throw new AppError('SERVER_UNREACHABLE', 'The server sent an unexpected answer. Check that it runs the same version of RockGold Inventory.');
    }
    // Reveal only now, after the server's nonce is fixed.
    const revealed = await pairCall(t.host, t.port, seen, P.PATH_PAIR_REVEAL, { requestId: started.requestId, clientNonce });
    const code = pairing.codeFor(seen, clientNonce, started.serverNonce);
    const expiresInMs = Math.max(0, Math.min(P.PAIR_EXPIRES_MS, Number(revealed.expiresInMs) || P.PAIR_EXPIRES_MS));
    const name = String(started.serverName || hello.serverName || '').slice(0, 100);
    pendingPairs.set(started.requestId, { host: t.host, port: t.port, fingerprint: seen, clientNonce, serverName: name, who, required });
    return { requestId: started.requestId, code, pcName, serverName: name, expiresAt: now() + expiresInMs, expiresInMs };
  }

  /** Approved: save the device credential and switch to client mode exactly like connection.useServer. */
  function finishPairing(x, d) {
    if (!validDeviceId(d.deviceId) || typeof d.deviceKey !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(d.deviceKey)) {
      throw new AppError('SERVER_UNREACHABLE', 'The server sent an unexpected answer. Start again.');
    }
    const c = { host: x.host, port: x.port, fingerprint: x.fingerprint, serverName: x.serverName, pairingCode: '', deviceId: d.deviceId, deviceKey: d.deviceKey };
    auditChange(x.who, `${x.host}:${x.port}`, `This PC now uses the LAN server "${x.serverName}" (fingerprint ${x.fingerprint}), approved on the server as device ${d.deviceId}; confirmed by ${x.who ? `${x.who.username} (${x.required})` : 'nobody (no administrator required)'}`);
    cfg = config.save(o.userData, Object.assign({}, cfg, { mode: 'client', client: c }));
    hooks.closeDatabase();
    useClient(cfg.client);
    movedFrom = null;
    scheduleReload();
    emit('mode');
    return { status: 'approved', serverName: x.serverName, reloading: true };
  }

  /** lan.pairStatus: { status: 'waiting' | 'approved' | 'denied' | 'expired' }; 'approved' switches to client mode. */
  async function pairStatus(p = {}) {
    requireNotServer();
    const id = typeof p.requestId === 'string' ? p.requestId : '';
    const x = pendingPairs.get(id);
    if (!x) return { status: 'expired' };
    let d;
    try {
      d = await pairCall(x.host, x.port, x.fingerprint, P.PATH_PAIR_STATUS, { requestId: id, clientNonce: x.clientNonce });
    } catch (e) {
      if (e && (e.code === 'PAIR_MISMATCH' || e.code === 'PAIR_EXPIRED')) pendingPairs.delete(id);
      throw e;
    }
    if (d.status === 'approved') {
      pendingPairs.delete(id);
      if (cfg.mode === 'server') throw new AppError('NOT_CLIENT', MSG_NOT_CLIENT);
      return finishPairing(x, d);
    }
    if (d.status === 'denied' || d.status === 'expired') {
      pendingPairs.delete(id);
      return { status: d.status };
    }
    return { status: 'waiting', expiresInMs: Math.max(0, Number(d.expiresInMs) || 0) };
  }

  /** lan.pairCancel: forgets the request here and cancels it on the server (best effort). */
  async function pairCancel(p = {}) {
    const id = typeof p.requestId === 'string' ? p.requestId : '';
    const x = pendingPairs.get(id);
    if (x) {
      pendingPairs.delete(id);
      try { await pairPost(x.host, x.port, x.fingerprint, P.PATH_PAIR_CANCEL, { requestId: id, clientNonce: x.clientNonce }, { timeoutMs: P.REACHABLE_TIMEOUT_MS }); } catch (e) { /* the request expires by itself */ }
    }
    return { ok: true };
  }

  /* ------------------------------------------------------------ server PC: approvals and devices (ADR 0005) */
  function requireServer() {
    if (cfg.mode !== 'server') throw new AppError('NOT_SERVER', MSG_NOT_SERVER);
  }

  const MSG_APPROVER = 'An administrator must confirm this. Enter the username and password of an administrator account.';

  /**
   * Who approves or denies: the signed-in user when that is an ADMIN, otherwise admin = { username, password } of an
   * active ADMIN, checked with the normal sign-in (same lockout, audited) and signed out again at once.
   */
  function approver(db, token, admin, what) {
    if (!db) throw new AppError('NOT_SERVER', MSG_NOT_SERVER);
    let user = null;
    if (token) { try { user = auth.authenticate(db, token); } catch (e) { user = null; } }
    if (user && user.role === ROLES.ADMIN) return { full_name: user.full_name, username: user.username };
    const username = admin && typeof admin.username === 'string' ? admin.username : '';
    const password = admin && typeof admin.password === 'string' ? admin.password : '';
    if (!username || !password) {
      // A signed-in user without the administrator role tried it: audited like any other forbidden attempt.
      if (user) audit.log(db, user, 'PERMISSION_DENIED', 'LAN', 'pairing', `Tried to ${what} a PC without the administrator role`);
      throw new AppError('FORBIDDEN', MSG_APPROVER, { adminRequired: true });
    }
    const r = auth.login(db, { username, password }); // AUTH_FAILED / ACCOUNT_LOCKED / ACCOUNT_INACTIVE; counts toward the lockout
    try {
      if (r.user.role !== ROLES.ADMIN) {
        audit.log(db, r.user, 'PERMISSION_DENIED', 'LAN', 'pairing', `Tried to ${what} a PC without the administrator role`);
        throw new AppError('FORBIDDEN', 'Only an administrator can approve or decline PCs.', { adminRequired: true });
      }
      return { full_name: r.user.full_name, username: r.user.username };
    } finally {
      auth.logout(db, r.token, 'LOGOUT');
    }
  }

  function pairingOf() {
    if (!(server && server.isRunning())) throw new AppError('PAIR_EXPIRED', P.MESSAGES.PAIR_EXPIRED);
    return server.pairing;
  }

  /** lan.pairRequests: requests waiting for an administrator. */
  function pairRequests() {
    requireServer();
    return server && server.isRunning() ? server.pairing.list() : [];
  }

  /** lan.pairApprove: creates the device. Approving the same request again returns the same device. */
  function pairApprove(p = {}, ctx = {}) {
    requireServer();
    const id = typeof p.requestId === 'string' ? p.requestId : '';
    pairingOf().get(id); // PAIR_EXPIRED / PAIR_DENIED before any password is checked
    const who = approver(ctx.db, ctx.token, p.admin, 'approve');
    const label = `${who.full_name} (${who.username})`;
    const r = pairingOf().approve(id, ({ pcName: name, ip }) => registry().add({ pcName: name, ip, approvedBy: label }));
    if (!r.again) {
      auditLocal(who, 'LAN_DEVICE_APPROVED', r.deviceId, `Approved the PC "${r.pcName}" (${r.ip}) to use this LAN server; match code ${r.code}`);
    }
    return { deviceId: r.deviceId, pcName: r.pcName };
  }

  /** lan.pairDeny */
  function pairDeny(p = {}, ctx = {}) {
    requireServer();
    const id = typeof p.requestId === 'string' ? p.requestId : '';
    pairingOf().get(id);
    const who = approver(ctx.db, ctx.token, p.admin, 'decline');
    const r = pairingOf().deny(id);
    if (!r.again) auditLocal(who, 'LAN_PAIR_DENIED', r.ip, `Declined the request to join from "${r.pcName}" (${r.ip}); match code ${r.code}`);
    return { ok: true };
  }

  /** lan.devices: the approved PCs. */
  function devicesList() {
    requireServer();
    const running = !!(server && server.isRunning());
    const t = now();
    return registry().list().map((d) => ({
      deviceId: d.deviceId, pcName: d.pcName, lastIp: d.lastIp,
      approvedAt: d.approvedAt ? fmtStamp(new Date(d.approvedAt)) : null,
      approvedBy: d.approvedBy,
      lastSeen: d.lastSeen ? fmtStamp(new Date(d.lastSeen)) : null,
      online: running && !!d.lastSeen && t - d.lastSeen <= P.ONLINE_WINDOW_MS
    }));
  }

  /** lan.removeDevice: the key stops working at once and the device's sessions end. */
  function removeDevice(p = {}, user = null) {
    requireServer();
    const id = typeof p.deviceId === 'string' ? p.deviceId : '';
    const d = registry().remove(id);
    if (!d) throw new AppError('NOT_FOUND', 'This PC is not in the list of approved PCs.');
    const ended = endDeviceSessions(id);
    if (server) server.forgetDevice(id);
    auditLocal(user, 'LAN_DEVICE_REMOVED', id, `Removed the PC "${d.pcName}" (last IP ${d.lastIp || 'unknown'}) from this LAN server; ${ended} session(s) ended`);
    recount();
    return { ok: true };
  }

  /* ------------------------------------------------------------ lan.* */
  function lanStatus() {
    const running = !!(server && server.isRunning());
    return {
      mode: cfg.mode,
      running,
      port: running ? server.port() : cfg.server.port,
      autoStart: cfg.server.autoStart,
      addresses: addresses(),
      serverName,
      fingerprint: running ? server.fingerprint() : readFingerprint(),
      clients: running ? server.clients().map((x) => ({ ip: x.ip, user: x.user, lastSeen: fmtStamp(new Date(x.lastSeen)), pcName: x.pcName || null })) : [],
      discovery: { running: !!(responder && responder.isRunning()), error: discoveryError },
      pairRequests: running ? server.pairing.list().length : 0,
      lastError
    };
  }

  /** Discovery answers only while the LAN server runs. A failure here does not stop the LAN server. */
  async function startResponder() {
    const r = discovery.createDiscoveryResponder({
      port: discoveryPort, host: discoveryHost, now,
      getInfo: () => (server && server.isRunning()
        ? { serverName, port: server.port(), fingerprint: server.fingerprint(), appVersion: ver.appVersion, schemaVersion: ver.schemaVersion }
        : null)
    });
    try {
      await r.start();
      responder = r;
      discoveryError = null;
    } catch (e) {
      discoveryError = e && e.code === 'EADDRINUSE'
        ? `UDP port ${discoveryPort} is used by another program, so other PCs cannot find this server automatically. They can still connect by typing its address.`
        : `Automatic discovery is not available: ${e && e.message ? e.message : e}`;
      console.error('[lan] discovery could not start:', discoveryError);
    }
  }

  async function listenOn(port) {
    const cert = identity.loadOrCreateCertificate(lanDir);
    const code = identity.loadOrCreatePairingCode(lanDir);
    const srv = createLanServer({
      dispatch: o.router.dispatch, keyPem: cert.keyPem, certPem: cert.certPem, fingerprint: cert.fingerprint, pairingCode: code,
      appVersion: ver.appVersion, schemaVersion: ver.schemaVersion, serverName, now,
      devices: registry(), deviceSessions,
      onActivity: recount,
      onPairPaused: (n) => auditLocal('SYSTEM', 'LAN_PAIRING_PAUSED', '', `${n} requests to join ended without a decision in 15 minutes (cancelled, dropped or expired); new requests are refused for up to 15 minutes. This can mean another computer is trying to impersonate a client PC or this server.`),
      onBlocked: (ip, n) => auditLocal('SYSTEM', 'LAN_CLIENT_BLOCKED', ip, `${n} wrong pairing codes or device keys from ${ip}; blocked for ${P.PAIRING_BLOCK_MS / 60000} minutes`)
    });
    try {
      await srv.listen(port, o.listenHost);
    } catch (e) {
      if (e && (e.code === 'EADDRINUSE' || e.code === 'EACCES')) {
        throw new AppError('PORT_IN_USE', `Port ${port} is already used by another program on this PC. Choose another port and click Start LAN server again.`);
      }
      throw e;
    }
    server = srv;
    lastError = null;
    await startResponder();
    // The connected count also drops with time alone.
    countTimer = setInterval(recount, 30 * 1000);
    if (countTimer.unref) countTimer.unref();
  }

  /** "Start LAN server": listens now and remembers mode "server". */
  async function startServer(p = {}, user = null) {
    if (cfg.mode === 'client') throw new AppError('NOT_AVAILABLE_ON_CLIENT', MSG_IS_CLIENT);
    const port = p.port === undefined || p.port === null || p.port === '' ? cfg.server.port : config.validPort(p.port);
    if (!port) throw new AppError('VALIDATION', 'The port must be a number from 1024 to 65535 (default 4500).');
    const autoStart = p.autoStart === undefined ? cfg.server.autoStart : p.autoStart !== false;
    if (server && server.isRunning() && server.port() !== port) await stopListener();
    const started = !(server && server.isRunning());
    if (started) await listenOn(port);
    const wasServer = cfg.mode === 'server';
    cfg = config.save(o.userData, Object.assign({}, cfg, { mode: 'server', server: { port, autoStart } }));
    auditLocal(user, wasServer ? 'LAN_SERVER_UPDATE' : 'LAN_SERVER_START', String(port), `Port ${port}; start automatically: ${autoStart ? 'yes' : 'no'}`);
    if (started) emit('start');
    else if (!wasServer) emit('mode');
    return lanStatus();
  }

  async function stopListener() {
    const srv = server;
    const udp = responder;
    server = null;
    responder = null;
    if (countTimer) { clearInterval(countTimer); countTimer = null; }
    clientCount = 0;
    if (udp) await udp.close();
    if (srv) await srv.close();
    return !!srv;
  }

  /** "Stop LAN server": stops listening and returns this PC to Offline mode. */
  async function stopServer(user = null) {
    if (cfg.mode === 'client') throw new AppError('NOT_AVAILABLE_ON_CLIENT', MSG_IS_CLIENT);
    await stopListener();
    cfg = config.save(o.userData, Object.assign({}, cfg, { mode: 'offline' }));
    auditLocal(user, 'LAN_SERVER_STOP', '', 'LAN server stopped; this PC is in Offline mode');
    emit('stop');
    return lanStatus();
  }

  /** "New pairing code": every client must pair again. */
  function newPairingCode(user = null) {
    if (cfg.mode === 'client') throw new AppError('NOT_AVAILABLE_ON_CLIENT', MSG_IS_CLIENT);
    const code = identity.rotatePairingCode(lanDir);
    if (server) server.setPairingCode(code);
    auditLocal(user, 'LAN_PAIRING_CODE', '', 'New pairing code; all client PCs must connect again');
    return { pairingCode: code };
  }

  /** The current pairing code (admin, "Show" / "Copy" on Settings → Network). null before the first start. */
  function lanPairingCode() {
    if (cfg.mode === 'client') throw new AppError('NOT_AVAILABLE_ON_CLIENT', MSG_IS_CLIENT);
    return { pairingCode: readPairingCode() };
  }

  /** At launch: start listening when the PC is a LAN server with "Start automatically" on. Never throws. */
  async function autoStart() {
    if (cfg.mode !== 'server' || !cfg.server.autoStart) return false;
    try {
      await listenOn(cfg.server.port);
      emit('start');
      return true;
    } catch (e) {
      lastError = e && e.message ? e.message : String(e);
      console.error('[lan] the LAN server could not start:', lastError);
      return false;
    }
  }

  /** Clients seen within `ms` (used for the close warning). */
  const recentClients = (ms) => (server ? server.recentClients(ms) : []);

  async function shutdown() {
    if (await stopListener()) emit('stop');
  }

  return {
    init, mode, isClient, connectionInfo, testConnection, useServer, useOffline,
    changeRequires, lanStatus, lanPairingCode, startServer, stopServer, newPairingCode, autoStart, recentClients, shutdown,
    onChange,
    discover, pairStart, pairStatus, pairCancel,
    pairRequests, pairApprove, pairDeny, devicesList, removeDevice,
    /** For tests and diagnostics. */
    _server: () => server,
    _responder: () => responder,
    _rediscover: rediscover
  };
}

module.exports = { createNetMode };
