'use strict';
/**
 * Electron main process (desktop shell): window, security hardening, IPC bridge,
 * automatic backups, single-instance lock and the LAN mode wiring (backend/net/, ADR 0004).
 * Server-PC options (tray, Start with Windows, stay awake; ADR 0005) are in ./server-pc.js.
 *
 * Closing and quitting:
 *   - LAN server running (and the tray icon exists): closing the window only hides it to the tray. Nothing
 *     else happens: no backup, no shutdown. The tray's Quit is the real quit (quitFromTray).
 *   - Otherwise (Offline, LAN client, server stopped): closing the window quits as before.
 *   - A real quit always goes through app.quit() -> 'before-quit': tray and stay-awake are released, the LAN
 *     server stops, the close backup is written, the database is closed, then the app quits.
 *
 * Business logic lives in backend/services/, the API in backend/api/
 * (actions.js = action list, desktop-actions.js = dialogs, PDF, print, backup/restore, import).
 */
const fs = require('fs');
const path = require('path');
const { app, BrowserWindow, ipcMain, dialog, session, Menu, Tray, powerSaveBlocker, nativeImage, Notification } = require('electron');
const { createAppUrlCheck, requestAllowed } = require('./app-url');
const connection = require('../backend/db/connection');
const { migrateLegacyData } = require('../backend/db/legacy-data');
const router = require('../backend/api/router');
const { registerDesktopActions } = require('../backend/api/desktop-actions');
const { registerNetActions } = require('../backend/api/net-actions');
const { registerServerPcActions } = require('../backend/api/server-pc-actions');
const { createNetMode } = require('../backend/net/mode');
const backup = require('../backend/services/backup');
const { createServerPc, startedHidden } = require('./server-pc');

const APP_VERSION = app.getVersion();
const FRONTEND_DIR = path.join(__dirname, '..', 'frontend');
const INDEX_FILE = path.join(FRONTEND_DIR, 'index.html');
// build/icon.* is packed into the app through "files" in build/electron-builder.json (needed for the tray).
const ICON_FILE = path.join(__dirname, '..', 'build', process.platform === 'win32' ? 'icon.ico' : 'icon.png');
// Started by "Start with Windows": stay in the tray if the LAN server runs, otherwise show the window.
const START_HIDDEN = startedHidden(process.argv);

let mainWindow = null;
let paths = null;
let quitting = false;
let dailyTimer = null;
let net = null; // LAN mode (offline | server | client)
let closeConfirmed = false;
let serverPc = null; // tray, stay awake, Start with Windows (./server-pc.js)
let windowShown = false; // false while started hidden in the tray: keep the saved window state
let pendingMaximize = false; // maximize() would show a hidden window, so it waits for the first show
let sessionEnding = false;
const CLOSE_WARNING_MS = 5 * 60 * 1000;

app.setAppUserModelId('com.rockgold.canteenstock');

// ---------------------------------------------------------------- single instance
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', (event, argv) => {
    if (!startedHidden(argv)) showMainWindow();
  });
  app.whenReady().then(start).catch((e) => {
    dialog.showErrorBox('RockGold Inventory could not start', String(e && e.message || e));
    app.exit(1);
  });
}

function resolvePaths() {
  const userData = app.getPath('userData');
  return {
    userData,
    dbPath: path.join(userData, 'data', 'canteen.db'),
    backupsDir: path.join(userData, 'backups'),
    windowState: path.join(userData, 'window-state.json')
  };
}

// ---------------------------------------------------------------- window state
function loadWindowState() {
  try {
    const s = JSON.parse(fs.readFileSync(paths.windowState, 'utf8'));
    if (s && s.width >= 1024 && s.height >= 700) return s;
  } catch (e) { /* first run */ }
  return { width: 1366, height: 820, maximized: true };
}

function saveWindowState() {
  if (!mainWindow || mainWindow.isDestroyed() || !windowShown) return;
  const b = mainWindow.getNormalBounds();
  const s = { x: b.x, y: b.y, width: b.width, height: b.height, maximized: mainWindow.isMaximized() };
  try { fs.writeFileSync(paths.windowState, JSON.stringify(s)); } catch (e) { /* ignore */ }
}

// ---------------------------------------------------------------- security
// A file of the app itself: file: with no host (no UNC) and a path inside the frontend folder.
const isAppUrl = createAppUrlCheck(FRONTEND_DIR);

