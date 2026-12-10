'use strict';
/**
 * The PC's connection mode, stored in userData/network.json (outside the database, so it
 * works before a database exists and is not part of backups):
 *
 *   { mode: "offline" | "server" | "client",
 *     server: { port, autoStart },
 *     client: { host, port, fingerprint, serverName, pairingCode, deviceId, deviceKey } }
 *
 * A client is paired either as an approved device (deviceId + deviceKey, ADR 0005) or with the 1.3.0
 * pairing code. The file is written with mode 0600 (it holds the client's credential).
 * A missing or damaged file means Offline (the default, same as before LAN mode).
 */
const fs = require('fs');
const path = require('path');
const net = require('net');
const { isPrivateAddress } = require('./ipFilter');
const { canonicalFingerprint } = require('./identity');
const { validDeviceId, validDeviceKey } = require('./devices');

const DEFAULT_PORT = 4500;
const MODES = ['offline', 'server', 'client'];

function file(userData) {
  return path.join(userData, 'network.json');
}

function defaults() {
  return { mode: 'offline', server: { port: DEFAULT_PORT, autoStart: true }, client: null };
}

function validPort(v) {
  const n = Number(v);
  return Number.isInteger(n) && n >= 1024 && n <= 65535 ? n : null;
}

/** A host the client may connect to: an IP literal on a private network (LAN only). */
function validHost(v) {
  const h = String(v || '').trim().replace(/^\[(.*)\]$/, '$1');
  return h.length <= 64 && net.isIP(h) && isPrivateAddress(h) ? h : null;
}

function cleanClient(c) {
  if (!c || typeof c !== 'object') return null;
  const host = validHost(c.host);
  const port = validPort(c.port);
  if (!host || !port) return null;
  const device = validDeviceId(c.deviceId) && validDeviceKey(c.deviceKey);
  return {
    host, port,
    fingerprint: canonicalFingerprint(c.fingerprint) || '', // strict format; anything else = not paired
    pairingCode: typeof c.pairingCode === 'string' ? c.pairingCode.slice(0, 64) : '',
    serverName: typeof c.serverName === 'string' ? c.serverName.slice(0, 100) : '',
    deviceId: device ? c.deviceId : '',
    deviceKey: device ? c.deviceKey : ''
  };
}

/** How the saved client is paired: 'device' (approved on the server), 'code' (1.3.0 pairing code) or null. */
function pairedBy(c) {
  if (!c || !c.fingerprint) return null;
  if (c.deviceId && c.deviceKey) return 'device';
  return c.pairingCode ? 'code' : null;
}

/** Reads network.json. Never throws: anything invalid falls back to Offline. */
function load(userData) {
  const out = defaults();
  let j = null;
  try { j = JSON.parse(fs.readFileSync(file(userData), 'utf8')); } catch (e) { return out; }
  if (!j || typeof j !== 'object') return out;
  if (j.server && typeof j.server === 'object') {
    out.server.port = validPort(j.server.port) || DEFAULT_PORT;
    out.server.autoStart = j.server.autoStart !== false;
  }
  out.client = cleanClient(j.client);
  out.mode = MODES.includes(j.mode) ? j.mode : 'offline';
  // Client mode needs a complete, pinned server entry; otherwise start Offline.
  if (out.mode === 'client' && !pairedBy(out.client)) out.mode = 'offline';
  return out;
}

/** Writes network.json atomically. */
function save(userData, cfg) {
  fs.mkdirSync(userData, { recursive: true });
  const data = {
    mode: MODES.includes(cfg.mode) ? cfg.mode : 'offline',
    server: { port: validPort(cfg.server && cfg.server.port) || DEFAULT_PORT, autoStart: !(cfg.server && cfg.server.autoStart === false) },
    client: cfg.client ? cleanClient(cfg.client) : null
  };
  const tmp = `${file(userData)}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file(userData));
  return data;
}

module.exports = { load, save, file, defaults, validPort, validHost, pairedBy, DEFAULT_PORT };
