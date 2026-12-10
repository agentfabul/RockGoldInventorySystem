'use strict';
/**
 * Server-PC options (docs/adr/0005-easy-lan-pairing.md, decision 4). Used by electron/main.js only.
 *
 * While the LAN server is running:
 *   - a tray icon is shown (Open RockGold Inventory / status line / Quit) and closing the window hides it to
 *     the tray, so client PCs keep working. main.js asks shouldHideOnClose() in the window's 'close' handler.
 *   - "Keep this PC awake while serving" (default on) holds powerSaveBlocker 'prevent-app-suspension'.
 * When the server is not running (Offline, client, or server stopped) there is no tray and no blocker, and
 * closing the window quits exactly as before.
 *
 * "Start with Windows" registers a Windows login item that starts the app with --hidden (main.js starts in the
 * tray when the LAN server is running, otherwise it shows the window). Unavailable when not packaged. The
 * portable exe runs from a temporary folder, so its login item points at PORTABLE_EXECUTABLE_FILE (the .exe the
 * user started), not process.execPath.
 *
 * Options live in <userData>/server-pc.json, separate from network.json:
 *   { startWithWindows: false, stayAwake: true, closeNoticeShown: false }
 * closeNoticeShown is internal: the "still running" tray notice is shown once.
 *
 * Pairing requests (ADR 0005, approve on the server): the approval popup is in the window (frontend/js/pairing.js),
 * so while the window is hidden in the tray or minimized nobody would see a request. net.onChange does not fire for
 * new requests, so net.pairRequests() is read every 3 s while the server runs. A new request then shows a Windows
 * notification (tray balloon; Notification when there is no tray) "<pcName> wants to connect to RockGold Inventory.
 * Open the app to approve.", flashes the taskbar button and the tray icon, and adds a line to the tray menu.
 * Clicking the notification, the tray icon or that line opens the window, where the popup shows the request.
 * The match code is never put in a notification: it must be compared on the two screens.
 *
 * The server state is followed through net.onChange(listener) (backend/net/mode.js) when it exists, otherwise by
 * reading net.lanStatus() every 5 s. A slow refresh also runs with onChange, because "PCs connected" counts PCs
 * seen in the last 5 minutes and so changes with time alone.
 *
 * Electron is injected (o.electron) so tests never touch the real tray, power settings or Windows startup entries.
 */
const fs = require('fs');
const path = require('path');
const { AppError } = require('../backend/services/util');

const OPTIONS_FILE = 'server-pc.json';
const HIDDEN_ARG = '--hidden';
/** Registry value name of the login item (HKCU\...\CurrentVersion\Run). Never change it: old entries would stay behind. */
const LOGIN_ITEM_NAME = 'RockGold Inventory';
const CONNECTED_WINDOW_MS = 5 * 60 * 1000; // same window as the close warning in main.js
const POLL_MS = 5000;
const SLOW_REFRESH_MS = 30000;
const PAIR_POLL_MS = 3000;
const FLASH_STEP_MS = 600;
const FLASH_FOR_MS = 60000;
const CLOSE_NOTICE = 'RockGold Inventory is still running so other PCs can connect.';
const REASON_NOT_PACKAGED = 'Start with Windows is only available in the installed app or the portable exe, not when running from source code.';

/* ------------------------------------------------------------ options store */
function optionsFile(userData) {
  return path.join(userData, OPTIONS_FILE);
}

function defaultOptions() {
  return { startWithWindows: false, stayAwake: true, closeNoticeShown: false };
}

/** Keeps only the known keys with boolean values; anything else takes the default. */
function cleanOptions(o) {
  const out = defaultOptions();
  if (!o || typeof o !== 'object' || Array.isArray(o)) return out;
  for (const k of Object.keys(out)) if (typeof o[k] === 'boolean') out[k] = o[k];
  return out;
}

/** Reads server-pc.json. Never throws: a missing or damaged file gives the defaults. */
function loadOptions(userData) {
  try { return cleanOptions(JSON.parse(fs.readFileSync(optionsFile(userData), 'utf8'))); } catch (e) { return defaultOptions(); }
}

