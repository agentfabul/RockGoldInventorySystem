'use strict';
/**
 * The PC's connection mode (ADR 0004): Offline, LAN server or LAN client.
 *
 * One instance lives in the Electron main process (electron/main.js). It
 *   - reads userData/network.json at launch (init) and, in client mode, points the router at the server,
 *   - starts the LAN server at launch when mode is "server" and autoStart is on (autoStart),
 *   - backs the connection.* and lan.* actions (backend/api/net-actions.js).
 * Offline mode never creates a listener.
 *
 * hooks (provided by main.js; stubs in tests):
 *   openDatabase()   open this PC's database (client -> offline)
 *   closeDatabase()  close it (offline -> client)
 *   reloadWindow()   reload the UI after a mode switch
 */
const fs = require('fs');
const os = require('os');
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
const { createLanClient, probe, request } = require('./lanClient');
const { isPrivateAddress } = require('./ipFilter');
const P = require('./protocol');

const MSG_IS_SERVER = 'This PC is the LAN server. Stop the LAN server first (Settings → Network → Stop LAN server).';
const MSG_IS_CLIENT = 'This PC is connected to a LAN server. Switch it to Offline first (Connection on the sign-in screen).';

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
 */
function createNetMode(o) {
  const hooks = Object.assign({ openDatabase() {}, closeDatabase() {}, reloadWindow() {} }, o.hooks || {});
  const ver = { appVersion: o.appVersion, schemaVersion: o.schemaVersion };
  const lanDir = path.join(o.userData, 'lan');
  const dbPath = o.dbPath || path.join(o.userData, 'data', 'canteen.db');
  const serverName = String(o.serverName || os.hostname() || 'Server').slice(0, 100);
  const reloadDelay = o.reloadDelayMs === undefined ? 300 : o.reloadDelayMs;
  let cfg = config.defaults();
  let client = null;
  let server = null;
  let lastError = null;

  function auditLocal(user, action, entityId, details) {
    try { if (connection.isOpen()) audit.log(connection.get(), user, action, 'LAN', entityId, details); } catch (e) { console.error('[lan] audit failed', e); }
  }

  function useClient(c) {
    client = createLanClient(c, ver);
    o.router.setTransport({ isClient: true, forward: (action, payload, token) => client.call(action, payload, token) });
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
  async function connectionInfo() {
    const c = cfg.client;
    return {
      mode: cfg.mode,
      appVersion: ver.appVersion,
      schemaVersion: ver.schemaVersion,
      changeRequires: await changeRequires(),
      server: cfg.mode === 'server' ? { running: !!(server && server.isRunning()), port: server ? server.port() : cfg.server.port } : null,
      client: c ? { host: c.host, port: c.port, serverName: c.serverName, fingerprint: c.fingerprint || '' } : null
    };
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
    scheduleReload();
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
    // Keep the address for next time, but forget the pairing code and the pinned certificate.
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
    scheduleReload();
    return { mode: 'offline', reloading: true };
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
      clients: running ? server.clients().map((x) => ({ ip: x.ip, user: x.user, lastSeen: fmtStamp(new Date(x.lastSeen)) })) : [],
      lastError
    };
  }

  async function listenOn(port) {
    const cert = identity.loadOrCreateCertificate(lanDir);
    const code = identity.loadOrCreatePairingCode(lanDir);
    const srv = createLanServer({
      dispatch: o.router.dispatch, keyPem: cert.keyPem, certPem: cert.certPem, fingerprint: cert.fingerprint, pairingCode: code,
      appVersion: ver.appVersion, schemaVersion: ver.schemaVersion, serverName,
      onBlocked: (ip, n) => auditLocal('SYSTEM', 'LAN_CLIENT_BLOCKED', ip, `${n} wrong pairing codes from ${ip}; blocked for ${P.PAIRING_BLOCK_MS / 60000} minutes`)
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
  }

  /** "Start LAN server": listens now and remembers mode "server". */
  async function startServer(p = {}, user = null) {
    if (cfg.mode === 'client') throw new AppError('NOT_AVAILABLE_ON_CLIENT', MSG_IS_CLIENT);
    const port = p.port === undefined || p.port === null || p.port === '' ? cfg.server.port : config.validPort(p.port);
    if (!port) throw new AppError('VALIDATION', 'The port must be a number from 1024 to 65535 (default 4500).');
    const autoStart = p.autoStart === undefined ? cfg.server.autoStart : p.autoStart !== false;
    if (server && server.isRunning() && server.port() !== port) await stopListener();
    if (!(server && server.isRunning())) await listenOn(port);
    const wasServer = cfg.mode === 'server';
    cfg = config.save(o.userData, Object.assign({}, cfg, { mode: 'server', server: { port, autoStart } }));
    auditLocal(user, wasServer ? 'LAN_SERVER_UPDATE' : 'LAN_SERVER_START', String(port), `Port ${port}; start automatically: ${autoStart ? 'yes' : 'no'}`);
    return lanStatus();
  }

  async function stopListener() {
    const srv = server;
    server = null;
    if (srv) await srv.close();
  }

  /** "Stop LAN server": stops listening and returns this PC to Offline mode. */
  async function stopServer(user = null) {
    if (cfg.mode === 'client') throw new AppError('NOT_AVAILABLE_ON_CLIENT', MSG_IS_CLIENT);
    await stopListener();
    cfg = config.save(o.userData, Object.assign({}, cfg, { mode: 'offline' }));
    auditLocal(user, 'LAN_SERVER_STOP', '', 'LAN server stopped; this PC is in Offline mode');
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
    await stopListener();
  }

  return {
    init, mode, isClient, connectionInfo, testConnection, useServer, useOffline,
    changeRequires, lanStatus, lanPairingCode, startServer, stopServer, newPairingCode, autoStart, recentClients, shutdown,
    /** For tests and diagnostics. */
    _server: () => server
  };
}

module.exports = { createNetMode };
