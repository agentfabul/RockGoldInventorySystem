'use strict';
/**
 * LAN server (ADR 0004): HTTPS in the Electron main process of the server PC.
 *
 *   GET  /rg/hello  public facts for "Test connection" (no secrets)
 *   POST /rg/call   { action, payload, token } with the pairing proof header -> router.dispatch(...)
 *
 *   POST /rg/pair/start|reveal|status|cancel   approve-on-server pairing (ADR 0005, see pairing.js and protocol.js)
 *
 * Every call goes through the same router.dispatch with meta.remote = { ip }, so roles, the
 * canteen/warehouse lock, transactions, idempotency and the audit log behave exactly as on the
 * server PC. The router refuses `local` and `serverOnly` actions from remote callers.
 *
 * Who may call (/rg/call):
 * - an approved device: X-RG-Device "v1.<deviceId>.<deviceKey>" checked against lan/devices.json (only key hashes
 *   are stored). A removed device gets DEVICE_REMOVED; an unknown ID or wrong key also counts as a wrong credential.
 * - otherwise (1.3.0 fallback) the pairing-code proof in X-RG-Pairing.
 * Sessions are tied to the device that signed in: a token made through device A is refused from anywhere else,
 * and removing a device ends its sessions (o.deviceSessions, kept by mode.js).
 *
 * Hardening:
 * - on the raw TCP connection: private source addresses only, blocked IPs dropped, at most 8 connections per IP;
 *   TLS handshake and request headers must arrive within 10 s
 * - credentials on every call (constant time); 10 wrong pairing proofs / device keys from one IP -> blocked for
 *   15 minutes (audited)
 * - pairing endpoints take no credentials: JSON only, 4 KiB bodies, limits in pairing.js (PAIR_BUSY)
 * - JSON only; body limit 1 MiB, 41 MiB only for import.preview (named in X-RG-Action, which must match the
 *   body); at most 100 MiB of bodies in flight across all requests; 120 s request timeout
 * - no CORS headers, 404 for anything else. Which actions are reachable at all is decided by the router's
 *   remote allowlist (backend/api/router.js REMOTE_ACTIONS).
 */
const https = require('https');
const crypto = require('crypto');
const { isPrivateAddress, normalize } = require('./ipFilter');
const { pairingProof, proofMatches } = require('./identity');
const { parseDeviceHeader } = require('./devices');
const { createPairingStore } = require('./pairing');
const { AppError } = require('../services/util');
const P = require('./protocol');

const PAIR_STATUS = { VALIDATION: 400, PAIR_BUSY: 429, PAIR_MISMATCH: 403, PAIR_EXPIRED: 404, PAIR_DENIED: 403, SERVER_INCOMPATIBLE: 409 };

const JSON_HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  Connection: 'close'
};

function send(res, status, body) {
  if (res.headersSent || res.destroyed) return;
  const text = JSON.stringify(body);
  res.writeHead(status, Object.assign({ 'Content-Length': Buffer.byteLength(text) }, JSON_HEADERS));
  res.end(text);
}

function fail(res, status, code, message, details) {
  send(res, status, { ok: false, error: details ? { code, message, details } : { code, message } });
}

const tokenKey = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');

/**
 * @param o.dispatch       (action, payload, meta) => Promise<response>   normally router.dispatch
 * @param o.keyPem, o.certPem, o.fingerprint   TLS identity (identity.loadOrCreateCertificate)
 * @param o.pairingCode    current pairing code
 * @param o.appVersion, o.schemaVersion, o.serverName
 * @param o.onBlocked      (ip, failures) => void   called when an IP gets blocked (audit)
 * @param o.devices        device registry (devices.js createDeviceRegistry); without it only the pairing code works
 * @param o.deviceSessions { bind(token, deviceId), unbind(token), deviceOf(token) }   sessions made through a device (optional)
 * @param o.onActivity     () => void   after every served call (client count for net.onChange; optional)
 * @param o.onPairRequest  () => void   a pairing request is now waiting for the administrator (optional)
 * @param o.onPairPaused   (abandoned) => void   pairing refuses new requests after too many dropped ones (audit; optional)
 * @param o.now            () => ms   clock for tests
 */
