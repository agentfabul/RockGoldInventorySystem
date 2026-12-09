'use strict';
/**
 * Electron main process (desktop shell): window, security hardening, IPC bridge,
 * automatic backups, single-instance lock and the LAN mode wiring (backend/net/, ADR 0004).
 *
 * Business logic lives in backend/services/, the API in backend/api/
 * (actions.js = action list, desktop-actions.js = dialogs, PDF, print, backup/restore, import).
 */
const fs = require('fs');
const path = require('path');
const { app, BrowserWindow, ipcMain, dialog, session, Menu } = require('electron');
const { createAppUrlCheck, requestAllowed } = require('./app-url');
const connection = require('../backend/db/connection');
const { migrateLegacyData } = require('../backend/db/legacy-data');
const router = require('../backend/api/router');
const { registerDesktopActions } = require('../backend/api/desktop-actions');
const { registerNetActions } = require('../backend/api/net-actions');
const { createNetMode } = require('../backend/net/mode');
const backup = require('../backend/services/backup');

const APP_VERSION = app.getVersion();
const FRONTEND_DIR = path.join(__dirname, '..', 'frontend');
const INDEX_FILE = path.join(FRONTEND_DIR, 'index.html');

let mainWindow = null;
let paths = null;
let quitting = false;
let dailyTimer = null;
let net = null; // LAN mode (offline | server | client)
let closeConfirmed = false;
const CLOSE_WARNING_MS = 5 * 60 * 1000;

app.setAppUserModelId('com.rockgold.canteenstock');

// ---------------------------------------------------------------- single instance
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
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
  if (!mainWindow || mainWindow.isDestroyed()) return;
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
    relaunchAfterRestore: () => { quitting = true; net.shutdown().catch(() => {}); connection.close(); app.relaunch(); app.exit(0); }
  });
  registerNetActions(router, net);
  ipcMain.handle('api', async (event, msg) => {
    if (!event.senderFrame || !isAppUrl(event.senderFrame.url)) return { ok: false, error: { code: 'FORBIDDEN', message: 'Untrusted caller.' } };
    const m = msg && typeof msg === 'object' ? msg : {};
    return router.dispatch(String(m.action || ''), m.payload, { token: typeof m.token === 'string' ? m.token : null, extra: { sender: event.sender } });
  });
  Menu.setApplicationMenu(null);
  // A LAN server with "Start automatically" listens before anyone signs in. Offline mode opens no port.
  if (mode === 'server') await net.autoStart();
  createWindow();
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

/** LAN server: closing the window disconnects client PCs, so ask first if any were active recently. */
function confirmCloseWithClients(e) {
  if (quitting || closeConfirmed || !net) return;
  const active = net.recentClients(CLOSE_WARNING_MS);
  if (!active.length) return;
  const choice = dialog.showMessageBoxSync(mainWindow, {
    type: 'warning',
    buttons: ['Keep open', 'Close anyway'],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
    title: 'RockGold Inventory',
    message: 'Other PCs are using this LAN server.',
    detail: `${active.length} client PC(s) used this PC in the last 5 minutes. If you close RockGold Inventory, they are disconnected and cannot work until it is open again.`
  });
  if (choice === 0) { e.preventDefault(); return; }
  closeConfirmed = true;
}

function createWindow() {
  const st = loadWindowState();
  mainWindow = new BrowserWindow({
    x: st.x, y: st.y, width: st.width, height: st.height, minWidth: 1024, minHeight: 700,
    show: false, backgroundColor: '#F7F8F7', title: 'RockGold Inventory',
    icon: path.join(__dirname, '..', 'build', process.platform === 'win32' ? 'icon.ico' : 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true,
      allowRunningInsecureContent: false, spellcheck: false, devTools: !app.isPackaged
    }
  });
  if (st.maximized) mainWindow.maximize();
  mainWindow.once('ready-to-show', () => mainWindow.show());
  mainWindow.on('resize', saveWindowState);
  mainWindow.on('move', saveWindowState);
  mainWindow.on('close', confirmCloseWithClients);
  mainWindow.on('close', saveWindowState);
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
