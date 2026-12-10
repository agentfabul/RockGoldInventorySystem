'use strict';
/**
 * LAN server identity, stored in userData/lan/ (never in backups):
 *   key.pem / cert.pem  self-signed TLS certificate (ECDSA P-256, SHA-256), made on first server start
 *   pairing.json        the pairing code clients must know (1.3.0 path)
 *   devices.json        approved devices (ADR 0005, see devices.js), written with writePrivate as well
 *
 * The certificate is built with Node's crypto only (a small DER encoder below), so there is
 * no extra dependency and it works the same under Electron's BoringSSL.
 * Clients pin the certificate's SHA-256 fingerprint (see lanClient.js).
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

/* ------------------------------------------------------------ minimal DER */
function derLen(n) {
  if (n < 0x80) return Buffer.from([n]);
  const bytes = [];
  while (n > 0) { bytes.unshift(n & 0xff); n >>= 8; }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}
function tlv(tag, content) {
  return Buffer.concat([Buffer.from([tag]), derLen(content.length), content]);
}
const seq = (...items) => tlv(0x30, Buffer.concat(items));
const set = (...items) => tlv(0x31, Buffer.concat(items));
const ctx = (n, content) => tlv(0xa0 + n, content);
const octets = (b) => tlv(0x04, b);
const bool = (v) => tlv(0x01, Buffer.from([v ? 0xff : 0x00]));
const utf8 = (s) => tlv(0x0c, Buffer.from(s, 'utf8'));
function intBytes(b) {
  let i = 0;
  while (i < b.length - 1 && b[i] === 0) i++;
  let v = b.subarray(i);
  if (v[0] & 0x80) v = Buffer.concat([Buffer.from([0]), v]);
  return tlv(0x02, v);
}
function oid(dotted) {
  const parts = dotted.split('.').map(Number);
  const out = [40 * parts[0] + parts[1]];
  for (const p of parts.slice(2)) {
    const stack = [p & 0x7f];
    let v = Math.floor(p / 128);
    while (v > 0) { stack.unshift(0x80 | (v & 0x7f)); v = Math.floor(v / 128); }
    out.push(...stack);
  }
  return tlv(0x06, Buffer.from(out));
}
function time(d) {
  const p = (n) => String(n).padStart(2, '0');
  const body = `${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`;
  const y = d.getUTCFullYear();
  return y < 2050 ? tlv(0x17, Buffer.from(`${String(y).slice(2)}${body}`)) : tlv(0x18, Buffer.from(`${y}${body}`));
}

const OID = {
  ecdsaSha256: '1.2.840.10045.4.3.2',
  commonName: '2.5.4.3',
  organization: '2.5.4.10',
  basicConstraints: '2.5.29.19',
  keyUsage: '2.5.29.15',
  extKeyUsage: '2.5.29.37',
  serverAuth: '1.3.6.1.5.5.7.3.1'
};

/** Builds a self-signed X.509 v3 server certificate. Returns { keyPem, certPem }. */
function generateCertificate({ commonName, days = 3650, now = new Date() } = {}) {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const serial = crypto.randomBytes(16);
  serial[0] &= 0x7f;
  serial[0] |= 0x01;
  const name = seq(
    set(seq(oid(OID.organization), utf8('RockGold Inventory'))),
    set(seq(oid(OID.commonName), utf8(String(commonName || 'RockGold Inventory LAN server').slice(0, 64))))
  );
  const notBefore = new Date(now.getTime() - 24 * 3600 * 1000);
  const notAfter = new Date(now.getTime() + days * 24 * 3600 * 1000);
  const sigAlg = seq(oid(OID.ecdsaSha256));
  const extensions = ctx(3, seq(
    seq(oid(OID.basicConstraints), bool(true), octets(seq())), // CA:FALSE
    seq(oid(OID.keyUsage), bool(true), octets(tlv(0x03, Buffer.from([0x07, 0x80])))), // digitalSignature
    seq(oid(OID.extKeyUsage), octets(seq(oid(OID.serverAuth))))
  ));
  const tbs = seq(
    ctx(0, intBytes(Buffer.from([2]))),
    intBytes(serial),
    sigAlg,
    name,
    seq(time(notBefore), time(notAfter)),
    name,
    publicKey.export({ type: 'spki', format: 'der' }),
    extensions
  );
  const signature = crypto.sign('sha256', tbs, privateKey); // DER-encoded ECDSA signature
  const der = seq(tbs, sigAlg, tlv(0x03, Buffer.concat([Buffer.from([0]), signature])));
  const certPem = `-----BEGIN CERTIFICATE-----\n${der.toString('base64').match(/.{1,64}/g).join('\n')}\n-----END CERTIFICATE-----\n`;
  return { keyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }), certPem };
}

/** SHA-256 fingerprint of a PEM certificate, formatted AB:CD:... (same as Node's fingerprint256). */
function fingerprintOf(certPem) {
  return new crypto.X509Certificate(certPem).fingerprint256;
}