function createLanServer(o) {
  const now = o.now || (() => Date.now());
  let expectedProof = pairingProof(o.pairingCode, o.fingerprint);
  const failures = new Map(); // ip -> { count, blockedUntil }
  const clients = new Map(); // ip -> { ip, user, lastSeen, pcName }
  const pairing = createPairingStore({
    fingerprint: o.fingerprint, serverName: o.serverName, appVersion: o.appVersion, schemaVersion: o.schemaVersion, now, onRequest: o.onPairRequest,
    onPaused: o.onPairPaused
  });
  const ds = o.deviceSessions || null;
  const tokenUsers = new Map(); // sha256(token) -> username
  const sockets = new Set();
  const perIp = new Map(); // ip -> open connections
  let inflight = 0; // request body bytes being received, all requests
  let server = null;
  let boundPort = null;

  function hello() {
    return { app: P.APP_ID, appVersion: o.appVersion, schemaVersion: o.schemaVersion, serverName: o.serverName, fingerprint: o.fingerprint };
  }

  function blockedFor(ip) {
    const f = failures.get(ip);
    if (!f || !f.blockedUntil) return 0;
    const left = f.blockedUntil - now();
    if (left <= 0) { failures.delete(ip); return 0; }
    return left;
  }

  function recordFailure(ip) {
    if (failures.size > 5000) for (const [k, v] of failures) if (!v.blockedUntil || v.blockedUntil < now()) failures.delete(k);
    const f = failures.get(ip) || { count: 0, blockedUntil: 0 };
    f.count += 1;
    if (f.count >= P.MAX_PAIRING_FAILURES) {
      f.blockedUntil = now() + P.PAIRING_BLOCK_MS;
      try { if (o.onBlocked) o.onBlocked(ip, f.count); } catch (e) { console.error('[lan] could not audit block', e); }
      f.count = 0;
      failures.set(ip, f);
      return true;
    }
    failures.set(ip, f);
    return false;
  }

  function learnUser(action, token, res) {
    if (!res) return;
    if (res.ok && res.data && (action === 'auth.login' || action === 'setup.complete') && res.data.token && res.data.user) {
      if (tokenUsers.size > 2000) tokenUsers.delete(tokenUsers.keys().next().value);
      tokenUsers.set(tokenKey(res.data.token), res.data.user.username);
    } else if (res.ok && res.data && action === 'auth.me' && token && res.data.user) {
      tokenUsers.set(tokenKey(token), res.data.user.username);
    } else if (token && (action === 'auth.logout' || action === 'auth.lock' || (!res.ok && res.error && res.error.code === 'SESSION_EXPIRED'))) {
      tokenUsers.delete(tokenKey(token));
    }
  }

  function seen(ip, action, token, res, device) {
    learnUser(action, token, res);
    const prev = clients.get(ip);
    let user = token ? tokenUsers.get(tokenKey(token)) || null : null;
    if (res && res.ok && res.data && res.data.user && (action === 'auth.login' || action === 'setup.complete')) user = res.data.user.username;
    if (action === 'auth.logout' || action === 'auth.lock') user = null;
    else if (!user && prev && token) user = prev.user;
    let pcName = null;
    if (device && o.devices) { const d = o.devices.get(device); pcName = d ? d.pcName : null; }
    clients.delete(ip); // keep the map in "least recently seen first" order
    clients.set(ip, { ip, user, lastSeen: now(), pcName, deviceId: device || null });
    if (clients.size > 500) clients.delete(clients.keys().next().value);
  }

  /** Sessions made through a device stay with that device (removing it ends them, see mode.js). */
  function trackSession(device, action, token, res) {
    if (!ds) return;
    if (res && res.ok && res.data && res.data.token && action === 'auth.login' && device) ds.bind(res.data.token, device);
    else if (token && (action === 'auth.logout' || action === 'auth.lock' || (res && !res.ok && res.error && res.error.code === 'SESSION_EXPIRED'))) ds.unbind(token);
  }

  /**
   * Checks the caller's credentials. Returns { device: deviceId | null } or sends the refusal and returns null.
   * An approved device (X-RG-Device) is checked first; the 1.3.0 pairing proof is the fallback.
   */
  function authenticateCall(req, res, ip) {
    const devHeader = req.headers[P.HEADER_DEVICE];
    if (devHeader !== undefined) {
      const parsed = parseDeviceHeader(devHeader);
      const verdict = parsed && o.devices ? o.devices.check(parsed.deviceId, parsed.deviceKey) : 'invalid';
      if (verdict === 'ok') {
        failures.delete(ip);
        o.devices.touch(parsed.deviceId, ip);
        return { device: parsed.deviceId };
      }
      if (verdict === 'invalid' && recordFailure(ip)) { fail(res, 429, 'PAIRING_FAILED', P.MESSAGES.BLOCKED); return null; }
      fail(res, 403, 'DEVICE_REMOVED', P.MESSAGES.DEVICE_REMOVED);
      return null;
    }
    if (!proofMatches(req.headers[P.HEADER_PAIRING], expectedProof)) {
      if (recordFailure(ip)) fail(res, 429, 'PAIRING_FAILED', P.MESSAGES.BLOCKED);
      else fail(res, 403, 'PAIRING_FAILED', P.MESSAGES.PAIRING_FAILED);
      return null;
    }
    failures.delete(ip);
    return { device: null };
  }

  function readJson(req, limit) {
    return new Promise((resolve, reject) => {
      const len = Number(req.headers['content-length'] || 0);
      if (len > limit) { reject(Object.assign(new Error('too large'), { status: 413 })); return; }
      const chunks = [];
      let size = 0;
      let released = false;
      const release = () => { if (!released) { released = true; inflight -= size; } };
      const stop = (status) => { release(); chunks.length = 0; reject(Object.assign(new Error('refused'), { status })); req.destroy(); };
      req.on('data', (c) => {
        if (released) return;
        if (size + c.length > limit) { stop(413); return; }
        if (inflight + c.length > P.MAX_INFLIGHT_BYTES) { stop(503); return; }
        size += c.length;
        inflight += c.length;
        chunks.push(c);
      });
      req.on('end', () => {
        if (released) return;
        const text = Buffer.concat(chunks).toString('utf8');
        release();
        try { resolve(JSON.parse(text)); } catch (e) { reject(Object.assign(new Error('bad json'), { status: 400 })); }
      });
      req.on('close', release);
      req.on('error', (e) => { release(); reject(e); });
    });
  }

  async function handleCall(req, res, ip) {
    const left = blockedFor(ip);
    if (left) return fail(res, 429, 'PAIRING_FAILED', P.MESSAGES.BLOCKED);
    if (!/^application\/json\b/i.test(String(req.headers['content-type'] || ''))) return fail(res, 415, 'VALIDATION', 'JSON requests only.');
    const who = authenticateCall(req, res, ip);
    if (!who) return undefined;
    const theirs = { appVersion: String(req.headers[P.HEADER_VERSION] || ''), schemaVersion: Number(req.headers[P.HEADER_SCHEMA]) };
    if (!P.compatible(theirs, hello())) {
      return fail(res, 409, 'SERVER_INCOMPATIBLE', P.MESSAGES.INCOMPATIBLE,
        { serverVersion: o.appVersion, serverSchema: o.schemaVersion, clientVersion: theirs.appVersion, clientSchema: theirs.schemaVersion || null });
    }
    const headerAction = String(req.headers[P.HEADER_ACTION] || '');
    if (!/^[A-Za-z0-9_.]{1,64}$/.test(headerAction)) return fail(res, 400, 'VALIDATION', 'Invalid request.');
    let body;
    try { body = await readJson(req, P.bodyLimitFor(headerAction)); } catch (e) {
      if (e.status === 413) return fail(res, 413, 'VALIDATION', P.MESSAGES.TOO_LARGE);
      if (e.status === 503) return fail(res, 503, 'SERVER_BUSY', P.MESSAGES.BUSY);
      return fail(res, 400, 'VALIDATION', 'Invalid request.');
    }
    if (!body || typeof body !== 'object' || Array.isArray(body) || body.action !== headerAction) {
      return fail(res, 400, 'VALIDATION', 'Invalid request.');
    }
    const token = typeof body.token === 'string' && body.token.length <= 256 ? body.token : null;
    const payload = body.payload && typeof body.payload === 'object' && !Array.isArray(body.payload) ? body.payload : {};
    let out;
    const owner = token && ds ? ds.deviceOf(token) : null;
    if (owner && owner !== who.device) {
      // A session made through one device is never accepted from another PC (or through the pairing code).
      out = { ok: false, error: { code: 'SESSION_EXPIRED', message: 'Your session has ended. Please sign in again.' } };
      seen(ip, body.action, null, out, who.device);
      return send(res, 200, out);
    }
    try {
      out = await o.dispatch(body.action, payload, { token, remote: { ip }, extra: {} });
    } catch (e) {
      console.error('[lan] dispatch failed', e);
      out = { ok: false, error: { code: 'INTERNAL', message: 'An unexpected error occurred on the server. Nothing was saved. Please try again.' } };
    }
    trackSession(who.device, body.action, token, out);
    seen(ip, body.action, token, out, who.device);
    try { if (o.onActivity) o.onActivity(); } catch (e) { console.error('[lan] onActivity failed', e); }
    return send(res, 200, out);
  }

  /** POST /rg/pair/*: no credentials; the limits are in pairing.js. */
  async function handlePair(req, res, ip, url) {
    if (blockedFor(ip)) return fail(res, 429, 'PAIRING_FAILED', P.MESSAGES.BLOCKED);
    if (!/^application\/json\b/i.test(String(req.headers['content-type'] || ''))) return fail(res, 415, 'VALIDATION', 'JSON requests only.');
    let body;
    try { body = await readJson(req, P.MAX_PAIR_BODY_BYTES); } catch (e) {
      if (e.status === 413) return fail(res, 413, 'VALIDATION', 'Invalid request.');
      if (e.status === 503) return fail(res, 503, 'SERVER_BUSY', P.MESSAGES.BUSY);
      return fail(res, 400, 'VALIDATION', 'Invalid request.');
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return fail(res, 400, 'VALIDATION', 'Invalid request.');
    const op = { [P.PATH_PAIR_START]: pairing.start, [P.PATH_PAIR_REVEAL]: pairing.reveal, [P.PATH_PAIR_STATUS]: pairing.status, [P.PATH_PAIR_CANCEL]: pairing.cancel }[url];
    try {
      return send(res, 200, { ok: true, data: op(ip, body) });
    } catch (e) {
      if (e instanceof AppError) return fail(res, PAIR_STATUS[e.code] || 400, e.code, e.message);
      throw e;
    }
  }

  async function onRequest(req, res) {
    const ip = normalize(req.socket.remoteAddress);
    if (!isPrivateAddress(ip)) { req.socket.destroy(); return; }
    const url = String(req.url || '').split('?')[0];
    try {
      if (req.method === 'GET' && url === P.PATH_HELLO) return send(res, 200, { ok: true, data: hello() });
      if (req.method === 'POST' && url === P.PATH_CALL) return await handleCall(req, res, ip);
      if (req.method === 'POST' && P.PAIR_PATHS.includes(url)) return await handlePair(req, res, ip, url);
      return fail(res, 404, 'NOT_FOUND', 'Not found.');
    } catch (e) {
      console.error('[lan] request failed', e);
      return fail(res, 500, 'INTERNAL', 'An unexpected error occurred on the server.');
    }
  }

  /** Starts listening. host defaults to all interfaces (IPv6 dual-stack, falling back to IPv4). */
  function listen(port, host) {
    if (server) return Promise.resolve({ port: boundPort });
    const srv = https.createServer({ key: o.keyPem, cert: o.certPem, minVersion: 'TLSv1.2', handshakeTimeout: P.HANDSHAKE_TIMEOUT_MS }, onRequest);
    srv.requestTimeout = P.REQUEST_TIMEOUT_MS;
    srv.headersTimeout = P.HEADERS_TIMEOUT_MS;
    srv.keepAliveTimeout = 5000;
    srv.maxHeadersCount = 50;
    srv.maxConnections = 64;
    srv.setTimeout(P.REQUEST_TIMEOUT_MS, (sock) => sock.destroy());
    // Before the TLS handshake: LAN only, blocked IPs dropped, at most 8 connections per IP.
    srv.on('connection', (sock) => {
      const ip = normalize(sock.remoteAddress);
      if (!isPrivateAddress(ip) || blockedFor(ip) || (perIp.get(ip) || 0) >= P.MAX_CONNECTIONS_PER_IP) { sock.destroy(); return; }
      perIp.set(ip, (perIp.get(ip) || 0) + 1);
      sockets.add(sock);
      sock.on('close', () => {
        sockets.delete(sock);
        const n = (perIp.get(ip) || 1) - 1;
        if (n > 0) perIp.set(ip, n); else perIp.delete(ip);
      });
    });
    srv.on('clientError', (err, sock) => { try { sock.destroy(); } catch (e) { /* ignore */ } });
    srv.on('tlsClientError', () => { /* bad handshakes are dropped */ });
    const tryListen = (h) => new Promise((resolve, reject) => {
      const onErr = (e) => { srv.removeListener('listening', onOk); reject(e); };
      const onOk = () => { srv.removeListener('error', onErr); resolve(); };
      srv.once('error', onErr);
      srv.once('listening', onOk);
      srv.listen({ port, host: h, ipv6Only: false, exclusive: true });
    });
    const start = host ? tryListen(host) : tryListen('::').catch((e) => {
      if (e && (e.code === 'EAFNOSUPPORT' || e.code === 'EADDRNOTAVAIL')) return tryListen('0.0.0.0');
      throw e;
    });
    return start.then(() => {
      server = srv;
      boundPort = srv.address().port;
      srv.on('error', (e) => console.error('[lan] server error', e));
      return { port: boundPort };
    });
  }

  function close() {
    if (!server) return Promise.resolve();
    const srv = server;
    server = null;
    boundPort = null;
    return new Promise((resolve) => {
      srv.close(() => resolve());
      for (const s of sockets) s.destroy();
      sockets.clear();
    });
  }

  return {
    listen,
    close,
    isRunning: () => !!server,
    port: () => boundPort,
    fingerprint: () => o.fingerprint,
    /** For tests: open connections per IP and body bytes in flight. */
    _load: () => ({ perIp: Object.fromEntries(perIp), inflight }),
    setPairingCode(code) { expectedProof = pairingProof(code, o.fingerprint); },
    /** Connected clients, most recent first: [{ ip, user, lastSeen (ms), pcName, deviceId }]. */
    clients: () => [...clients.values()].sort((a, b) => b.lastSeen - a.lastSeen).map((c) => Object.assign({}, c)),
    recentClients: (ms) => [...clients.values()].filter((c) => now() - c.lastSeen <= ms).map((c) => Object.assign({}, c)),
    /** Forgets a removed device's client entries (lan.status, client count). */
    forgetDevice(deviceId) { for (const [ip, c] of clients) if (c.deviceId === deviceId) clients.delete(ip); },
    /** Pairing requests (approve-on-server): list, get, approve, deny. */
    pairing: { list: pairing.list, get: pairing.get, approve: pairing.approve, deny: pairing.deny }
  };
}

module.exports = { createLanServer };
