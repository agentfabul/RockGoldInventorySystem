'use strict';
/* LAN mode units: LAN-only IP filter, network.json, certificate, pairing code and proof, version rule. */
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { isPrivateAddress, normalize } = require('../../backend/net/ipFilter');
const config = require('../../backend/net/config');
const identity = require('../../backend/net/identity');
const P = require('../../backend/net/protocol');
const { tempDir } = require('../helpers');

describe('LAN units', () => {
  test('IP filter: private, link-local and loopback addresses are allowed', () => {
    for (const ip of ['10.0.0.1', '10.255.255.254', '172.16.0.1', '172.31.255.255', '192.168.1.10', '169.254.3.4', '127.0.0.1',
      '::1', 'fd12:3456:789a::1', 'fc00::5', 'fe80::1', 'fe80::1%12', '::ffff:192.168.1.5', '::ffff:10.1.2.3']) {
      assert.equal(isPrivateAddress(ip), true, ip);
    }
  });

  test('IP filter: public and malformed addresses are rejected', () => {
    for (const ip of ['8.8.8.8', '1.1.1.1', '172.15.255.255', '172.32.0.1', '192.169.0.1', '100.64.0.1', '11.0.0.1',
      '2001:4860:4860::8888', '::ffff:8.8.8.8', '::', '0.0.0.0', '255.255.255.255', '', 'localhost', '192.168.1', 'abc', null, undefined]) {
      assert.equal(isPrivateAddress(ip), false, String(ip));
    }
    assert.equal(normalize('::ffff:192.168.0.7'), '192.168.0.7');
    assert.equal(normalize('fe80::1%eth0'), 'fe80::1');
  });

  test('network.json: missing or damaged file means Offline; client mode needs a pinned server', () => {
    const dir = tempDir();
    assert.equal(config.load(dir).mode, 'offline');
    fs.writeFileSync(config.file(dir), '{not json');
    assert.equal(config.load(dir).mode, 'offline');
    fs.writeFileSync(config.file(dir), JSON.stringify({ mode: 'client', client: { host: '192.168.1.10', port: 4500 } }));
    assert.equal(config.load(dir).mode, 'offline', 'no fingerprint / pairing code -> offline');
    fs.writeFileSync(config.file(dir), JSON.stringify({ mode: 'client', client: { host: '8.8.8.8', port: 4500, fingerprint: 'AB'.repeat(32), pairingCode: 'X' } }));
    assert.equal(config.load(dir).mode, 'offline', 'public host -> offline');
    for (const fp of ['xyz', 'AB:'.repeat(30) + 'AB', 'AB'.repeat(31), 'GG'.repeat(32), 12345]) {
      fs.writeFileSync(config.file(dir), JSON.stringify({ mode: 'client', client: { host: '192.168.1.10', port: 4500, fingerprint: fp, pairingCode: 'AAAA-BBBB-CCCC' } }));
      assert.equal(config.load(dir).mode, 'offline', `malformed fingerprint ${fp} -> not paired (fail closed)`);
    }
    fs.writeFileSync(config.file(dir), JSON.stringify({ mode: 'client', client: { host: '192.168.1.10', port: 4500, fingerprint: 'ab'.repeat(32), pairingCode: 'AAAA-BBBB-CCCC' } }));
    assert.equal(config.load(dir).mode, 'client');
    assert.equal(config.load(dir).client.fingerprint, 'AB:'.repeat(31) + 'AB', 'stored in canonical form');
    const saved = config.save(dir, { mode: 'server', server: { port: 4600, autoStart: false } });
    assert.deepEqual(config.load(dir), Object.assign(saved, { client: null }));
    assert.equal(config.load(dir).server.port, 4600);
    assert.equal(config.validHost('192.168.1.10'), '192.168.1.10');
    assert.equal(config.validHost('[fe80::1]'), 'fe80::1');
    assert.equal(config.validHost('server.example.com'), null);
    assert.equal(config.validHost('8.8.8.8'), null);
    assert.equal(config.validPort(80), null);
    assert.equal(config.validPort('4500'), 4500);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('certificate: self-signed, verifies, kept across loads, regenerated when damaged', () => {
    const dir = tempDir();
    const a = identity.loadOrCreateCertificate(path.join(dir, 'lan'));
    assert.equal(a.created, true);
    const x = new crypto.X509Certificate(a.certPem);
    assert.equal(x.verify(x.publicKey), true);
    assert.equal(x.checkPrivateKey(crypto.createPrivateKey(a.keyPem)), true);
    assert.match(a.fingerprint, /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/);
    const b = identity.loadOrCreateCertificate(path.join(dir, 'lan'));
    assert.equal(b.created, false);
    assert.equal(b.fingerprint, a.fingerprint);
    fs.writeFileSync(path.join(dir, 'lan', 'cert.pem'), 'garbage');
    const c = identity.loadOrCreateCertificate(path.join(dir, 'lan'));
    assert.equal(c.created, true);
    assert.notEqual(c.fingerprint, a.fingerprint);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('pairing code: 12 symbols (60 bits), rotates, proof bound to the certificate fingerprint', () => {
    const dir = path.join(tempDir(), 'lan');
    const code = identity.loadOrCreatePairingCode(dir);
    assert.match(code, /^[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}$/);
    assert.equal(identity.PAIRING_ALPHABET.length ** identity.PAIRING_LENGTH, 2 ** 60);
    assert.equal(identity.loadOrCreatePairingCode(dir), code);
    const next = identity.rotatePairingCode(dir);
    assert.notEqual(next, code);
    assert.equal(identity.loadOrCreatePairingCode(dir), next);
    const fp = 'AB:'.repeat(31) + 'AB';
    const proof = identity.pairingProof(code, fp);
    assert.ok(!proof.includes(identity.normalizePairingCode(code)), 'the code itself is not sent');
    assert.equal(identity.pairingProof(code.toLowerCase().replace(/-/g, ' '), fp.toLowerCase()), proof, 'normalized');
    assert.notEqual(identity.pairingProof(code, 'CD:'.repeat(31) + 'CD'), proof, 'bound to the fingerprint');
    assert.equal(identity.proofMatches(proof, proof), true);
    assert.equal(identity.proofMatches(identity.pairingProof(next, fp), proof), false);
    assert.equal(identity.proofMatches('', proof), false);
    assert.equal(identity.proofMatches(undefined, proof), false);
  });

  test('version rule: same major.minor and same schema', () => {
    assert.equal(P.compatible({ appVersion: '1.3.0', schemaVersion: 3 }, { appVersion: '1.3.7', schemaVersion: 3 }), true);
    assert.equal(P.compatible({ appVersion: '1.3.0', schemaVersion: 3 }, { appVersion: '1.4.0', schemaVersion: 3 }), false);
    assert.equal(P.compatible({ appVersion: '1.3.0', schemaVersion: 3 }, { appVersion: '1.3.0', schemaVersion: 4 }), false);
    assert.equal(P.compatible({ appVersion: '', schemaVersion: 3 }, { appVersion: '', schemaVersion: 3 }), false);
    assert.equal(P.timeoutFor('reports.excel'), P.LONG_CALL_TIMEOUT_MS);
    assert.equal(P.timeoutFor('import.preview'), P.LONG_CALL_TIMEOUT_MS);
    assert.equal(P.timeoutFor('stockOut.submit'), P.CALL_TIMEOUT_MS);
  });
});
