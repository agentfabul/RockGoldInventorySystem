'use strict';
/**
 * Approved client PCs (ADR 0005): userData/lan/devices.json on the server PC, never in backups.
 *
 *   { version: 1,
 *     devices: [{ deviceId, keyHash, pcName, lastIp, approvedAt, approvedBy, lastSeen }],
 *     removed: [{ deviceId, removedAt }] }
 *
 * - The device key is 32 random bytes, given to the client once (pairing.js). Only its SHA-256 (hex) is stored.
 * - Times are epoch milliseconds in the file; the API formats them.
 * - Removed device IDs are remembered (newest 500) so their next request gets DEVICE_REMOVED instead of a
 *   generic failure, without counting toward the wrong-credentials block.
 * - Written like the other private LAN files: temporary file with mode 0600, then rename (identity.writePrivate).
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { writePrivate } = require('./identity');
const { AppError } = require('../services/util');

const DEVICE_ID_RE = /^[A-Za-z0-9_-]{12}$/;
const DEVICE_KEY_RE = /^[A-Za-z0-9_-]{43}$/; // 32 bytes, base64url without padding
const MAX_DEVICES = 1000;
const MAX_REMOVED = 500;
const LAST_SEEN_WRITE_MS = 10 * 60 * 1000; // lastSeen is written at most every 10 minutes per device

const sha256hex = (b) => crypto.createHash('sha256').update(b).digest('hex');

function hashEquals(aHex, bHex) {
  const a = Buffer.from(String(aHex || ''), 'hex');
  const b = Buffer.from(String(bHex || ''), 'hex');
  if (a.length !== 32 || b.length !== 32) {
    crypto.timingSafeEqual(Buffer.alloc(32), Buffer.alloc(32));
    return false;
  }
  return crypto.timingSafeEqual(a, b);
}

/** Splits the X-RG-Device header "v1.<deviceId>.<deviceKey>". Returns { deviceId, deviceKey } or null. */
function parseDeviceHeader(v) {
  const m = /^v1\.([A-Za-z0-9_-]{12})\.([A-Za-z0-9_-]{43})$/.exec(String(v || ''));
  return m ? { deviceId: m[1], deviceKey: m[2] } : null;
}

function deviceHeader(deviceId, deviceKey) {
  return `v1.${deviceId}.${deviceKey}`;
}

const validDeviceId = (v) => typeof v === 'string' && DEVICE_ID_RE.test(v);
const validDeviceKey = (v) => typeof v === 'string' && DEVICE_KEY_RE.test(v);

