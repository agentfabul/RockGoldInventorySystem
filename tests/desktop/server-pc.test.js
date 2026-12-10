'use strict';
/*
 * Server-PC options (docs/adr/0005-easy-lan-pairing.md, decision 4): electron/server-pc.js and
 * backend/api/server-pc-actions.js.
 * Electron is faked: no real tray, power blocker or Windows login item is ever touched. In particular
 * app.setLoginItemSettings is a recorder, so the Windows startup entries of this PC never change.
 */
const { test, describe, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const helpers = require('../helpers');
const router = require('../../backend/api/router');
const serverPcModule = require('../../electron/server-pc');
const { registerServerPcActions } = require('../../backend/api/server-pc-actions');

const {
  createServerPc, loadOptions, saveOptions, defaultOptions, optionsFile, loginItemTarget, loginItemSettings, startedHidden,
  CLOSE_NOTICE, LOGIN_ITEM_NAME, cleanPcName, pairNoticeText
} = serverPcModule;

const INSTALLED_EXE = 'C:\\Users\\Ann\\AppData\\Local\\Programs\\RockGold Inventory\\RockGold Inventory.exe';
const PORTABLE_EXE = 'D:\\USB\\RockGoldInventory-Portable-1.4.0.exe';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const { createEnv } = helpers;
const dirs = [];
/** A temporary folder, removed after this file's tests. */
const tempDir = () => { const d = helpers.tempDir(); dirs.push(d); return d; };
after(() => { for (const d of dirs) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (e) { /* ignore */ } } });

/** Fake Electron pieces used by createServerPc. */
function fakeElectron({ isPackaged = false, loginOpen = false, loginThrows = false } = {}) {
  const rec = { trays: [], loginSet: [], loginGet: [], blockerTypes: [], balloons: [], images: [], notifications: [] };
  const live = new Set();
  let nextId = 1;
  class Tray {
    constructor(icon) { this.icon = icon; this.destroyed = false; this.handlers = {}; rec.trays.push(this); }
    on(ev, fn) { this.handlers[ev] = fn; }
    setToolTip(t) { this.tooltip = t; }
    setContextMenu(m) { this.menu = m; }
    displayBalloon(o) { rec.balloons.push(o); }
    setImage(i) { rec.images.push(i); }
    destroy() { this.destroyed = true; }
  }
  const electron = {
    app: {
      isPackaged,
      setLoginItemSettings: (s) => { if (loginThrows) throw new Error('registry is read-only'); rec.loginSet.push(s); },
      getLoginItemSettings: (q) => { rec.loginGet.push(q); return { openAtLogin: loginOpen }; }
    },
    Tray,
    Menu: { buildFromTemplate: (items) => ({ items }) },
    nativeImage: { createEmpty: () => ({ empty: true }) },
    Notification: class {
      constructor(o) { this.o = o; this.handlers = {}; rec.notifications.push(this); }
      static isSupported() { return true; }
      on(ev, fn) { this.handlers[ev] = fn; }
      show() { this.shown = true; }
    },
    powerSaveBlocker: {
      start: (type) => { rec.blockerTypes.push(type); const id = nextId++; live.add(id); return id; },
      stop: (id) => { live.delete(id); },
      isStarted: (id) => live.has(id)
    }
  };
  rec.liveBlockers = () => live.size;
  rec.tray = () => rec.trays.filter((t) => !t.destroyed).pop() || null;
  return { electron, rec };
}

/** Fake LAN mode instance (backend/net/mode.js): only what server-pc.js reads. */
function fakeNet({ mode = 'server', running = false, port = 4500, withOnChange = false } = {}) {
  const n = {
    state: { mode, running, port, clients: [], requests: [], requestsThrow: false },
    listeners: [],
    mode: () => n.state.mode,
    lanStatus: () => ({ mode: n.state.mode, running: n.state.running, port: n.state.port, clients: n.state.clients }),
    recentClients: () => (n.state.running ? n.state.clients.slice() : []),
    pairRequests: () => {
      if (n.state.requestsThrow || n.state.mode !== 'server') throw Object.assign(new Error('not the server'), { code: 'NOT_SERVER' });
      return n.state.running ? n.state.requests.slice() : [];
    },
    emit: () => n.listeners.forEach((fn) => fn())
  };
  if (withOnChange) n.onChange = (fn) => { n.listeners.push(fn); return () => { n.listeners = n.listeners.filter((x) => x !== fn); }; };
  return n;
}