function hardenSession() {
  // No network access at all, and file: only for the app's own files: report HTML from a LAN
  // server must not reach UNC paths or other local files. The hidden PDF / print window has its
  // own session (backend/api/desktop-actions.js) that allows only its temporary report file.
  session.defaultSession.webRequest.onBeforeRequest((details, cb) => {
    const ok = requestAllowed(isAppUrl, details.url);
    if (!ok) console.warn('[security] blocked request', String(details.url).slice(0, 200));
    cb({ cancel: !ok });
  });
  session.defaultSession.setPermissionRequestHandler((wc, perm, cb) => cb(false));
  session.defaultSession.setPermissionCheckHandler(() => false);
}

app.on('web-contents-created', (event, contents) => {
  contents.on('will-navigate', (e, url) => { if (!isAppUrl(url)) e.preventDefault(); });
  contents.on('will-redirect', (e, url) => { if (!isAppUrl(url)) e.preventDefault(); });
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  contents.on('will-attach-webview', (e) => e.preventDefault());
});

// ---------------------------------------------------------------- startup
async function start() {
  paths = resolvePaths();
  hardenSession();
  // LAN mode (userData/network.json). A client PC uses the server's data: its own database is
  // neither opened nor migrated, and every non-local action is forwarded by the router.
  net = createNetMode({
    userData: paths.userData,
    appVersion: APP_VERSION,
    schemaVersion: connection.latestVersion(),
    router,
    hooks: {
      openDatabase: () => connection.open(paths.dbPath),
      closeDatabase: () => connection.close(),
      reloadWindow: () => { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.reload(); }
    }
  });
  const mode = net.init();
  if (mode !== 'client' && !(await openLocalData())) return;
  registerDesktopActions(router, {
    paths,
    appVersion: APP_VERSION,
    getMainWindow: () => mainWindow,
    relaunchAfterRestore: () => { quitting = true; if (serverPc) serverPc.dispose(); net.shutdown().catch(() => {}); connection.close(); app.relaunch(); app.exit(0); }
  });
  registerNetActions(router, net);
  serverPc = createServerPc({
    electron: { app, Tray, Menu, powerSaveBlocker, nativeImage, Notification },
    userData: paths.userData,
    net,
    iconPath: ICON_FILE,
    showWindow: showMainWindow,
    requestQuit: quitFromTray,
    // Pairing requests while the window is in the tray or minimized: notification + flashing (server-pc.js).
    windowState: () => (mainWindow && !mainWindow.isDestroyed()
      ? { visible: mainWindow.isVisible(), minimized: mainWindow.isMinimized(), focused: mainWindow.isFocused() } : null),
    flashWindow: (on) => { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.flashFrame(on); }
  });
  registerServerPcActions(router, { net, serverPc });
  ipcMain.handle('api', async (event, msg) => {
    if (!event.senderFrame || !isAppUrl(event.senderFrame.url)) return { ok: false, error: { code: 'FORBIDDEN', message: 'Untrusted caller.' } };
    const m = msg && typeof msg === 'object' ? msg : {};
    return router.dispatch(String(m.action || ''), m.payload, { token: typeof m.token === 'string' ? m.token : null, extra: { sender: event.sender } });
  });
  Menu.setApplicationMenu(null);
  // A LAN server with "Start automatically" listens before anyone signs in. Offline mode opens no port.
  if (mode === 'server') await net.autoStart();
  serverPc.start();
  createWindow({ hidden: START_HIDDEN && serverPc.trayActive() });
  scheduleDailyBackup();
}

/** Opens this PC's database (Offline and LAN server mode). Returns false after showing an error and exiting. */
async function openLocalData() {
  // v1.2.0 rename: bring the data over from %APPDATA%\Canteen Stock on first start.
  try {
    const moved = await migrateLegacyData({ appDataDir: app.getPath('appData'), userDataDir: paths.userData });
    if (moved.migrated) console.log(`[startup] data copied from ${moved.from} (${moved.backupsCopied} backup file(s))`);
  } catch (e) {
    dialog.showErrorBox('Your data could not be moved',
      `RockGold Inventory (formerly Canteen Stock) could not copy your existing data.\n\n${e.message}\n\n`
      + 'Nothing was changed in the old folder and no new data was created. Close any open copy of Canteen Stock '
      + 'and start RockGold Inventory again.\n\n'
      + 'If it keeps failing: rename that folder to "Canteen Stock (old)", start RockGold Inventory, complete the setup '
      + 'and restore your latest .csbak backup (Settings → Backup & Restore).');
    app.exit(1);
    return false;
  }
  try {
    connection.open(paths.dbPath);
  } catch (e) {
    dialog.showErrorBox('Database error', `The database could not be opened:\n${e.message}\n\nLocation: ${paths.dbPath}`);
    app.exit(1);
    return false;
  }
  return true;
}

