'use strict';
/**
 * LAN server discovery over UDP (ADR 0005 decision 1), IPv4 only.
 *
 * Discovery only says "a server is here": the answer has the public facts of GET /rg/hello (name, port,
 * certificate fingerprint, versions), never a secret, and it grants nothing. A client still pins the
 * certificate over TLS before it sends anything, and pairing is approved on the server PC.
 *
 *   query  = "RGDQ1" + 16-byte nonce, zero-padded to at least 400 bytes (at most 1200)
 *   answer = "RGDA1" + JSON { app, n (the query's nonce), name, port, fp (64 hex), v (appVersion), s (schemaVersion) }
 *
 * Responder (server PC, only while the LAN server runs): answers only private source addresses (ipFilter) from
 * ephemeral ports (>= 1024), never a broadcast address of this PC's networks,
 * at most 20 answers per source IP and 300 in total per 10 s, and an answer is never longer than its query
 * (so it cannot be used to amplify traffic).
 * discover() (client PC): sends one query to 255.255.255.255 and to each LAN interface's directed broadcast
 * (Windows sends 255.255.255.255 out of one interface only), collects answers for timeoutMs and dedups by fingerprint.
 */
const os = require('os');
const net = require('net');
const dgram = require('dgram');
const crypto = require('crypto');
const { isPrivateAddress, normalize } = require('./ipFilter');
const { canonicalFingerprint, normalizeFingerprint } = require('./identity');
const P = require('./protocol');

const QUERY_MAGIC = Buffer.from(P.DISCOVERY_QUERY_MAGIC, 'latin1');
const REPLY_MAGIC = Buffer.from(P.DISCOVERY_REPLY_MAGIC, 'latin1');
const NONCE_BYTES = 16;
const NAME_MAX = 40;

/** A padded discovery query. */
function buildQuery(nonce = crypto.randomBytes(NONCE_BYTES), size = P.DISCOVERY_MIN_REQUEST) {
  const buf = Buffer.alloc(Math.max(size, P.DISCOVERY_MIN_REQUEST));
  QUERY_MAGIC.copy(buf, 0);
  nonce.copy(buf, QUERY_MAGIC.length);
  return buf;
}

/** The query's nonce (base64url), or null when it is not a valid query. */
function parseQuery(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < P.DISCOVERY_MIN_REQUEST || buf.length > P.DISCOVERY_MAX_REQUEST) return null;
  if (!buf.subarray(0, QUERY_MAGIC.length).equals(QUERY_MAGIC)) return null;
  return buf.subarray(QUERY_MAGIC.length, QUERY_MAGIC.length + NONCE_BYTES).toString('base64url');
}

function cleanName(v, max = NAME_MAX) {
  const s = String(typeof v === 'string' ? v : '').replace(/\s+/g, ' ').replace(/[\p{Cc}\p{Cf}\p{Co}\p{Cs}\p{Cn}\p{Zl}\p{Zp}]/gu, '').replace(/ {2,}/g, ' ').trim();
  return [...s].slice(0, max).join('');
}

/** The answer to a query of `maxBytes` bytes, or null when it cannot fit. */
function buildReply(info, nonce, maxBytes) {
  let name = cleanName(info.serverName);
  for (;;) {
    const json = JSON.stringify({
      app: P.APP_ID, n: nonce, name, port: info.port, fp: normalizeFingerprint(info.fingerprint),
      v: String(info.appVersion || '').slice(0, 20), s: Number(info.schemaVersion) || 0
    });
    const buf = Buffer.concat([REPLY_MAGIC, Buffer.from(json, 'utf8')]);
    if (buf.length <= maxBytes) return buf;
    if (!name) return null;
    name = [...name].slice(0, Math.max(0, [...name].length - 8)).join('');
  }
}

// Same range as config.validPort: a LAN server never uses a port below 1024, and a client must be able to save it.
const validPort = (v) => Number.isInteger(v) && v >= 1024 && v <= 65535;