function make(o = {}) {
  const dir = o.dir || tempDir();
  const { electron, rec } = fakeElectron(o.electron);
  const net = o.net || fakeNet(o.netOpts);
  const calls = { show: [], quit: 0, flash: [] };
  const win = Object.assign({ visible: false, minimized: false, focused: false }, o.win || {});
  const sp = createServerPc({
    electron, userData: dir, net, iconPath: 'C:\\app\\build\\icon.ico',
    showWindow: (x) => calls.show.push(x || {}), requestQuit: () => { calls.quit += 1; },
    isPackaged: electron.app.isPackaged, env: o.env || {}, execPath: o.execPath || INSTALLED_EXE, pollMs: o.pollMs,
    windowState: () => win, flashWindow: (on) => calls.flash.push(on), pairPollMs: o.pairPollMs || 3600000, flashStepMs: 10
  });
  return { sp, rec, net, calls, dir, win };
}

const menuLabels = (tray) => tray.menu.items.map((i) => (i.type === 'separator' ? '-' : i.label));

describe('server-pc.json options store', () => {
  test('missing file: defaults (start with Windows off, stay awake on), stored next to network.json', () => {
    const dir = tempDir();
    assert.equal(optionsFile(dir), path.join(dir, 'server-pc.json'));
    assert.deepEqual(loadOptions(dir), { startWithWindows: false, stayAwake: true, closeNoticeShown: false });
    assert.deepEqual(defaultOptions(), loadOptions(dir));
    assert.equal(fs.existsSync(optionsFile(dir)), false, 'reading never creates the file');
  });

  test('save and load round trip; only known boolean keys are kept; no temp file is left', () => {
    const dir = path.join(tempDir(), 'not-yet-created');
    const saved = saveOptions(dir, { startWithWindows: true, stayAwake: false, closeNoticeShown: 'yes', extra: 1, mode: 'server' });
    assert.deepEqual(saved, { startWithWindows: true, stayAwake: false, closeNoticeShown: false });
    assert.deepEqual(loadOptions(dir), saved);
    assert.deepEqual(fs.readdirSync(dir), ['server-pc.json']);
    assert.deepEqual(JSON.parse(fs.readFileSync(optionsFile(dir), 'utf8')), saved);
  });

  test('a damaged or wrong-shaped file gives the defaults and never throws', () => {
    const dir = tempDir();
    for (const content of ['{ not json', '[]', 'null', '"text"', JSON.stringify({ startWithWindows: 1, stayAwake: 'no' })]) {
      fs.writeFileSync(optionsFile(dir), content);
      assert.deepEqual(loadOptions(dir), defaultOptions(), content);
    }
  });
});