/**
 * LAN server: quitting disconnects client PCs, so ask first if any were active recently.
 * Returns true when the app may quit. Used by the tray's Quit and, when there is no tray, by closing the window.
 */
function confirmQuitWithClients() {
  if (quitting || closeConfirmed || !net) return true;
  const active = net.recentClients(CLOSE_WARNING_MS);
  if (!active.length) return true;
  const box = {
    type: 'warning',
    buttons: ['Keep open', 'Close anyway'],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
    title: 'RockGold Inventory',
    message: 'Other PCs are using this LAN server.',
    detail: `${active.length} client PC(s) used this PC in the last 5 minutes. If you close RockGold Inventory, they are disconnected and cannot work until it is open again.`
  };
  // From the tray the window may be hidden: a dialog owned by a hidden window would not be seen.
  const parent = mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible() ? mainWindow : null;
  const choice = parent ? dialog.showMessageBoxSync(parent, box) : dialog.showMessageBoxSync(box);
  if (choice === 0) return false;
  closeConfirmed = true;
  return true;
}

/** The tray's Quit: the clients warning, then a real quit (before-quit: close backup). */
function quitFromTray() {
  if (!confirmQuitWithClients()) return;
  app.quit();
}

function showMainWindow(opts = {}) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (opts.ifHidden && mainWindow.isVisible()) return;
  if (serverPc) serverPc.stopAttention();
  if (pendingMaximize) { pendingMaximize = false; mainWindow.maximize(); }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

/** Window 'close': hide to the tray while the LAN server runs, otherwise the normal close (and quit). */
function onWindowClose(e) {
  saveWindowState();
  if (!quitting && !closeConfirmed && !sessionEnding && serverPc && serverPc.shouldHideOnClose()) {
    e.preventDefault();
    mainWindow.hide();
    serverPc.afterHide();
    return;
  }
  if (!confirmQuitWithClients()) e.preventDefault();
}

function createWindow({ hidden = false } = {}) {
  const st = loadWindowState();
  mainWindow = new BrowserWindow({
    x: st.x, y: st.y, width: st.width, height: st.height, minWidth: 1024, minHeight: 700,
    show: false, backgroundColor: '#F7F6F3', title: 'RockGold Inventory',
    icon: ICON_FILE,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true,
      allowRunningInsecureContent: false, spellcheck: false, devTools: !app.isPackaged
    }
  });
  mainWindow.on('show', () => { windowShown = true; });
  mainWindow.on('focus', () => { if (serverPc) serverPc.stopAttention(); });
  if (st.maximized) {
    if (hidden) pendingMaximize = true;
    else mainWindow.maximize();
  }
  mainWindow.once('ready-to-show', () => { if (!hidden) mainWindow.show(); });
  mainWindow.on('resize', saveWindowState);
  mainWindow.on('move', saveWindowState);
  mainWindow.on('close', onWindowClose);
  mainWindow.on('session-end', () => { sessionEnding = true; });
  mainWindow.on('closed', () => { mainWindow = null; });
  mainWindow.loadFile(INDEX_FILE);
}

// ---------------------------------------------------------------- backups
function scheduleDailyBackup() {
  const run = async () => {
    try {
      if (connection.isOpen() && backup.dailyDue(connection.get())) {
        await backup.autoBackup(connection.get(), paths.backupsDir, { appVersion: APP_VERSION, kind: 'daily' });
      }
    } catch (e) { console.error('[backup] daily backup failed', e); }
  };
  setTimeout(run, 15000);
  dailyTimer = setInterval(run, 30 * 60 * 1000);
}

app.on('before-quit', (e) => {
  if (serverPc) serverPc.dispose(); // a real quit: no tray, no stay awake, never hide the window again
  if (net) net.shutdown().catch((err) => console.error('[lan] stop failed', err));
  if (quitting || !connection.isOpen()) return;
  e.preventDefault();
  quitting = true;
  if (dailyTimer) clearInterval(dailyTimer);
  backup.autoBackup(connection.get(), paths.backupsDir, { appVersion: APP_VERSION, kind: 'close' })
    .catch((err) => console.error('[backup] close backup failed', err))
    .finally(() => { connection.close(); app.quit(); });
});

app.on('window-all-closed', () => app.quit());
