'use strict';
/* ADR 0005 security review fixes (pairing grind budget, discovery responder hardening). Sockets only on
 * 127.0.0.1 with random ports (never UDP 4501, never a broadcast). */
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const dgram = require('dgram');
const pairing = require('../../backend/net/pairing');
const discovery = require('../../backend/net/discovery');
const P = require('../../backend/net/protocol');

const FP = 'AB:'.repeat(31) + 'AB';
const VER = { appVersion: '1.4.0', schemaVersion: 7 };
const INFO = { serverName: 'Office PC', port: 4500, fingerprint: FP, appVersion: '1.4.0', schemaVersion: 7 };
const startBody = (nonce) => ({ v: 1, commit: pairing.commitOf(nonce), pcName: 'Front desk', appVersion: VER.appVersion, schemaVersion: VER.schemaVersion });
const errOf = (fn) => { try { fn(); } catch (e) { return e; } return null; };

describe('ADR 0005 security fixes', () => {
  test('pairing: a man-in-the-middle cannot grind server nonces by dropping requests from many IP addresses', () => {
    const clock = { t: 0 };
    const paused = [];
    const s = pairing.createPairingStore(Object.assign({ fingerprint: FP, serverName: 'Office PC', now: () => clock.t, onPaused: (n) => paused.push(n) }, VER));
    // The code the real client shows (the attacker learned it from the client it impersonates).
    const clientCode = '123456';
    let tries = 0;
    let busy = null;
    for (let i = 0; i < 1000 && !busy; i++) {
      const ip = `fe80::${(i + 1).toString(16)}`; // a fresh link-local address for every try
      const n = pairing.newNonce();
      let st;
      try { st = s.start(ip, startBody(n)); } catch (e) { busy = e; break; }
      tries += 1;
      // The requester can compute the server's code before revealing; it drops every request that does not match.
      if (pairing.codeFor(FP, n, st.serverNonce) !== clientCode) {
        if (i % 2) s.cancel(ip, { requestId: st.requestId, clientNonce: n });
        else clock.t += P.PAIR_REVEAL_MS; // or never reveals it
      }
    }
    assert.ok(busy, 'the server stops taking requests');
    assert.equal(busy.code, 'PAIR_BUSY');
    assert.equal(busy.message, P.MESSAGES.PAIR_BUSY_ABANDONED);
    assert.ok(tries <= P.PAIR_MAX_ABANDONED + 1, `at most ${P.PAIR_MAX_ABANDONED} silent tries per 15 minutes (got ${tries})`);
    assert.deepEqual(s.list(), [], 'none of the dropped tries was ever shown to the administrator');
    assert.equal(errOf(() => s.start('192.168.1.50', startBody(pairing.newNonce()))).code, 'PAIR_BUSY', 'also refused from a new IP');
    assert.deepEqual(paused, [P.PAIR_MAX_ABANDONED], 'reported once (audit), not on every refused start');
    clock.t += P.PAIR_STARTS_WINDOW_MS;
    assert.ok(s.start('192.168.1.50', startBody(pairing.newNonce())).requestId, 'requests are taken again after 15 minutes');
  });

  test('pairing: requests that get a decision, or a failed reveal / expiry, are counted correctly', () => {
    const clock = { t: 0 };
    const s = pairing.createPairingStore(Object.assign({ fingerprint: FP, serverName: 'Office PC', now: () => clock.t }, VER));
    const begin = (ip) => { const n = pairing.newNonce(); const st = s.start(ip, startBody(n)); s.reveal(ip, { requestId: st.requestId, clientNonce: n }); return { st, n }; };
    // Approved and denied requests never count: many PCs can be paired in a row.
    for (let i = 0; i < P.PAIR_MAX_ABANDONED + 5; i++) {
      const ip = `192.168.2.${i + 1}`;
      const { st, n } = begin(ip);
      if (i % 2) s.deny(st.requestId);
      else {
        s.approve(st.requestId, () => ({ deviceId: 'dev' + String(i).padStart(9, '0'), deviceKey: 'k' }));
        assert.equal(s.status(ip, { requestId: st.requestId, clientNonce: n }).status, 'approved');
      }
    }
    clock.t += P.PAIR_EXPIRES_MS; // denied requests expire without counting
    assert.ok(s.start('192.168.3.1', startBody(pairing.newNonce())).requestId, 'decided requests did not use the budget');
    // In a new window: failed commit checks, expired waiting requests and never-revealed requests all count.
    clock.t += P.PAIR_STARTS_WINDOW_MS;
    s.list(); // the never-revealed 192.168.3.1 request ends now: 1
    for (let i = 1; i <= 10; i++) { // 11
      const ip = `10.1.0.${i}`;
      const st = s.start(ip, startBody(pairing.newNonce()));
      assert.equal(errOf(() => s.reveal(ip, { requestId: st.requestId, clientNonce: pairing.newNonce() })).code, 'PAIR_MISMATCH');
    }
    for (let i = 1; i <= 5; i++) begin(`10.3.0.${i}`);
    clock.t += P.PAIR_EXPIRES_MS;
    assert.deepEqual(s.list(), []); // 16
    for (let i = 1; i <= 4; i++) { // 20
      assert.ok(s.start(`10.4.0.${i}`, startBody(pairing.newNonce())).requestId);
      clock.t += P.PAIR_REVEAL_MS;
      s.list();
    }
    assert.equal(errOf(() => s.start('10.2.0.1', startBody(pairing.newNonce()))).code, 'PAIR_BUSY');
  });

  test('discovery: a query from source port 0 (forged) does not throw in the socket handler and gets no answer', async () => {
    const r = discovery.createDiscoveryResponder({ port: 0, getInfo: () => INFO, interfaces: () => ({}) });
    const q = discovery.buildQuery();
    // A real dgram socket: its send() throws ERR_SOCKET_BAD_PORT synchronously for port 0.
    const s = dgram.createSocket('udp4');
    await new Promise((resolve) => s.bind(0, '127.0.0.1', resolve));
    const sent = [];
    const realSend = s.send.bind(s);
    s.send = (...args) => { sent.push(args[1]); return realSend(...args); };
    try {
      assert.doesNotThrow(() => r._onMessage(s, q, { address: '127.0.0.1', port: 0 }));
      assert.equal(r.handle(q, { address: '192.168.1.5', port: 0 }), null, 'port 0');
      assert.equal(r.handle(q, { address: '192.168.1.5', port: 53 }), null, 'well-known service port');
      assert.equal(r.handle(q, { address: '192.168.1.5', port: 1023 }), null);
      assert.equal(r.handle(q, { address: '192.168.1.5', port: '5000' }), null, 'not a number');
      assert.ok(r.handle(q, { address: '192.168.1.5', port: 1024 }), 'an ephemeral port is answered');
      assert.deepEqual(sent, [], 'nothing was sent to port 0');
      // A handler that throws anyway (e.g. getInfo) is contained too.
      const bad = discovery.createDiscoveryResponder({ port: 0, getInfo: () => { throw new Error('boom'); }, interfaces: () => ({}) });
      assert.doesNotThrow(() => bad._onMessage(s, q, { address: '127.0.0.1', port: 50000 }));
    } finally {
      s.close();
    }
  });

  test('discovery: never answers a broadcast address of this PC\'s networks (forged source)', () => {
    const ifaces = { Ethernet: [{ family: 'IPv4', address: '192.168.1.10', netmask: '255.255.255.0', internal: false }],
      'Wi-Fi': [{ family: 'IPv4', address: '10.20.0.7', netmask: '255.255.0.0', internal: false }] };
    const r = discovery.createDiscoveryResponder({ port: 0, getInfo: () => INFO, interfaces: () => ifaces });
    const q = discovery.buildQuery();
    assert.equal(r.handle(q, { address: '192.168.1.255', port: 50000 }), null);
    assert.equal(r.handle(q, { address: '10.20.255.255', port: 50000 }), null);
    assert.ok(r.handle(q, { address: '192.168.1.20', port: 50000 }), 'a normal client still gets an answer');
  });

  test('discovery: answers with a port a client cannot save (below 1024) are ignored', () => {
    const q = discovery.buildQuery();
    const nonce = discovery.parseQuery(q);
    for (const port of [80, 443, 1023]) {
      const reply = discovery.buildReply(Object.assign({}, INFO, { port }), nonce, q.length);
      assert.equal(discovery.parseReply(reply, nonce, '192.168.1.10'), null, `port ${port}`);
    }
    assert.ok(discovery.parseReply(discovery.buildReply(INFO, nonce, q.length), nonce, '192.168.1.10'));
  });

  test('discovery: a host that floods answers cannot grow the server list without limit', async () => {
    // A hostile "server" on 127.0.0.1 answers one query with 200 different fingerprints.
    const evil = dgram.createSocket('udp4');
    evil.on('message', (msg, rinfo) => {
      const nonce = discovery.parseQuery(msg);
      if (!nonce) return;
      for (let i = 0; i < 200; i++) {
        const fp = (i.toString(16).padStart(2, '0') + ':').repeat(31) + i.toString(16).padStart(2, '0');
        evil.send(discovery.buildReply(Object.assign({}, INFO, { fingerprint: fp.slice(-95) }), nonce, msg.length), rinfo.port, rinfo.address);
      }
    });
    await new Promise((resolve) => evil.bind(0, '127.0.0.1', resolve));
    try {
      const found = await discovery.discover({ port: evil.address().port, targets: ['127.0.0.1'], timeoutMs: 500 });
      assert.ok(found.length > 0);
      assert.ok(found.length <= P.DISCOVERY_MAX_RESULTS, `at most ${P.DISCOVERY_MAX_RESULTS} entries (got ${found.length})`);
    } finally {
      evil.close();
    }
  });
});