describe('Start with Windows target', () => {
  test('unavailable when not packaged, with a reason', () => {
    const t = loginItemTarget({ isPackaged: false, env: {}, execPath: INSTALLED_EXE });
    assert.equal(t.available, false);
    assert.match(t.reason, /installed app/);
  });

  test('installed app: the running exe, quoted, started with --hidden under a fixed value name', () => {
    const t = loginItemTarget({ isPackaged: true, env: {}, execPath: INSTALLED_EXE });
    assert.deepEqual(t, { available: true, exe: INSTALLED_EXE, portable: false });
    assert.deepEqual(loginItemSettings(t.exe, true), { openAtLogin: true, path: `"${INSTALLED_EXE}"`, args: ['--hidden'], name: LOGIN_ITEM_NAME });
    assert.equal(loginItemSettings(`"${INSTALLED_EXE}"`, false).path, `"${INSTALLED_EXE}"`, 'never quoted twice');
  });

  test('portable exe: PORTABLE_EXECUTABLE_FILE, not the temporary unpacked exe; a relative value is ignored', () => {
    const temp = 'C:\\Users\\Ann\\AppData\\Local\\Temp\\2abc\\RockGold Inventory.exe';
    assert.deepEqual(loginItemTarget({ isPackaged: true, env: { PORTABLE_EXECUTABLE_FILE: PORTABLE_EXE }, execPath: temp }),
      { available: true, exe: PORTABLE_EXE, portable: true });
    assert.equal(loginItemTarget({ isPackaged: true, env: { PORTABLE_EXECUTABLE_FILE: 'x.exe' }, execPath: temp }).exe, temp);
  });

  test('--hidden on the command line', () => {
    assert.equal(startedHidden(['app.exe', '--hidden']), true);
    assert.equal(startedHidden(['app.exe']), false);
    assert.equal(startedHidden(undefined), false);
  });
});

