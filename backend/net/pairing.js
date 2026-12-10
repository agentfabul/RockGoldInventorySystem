'use strict';
/**
 * Approve-on-server pairing (ADR 0005): the shared crypto, and the server's in-memory request store.
 *
 * Commit-then-reveal, so a man-in-the-middle cannot grind nonces to make the two 6-digit codes match:
 *   1. client -> start   { commit = SHA-256(clientNonce) }     server -> { requestId, serverNonce }
 *   2. client -> reveal  { requestId, clientNonce }            server checks SHA-256(clientNonce) = commit (else PAIR_MISMATCH)
 *   3. both show code = 6 digits of SHA-256(fingerprint ‖ clientNonce ‖ serverNonce), the client using the
 *      fingerprint of the certificate it actually saw (pinned for the rest of pairing).
 *   4. an administrator on the server compares the codes and approves (or denies)
 *   5. client -> status  { requestId, clientNonce }            server -> { status: "approved", deviceId, deviceKey } once
 * The server shows a request (and its code) only after step 2. The client commits before it learns serverNonce and
 * reveals only after, so neither side can choose its nonce after seeing the other's.
 *
 * Limits: at most 1 pending request per IP, 5 in total, 10 starts per IP per 15 minutes (PAIR_BUSY); a request
 * expires 3 minutes after its start, and one that is not revealed within 15 s frees its slot. Nothing here accepts
 * credentials; approval happens on the server PC (backend/net/mode.js).
 *
 * Silent tries: the requester reveals last, so it knows the server's code before the administrator sees anything and
 * can drop (cancel, or never reveal) a request whose code does not match the one shown on a client it is
 * impersonating, then try again with a new serverNonce. Per-IP limits do not stop that (a LAN host can use many
 * addresses, e.g. IPv6), so requests that end without an administrator's decision are also counted over all IPs:
 * at most PAIR_MAX_ABANDONED per 15 minutes, then PAIR_BUSY (o.onPaused is called once per window, for the audit log).
 * That keeps a man-in-the-middle's chance near PAIR_MAX_ABANDONED / 10^6 per 15 minutes.
 */
const crypto = require('crypto');
const { AppError } = require('../services/util');
const { normalizeFingerprint } = require('./identity');
const P = require('./protocol');

const NONCE_RE = /^[A-Za-z0-9_-]{43}$/; // 32 bytes, base64url
const REQUEST_ID_RE = /^[A-Za-z0-9_-]{22}$/; // 16 bytes, base64url

const sha256 = (b) => crypto.createHash('sha256').update(b).digest();

function newNonce() {
  return crypto.randomBytes(32).toString('base64url');
}

/** base64url(SHA-256(clientNonce bytes)). */
function commitOf(clientNonce) {
  return sha256(Buffer.from(String(clientNonce), 'base64url')).toString('base64url');
}

/** The 6-digit match code: SHA-256(fingerprint (32 bytes) ‖ clientNonce (32) ‖ serverNonce (32)), first 4 bytes mod 10^6. */
function codeFor(fingerprint, clientNonce, serverNonce) {
  const fp = Buffer.from(normalizeFingerprint(fingerprint), 'hex');
  if (fp.length !== 32) throw new Error('codeFor: bad fingerprint');
  const d = sha256(Buffer.concat([fp, Buffer.from(clientNonce, 'base64url'), Buffer.from(serverNonce, 'base64url')]));
  return String(d.readUInt32BE(0) % 1000000).padStart(6, '0');
}

/** A client-supplied PC name: printable characters only, spaces collapsed, at most 40 characters. */
function sanitizePcName(v) {
  const s = String(typeof v === 'string' ? v : '').normalize('NFC')
    .replace(/\s+/g, ' ')
    .replace(/[\p{Cc}\p{Cf}\p{Co}\p{Cs}\p{Cn}\p{Zl}\p{Zp}]/gu, '')
    .replace(/ {2,}/g, ' ')
    .trim();
  const out = [...s].slice(0, P.PC_NAME_MAX).join('').trim();
  return out || 'Unnamed PC';
}

function safeEqualB64(a, b) {
  const x = Buffer.from(String(a || ''), 'base64url');
  const y = Buffer.from(String(b || ''), 'base64url');
  if (x.length !== 32 || y.length !== 32) {
    crypto.timingSafeEqual(Buffer.alloc(32), Buffer.alloc(32));
    return false;
  }
  return crypto.timingSafeEqual(x, y);
}