/** Fingerprint as 64 lowercase hex characters (for comparisons and the pairing proof). */
function normalizeFingerprint(fp) {
  return String(fp || '').replace(/[^0-9a-f]/gi, '').toLowerCase();
}

/**
 * Strict form for pinning: accepts "AB:CD:…" (32 pairs, any case) or 64 hex characters, with optional spaces.
 * Returns "AB:CD:…" upper case, or null for anything else (fail closed).
 */
function canonicalFingerprint(fp) {
  if (typeof fp !== 'string') return null;
  const s = fp.trim().replace(/\s+/g, '');
  if (!/^([0-9a-fA-F]{2}:){31}[0-9a-fA-F]{2}$/.test(s) && !/^[0-9a-fA-F]{64}$/.test(s)) return null;
  return s.replace(/:/g, '').toUpperCase().match(/../g).join(':');
}

function writePrivate(file, text) {
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/**
 * Loads the certificate from lanDir, or creates it (first server start, unreadable or expiring files).
 * Returns { keyPem, certPem, fingerprint, created }.
 */
function loadOrCreateCertificate(lanDir, { commonName = `RockGold Inventory on ${os.hostname()}`, now = new Date() } = {}) {
  fs.mkdirSync(lanDir, { recursive: true });
  const keyFile = path.join(lanDir, 'key.pem');
  const certFile = path.join(lanDir, 'cert.pem');
  try {
    const keyPem = fs.readFileSync(keyFile, 'utf8');
    const certPem = fs.readFileSync(certFile, 'utf8');
    const x = new crypto.X509Certificate(certPem);
    const key = crypto.createPrivateKey(keyPem);
    const validTo = new Date(x.validTo);
    if (x.checkPrivateKey(key) && validTo.getTime() - now.getTime() > 30 * 24 * 3600 * 1000) {
      return { keyPem, certPem, fingerprint: x.fingerprint256, created: false };
    }
  } catch (e) { /* missing or unreadable: create a new one */ }
  const { keyPem, certPem } = generateCertificate({ commonName, now });
  writePrivate(keyFile, keyPem);
  writePrivate(certFile, certPem);
  return { keyPem, certPem, fingerprint: fingerprintOf(certPem), created: true };
}

/* ------------------------------------------------------------ pairing code */
// 32 symbols without look-alikes (no 0/O, 1/I): 12 symbols = 60 bits of entropy.
const PAIRING_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
const PAIRING_LENGTH = 12;

function newPairingCodeValue() {
  let s = '';
  for (let i = 0; i < PAIRING_LENGTH; i++) s += PAIRING_ALPHABET[crypto.randomInt(PAIRING_ALPHABET.length)];
  return `${s.slice(0, 4)}-${s.slice(4, 8)}-${s.slice(8)}`;
}

/** Uppercases and removes spaces and dashes, so "abcd efgh-jkmn" equals "ABCD-EFGH-JKMN". */
function normalizePairingCode(code) {
  return String(code || '').toUpperCase().replace(/[\s-]/g, '');
}

function loadOrCreatePairingCode(lanDir) {
  fs.mkdirSync(lanDir, { recursive: true });
  const file = path.join(lanDir, 'pairing.json');
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (j && typeof j.code === 'string' && normalizePairingCode(j.code).length >= 10) return j.code;
  } catch (e) { /* create */ }
  return rotatePairingCode(lanDir);
}

function rotatePairingCode(lanDir) {
  fs.mkdirSync(lanDir, { recursive: true });
  const code = newPairingCodeValue();
  writePrivate(path.join(lanDir, 'pairing.json'), JSON.stringify({ code, createdAt: new Date().toISOString() }));
  return code;
}

/**
 * The value sent in the X-RG-Pairing header: an HMAC of the pairing code bound to the server's
 * certificate fingerprint. The code itself never goes over the wire, and a proof made for one
 * certificate (e.g. an impostor's during pairing) is useless against the real server.
 */
function pairingProof(code, fingerprint) {
  const mac = crypto.createHmac('sha256', normalizePairingCode(code))
    .update(`RG-PAIR-v1|${normalizeFingerprint(fingerprint)}`).digest('base64url');
  return `v1.${mac}`;
}

/** Constant-time comparison of two pairing proofs. */
function proofMatches(given, expected) {
  const a = Buffer.from(String(given || ''), 'utf8');
  const b = Buffer.from(String(expected || ''), 'utf8');
  if (a.length !== b.length) {
    crypto.timingSafeEqual(b, b); // keep timing similar
    return false;
  }
  return crypto.timingSafeEqual(a, b);
}

module.exports = {
  generateCertificate, fingerprintOf, normalizeFingerprint, canonicalFingerprint, loadOrCreateCertificate,
  loadOrCreatePairingCode, rotatePairingCode, normalizePairingCode, pairingProof, proofMatches, writePrivate,
  PAIRING_ALPHABET, PAIRING_LENGTH
};