describe('tray and stay awake follow the LAN server', () => {
  test('Offline / server stopped: no tray, no power blocker, closing the window quits', () => {
    const { sp, rec } = make({ netOpts: { mode: 'offline' } });
    sp.start();
    assert.equal(rec.trays.length, 0);
    assert.equal(rec.liveBlockers(), 0);
    assert.equal(sp.shouldHideOnClose(), false);
    assert.equal(sp.trayActive(), false);
    sp.dispose();
  });

  test('server running: tray with Open / status / Quit, stay awake on, close hides', () => {
    const { sp, rec, net, calls } = make({ netOpts: { running: true, port: 4500 } });
    sp.start();
    const tray = rec.tray();
    assert.ok(tray, 'tray created');
    assert.equal(tray.icon, 'C:\\app\\build\\icon.ico');
    assert.deepEqual(menuLabels(tray), ['Open RockGold Inventory', '-', 'LAN server running on port 4500 · 0 PCs connected', '-', 'Quit']);
    assert.equal(tray.menu.items[2].enabled, false, 'the status line is not clickable');
    assert.match(tray.tooltip, /LAN server running on port 4500/);
    tray.menu.items[0].click();
    tray.handlers.click();
    tray.menu.items[4].click();
    assert.equal(calls.show.length, 2);
    assert.equal(calls.quit, 1, 'Quit goes to main.js (clients warning, then app.quit)');
    assert.deepEqual(rec.blockerTypes, ['prevent-app-suspension']);
    assert.equal(rec.liveBlockers(), 1);
    assert.equal(sp.shouldHideOnClose(), true);
    // The connected count: distinct PCs seen recently.
    net.state.clients = [{ ip: '192.168.1.20' }];
    sp.refresh();
    assert.equal(rec.tray().menu.items[2].label, 'LAN server running on port 4500 · 1 PC connected');
    net.state.clients = [{ ip: '192.168.1.20' }, { ip: '192.168.1.21' }, { ip: '192.168.1.21' }];
    sp.refresh();
    assert.equal(rec.tray().menu.items[2].label, 'LAN server running on port 4500 · 2 PCs connected');
    assert.equal(rec.trays.length, 1, 'one tray icon, updated in place');
    sp.dispose();
  });

  test('the "still running" notice is shown once, also across restarts', () => {
    const dir = tempDir();
    const a = make({ dir, netOpts: { running: true } });
    a.sp.start();
    a.sp.afterHide();
    a.sp.afterHide();
    assert.equal(a.rec.balloons.length, 1);
    assert.equal(a.rec.balloons[0].content, CLOSE_NOTICE);
    assert.equal(CLOSE_NOTICE, 'RockGold Inventory is still running so other PCs can connect.');
    a.sp.dispose();
    const b = make({ dir, netOpts: { running: true } });
    b.sp.start();
    b.sp.afterHide();
    assert.equal(b.rec.balloons.length, 0);
    b.sp.dispose();
  });

  test('server stops: tray and blocker go away, a hidden window is shown again', () => {
    const { sp, rec, net, calls } = make({ netOpts: { running: true } });
    sp.start();
    net.state.running = false;
    net.state.mode = 'offline';
    sp.refresh();
    assert.equal(rec.tray(), null);
    assert.equal(rec.liveBlockers(), 0);
    assert.deepEqual(calls.show, [{ ifHidden: true }]);
    assert.equal(sp.shouldHideOnClose(), false);
    sp.dispose();
  });

  test('stay awake off: no blocker while serving; on again: blocker back', () => {
    const { sp, rec } = make({ netOpts: { running: true } });
    sp.start();
    assert.equal(rec.liveBlockers(), 1);
    sp.setOptions({ stayAwake: false });
    assert.equal(rec.liveBlockers(), 0);
    assert.equal(sp.status().stayAwakeActive, false);
    sp.setOptions({ stayAwake: true });
    assert.equal(rec.liveBlockers(), 1);
    sp.dispose();
  });

  test('dispose (real quit): tray and blocker released, no more refreshes, close never hides', () => {
    const { sp, rec, net } = make({ netOpts: { running: true, withOnChange: true } });
    sp.start();
    sp.dispose();
    assert.equal(rec.tray(), null);
    assert.equal(rec.liveBlockers(), 0);
    assert.equal(net.listeners.length, 0, 'unsubscribed from net.onChange');
    net.emit();
    sp.refresh();
    assert.equal(rec.trays.length, 1, 'no new tray after dispose');
    assert.equal(sp.shouldHideOnClose(), false);
    assert.equal(sp.trayActive(), false);
  });

  test('uses net.onChange when available', () => {
    const { sp, rec, net } = make({ netOpts: { running: false, withOnChange: true } });
    sp.start();
    assert.equal(net.listeners.length, 1);
    assert.equal(rec.tray(), null);
    net.state.running = true;
    net.emit();
    assert.ok(rec.tray(), 'tray after the change event');
    net.state.running = false;
    net.emit();
    assert.equal(rec.tray(), null);
    sp.dispose();
  });

  test('falls back to polling net.lanStatus() without net.onChange', async () => {
    const { sp, rec, net } = make({ netOpts: { running: false }, pollMs: 20 });
    sp.start();
    assert.equal(rec.tray(), null);
    net.state.running = true;
    for (let i = 0; i < 50 && !rec.tray(); i++) await sleep(20);
    assert.ok(rec.tray(), 'tray appears after a poll');
    sp.dispose();
  });

  test('a tray that cannot be created means closing quits normally', () => {
    const { electron } = fakeElectron();
    electron.Tray = class { constructor() { throw new Error('no notification area'); } };
    const err = console.error;
    console.error = () => {};
    try {
      const sp = createServerPc({ electron, userData: tempDir(), net: fakeNet({ running: true }), iconPath: 'x', showWindow() {}, requestQuit() {}, isPackaged: false });
      sp.start();
      assert.equal(sp.shouldHideOnClose(), false);
      sp.dispose();
    } finally { console.error = err; }
  });
});

