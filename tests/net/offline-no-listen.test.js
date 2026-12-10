'use strict';
/* ADR 0004 security rule 6: Offline mode opens no port. */
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const router = require('../../backend/api/router');
const connection = require('../../backend/db/connection');
const { createNetMode } = require('../../backend/net/mode');
const { tempDir } = require('../helpers');

const tcpServers = () => process.getActiveResourcesInfo().filter((r) => r === 'TCPServerWrap').length;
const udpSockets = () => process.getActiveResourcesInfo().filter((r) => r === 'UDPWrap').length; // ADR 0005 discovery

describe('Offline mode opens no listening port', () => {
  test('in process: offline init + launch autostart create no server, no certificate, no network.json', async () => {
    const dir = tempDir();
    const before = tcpServers();
    const udpBefore = udpSockets();
    const m = createNetMode({ userData: dir, appVersion: '1.3.0', schemaVersion: connection.latestVersion(), router: router.createRouter() });
    assert.equal(m.init(), 'offline');
    assert.equal(await m.autoStart(), false);
    assert.equal(m.lanStatus().running, false);
    const info = await m.connectionInfo();
    assert.equal(info.server, null);
    assert.equal(info.changeRequires, 'none', 'fresh PC');
    assert.equal(tcpServers(), before);
    assert.equal(fs.existsSync(path.join(dir, 'lan')), false, 'no certificate is made in Offline mode');
    assert.equal(fs.existsSync(path.join(dir, 'network.json')), false);
    // Leftover server settings with mode "offline" (after Stop LAN server) still open nothing.
    fs.writeFileSync(path.join(dir, 'network.json'), JSON.stringify({ mode: 'offline', server: { port: 4500, autoStart: true } }));
    const m2 = createNetMode({ userData: dir, appVersion: '1.3.0', schemaVersion: connection.latestVersion(), router: router.createRouter() });
    m2.init();
    assert.equal(await m2.autoStart(), false);
    assert.equal(tcpServers(), before);
    assert.equal(udpSockets(), udpBefore, 'no discovery socket in Offline mode');
    assert.equal(m2._responder(), null);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('the real app in Offline mode has no listening TCP socket (Electron)', { timeout: 120000 }, (t) => {
    let electronPath = null;
    try { electronPath = require('electron'); } catch (e) { /* not installed */ }
    if (typeof electronPath !== 'string' || !fs.existsSync(electronPath)) { t.skip('Electron binary not installed'); return; }
    const env = Object.assign({}, process.env);
    delete env.ELECTRON_RUN_AS_NODE;
    const res = spawnSync(electronPath, [path.join(__dirname, 'harness', 'offline-app.js')], { env, encoding: 'utf8', timeout: 110000 });
    const line = `${res.stdout}`.split(/\r?\n/).find((l) => l.startsWith('RESULT '));
    assert.ok(line, `no result from the app:\n${res.stdout}\n${res.stderr}`.slice(-2000));
    const r = JSON.parse(line.slice(7));
    assert.equal(r.ok, true, r.error);
    assert.equal(r.tcpServers, 0, 'no TCP server handle in the main process');
    assert.equal(r.networkJson, false);
    assert.equal(r.lanDir, false);
    if (r.listening !== null) assert.deepEqual(r.listening, [], `listening sockets: ${r.listening.join(', ')}`);
  });
});

describe('Client mode in the real app (Electron)', () => {
  test('a client PC opens no local database and no port, and forwards calls to the server', { timeout: 120000 }, async (t) => {
    let electronPath = null;
    try { electronPath = require('electron'); } catch (e) { /* not installed */ }
    if (typeof electronPath !== 'string' || !fs.existsSync(electronPath)) { t.skip('Electron binary not installed'); return; }
    // A port with nothing listening: the server is "off".
    const port = await new Promise((resolve) => {
      const s = require('net').createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
    });
    const env = Object.assign({}, process.env);
    delete env.ELECTRON_RUN_AS_NODE;
    const res = spawnSync(electronPath, [path.join(__dirname, 'harness', 'offline-app.js'), 'client', String(port)], { env, encoding: 'utf8', timeout: 110000 });
    const line = `${res.stdout}`.split(/\r?\n/).find((l) => l.startsWith('RESULT '));
    assert.ok(line, `no result from the app:\n${res.stdout}\n${res.stderr}`.slice(-2000));
    const r = JSON.parse(line.slice(7));
    assert.equal(r.ok, true, r.error);
    assert.equal(r.localDb, false, 'the client PC did not create or open its own database');
    assert.equal(r.tcpServers, 0);
    assert.equal(r.page.setup.ok, false);
    assert.equal(r.page.setup.error.code, 'SERVER_UNREACHABLE', 'setup.status went to the server');
    assert.equal(r.page.conn.ok, true);
    assert.equal(r.page.conn.data.mode, 'client');
    assert.equal(r.page.conn.data.client.serverName, 'Test server');
    assert.ok(!JSON.stringify(r.page.conn).includes('AAAA-BBBB-CCCC'), 'no pairing code in connection.get');
  });
});