/** Writes server-pc.json atomically (same way as network.json). Returns what was written. */
function saveOptions(userData, o) {
  const data = cleanOptions(o);
  fs.mkdirSync(userData, { recursive: true });
  const file = optionsFile(userData);
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
  return data;
}

/* ------------------------------------------------------------ start with Windows */
/**
 * Which executable a login item would start: { available: true, exe } or { available: false, reason }.
 * The portable exe's own process runs from a temporary folder; electron-builder's portable launcher sets
 * PORTABLE_EXECUTABLE_FILE to the .exe the user started.
 */
function loginItemTarget({ isPackaged, env, execPath }) {
  if (!isPackaged) return { available: false, reason: REASON_NOT_PACKAGED };
  const portable = env && typeof env.PORTABLE_EXECUTABLE_FILE === 'string' ? env.PORTABLE_EXECUTABLE_FILE.trim() : '';
  const exe = portable && path.isAbsolute(portable) ? portable : execPath;
  if (!exe) return { available: false, reason: 'The location of RockGold Inventory could not be determined.' };
  return { available: true, exe, portable: exe === portable };
}

/**
 * The app.setLoginItemSettings / getLoginItemSettings argument. Electron writes `path` into the Run key as it is,
 * so it is quoted here (install folders contain spaces).
 */
function loginItemSettings(exe, openAtLogin) {
  const quoted = /^".*"$/.test(exe) ? exe : `"${exe}"`;
  return { openAtLogin: !!openAtLogin, path: quoted, args: [HIDDEN_ARG], name: LOGIN_ITEM_NAME };
}

const startedHidden = (argv) => Array.isArray(argv) && argv.includes(HIDDEN_ARG);

/** A client-supplied PC name, safe to show in a notification (no control / direction characters, max 40). */
function cleanPcName(v) {
  const name = String(v === undefined || v === null ? '' : v)
    .replace(/[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u2028-\u202E\u2060-\u206F\uFEFF]/g, '')
    .replace(/\s+/g, ' ').trim().slice(0, 40).trim();
  return name || 'A PC';
}

/** Notification text for new pairing requests. Never contains the match code. */
function pairNoticeText(requests) {
  if (requests.length === 1) return `${cleanPcName(requests[0].pcName)} wants to connect to RockGold Inventory. Open the app to approve.`;
  return `${requests.length} PCs want to connect to RockGold Inventory. Open the app to approve.`;
}

/* ------------------------------------------------------------ tray, stay awake, options */
let active = null;

/**
 * @param o.electron     { app, Tray, Menu, powerSaveBlocker, nativeImage?, Notification? } (real Electron in main.js, fakes in tests)
 * @param o.userData     userData folder (server-pc.json)
 * @param o.net          the LAN mode instance (backend/net/mode.js createNetMode)
 * @param o.iconPath     tray icon file (build/icon.ico)
 * @param o.showWindow   () => void   shows and focuses the main window
 * @param o.requestQuit  () => void   the tray's Quit (main.js: clients warning, then app.quit())
 * @param o.windowState  () => { visible, minimized, focused }   the main window (pairing notifications)
 * @param o.flashWindow  (on) => void  flashes / stops flashing the taskbar button
 * @param o.isPackaged, o.env, o.execPath   for Start with Windows (default: app.isPackaged, process.env, process.execPath)
 * @param o.pollMs, o.slowRefreshMs, o.pairPollMs, o.flashStepMs   tests only
 */