describe('pairing requests while the window is in the tray or minimized', () => {
  const REQ = (id, pcName, code = '482193') => ({ requestId: id, pcName, ip: '192.168.1.40', code, requestedAt: 1, expiresAt: 2 });

  test('notification text: the PC name, never the match code; names are cleaned', () => {
    assert.equal(pairNoticeText([REQ('a', 'FRONT-DESK')]), 'FRONT-DESK wants to connect to RockGold Inventory. Open the app to approve.');
    assert.equal(pairNoticeText([REQ('a', 'A'), REQ('b', 'B')]), '2 PCs want to connect to RockGold Inventory. Open the app to approve.');
    assert.equal(cleanPcName('Bad\u0007\u202Ename\n  PC'), 'Badname PC');
    assert.equal(cleanPcName(''), 'A PC');
    assert.equal(cleanPcName('x'.repeat(80)).length, 40);
  });

  test('window hidden in the tray: one notification per new request, taskbar and tray flash, menu line', async () => {
    const { sp, rec, net, calls } = make({ netOpts: { running: true } });
    sp.start();
    sp.checkPairRequests();
    assert.equal(rec.balloons.length, 0, 'nothing waiting');
    net.state.requests = [REQ('r1', 'FRONT-DESK')];
    sp.checkPairRequests();
    assert.equal(rec.balloons.length, 1);
    assert.equal(rec.balloons[0].content, 'FRONT-DESK wants to connect to RockGold Inventory. Open the app to approve.');
    for (const b of rec.balloons) assert.ok(!JSON.stringify(b).includes('482193'), 'never the match code');
    assert.deepEqual(calls.flash, [true], 'taskbar flash');
    assert.equal(sp.status().pending, 1);
    assert.equal(sp.status().trayFlashing, true);
    const menu = rec.tray().menu.items;
    assert.equal(menu[3].label, '1 PC is waiting for approval…');
    assert.match(rec.tray().tooltip, /1 waiting for approval/);
    for (let i = 0; i < 50 && rec.images.length < 2; i++) await sleep(10);
    assert.ok(rec.images.some((i) => i && i.empty) && rec.images.includes('C:\\app\\build\\icon.ico'), 'the tray icon blinks');
    // The same request again: no second notification.
    sp.checkPairRequests();
    assert.equal(rec.balloons.length, 1);
    // Two more at once: one notification for both.
    net.state.requests = [REQ('r1', 'FRONT-DESK'), REQ('r2', 'STORE'), REQ('r3', 'KITCHEN')];
    sp.checkPairRequests();
    assert.equal(rec.balloons.length, 2);
    assert.equal(rec.balloons[1].content, '2 PCs want to connect to RockGold Inventory. Open the app to approve.');
    assert.equal(rec.tray().menu.items[3].label, '3 PCs are waiting for approval…');
    // Clicking the notification opens the window and stops the flashing.
    rec.tray().handlers['balloon-click']();
    assert.equal(calls.show.length, 1);
    assert.equal(sp.status().trayFlashing, false);
    assert.equal(calls.flash[calls.flash.length - 1], false);
    assert.equal(rec.images[rec.images.length - 1], 'C:\\app\\build\\icon.ico', 'icon restored');
    // The waiting line opens the window too.
    rec.tray().menu.items[3].click();
    assert.equal(calls.show.length, 2);
    // Requests handled: the line goes away.
    net.state.requests = [];
    sp.checkPairRequests();
    assert.equal(rec.tray().menu.items.length, 5);
    assert.equal(sp.status().pending, 0);
    sp.dispose();
  });

  test('window minimized: notification; window visible but not focused: taskbar flash only; focused: nothing', () => {
    const min = make({ netOpts: { running: true }, win: { visible: true, minimized: true } });
    min.sp.start();
    min.net.state.requests = [REQ('m1', 'A')];
    min.sp.checkPairRequests();
    assert.equal(min.rec.balloons.length, 1);
    min.sp.dispose();

    const back = make({ netOpts: { running: true }, win: { visible: true, focused: false } });
    back.sp.start();
    back.net.state.requests = [REQ('b1', 'B')];
    back.sp.checkPairRequests();
    assert.equal(back.rec.balloons.length, 0, 'the popup in the window shows it');
    assert.deepEqual(back.calls.flash, [true]);
    back.sp.dispose();

    const front = make({ netOpts: { running: true }, win: { visible: true, focused: true } });
    front.sp.start();
    front.net.state.requests = [REQ('f1', 'C')];
    front.sp.checkPairRequests();
    assert.equal(front.rec.balloons.length, 0);
    assert.deepEqual(front.calls.flash, []);
    assert.equal(front.sp.status().pending, 1, 'still counted in the tray menu');
    front.sp.dispose();
  });

  test('no tray (it could not be created): a Notification whose click opens the window', () => {
    const { electron, rec } = fakeElectron();
    electron.Tray = class { constructor() { throw new Error('no notification area'); } };
    const net = fakeNet({ running: true });
    const shown = [];
    const err = console.error;
    console.error = () => {};
    try {
      const sp = createServerPc({ electron, userData: tempDir(), net, iconPath: 'x.ico', showWindow: () => shown.push(1), requestQuit() {}, isPackaged: false, windowState: () => ({ visible: false }), pairPollMs: 3600000 });
      sp.start();
      net.state.requests = [REQ('n1', 'OFFICE')];
      sp.checkPairRequests();
      assert.equal(rec.notifications.length, 1);
      assert.equal(rec.notifications[0].o.body, 'OFFICE wants to connect to RockGold Inventory. Open the app to approve.');
      assert.equal(rec.notifications[0].shown, true);
      rec.notifications[0].handlers.click();
      assert.equal(shown.length, 1);
      sp.dispose();
    } finally { console.error = err; }
  });

  test('not serving, or pairRequests refuses: no notification, nothing thrown', () => {
    const { sp, rec, net } = make({ netOpts: { running: false } });
    sp.start();
    net.state.requests = [REQ('x1', 'X')];
    sp.checkPairRequests();
    net.state.running = true;
    sp.refresh();
    net.state.requestsThrow = true;
    sp.checkPairRequests();
    assert.equal(rec.balloons.length, 0);
    sp.dispose();
  });

  test('the 3-second poll runs by itself while serving', async () => {
    const { sp, rec, net } = make({ netOpts: { running: true }, pairPollMs: 20 });
    sp.start();
    net.state.requests = [REQ('p1', 'POLLED')];
    for (let i = 0; i < 50 && !rec.balloons.length; i++) await sleep(20);
    assert.equal(rec.balloons.length, 1);
    sp.dispose();
  });
});

