'use strict';
/**
 * LAN client (ADR 0004): forwards router actions from a client PC to the LAN server.
 *
 * Certificate pinning: the server uses a self-signed certificate, so normal chain validation
 * cannot succeed. Each request first opens the TLS connection itself, and on 'secureConnect'
 * (before a single byte of the request is written) compares the server certificate's SHA-256
 * fingerprint with the one pinned at pairing. A mismatch destroys the socket and returns
 * SERVER_CERT_CHANGED. Pinning fails closed: request() refuses to connect without a well-formed pin
 * unless the caller passes allowUnpinned: true, which only probe() does ("Test connection"); it sends
 * nothing secret, reads /rg/hello and reports the fingerprint for the user to check.
 *
 * call() never throws; it resolves to a router-shaped response { ok, data | error }.
 * An approved device (ADR 0005) authenticates with X-RG-Device; it is sent only after the pin check, like everything else.
 */
const tls = require('tls');
const http = require('http');
const { pairingProof, canonicalFingerprint } = require('./identity');
const { deviceHeader } = require('./devices');
const P = require('./protocol');

function hostPort(host, port) {
  return `${String(host).includes(':') ? `[${host}]` : host}:${port}`;
}

function unreachable(host, port, timedOut) {
  return {
    code: 'SERVER_UNREACHABLE',
    message: timedOut
      ? `The server at ${hostPort(host, port)} did not answer in time. Check that the server PC is on and RockGold Inventory is open. If you were saving, check the result before trying again; sending the same form again will not post it twice.`
      : `Cannot reach the server at ${hostPort(host, port)}. Check that the server PC is on and RockGold Inventory is open.`
  };
}

function certChanged(host, port) {
  return {
    code: 'SERVER_CERT_CHANGED',
    message: `The server at ${hostPort(host, port)} is not using the security certificate this PC was paired with. `
      + 'If the server was reinstalled or reset, connect this PC again from the Connection dialog and check that the fingerprint matches the server screen. '
      + 'If nobody changed the server, do not continue and tell your administrator.'
  };
}

/**
 * One HTTPS request over a pinned TLS connection.
 * Resolves { status, body (parsed JSON or null), fingerprint } or rejects with an Error whose
 * .rg is a { code, message } error object.
 */
function request({ host, port, pin, allowUnpinned = false, method, path, headers = {}, body, maxBodyBytes = P.MAX_BODY_BYTES, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const pinned = pin === null || pin === undefined ? null : canonicalFingerprint(pin);
    if (!pinned && !(allowUnpinned === true && (pin === null || pin === undefined))) {
      reject(Object.assign(new Error('no valid pin'), { rg: certChanged(host, port) }));
      return;
    }
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body), 'utf8');
    if (payload && payload.length > maxBodyBytes) {
      reject(Object.assign(new Error('request too large'), { rg: { code: 'VALIDATION', message: P.MESSAGES.TOO_LARGE } }));
      return;
    }
    let done = false;
    let socket = null;
    let sent = false; // true once the request may have reached the server (after the pin check)
    const finish = (err, val) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (err) { err.sent = sent; if (socket) socket.destroy(); reject(err); } else resolve(val);
    };
    const timer = setTimeout(() => finish(Object.assign(new Error('timeout'), { rg: unreachable(host, port, true) })), timeoutMs);
    try {
      // Pinning replaces CA validation (self-signed); see the module comment. No data is sent before the pin check.
      socket = tls.connect({ host, port, rejectUnauthorized: false, minVersion: 'TLSv1.2', ALPNProtocols: ['http/1.1'] });
    } catch (e) {
      finish(Object.assign(e, { rg: unreachable(host, port) }));
      return;
    }
    socket.once('error', (e) => finish(Object.assign(e, { rg: unreachable(host, port) })));
    socket.once('secureConnect', () => {
      const cert = socket.getPeerCertificate();
      const fp = cert && cert.fingerprint256 ? cert.fingerprint256 : '';
      if (!fp || (pinned && canonicalFingerprint(fp) !== pinned)) {
        finish(Object.assign(new Error('certificate mismatch'), { rg: certChanged(host, port), fingerprint: fp }));
        return;
      }
      sent = true;
      const h = Object.assign({}, headers, payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {});
      // No `agent` option: with agent:false Node makes a fresh Agent that ignores createConnection and opens plain TCP.
      const req = http.request({ method, path, host, port, headers: h, createConnection: () => socket }, (res) => {
        const chunks = [];
        let size = 0;
        res.on('data', (c) => {
          size += c.length;
          if (size > P.MAX_RESPONSE_BYTES) { finish(Object.assign(new Error('response too large'), { rg: { code: 'INTERNAL', message: 'The server sent too much data.' } })); return; }
          chunks.push(c);
        });
        res.on('end', () => {
          let parsed = null;
          try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch (e) { parsed = null; }
          finish(null, { status: res.statusCode, headers: res.headers, body: parsed, fingerprint: fp });
          socket.destroy();
        });
        res.on('error', (e) => finish(Object.assign(e, { rg: unreachable(host, port) })));
      });
      req.on('error', (e) => finish(Object.assign(e, { rg: unreachable(host, port) })));
      req.end(payload || undefined);
    });
  });
}