function createServerPc(o) {
  const { app, Tray, Menu, powerSaveBlocker, nativeImage, Notification } = o.electron;
  const net = o.net;
  const target = () => loginItemTarget({
    isPackaged: o.isPackaged === undefined ? !!app.isPackaged : !!o.isPackaged,
    env: o.env || process.env,
    execPath: o.execPath || process.execPath
  });
  let opts = loadOptions(o.userData);
  let tray = null;
  let trayLabel = '';
  let blockerId = null;
  let timer = null;
  let unsubscribe = null;
  let subscribed = false;
  let trayFailed = false;
  let disposed = false;
  let last = { running: false, port: null, pcs: 0 };
  let pairTimer = null;
  let seenRequests = new Set();
  let pending = 0;
  let flashTimer = null;
  let flashOff = false;
  let windowFlashing = false;
  const notifications = new Set(); // keeps Notification objects alive until clicked or closed

  function readState() {
    try {
      const s = net.lanStatus();
      const running = !!(s && s.running);
      let pcs = 0;
      if (running && typeof net.recentClients === 'function') pcs = new Set(net.recentClients(CONNECTED_WINDOW_MS).map((c) => c.ip)).size;
      return { running, port: s && s.port, pcs };
    } catch (e) {
      console.error('[server-pc] could not read the LAN server state', e);
      return { running: false, port: null, pcs: 0 };
    }
  }

  function statusLine(s) {
    return `LAN server running on port ${s.port} · ${s.pcs} ${s.pcs === 1 ? 'PC' : 'PCs'} connected`;
  }

  /** Opens the window (tray, notification, menu): also ends the "attention" flashing. */
  function open() {
    stopAttention();
    o.showWindow();
  }

  function trayMenu(label) {
    const items = [
      { label: 'Open RockGold Inventory', click: () => open() },
      { type: 'separator' },
      { label, enabled: false }
    ];
    if (pending) items.push({ label: `${pending} ${pending === 1 ? 'PC is' : 'PCs are'} waiting for approval…`, click: () => open() });
    items.push({ type: 'separator' }, { label: 'Quit', click: () => o.requestQuit() });
    return Menu.buildFromTemplate(items);
  }

  function showTray(s) {
    const label = statusLine(s);
    if (!tray) {
      if (trayFailed) return;
      try {
        tray = new Tray(o.iconPath);
        tray.on('click', () => open());
        tray.on('double-click', () => open());
        tray.on('balloon-click', () => open());
      } catch (e) {
        console.error('[server-pc] the tray icon could not be created; closing the window will quit', e);
        tray = null;
        trayFailed = true;
        return;
      }
      trayLabel = '';
    }
    const key = `${label}|${pending}`;
    if (key !== trayLabel) {
      trayLabel = key;
      const waiting = pending ? `\n${pending} waiting for approval` : '';
      tray.setToolTip(`RockGold Inventory\n${label}${waiting}`.slice(0, 127));
      tray.setContextMenu(trayMenu(label));
    }
  }

  /* ---- pairing requests while the window is hidden or minimized */
  function stopTrayFlash() {
    if (flashTimer) clearInterval(flashTimer);
    flashTimer = null;
    if (flashOff && tray) { try { tray.setImage(o.iconPath); } catch (e) { /* ignore */ } }
    flashOff = false;
  }

  function startTrayFlash() {
    if (!tray || flashTimer || !nativeImage || typeof tray.setImage !== 'function') return;
    const blank = nativeImage.createEmpty();
    const until = Date.now() + FLASH_FOR_MS;
    flashTimer = setInterval(() => {
      if (!tray || disposed || Date.now() > until) { stopTrayFlash(); return; }
      flashOff = !flashOff;
      try { tray.setImage(flashOff ? blank : o.iconPath); } catch (e) { stopTrayFlash(); }
    }, o.flashStepMs || FLASH_STEP_MS);
    if (flashTimer.unref) flashTimer.unref();
  }

  /** Ends the tray and taskbar flashing (window opened or focused, or no request waiting any more). */
  function stopAttention() {
    stopTrayFlash();
    if (windowFlashing && o.flashWindow) { try { o.flashWindow(false); } catch (e) { /* ignore */ } }
    windowFlashing = false;
  }

  function notify(text) {
    if (tray) {
      try { tray.displayBalloon({ iconType: 'info', title: 'RockGold Inventory', content: text }); return; } catch (e) { /* try a Notification */ }
    }
    try {
      if (!Notification || (typeof Notification.isSupported === 'function' && !Notification.isSupported())) return;
      const n = new Notification({ title: 'RockGold Inventory', body: text, icon: o.iconPath });
      notifications.add(n);
      n.on('click', () => { notifications.delete(n); open(); });
      n.on('close', () => notifications.delete(n));
      n.show();
    } catch (e) { console.error('[server-pc] notification failed', e); }
  }

  function windowState() {
    try { return Object.assign({ visible: false, minimized: false, focused: false }, o.windowState ? o.windowState() : null); } catch (e) { return { visible: false, minimized: false, focused: false }; }
  }

  function setPending(n) {
    if (n === pending) return;
    pending = n;
    if (tray && last.running) showTray(last);
  }

  /** Reads the waiting pairing requests; new ones while nobody looks at the window get a notification. */
  function checkPairRequests() {
    if (disposed) return;
    if (!last.running || typeof net.pairRequests !== 'function') {
      seenRequests = new Set();
      setPending(0);
      stopAttention();
      return;
    }
    let list;
    try { list = net.pairRequests(); } catch (e) { return; } // e.g. NOT_SERVER while the mode changes
    list = (Array.isArray(list) ? list : []).filter((r) => r && typeof r.requestId === 'string');
    const fresh = list.filter((r) => !seenRequests.has(r.requestId));
    seenRequests = new Set(list.map((r) => r.requestId));
    setPending(list.length);
    if (!list.length) { stopAttention(); return; }
    if (!fresh.length) return;
    const w = windowState();
    if (!w.focused && o.flashWindow) { try { o.flashWindow(true); windowFlashing = true; } catch (e) { /* ignore */ } }
    if (!w.visible || w.minimized) {
      notify(pairNoticeText(fresh));
      startTrayFlash();
    }
  }

  function safeCheckPairRequests() {
    try { checkPairRequests(); } catch (e) { console.error('[server-pc] pairing check failed', e); }
  }

  function hideTray() {
    stopTrayFlash();
    if (!tray) return;
    try { tray.destroy(); } catch (e) { /* ignore */ }
    tray = null;
    trayLabel = '';
  }

  function applyPower(running) {
    const want = running && opts.stayAwake && !disposed;
    if (want && blockerId === null) {
      try { blockerId = powerSaveBlocker.start('prevent-app-suspension'); } catch (e) { console.error('[server-pc] stay awake failed', e); }
    } else if (!want && blockerId !== null) {
      try { if (powerSaveBlocker.isStarted(blockerId)) powerSaveBlocker.stop(blockerId); } catch (e) { /* ignore */ }
      blockerId = null;
    }
  }

  /** Re-reads the server state and updates the tray and the power blocker. */
  function refresh() {
    if (disposed) return last;
    const s = readState();
    const wasTray = !!tray;
    if (s.running) showTray(s);
    else hideTray();
    applyPower(s.running);
    last = s;
    // Never leave the app invisible: the server stopped while the window was in the tray.
    if (wasTray && !tray) { try { o.showWindow({ ifHidden: true }); } catch (e) { /* ignore */ } }
    return s;
  }

  function safeRefresh() {
    try { refresh(); } catch (e) { console.error('[server-pc] refresh failed', e); }
  }

  /** Keeps a "Start with Windows" entry pointing at the current exe (portable versions move). Never re-enables an entry turned off in Task Manager. */
  function reconcileLoginItem() {
    if (!opts.startWithWindows) return;
    const t = target();
    if (!t.available) return;
    try {
      const want = loginItemSettings(t.exe, true);
      const cur = app.getLoginItemSettings({ path: want.path, args: want.args, name: want.name });
      if (!cur || !cur.openAtLogin) app.setLoginItemSettings(want);
    } catch (e) { console.error('[server-pc] could not check the Start with Windows entry', e); }
  }

  function start() {
    if (typeof net.onChange === 'function') {
      try {
        const u = net.onChange(() => safeRefresh());
        if (typeof u === 'function') unsubscribe = u;
        subscribed = true;
      } catch (e) { console.error('[server-pc] net.onChange failed; polling instead', e); }
    }
    timer = setInterval(safeRefresh, subscribed ? (o.slowRefreshMs || SLOW_REFRESH_MS) : (o.pollMs || POLL_MS));
    if (timer.unref) timer.unref();
    pairTimer = setInterval(safeCheckPairRequests, o.pairPollMs || PAIR_POLL_MS);
    if (pairTimer.unref) pairTimer.unref();
    reconcileLoginItem();
    refresh();
  }

  /** lan.serverOptions result: { startWithWindows, stayAwake, canStartWithWindows, reason? } */
  function getOptions() {
    const t = target();
    const out = { startWithWindows: opts.startWithWindows, stayAwake: opts.stayAwake, canStartWithWindows: t.available };
    if (!t.available) out.reason = t.reason;
    return out;
  }

  /** changes: { startWithWindows?: boolean, stayAwake?: boolean } (validated by the action). Returns getOptions(). */
  function setOptions(changes) {
    const next = Object.assign({}, opts);
    if (typeof changes.startWithWindows === 'boolean') {
      const t = target();
      if (t.available) {
        try {
          app.setLoginItemSettings(loginItemSettings(t.exe, changes.startWithWindows));
        } catch (e) {
          throw new AppError('STARTUP_SETTING_FAILED', `Windows did not accept the Start with Windows setting: ${e && e.message ? e.message : e}`);
        }
      } else if (changes.startWithWindows) {
        throw new AppError('NOT_AVAILABLE', t.reason);
      }
      next.startWithWindows = changes.startWithWindows;
    }
    if (typeof changes.stayAwake === 'boolean') next.stayAwake = changes.stayAwake;
    opts = saveOptions(o.userData, next);
    applyPower(readState().running);
    return getOptions();
  }

  /** main.js, window 'close': hide to the tray instead of quitting? Only while the server runs and the tray exists. */
  function shouldHideOnClose() {
    if (disposed) return false;
    return refresh().running && !!tray;
  }

  /** After the window was hidden to the tray: the one-time notice. */
  function afterHide() {
    if (opts.closeNoticeShown || !tray) return;
    try {
      tray.displayBalloon({ iconType: 'info', title: 'RockGold Inventory', content: CLOSE_NOTICE });
    } catch (e) { /* the notice is optional */ }
    try { opts = saveOptions(o.userData, Object.assign({}, opts, { closeNoticeShown: true })); } catch (e) { opts.closeNoticeShown = true; }
  }

  /** Called first thing on a real quit (before-quit): no tray, no blocker, no more refreshes. */
  function dispose() {
    if (disposed) return;
    disposed = true;
    if (timer) clearInterval(timer);
    timer = null;
    if (pairTimer) clearInterval(pairTimer);
    pairTimer = null;
    stopAttention();
    notifications.clear();
    if (unsubscribe) { try { unsubscribe(); } catch (e) { /* ignore */ } }
    hideTray();
    applyPower(false);
  }

  const api = {
    start, refresh, getOptions, setOptions, shouldHideOnClose, afterHide, dispose, stopAttention,
    checkPairRequests,
    trayActive: () => !!tray && !disposed,
    /** The tray's Quit (also used by the e2e harnesses). */
    quit: () => o.requestQuit(),
    /** Diagnostics and tests. */
    status: () => ({ running: last.running, port: last.port, pcs: last.pcs, tray: !!tray, trayLabel: trayLabel.split('|')[0], pending, trayFlashing: !!flashTimer, stayAwakeActive: blockerId !== null, disposed })
  };
  active = api;
  return api;
}

module.exports = {
  createServerPc, loadOptions, saveOptions, defaultOptions, optionsFile, loginItemTarget, loginItemSettings, startedHidden,
  cleanPcName, pairNoticeText,
  OPTIONS_FILE, HIDDEN_ARG, LOGIN_ITEM_NAME, CLOSE_NOTICE, CONNECTED_WINDOW_MS,
  /** The instance created by main.js (e2e harnesses: trigger the tray's Quit). */
  activeInstance: () => active
};