const err = (code, message) => new AppError(code, message);
const expired = () => err('PAIR_EXPIRED', P.MESSAGES.PAIR_EXPIRED);

/**
 * Server-side store of pairing requests (one per running LAN server).
 * @param o.fingerprint, o.serverName, o.appVersion, o.schemaVersion   this server
 * @param o.now        () => ms
 * @param o.onRequest  () => void   a request became visible to the administrator (optional)
 * @param o.onPaused   (abandoned) => void   new requests are refused because too many ended without a decision
 *                     (called once per 15-minute window; optional, for the audit log)
 */
function createPairingStore(o) {
  const now = o.now || (() => Date.now());
  const requests = new Map(); // requestId -> request
  const starts = new Map(); // ip -> [start times within the window]
  let abandoned = []; // times when a request ended without an administrator's decision (all IPs)
  let pausedAt = null; // start of the abandoned window already reported through onPaused

  const isPending = (r) => r.state === 'started' || r.state === 'waiting';

  /** Removes a request; one still pending (no decision yet) counts as abandoned. */
  function drop(r, t = now()) {
    requests.delete(r.requestId);
    if (isPending(r)) abandoned.push(t);
  }

  function prune() {
    const t = now();
    for (const r of [...requests.values()]) {
      if (t >= r.expiresAt || (r.state === 'started' && t >= r.revealBy)) drop(r, t);
    }
    for (const [ip, list] of starts) {
      const keep = list.filter((s) => t - s < P.PAIR_STARTS_WINDOW_MS);
      if (keep.length) starts.set(ip, keep); else starts.delete(ip);
    }
    abandoned = abandoned.filter((s) => t - s < P.PAIR_STARTS_WINDOW_MS);
    if (pausedAt !== null && t - pausedAt >= P.PAIR_STARTS_WINDOW_MS) pausedAt = null;
  }

  /** Step 1. Returns { requestId, serverNonce, serverName, expiresInMs }. */
  function start(ip, body) {
    if (!body || body.v !== 1 || typeof body.commit !== 'string' || !NONCE_RE.test(body.commit)) throw err('VALIDATION', 'Invalid request.');
    const theirs = { appVersion: String(body.appVersion || '').slice(0, 20), schemaVersion: Number(body.schemaVersion) };
    if (!P.compatible(theirs, o)) throw err('SERVER_INCOMPATIBLE', P.MESSAGES.INCOMPATIBLE);
    prune();
    const mine = starts.get(ip) || [];
    if (mine.length >= P.PAIR_MAX_STARTS_PER_IP) throw err('PAIR_BUSY', P.MESSAGES.PAIR_BUSY_RATE);
    const pending = [...requests.values()].filter(isPending);
    if (pending.filter((r) => r.ip === ip).length >= P.PAIR_MAX_PENDING_PER_IP) throw err('PAIR_BUSY', P.MESSAGES.PAIR_BUSY_IP);
    if (pending.length >= P.PAIR_MAX_PENDING) throw err('PAIR_BUSY', P.MESSAGES.PAIR_BUSY_TOTAL);
    if (abandoned.length >= P.PAIR_MAX_ABANDONED) {
      if (pausedAt === null) {
        pausedAt = now();
        try { if (o.onPaused) o.onPaused(abandoned.length); } catch (e) { console.error('[lan] onPaused failed', e); }
      }
      throw err('PAIR_BUSY', P.MESSAGES.PAIR_BUSY_ABANDONED);
    }
    const t = now();
    starts.set(ip, mine.concat(t));
    let requestId;
    do { requestId = crypto.randomBytes(16).toString('base64url'); } while (requests.has(requestId));
    const r = {
      requestId, ip, pcName: sanitizePcName(body.pcName), commit: body.commit, serverNonce: newNonce(), clientNonce: null, code: null,
      state: 'started', requestedAt: t, revealBy: t + P.PAIR_REVEAL_MS, expiresAt: t + P.PAIR_EXPIRES_MS, device: null
    };
    requests.set(requestId, r);
    return { requestId, serverNonce: r.serverNonce, serverName: o.serverName, expiresInMs: r.expiresAt - t };
  }

  function find(body) {
    prune();
    const id = body && typeof body.requestId === 'string' && REQUEST_ID_RE.test(body.requestId) ? body.requestId : null;
    return id ? requests.get(id) || null : null;
  }

  /** The caller must hold clientNonce (status, cancel). */
  function holder(r, body) {
    const n = body && typeof body.clientNonce === 'string' && NONCE_RE.test(body.clientNonce) ? body.clientNonce : '';
    if (!n || !safeEqualB64(commitOf(n), r.commit)) throw err('PAIR_MISMATCH', P.MESSAGES.PAIR_MISMATCH);
  }

  /** Step 2: the commit check. Returns { status: 'waiting', expiresInMs }. */
  function reveal(ip, body) {
    const r = find(body);
    if (!r || r.state !== 'started' || r.ip !== ip) throw expired();
    const n = typeof body.clientNonce === 'string' && NONCE_RE.test(body.clientNonce) ? body.clientNonce : '';
    if (!n || !safeEqualB64(commitOf(n), r.commit)) {
      drop(r); // a failed check ends the request
      throw err('PAIR_MISMATCH', P.MESSAGES.PAIR_MISMATCH);
    }
    r.clientNonce = n;
    r.code = codeFor(o.fingerprint, n, r.serverNonce);
    r.state = 'waiting';
    try { if (o.onRequest) o.onRequest(); } catch (e) { console.error('[lan] onRequest failed', e); }
    return { status: 'waiting', expiresInMs: r.expiresAt - now() };
  }

  /** Step 5 (polled). The device key is handed out once, then the request is gone. */
  function status(ip, body) {
    const r = find(body);
    if (!r) return { status: 'expired' };
    holder(r, body);
    if (r.state === 'approved') {
      requests.delete(r.requestId);
      return { status: 'approved', deviceId: r.device.deviceId, deviceKey: r.device.deviceKey };
    }
    if (r.state === 'denied') return { status: 'denied' };
    return { status: 'waiting', expiresInMs: Math.max(0, r.expiresAt - now()) };
  }

  function cancel(ip, body) {
    const r = find(body);
    if (!r) return { cancelled: true };
    holder(r, body);
    drop(r);
    return { cancelled: true };
  }

  /** Requests waiting for the administrator, oldest first. */
  function list() {
    prune();
    return [...requests.values()].filter((r) => r.state === 'waiting').sort((a, b) => a.requestedAt - b.requestedAt)
      .map((r) => ({ requestId: r.requestId, pcName: r.pcName, ip: r.ip, code: r.code, requestedAt: r.requestedAt, expiresAt: r.expiresAt }));
  }

  /** A waiting request (for checks before asking for an administrator). Throws PAIR_EXPIRED / PAIR_DENIED. */
  function get(requestId) {
    const r = find({ requestId });
    if (!r || r.state === 'started') throw expired();
    if (r.state === 'denied') throw err('PAIR_DENIED', P.MESSAGES.PAIR_DENIED);
    return { requestId: r.requestId, pcName: r.pcName, ip: r.ip, code: r.code, state: r.state, device: r.device ? { deviceId: r.device.deviceId } : null };
  }

  /**
   * Approves a waiting request: createDevice({ pcName, ip }) -> { deviceId, deviceKey } makes the device.
   * Approving the same request again returns the same device (no second device). Returns { deviceId, pcName, ip, code, again }.
   */
  function approve(requestId, createDevice) {
    const r = find({ requestId });
    if (!r || r.state === 'started') throw expired();
    if (r.state === 'denied') throw err('PAIR_DENIED', P.MESSAGES.PAIR_DENIED);
    if (r.state === 'approved') return { deviceId: r.device.deviceId, pcName: r.pcName, ip: r.ip, code: r.code, again: true };
    const d = createDevice({ pcName: r.pcName, ip: r.ip });
    r.device = { deviceId: d.deviceId, deviceKey: d.deviceKey };
    r.state = 'approved';
    r.expiresAt = Math.max(r.expiresAt, now() + 60 * 1000); // time for the client's next status poll
    return { deviceId: d.deviceId, pcName: r.pcName, ip: r.ip, code: r.code, again: false };
  }

  /** Denies a waiting request (denying it again is fine). Returns { pcName, ip, code, again }. */
  function deny(requestId) {
    const r = find({ requestId });
    if (!r || r.state === 'started') throw expired();
    if (r.state === 'approved') throw err('VALIDATION', 'This request was already approved. Remove the PC from the list of approved PCs instead.');
    const again = r.state === 'denied';
    r.state = 'denied';
    return { pcName: r.pcName, ip: r.ip, code: r.code, again };
  }

  return { start, reveal, status, cancel, list, get, approve, deny, _size: () => requests.size };
}

module.exports = { createPairingStore, codeFor, commitOf, newNonce, sanitizePcName, NONCE_RE, REQUEST_ID_RE };