describe('Start with Windows never touches the real login items in tests', () => {
  test('not packaged: turning it on is refused (NOT_AVAILABLE), nothing saved, setLoginItemSettings never called', () => {
    const { sp, rec, dir } = make({ netOpts: { running: true } });
    sp.start();
    assert.throws(() => sp.setOptions({ startWithWindows: true }), (e) => e.code === 'NOT_AVAILABLE' && /installed app/.test(e.message));
    assert.equal(loadOptions(dir).startWithWindows, false);
    assert.deepEqual(sp.setOptions({ startWithWindows: false }), { startWithWindows: false, stayAwake: true, canStartWithWindows: false, reason: sp.getOptions().reason });
    assert.equal(rec.loginSet.length, 0);
    assert.equal(rec.loginGet.length, 0);
    sp.dispose();
  });

  test('packaged: on and off write the login item for the exe with --hidden', () => {
    const { sp, rec, dir } = make({ electron: { isPackaged: true }, netOpts: { running: true } });
    sp.start();
    assert.equal(rec.loginSet.length, 0, 'nothing written at start while the option is off');
    assert.deepEqual(sp.setOptions({ startWithWindows: true }), { startWithWindows: true, stayAwake: true, canStartWithWindows: true });
    assert.deepEqual(rec.loginSet.pop(), { openAtLogin: true, path: `"${INSTALLED_EXE}"`, args: ['--hidden'], name: LOGIN_ITEM_NAME });
    assert.equal(loadOptions(dir).startWithWindows, true);
    sp.setOptions({ startWithWindows: false });
    assert.equal(rec.loginSet.pop().openAtLogin, false);
    assert.equal(loadOptions(dir).startWithWindows, false);
    sp.dispose();
  });

  test('packaged portable exe: the login item starts PORTABLE_EXECUTABLE_FILE', () => {
    const { sp, rec } = make({ electron: { isPackaged: true }, env: { PORTABLE_EXECUTABLE_FILE: PORTABLE_EXE }, execPath: 'C:\\Temp\\x\\RockGold Inventory.exe' });
    sp.start();
    sp.setOptions({ startWithWindows: true });
    assert.equal(rec.loginSet.pop().path, `"${PORTABLE_EXE}"`);
    sp.dispose();
  });

  test('Windows refuses the change: STARTUP_SETTING_FAILED and the option is unchanged', () => {
    const { sp, dir } = make({ electron: { isPackaged: true, loginThrows: true } });
    sp.start();
    assert.throws(() => sp.setOptions({ startWithWindows: true, stayAwake: false }), (e) => e.code === 'STARTUP_SETTING_FAILED');
    assert.deepEqual(loadOptions(dir), defaultOptions());
    sp.dispose();
  });

  test('at start: a missing entry is restored for the current exe; an existing one is left alone', () => {
    const dir = tempDir();
    saveOptions(dir, { startWithWindows: true });
    const missing = make({ dir, electron: { isPackaged: true, loginOpen: false } });
    missing.sp.start();
    assert.equal(missing.rec.loginSet.length, 1);
    assert.equal(missing.rec.loginSet[0].openAtLogin, true);
    assert.deepEqual(missing.rec.loginGet[0], { path: `"${INSTALLED_EXE}"`, args: ['--hidden'], name: LOGIN_ITEM_NAME });
    missing.sp.dispose();
    const present = make({ dir, electron: { isPackaged: true, loginOpen: true } });
    present.sp.start();
    assert.equal(present.rec.loginSet.length, 0, 'an entry the user disabled in Task Manager is not re-enabled');
    present.sp.dispose();
    const dev = make({ dir, electron: { isPackaged: false } });
    dev.sp.start();
    assert.equal(dev.rec.loginGet.length + dev.rec.loginSet.length, 0);
    dev.sp.dispose();
  });
});

