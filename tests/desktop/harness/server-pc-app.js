'use strict';
/**
 * Electron harness for tests/desktop/server-pc-app.test.js: runs the real app (electron/main.js) and checks the
 * close / tray / quit sequence of ADR 0005. Prints one line: RESULT {json}.
 *
 *   electron server-pc-app.js <scenario> <userDataDir> <port> [--hidden]
 *     scenario "server":  network.json in server mode on <port>; the LAN server and discovery bind to 127.0.0.1
 *                         only (no firewall prompt, never the real ports 4500 / 4501).
 *     scenario "offline": no network.json.
 *
 * Safety: the user-data folder is the throwaway folder given by the test, never %APPDATA%. The tray balloon and
 * message boxes are stubbed. Start with Windows is never written: the app runs unpackaged, where it is unavailable,
 * and app.setLoginItemSettings is replaced by a recorder anyway.
 */
const fs = require('fs');
const path = require('path');
const { app, BrowserWindow, Tray, dialog } = require('electron');

const [scenario, userData, portArg] = process.argv.slice(2).filter((a) => a !== '--hidden');
app.setPath('userData', path.resolve(userData));
const port = Number(portArg);
if (scenario === 'server') {
  fs.writeFileSync(path.join(userData, 'network.json'), JSON.stringify({ mode: 'server', server: { port, autoStart: true }, client: null }));
}

const modeModule = require('../../../backend/net/mode');
const realCreateNetMode = modeModule.createNetMode;
// fakeClient: makes the instance report one recently active client PC (for the Quit warning).
let fakeClient = false;
let fakeRequests = null; // fakeRequests: pending pairing requests reported by net.pairRequests()
modeModule.createNetMode = (o) => {
  const m = realCreateNetMode(Object.assign({}, o, { listenHost: '127.0.0.1', discoveryHost: '127.0.0.1', discoveryPort: 0, discoveryTargets: ['127.0.0.1'] }));
  const realRecent = m.recentClients;
  m.recentClients = (ms) => (fakeClient ? [{ ip: '192.168.1.77', user: 'ann', lastSeen: Date.now() }] : realRecent(ms));
  const realRequests = m.pairRequests;
  m.pairRequests = () => (fakeRequests ? fakeRequests.slice() : realRequests());
  return m;
};

const rec = { balloons: 0, balloonTexts: [], boxes: [], loginItemWrites: 0 };
const boxAnswers = [];
Tray.prototype.displayBalloon = function displayBalloon(o) { rec.balloons += 1; rec.balloonTexts.push(o && o.content); };
dialog.showMessageBoxSync = (w, opts) => {
  const o = opts || w || {};
  const answer = boxAnswers.length ? boxAnswers.shift() : 1;
  rec.boxes.push({ message: o.message, parent: !!opts, answer });
  return answer;
};
dialog.showErrorBox = (t, c) => console.log(`ERRORBOX ${t}: ${c}`);
app.setLoginItemSettings = () => { rec.loginItemWrites += 1; };

require('../../../electron/main.js');
const { activeInstance } = require('../../../electron/server-pc');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const t0 = Date.now();
const r = { ok: false, steps: {}, phases: [] };
/** Records how far the run got and when (shown when it times out). */
const phase = (name) => r.phases.push(`${name}@${Date.now() - t0}ms`);
// Only close backups matter here: the daily backup may run 15 s after start on a slow machine.
const backups = () => { try { return fs.readdirSync(path.join(userData, 'backups')).filter((f) => /-close\.csbak$/.test(f)); } catch (e) { return []; } };

let printed = false;
function print(extra) {
  if (printed) return;
  printed = true;
  Object.assign(r, extra || {}, rec);
  console.log(`RESULT ${JSON.stringify(r)}`);
}

app.on('before-quit', () => phase('before-quit'));
app.on('will-quit', () => {
  phase('will-quit');
  const sp = activeInstance();
  r.steps.atQuit = {
    closeBackup: backups().length > 0,
    trayAfterQuit: sp ? sp.trayActive() : null,
    stayAwakeAfterQuit: sp ? sp.status().stayAwakeActive : null
  };
  print();
});
setTimeout(() => { print({ error: 'timeout' }); app.exit(1); }, 90000).unref();

(async () => {
  await app.whenReady();
  phase('ready');
  let win = null;
  for (let i = 0; i < 150 && !win; i++) {
    win = BrowserWindow.getAllWindows().find((w) => !w.isDestroyed() && w.webContents.getURL().endsWith('index.html')) || null;
    if (!win) await sleep(200);
  }
  if (!win) throw new Error('main window did not open');
  phase('window');
  if (win.webContents.isLoading()) await new Promise((res) => win.webContents.once('did-finish-load', res));
  phase('loaded');
  await sleep(1000);
  const sp = activeInstance();
  r.steps.start = { visible: win.isVisible(), tray: sp.trayActive(), status: sp.status() };

  if (scenario === 'server') {
    // Opening the app again (or the tray's Open) shows the window; the saved default state is maximized.
    app.emit('second-instance', {}, [process.execPath]);
    await sleep(500);
    r.steps.opened = { visible: win.isVisible(), maximized: win.isMaximized() };
    phase('close-1');
    win.close();
    await sleep(800);
    r.steps.firstClose = { destroyed: win.isDestroyed(), visible: !win.isDestroyed() && win.isVisible(), backups: backups(), balloons: rec.balloons };
    app.emit('second-instance', {}, [process.execPath]);
    await sleep(300);
    win.close();
    await sleep(500);
    r.steps.secondClose = { destroyed: win.isDestroyed(), visible: !win.isDestroyed() && win.isVisible(), balloons: rec.balloons };
    // A pairing request while the window is in the tray: notification (never the match code), flashing tray.
    fakeRequests = [{ requestId: 'e2e-req-1', pcName: 'E2E-PC', ip: '127.0.0.1', code: '123456', requestedAt: Date.now(), expiresAt: Date.now() + 180000 }];
    sp.checkPairRequests();
    r.steps.pairing = { balloons: rec.balloons, text: rec.balloonTexts[rec.balloonTexts.length - 1], pending: sp.status().pending, trayFlashing: sp.status().trayFlashing };
    app.emit('second-instance', {}, [process.execPath]); // like clicking the notification: opens the window
    await sleep(300);
    r.steps.pairingOpened = { visible: win.isVisible(), trayFlashing: sp.status().trayFlashing };
    fakeRequests = [];
    sp.checkPairRequests();
    win.close();
    await sleep(300);
    // The tray's Quit with a client PC active: the warning (no parent: the window is hidden). "Keep open" first.
    phase('quit-keep-open');
    fakeClient = true;
    boxAnswers.push(0, 1);
    sp.quit();
    await sleep(500);
    r.steps.keptOpen = { destroyed: win.isDestroyed(), tray: sp.trayActive(), backups: backups() };
    r.ok = true;
    phase('quit-close-anyway');
    sp.quit(); // "Close anyway"
  } else {
    r.ok = true;
    win.close(); // Offline: closing quits, as before
  }
})().catch((e) => { print({ error: String(e && e.stack || e) }); app.exit(1); });
