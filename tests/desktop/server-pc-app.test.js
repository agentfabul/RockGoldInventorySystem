'use strict';
/*
 * ADR 0005 server-PC options in the real app (Electron): start hidden in the tray, close hides to the tray while
 * the LAN server runs, the tray's Quit makes the close backup; Offline mode still quits on close.
 * Each run uses its own throwaway user-data folder and a loopback-only server (tests/desktop/harness/server-pc-app.js).
 */
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const net = require('net');
const path = require('path');
const { spawnSync } = require('child_process');
const { tempDir } = require('../helpers');

function electronBinary() {
  try {
    const p = require('electron');
    return typeof p === 'string' && fs.existsSync(p) ? p : null;
  } catch (e) { return null; }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}

function runApp(args) {
  const env = Object.assign({}, process.env);
  delete env.ELECTRON_RUN_AS_NODE;
  const res = spawnSync(electronBinary(), [path.join(__dirname, 'harness', 'server-pc-app.js'), ...args], { env, encoding: 'utf8', timeout: 110000 });
  const line = `${res.stdout}`.split(/\r?\n/).find((l) => l.startsWith('RESULT '));
  assert.ok(line, `no result from the app:\n${res.stdout}\n${res.stderr}`.slice(-3000));
  const r = JSON.parse(line.slice(7));
  assert.equal(r.error, undefined, `${r.error}: ${JSON.stringify(r)}\n${res.stderr}`.slice(-4000));
  return r;
}

describe('Server-PC tray and quit sequence in the real app (Electron)', () => {
  test('server mode, started with --hidden: tray, close hides (no backup), Quit warns about clients, then makes the close backup', { timeout: 120000 }, async (t) => {
    if (!electronBinary()) { t.skip('Electron binary not installed'); return; }
    const dir = tempDir();
    try {
      const r = runApp(['server', dir, String(await freePort()), '--hidden']);
      assert.equal(r.ok, true);
      assert.equal(r.steps.start.visible, false, 'started in the tray');
      assert.equal(r.steps.start.tray, true);
      assert.equal(r.steps.start.status.running, true);
      assert.equal(r.steps.start.status.stayAwakeActive, true, 'stay awake is on by default while serving');
      assert.match(r.steps.start.status.trayLabel, /^LAN server running on port \d+ · 0 PCs connected$/);
      assert.deepEqual(r.steps.opened, { visible: true, maximized: true }, 'opened from the tray, maximized like the saved default');
      assert.equal(r.steps.firstClose.destroyed, false, 'closing the window does not quit');
      assert.equal(r.steps.firstClose.visible, false, 'closing hides the window');
      assert.deepEqual(r.steps.firstClose.backups, [], 'no close backup when the window only hides');
      assert.equal(r.steps.firstClose.balloons, 1, 'the "still running" notice');
      assert.deepEqual(r.steps.secondClose, { destroyed: false, visible: false, balloons: 1 }, 'the notice is shown once');
      assert.deepEqual(r.steps.pairing, {
        balloons: 2, text: 'E2E-PC wants to connect to RockGold Inventory. Open the app to approve.', pending: 1, trayFlashing: true
      }, 'a pairing request while in the tray: notification without the match code, flashing tray icon');
      assert.ok(!r.balloonTexts.some((x) => String(x).includes('123456')), 'never the match code');
      assert.deepEqual(r.steps.pairingOpened, { visible: true, trayFlashing: false }, 'opening the window stops the flashing');
      assert.deepEqual(r.steps.keptOpen, { destroyed: false, tray: true, backups: [] }, '"Keep open" in the clients warning: nothing happens');
      assert.deepEqual(r.boxes, [
        { message: 'Other PCs are using this LAN server.', parent: false, answer: 0 },
        { message: 'Other PCs are using this LAN server.', parent: false, answer: 1 }
      ], 'Quit warns about active clients; no parent while the window is in the tray');
      assert.deepEqual(r.steps.atQuit, { closeBackup: true, trayAfterQuit: false, stayAwakeAfterQuit: false });
      assert.equal(r.loginItemWrites, 0, 'Start with Windows is never written');
      assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'server-pc.json'), 'utf8')).closeNoticeShown, true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('Offline mode: no tray, closing the window quits with the close backup', { timeout: 120000 }, async (t) => {
    if (!electronBinary()) { t.skip('Electron binary not installed'); return; }
    const dir = tempDir();
    try {
      const r = runApp(['offline', dir, '0']);
      assert.equal(r.ok, true);
      assert.equal(r.steps.start.visible, true);
      assert.equal(r.steps.start.tray, false);
      assert.equal(r.steps.start.status.stayAwakeActive, false);
      assert.equal(r.steps.atQuit.closeBackup, true);
      assert.equal(r.balloons, 0);
      assert.deepEqual(r.boxes, []);
      assert.equal(fs.existsSync(path.join(dir, 'server-pc.json')), false, 'nothing written in Offline mode');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