function str(v, max) {
  return typeof v === 'string' ? v.slice(0, max) : '';
}
function num(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * @param lanDir   userData/lan
 * @param o.now    () => ms   clock for tests
 */
function createDeviceRegistry(lanDir, o = {}) {
  const now = o.now || (() => Date.now());
  const file = path.join(lanDir, 'devices.json');
  const devices = new Map(); // deviceId -> record
  const removed = new Map(); // deviceId -> removedAt
  const written = new Map(); // deviceId -> { lastSeen, lastIp } as last written

  function load() {
    let j = null;
    try { j = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return; } // missing or damaged: no devices
    if (!j || typeof j !== 'object') return;
    for (const d of Array.isArray(j.devices) ? j.devices : []) {
      if (!d || !validDeviceId(d.deviceId) || !/^[0-9a-f]{64}$/.test(String(d.keyHash))) continue;
      const rec = {
        deviceId: d.deviceId, keyHash: d.keyHash, pcName: str(d.pcName, 40), lastIp: str(d.lastIp, 64),
        approvedAt: num(d.approvedAt), approvedBy: str(d.approvedBy, 200), lastSeen: num(d.lastSeen)
      };
      devices.set(rec.deviceId, rec);
      written.set(rec.deviceId, { lastSeen: rec.lastSeen, lastIp: rec.lastIp });
    }
    for (const r of Array.isArray(j.removed) ? j.removed : []) {
      if (r && validDeviceId(r.deviceId) && !devices.has(r.deviceId)) removed.set(r.deviceId, num(r.removedAt));
    }
  }

  function save() {
    fs.mkdirSync(lanDir, { recursive: true });
    while (removed.size > MAX_REMOVED) removed.delete(removed.keys().next().value);
    const data = {
      version: 1,
      devices: [...devices.values()],
      removed: [...removed.entries()].map(([deviceId, removedAt]) => ({ deviceId, removedAt }))
    };
    writePrivate(file, JSON.stringify(data, null, 2));
    for (const d of devices.values()) written.set(d.deviceId, { lastSeen: d.lastSeen, lastIp: d.lastIp });
  }

  load();

  /** A new approved device. Returns { deviceId, deviceKey, pcName } (the key is never stored or shown again). */
  function add({ pcName, ip, approvedBy }) {
    if (devices.size >= MAX_DEVICES) throw new AppError('PAIR_BUSY', `At most ${MAX_DEVICES} PCs can be approved. Remove PCs that are no longer used (Settings → Network).`);
    let deviceId;
    do { deviceId = crypto.randomBytes(9).toString('base64url'); } while (devices.has(deviceId) || removed.has(deviceId));
    const key = crypto.randomBytes(32);
    const t = now();
    devices.set(deviceId, {
      deviceId, keyHash: sha256hex(key), pcName: str(pcName, 40), lastIp: str(ip, 64),
      approvedAt: t, approvedBy: str(approvedBy, 200), lastSeen: null
    });
    save();
    return { deviceId, deviceKey: key.toString('base64url'), pcName: str(pcName, 40) };
  }

  /**
   * Checks a device credential. Returns 'ok' | 'removed' (a device that was removed: tell it so) |
   * 'invalid' (unknown ID or wrong key: counts as a wrong credential).
   */
  function check(deviceId, deviceKey) {
    const d = validDeviceId(deviceId) ? devices.get(deviceId) : null;
    const given = validDeviceKey(deviceKey) ? sha256hex(Buffer.from(deviceKey, 'base64url')) : '';
    const ok = hashEquals(given, d ? d.keyHash : '0'.repeat(64)); // always one comparison
    if (d && ok) return 'ok';
    if (!d && validDeviceId(deviceId) && removed.has(deviceId)) return 'removed';
    return 'invalid';
  }

  /** Records that the device was just seen from ip (written to disk at most every 10 minutes, or when the IP changes). */
  function touch(deviceId, ip) {
    const d = devices.get(deviceId);
    if (!d) return;
    d.lastSeen = now();
    d.lastIp = str(ip, 64);
    const w = written.get(deviceId) || {};
    if (w.lastIp !== d.lastIp || !w.lastSeen || d.lastSeen - w.lastSeen >= LAST_SEEN_WRITE_MS) {
      try { save(); } catch (e) { console.error('[lan] could not save devices.json', e.message); }
    }
  }

  /** Removes a device at once. Returns its public record, or null when there is no such device. */
  function remove(deviceId) {
    const d = validDeviceId(deviceId) ? devices.get(deviceId) : null;
    if (!d) return null;
    devices.delete(deviceId);
    written.delete(deviceId);
    removed.set(deviceId, now());
    save();
    return publicRecord(d);
  }

  function publicRecord(d) {
    return { deviceId: d.deviceId, pcName: d.pcName, lastIp: d.lastIp, approvedAt: d.approvedAt, approvedBy: d.approvedBy, lastSeen: d.lastSeen };
  }

  return {
    add, check, touch, remove,
    get: (deviceId) => (devices.has(deviceId) ? publicRecord(devices.get(deviceId)) : null),
    /** Approved devices, most recently seen first (no key hashes). */
    list: () => [...devices.values()].map(publicRecord).sort((a, b) => (b.lastSeen || 0) - (a.lastSeen || 0)),
    file: () => file
  };
}

module.exports = { createDeviceRegistry, parseDeviceHeader, deviceHeader, validDeviceId, validDeviceKey, DEVICE_ID_RE };