function isResponse(b) {
  return b && typeof b === 'object' && typeof b.ok === 'boolean' && (b.ok || (b.error && typeof b.error.code === 'string'));
}

/**
 * Reads /rg/hello without a pin and without sending any secret.
 * Resolves { hello, fingerprint } or rejects with err.rg.
 */
async function probe(host, port, { timeoutMs = P.CALL_TIMEOUT_MS } = {}) {
  const r = await request({ host, port, pin: null, allowUnpinned: true, method: 'GET', path: P.PATH_HELLO, timeoutMs });
  const h = r.body && r.body.ok && r.body.data;
  if (!h || h.app !== P.APP_ID) {
    throw Object.assign(new Error('not a server'), { rg: { code: 'SERVER_UNREACHABLE', message: `The computer at ${hostPort(host, port)} is not a RockGold Inventory LAN server.` } });
  }
  return { hello: h, fingerprint: r.fingerprint };
}

/**
 * @param cfg { host, port, fingerprint, deviceId?, deviceKey?, pairingCode? }   the saved client settings.
 *            An approved device (ADR 0005) sends X-RG-Device; otherwise the 1.3.0 pairing proof is sent.
 * @param ver { appVersion, schemaVersion }   this PC's versions
 */
function createLanClient(cfg, ver) {
  const credential = cfg.deviceId && cfg.deviceKey
    ? { [P.HEADER_DEVICE]: deviceHeader(cfg.deviceId, cfg.deviceKey) }
    : { [P.HEADER_PAIRING]: pairingProof(cfg.pairingCode, cfg.fingerprint) };

  /**
   * Sends one action. Never throws. Resolves { res, sent }: `sent` is false only when the request certainly
   * never reached the server (no TLS connection to the pinned certificate), so it is safe to send it elsewhere.
   */
  async function callDetailed(action, payload, token, { timeoutMs } = {}) {
    try {
      const r = await request({
        host: cfg.host, port: cfg.port, pin: cfg.fingerprint, method: 'POST', path: P.PATH_CALL,
        headers: Object.assign({}, credential, { [P.HEADER_VERSION]: String(ver.appVersion), [P.HEADER_SCHEMA]: String(ver.schemaVersion), [P.HEADER_ACTION]: action }),
        body: { action, payload: payload || {}, token: token || null },
        maxBodyBytes: P.bodyLimitFor(action),
        timeoutMs: timeoutMs || P.timeoutFor(action)
      });
      if (isResponse(r.body)) return { res: r.body, sent: true };
      return { res: { ok: false, error: { code: 'SERVER_UNREACHABLE', message: `The server at ${hostPort(cfg.host, cfg.port)} sent an unexpected answer (HTTP ${r.status}).` } }, sent: true };
    } catch (e) {
      return { res: { ok: false, error: e.rg || unreachable(cfg.host, cfg.port) }, sent: e.sent !== false };
    }
  }

  /** Sends one action. Never throws; resolves to a router-shaped response. */
  async function call(action, payload, token, opts) {
    return (await callDetailed(action, payload, token, opts)).res;
  }

  return { call, callDetailed, host: cfg.host, port: cfg.port, fingerprint: cfg.fingerprint, paired: cfg.deviceId && cfg.deviceKey ? 'device' : 'code' };
}

/**
 * One pairing request (POST /rg/pair/*) pinned to `pin`. Resolves the parsed { ok, data | error } answer, or
 * rejects with err.rg for transport problems (unreachable, certificate mismatch, not a server).
 */
async function pairPost(host, port, pin, path, body, { timeoutMs = P.CALL_TIMEOUT_MS } = {}) {
  const r = await request({ host, port, pin, method: 'POST', path, body, maxBodyBytes: P.MAX_PAIR_BODY_BYTES, timeoutMs });
  if (isResponse(r.body)) return r.body;
  throw Object.assign(new Error('unexpected answer'), {
    rg: { code: 'SERVER_UNREACHABLE', message: `The server at ${hostPort(host, port)} sent an unexpected answer (HTTP ${r.status}). Check that it runs the same version of RockGold Inventory.` }
  });
}

module.exports = { createLanClient, probe, request, pairPost, hostPort };