/** A server entry from an answer, or null. `host` is the answer's source address. */
function parseReply(buf, nonce, host) {
  if (!Buffer.isBuffer(buf) || buf.length > P.DISCOVERY_MAX_REQUEST || !buf.subarray(0, REPLY_MAGIC.length).equals(REPLY_MAGIC)) return null;
  let j;
  try { j = JSON.parse(buf.subarray(REPLY_MAGIC.length).toString('utf8')); } catch (e) { return null; }
  if (!j || typeof j !== 'object' || j.app !== P.APP_ID || j.n !== nonce) return null;
  const fingerprint = canonicalFingerprint(typeof j.fp === 'string' ? j.fp : '');
  const h = normalize(host);
  if (!fingerprint || !validPort(j.port) || !net.isIPv4(h) || !isPrivateAddress(h)) return null;
  return {
    name: cleanName(j.name) || h, host: h, port: j.port, fingerprint,
    appVersion: String(typeof j.v === 'string' ? j.v : '').slice(0, 20), schemaVersion: Number(j.s) || null
  };
}

/**
 * IPv4 broadcast addresses to query: 255.255.255.255 and the directed broadcast of each private,
 * non-internal interface (address | ~netmask). @param ifaces  os.networkInterfaces() (injectable for tests)
 */
function broadcastTargets(ifaces = os.networkInterfaces()) {
  const out = ['255.255.255.255'];
  for (const list of Object.values(ifaces || {})) {
    for (const a of list || []) {
      if (!a || (a.family !== 'IPv4' && a.family !== 4) || a.internal || !isPrivateAddress(a.address) || !net.isIPv4(a.netmask || '')) continue;
      const ip = a.address.split('.').map(Number);
      const mask = a.netmask.split('.').map(Number);
      if (mask.every((m) => m === 255)) continue; // a /32 has no broadcast
      const b = ip.map((x, i) => (x | (~mask[i] & 255)) >>> 0).join('.');
      if (!out.includes(b)) out.push(b);
    }
  }
  return out;
}

/**
 * The server side. getInfo() -> { serverName, port, fingerprint, appVersion, schemaVersion } or null (not serving).
 * @param o.port   UDP port (default 4501; tests use 0)
 * @param o.host   bind address (default 0.0.0.0)
 * @param o.now    () => ms
 * @param o.interfaces  () => os.networkInterfaces()-shaped object (tests), to recognize this PC's broadcast addresses
 *
 * Spoofed sources: a UDP source address and port can be forged, so the answer is sent only to an ephemeral source
 * port (>= 1024: never port 0, which makes dgram's send() throw, nor a well-known service port) and never to a
 * broadcast address of this PC's networks (one answer must not go to every PC on the network).
 */