describe('lan.serverOptions / lan.setServerOptions access rules', () => {
  let env;
  let r;
  let net;
  let sp;
  let staffToken;
  before(async () => {
    env = await createEnv();
    staffToken = env.tokens.staff;
    net = fakeNet({ running: true });
    const made = make({ dir: env.dir, net });
    sp = made.sp;
    sp.start();
    r = router.createRouter();
    registerServerPcActions(r, { net, serverPc: sp });
  });
  after(() => { sp.dispose(); env.close(); });
  beforeEach(() => { net.state.mode = 'server'; });

  const call = (action, payload, meta) => r.dispatch(action, payload, meta);
  const audits = () => env.db().prepare("SELECT * FROM audit_log WHERE action = 'LAN_SERVER_OPTIONS' ORDER BY log_id").all();

  test('admin on the server PC gets exactly { startWithWindows, stayAwake, canStartWithWindows, reason? }', async () => {
    const res = await call('lan.serverOptions', {}, { token: env.tokens.admin });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.deepEqual(Object.keys(res.data).sort(), ['canStartWithWindows', 'reason', 'startWithWindows', 'stayAwake']);
    assert.equal(res.data.startWithWindows, false);
    assert.equal(res.data.stayAwake, true);
    assert.equal(res.data.canStartWithWindows, false, 'tests run unpackaged');
    assert.equal(typeof res.data.reason, 'string');
  });

  test('staff: FORBIDDEN; no session: SESSION_EXPIRED', async () => {
    for (const a of ['lan.serverOptions', 'lan.setServerOptions']) {
      assert.equal((await call(a, { stayAwake: false }, { token: staffToken })).error.code, 'FORBIDDEN', a);
      assert.equal((await call(a, { stayAwake: false }, {})).error.code, 'SESSION_EXPIRED', a);
    }
    assert.equal(loadOptions(env.dir).stayAwake, true, 'nothing changed');
  });

  test('local only: refused over the network even for an administrator', async () => {
    for (const a of ['lan.serverOptions', 'lan.setServerOptions']) {
      const res = await call(a, { stayAwake: false }, { token: env.tokens.admin, remote: { ip: '192.168.1.50' } });
      assert.equal(res.error.code, 'NOT_AVAILABLE_REMOTELY', a);
    }
    const reachable = r.remoteReachable();
    assert.ok(!reachable.includes('lan.serverOptions') && !reachable.includes('lan.setServerOptions'));
    assert.equal(loadOptions(env.dir).stayAwake, true);
  });

  test('Offline mode: options can still be read and changed (e.g. Start with Windows off after Stop LAN server)', async () => {
    net.state.mode = 'offline';
    assert.equal((await call('lan.serverOptions', {}, { token: env.tokens.admin })).ok, true);
    // Same value as stored: the mode gate is open, and no audit entry is written (later tests count them).
    const r = await call('lan.setServerOptions', { stayAwake: true, startWithWindows: false }, { token: env.tokens.admin });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(loadOptions(env.dir).stayAwake, true);
    net.state.mode = 'server';
  });

  test('NOT_SERVER on a LAN client PC (the server checks the user, this PC refuses)', async () => {
    const clientRouter = router.createRouter();
    clientRouter.setTransport({ isClient: true, forward: (action, payload, token) => router.dispatch(action, payload, { token }) });
    const clientNet = fakeNet({ mode: 'client' });
    registerServerPcActions(clientRouter, { net: clientNet, serverPc: sp });
    assert.equal((await clientRouter.dispatch('lan.serverOptions', {}, { token: env.tokens.admin })).error.code, 'NOT_SERVER');
    assert.equal((await clientRouter.dispatch('lan.setServerOptions', { stayAwake: false }, { token: env.tokens.admin })).error.code, 'NOT_SERVER');
    assert.equal((await clientRouter.dispatch('lan.serverOptions', {}, { token: staffToken })).error.code, 'FORBIDDEN');
  });

  test('values must be booleans', async () => {
    for (const p of [{ stayAwake: 'no' }, { stayAwake: 0 }, { startWithWindows: null }, { startWithWindows: 'true' }]) {
      assert.equal((await call('lan.setServerOptions', p, { token: env.tokens.admin })).error.code, 'VALIDATION', JSON.stringify(p));
    }
    assert.deepEqual(loadOptions(env.dir), defaultOptions());
  });

  test('a change is saved, applied and audited; a call that changes nothing writes no entry', async () => {
    const res = await call('lan.setServerOptions', { stayAwake: false, ignored: true }, { token: env.tokens.admin });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.data.stayAwake, false);
    assert.deepEqual(Object.keys(res.data).sort(), ['canStartWithWindows', 'reason', 'startWithWindows', 'stayAwake']);
    assert.equal(loadOptions(env.dir).stayAwake, false);
    assert.equal(sp.status().stayAwakeActive, false);
    let rows = audits();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].entity, 'LAN');
    assert.equal(rows[0].details, 'Keep this PC awake while serving: on → off');
    assert.match(rows[0].user, /\(admin\)/);
    await call('lan.setServerOptions', { stayAwake: false }, { token: env.tokens.admin });
    await call('lan.setServerOptions', {}, { token: env.tokens.admin });
    assert.equal(audits().length, 1);
    await call('lan.setServerOptions', { stayAwake: true }, { token: env.tokens.admin });
    rows = audits();
    assert.equal(rows.length, 2);
    assert.equal(rows[1].details, 'Keep this PC awake while serving: off → on');
  });

  test('Start with Windows when not packaged: NOT_AVAILABLE with the reason, not audited', async () => {
    const before = audits().length;
    const res = await call('lan.setServerOptions', { startWithWindows: true }, { token: env.tokens.admin });
    assert.equal(res.error.code, 'NOT_AVAILABLE');
    assert.match(res.error.message, /installed app/);
    assert.equal(loadOptions(env.dir).startWithWindows, false);
    assert.equal(audits().length, before);
  });

  test('works on the server PC also while the LAN server is stopped (mode "server", not running)', async () => {
    net.state.running = false;
    const res = await call('lan.serverOptions', {}, { token: env.tokens.admin });
    assert.equal(res.ok, true);
    net.state.running = true;
  });
});