function createDiscoveryResponder(o) {
  const now = o.now || (() => Date.now());
  const perIp = new Map(); // ip -> { start, count }
  let total = { start: 0, count: 0 };
  let sock = null;
  let boundPort = null;
  let bcast = { at: -Infinity, set: new Set() };

  /** This PC's directed broadcast addresses (re-read at most every 30 s). */
  function isBroadcast(ip) {
    const t = now();
    if (t - bcast.at >= 30 * 1000 || t < bcast.at) {
      let ifaces = {};
      try { ifaces = o.interfaces ? o.interfaces() : os.networkInterfaces(); } catch (e) { ifaces = {}; }
      bcast = { at: t, set: new Set(broadcastTargets(ifaces)) };
    }
    return bcast.set.has(ip);
  }

  function allow(ip) {
    const t = now();
    if (t - total.start >= P.DISCOVERY_RATE_WINDOW_MS) total = { start: t, count: 0 };
    if (total.count >= P.DISCOVERY_RATE_TOTAL) return false;
    let e = perIp.get(ip);
    if (!e || t - e.start >= P.DISCOVERY_RATE_WINDOW_MS) {
      if (perIp.size >= 5000) for (const [k, v] of perIp) if (t - v.start >= P.DISCOVERY_RATE_WINDOW_MS) perIp.delete(k);
      if (perIp.size >= 5000) perIp.delete(perIp.keys().next().value);
      e = { start: t, count: 0 };
      perIp.set(ip, e);
    }
    if (e.count >= P.DISCOVERY_RATE_PER_IP) return false;
    e.count += 1;
    total.count += 1;
    return true;
  }

  /** The answer to send for one datagram, or null to stay silent. Pure apart from the rate counters. */
  function handle(msg, rinfo) {
    const ip = normalize(rinfo && rinfo.address);
    const port = rinfo && rinfo.port;
    if (!net.isIPv4(ip) || !isPrivateAddress(ip)) return null;
    if (!Number.isInteger(port) || port < P.DISCOVERY_MIN_SOURCE_PORT || port > 65535) return null;
    const nonce = parseQuery(msg);
    if (!nonce) return null;
    const info = o.getInfo();
    if (!info) return null;
    if (isBroadcast(ip)) return null;
    if (!allow(ip)) return null;
    return buildReply(info, nonce, msg.length);
  }

  /** One datagram on socket s: answers it or stays silent. Never throws (a throw here would reach the main process). */
  function onMessage(s, msg, rinfo) {
    try {
      const reply = handle(msg, rinfo);
      if (reply) s.send(reply, rinfo.port, normalize(rinfo.address), () => {});
    } catch (e) {
      console.error('[lan] discovery failed', e && e.message ? e.message : e);
    }
  }

  function start() {
    if (sock) return Promise.resolve({ port: boundPort });
    return new Promise((resolve, reject) => {
      const s = dgram.createSocket({ type: 'udp4', reuseAddr: false });
      const onErr = (e) => { try { s.close(); } catch (x) { /* ignore */ } reject(e); };
      s.once('error', onErr);
      s.on('message', (msg, rinfo) => onMessage(s, msg, rinfo));
      s.bind({ port: o.port === undefined ? P.DISCOVERY_PORT : o.port, address: o.host || '0.0.0.0', exclusive: true }, () => {
        s.removeListener('error', onErr);
        s.on('error', (e) => console.error('[lan] discovery socket error', e.message));
        sock = s;
        boundPort = s.address().port;
        resolve({ port: boundPort });
      });
    });
  }

  function close() {
    if (!sock) return Promise.resolve();
    const s = sock;
    sock = null;
    boundPort = null;
    return new Promise((resolve) => { try { s.close(() => resolve()); } catch (e) { resolve(); } });
  }

  return { start, close, handle, isRunning: () => !!sock, port: () => boundPort, _onMessage: onMessage };
}

/**
 * The client side: lists the LAN servers that answer within timeoutMs, one entry per fingerprint
 * (the first answer wins). Never throws for network problems; an unusable network gives [].
 * @param o.port       UDP port to query (default 4501)
 * @param o.targets    addresses to send to (default broadcastTargets())
 * @param o.timeoutMs  how long to collect answers
 */
function discover(o = {}) {
  const port = o.port === undefined ? P.DISCOVERY_PORT : o.port;
  const targets = Array.isArray(o.targets) ? o.targets : broadcastTargets();
  const timeoutMs = Math.max(50, Number(o.timeoutMs) || P.DISCOVERY_DEFAULT_TIMEOUT_MS);
  const nonceBuf = crypto.randomBytes(NONCE_BYTES);
  const nonce = nonceBuf.toString('base64url');
  const query = buildQuery(nonceBuf);
  return new Promise((resolve) => {
    const found = new Map(); // fingerprint -> entry
    let s;
    try { s = dgram.createSocket({ type: 'udp4' }); } catch (e) { resolve([]); return; }
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { s.close(); } catch (e) { /* ignore */ }
      resolve([...found.values()]);
    };
    const timer = setTimeout(finish, timeoutMs);
    s.on('error', (e) => { console.error('[lan] discovery error', e.message); finish(); });
    s.on('message', (msg, rinfo) => {
      const entry = parseReply(msg, nonce, rinfo.address);
      if (entry && !found.has(entry.fingerprint) && found.size < P.DISCOVERY_MAX_RESULTS) found.set(entry.fingerprint, entry);
    });
    s.bind(0, () => {
      try { s.setBroadcast(true); } catch (e) { /* sending to a unicast address still works */ }
      for (const t of targets) {
        if (!net.isIPv4(String(t))) continue;
        try { s.send(query, port, t, () => {}); } catch (e) { /* e.g. no route: skip this target */ }
      }
    });
  });
}

module.exports = { createDiscoveryResponder, discover, broadcastTargets, buildQuery, parseQuery, buildReply, parseReply };
