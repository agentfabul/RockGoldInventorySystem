'use strict';
/**
 * Electron main process: window, security hardening, IPC, native dialogs,
 * PDF/Excel export, printing, automatic backups and single-instance lock.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { app, BrowserWindow, ipcMain, dialog, session, shell, Menu } = require('electron');
const connection = require('./db/connection');
const router = require('./ipc/router');
const settingsSvc = require('./services/settings');
const backup = require('./services/backup');
const report = require('./services/report');
const excel = require('./services/excel');
const importSvc = require('./services/import');
const audit = require('./services/audit');
const { fail } = require('./services/util');

const APP_VERSION = app.getVersion();
const RENDERER_DIR = path.join(__dirname, '..', 'renderer');
const INDEX_FILE = path.join(RENDERER_DIR, 'index.html');

let mainWindow = null;
let paths = null;
let quitting = false;
let dailyTimer = null;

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
    dialog.showErrorBox('Canteen Stock could not start', String(e && e.message || e));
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
function isAppUrl(url) {
  try {
    const u = new URL(url);
    return u.protocol === 'file:' && path.normalize(decodeURIComponent(u.pathname.replace(/^\/([A-Za-z]:)/, '$1'))).toLowerCase()
      .startsWith(path.normalize(RENDERER_DIR).toLowerCase());
  } catch (e) {
    return false;
  }
}

function hardenSession() {
  // Block every request that is not a local file (no network access at all).
  session.defaultSession.webRequest.onBeforeRequest((details, cb) => {
    const ok = /^(file|devtools|data|blob):/i.test(details.url);
    if (!ok) console.warn('[security] blocked request', details.url);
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
  try {
    connection.open(paths.dbPath);
  } catch (e) {
    dialog.showErrorBox('Database error', `The database could not be opened:\n${e.message}\n\nLocation: ${paths.dbPath}`);
    app.exit(1);
    return;
  }
  registerDesktopActions();
  ipcMain.handle('api', async (event, msg) => {
    if (!event.senderFrame || !isAppUrl(event.senderFrame.url)) return { ok: false, error: { code: 'FORBIDDEN', message: 'Untrusted caller.' } };
    const m = msg && typeof msg === 'object' ? msg : {};
    return router.dispatch(String(m.action || ''), m.payload, { token: typeof m.token === 'string' ? m.token : null, extra: { sender: event.sender } });
  });
  Menu.setApplicationMenu(null);
  createWindow();
  scheduleDailyBackup();
}

function createWindow() {
  const st = loadWindowState();
  mainWindow = new BrowserWindow({
    x: st.x, y: st.y, width: st.width, height: st.height, minWidth: 1024, minHeight: 700,
    show: false, backgroundColor: '#F7F8F7', title: 'Canteen Stock',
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
  if (quitting || !connection.isOpen()) return;
  e.preventDefault();
  quitting = true;
  if (dailyTimer) clearInterval(dailyTimer);
  backup.autoBackup(connection.get(), paths.backupsDir, { appVersion: APP_VERSION, kind: 'close' })
    .catch((err) => console.error('[backup] close backup failed', err))
    .finally(() => { connection.close(); app.quit(); });
});

app.on('window-all-closed', () => app.quit());

// ---------------------------------------------------------------- helpers
function lastDir() {
  const d = settingsSvc.getInternal(connection.get(), 'LAST_EXPORT_DIR');
  return d && fs.existsSync(d) ? d : app.getPath('documents');
}
function rememberDir(file) {
  settingsSvc.setInternal(connection.get(), 'LAST_EXPORT_DIR', path.dirname(file));
}
function safeName(s) {
  return String(s).replace(/[^A-Za-z0-9]+/g, '_').replace(/^_|_$/g, '');
}
function win(ctx) {
  return BrowserWindow.fromWebContents(ctx.extra.sender) || mainWindow;
}

async function renderPdf(htmlText) {
  const tmp = path.join(os.tmpdir(), `canteenstock-report-${process.pid}-${Date.now()}.html`);
  fs.writeFileSync(tmp, htmlText, 'utf8');
  const w = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, javascript: false } });
  try {
    await w.loadFile(tmp);
    return await w.webContents.printToPDF({ landscape: true, pageSize: 'A4', printBackground: true, margins: { marginType: 'default' } });
  } finally {
    w.destroy();
    try { fs.unlinkSync(tmp); } catch (e) { /* ignore */ }
  }
}

// ---------------------------------------------------------------- desktop actions
function registerDesktopActions() {
  const A = router;

  A.register('app.info', {
    access: A.USER,
    fn: (ctx) => ({
      version: APP_VERSION, electron: process.versions.electron, platform: `${os.type()} ${os.release()} ${os.arch()}`,
      dbPath: paths.dbPath, backupsDir: paths.backupsDir, userData: paths.userData,
      schemaVersion: ctx.db.prepare('SELECT MAX(version) v FROM schema_version').get().v
    })
  });

  A.register('reports.exportPdf', {
    access: A.USER, async: true,
    fn: async (ctx, p) => {
      const d = report.getData(ctx, p);
      const res = await dialog.showSaveDialog(win(ctx), {
        title: 'Save PDF report', defaultPath: path.join(lastDir(), `Canteen_Inventory_${safeName(d.period.label)}.pdf`),
        filters: [{ name: 'PDF document', extensions: ['pdf'] }]
      });
      if (res.canceled || !res.filePath) return { canceled: true };
      const pdf = await renderPdf(report.renderHtml(d));
      fs.writeFileSync(res.filePath, pdf);
      rememberDir(res.filePath);
      audit.log(ctx.db, ctx.user, 'EXPORT_PDF', 'REPORTS', d.period.label, res.filePath);
      return { file: res.filePath };
    }
  });

  A.register('reports.exportExcel', {
    access: A.USER, async: true,
    fn: async (ctx, p) => {
      const d = report.getData(ctx, p);
      const res = await dialog.showSaveDialog(win(ctx), {
        title: 'Save Excel workbook', defaultPath: path.join(lastDir(), `Canteen_Inventory_${safeName(d.period.label)}.xlsx`),
        filters: [{ name: 'Excel workbook', extensions: ['xlsx'] }]
      });
      if (res.canceled || !res.filePath) return { canceled: true };
      fs.writeFileSync(res.filePath, excel.toBuffer(d));
      rememberDir(res.filePath);
      audit.log(ctx.db, ctx.user, 'EXPORT_EXCEL', 'REPORTS', d.period.label, res.filePath);
      return { file: res.filePath };
    }
  });

  A.register('reports.print', {
    access: A.USER, async: true,
    fn: async (ctx, p) => {
      const d = report.getData(ctx, p);
      const tmp = path.join(os.tmpdir(), `canteenstock-print-${process.pid}-${Date.now()}.html`);
      fs.writeFileSync(tmp, report.renderHtml(d), 'utf8');
      const w = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, javascript: false } });
      try {
        await w.loadFile(tmp);
        const ok = await new Promise((resolve) => w.webContents.print({ silent: false, printBackground: true, landscape: true }, (success) => resolve(success)));
        return { printed: ok };
      } finally {
        w.destroy();
        try { fs.unlinkSync(tmp); } catch (e) { /* ignore */ }
      }
    }
  });

  A.register('files.reveal', {
    access: A.USER,
    fn: (ctx, p) => {
      const f = String(p.file || '');
      if (!f || !fs.existsSync(f)) fail('NOT_FOUND', 'File not found.');
      if (!/\.(pdf|xlsx|csbak)$/i.test(f)) fail('FORBIDDEN', 'Only exported files can be shown.');
      shell.showItemInFolder(f);
      return { ok: true };
    }
  });

  // ---- backup / restore (admin)
  A.register('backup.info', {
    access: A.ADMIN,
    fn: (ctx) => Object.assign(backup.info(ctx.db, paths), { appVersion: APP_VERSION })
  });

  A.register('backup.now', {
    access: A.ADMIN, async: true,
    fn: async (ctx, p) => {
      let file;
      if (p.toBackupsFolder) {
        file = path.join(paths.backupsDir, `CanteenStock-${backup.stampForFile()}-manual.csbak`);
      } else {
        const res = await dialog.showSaveDialog(win(ctx), {
          title: 'Save backup (choose a folder or USB drive)',
          defaultPath: path.join(lastDir(), `CanteenStock-Backup-${backup.stampForFile()}.csbak`),
          filters: [{ name: 'Canteen Stock backup', extensions: ['csbak'] }]
        });
        if (res.canceled || !res.filePath) return { canceled: true };
        file = res.filePath;
        rememberDir(file);
      }
      const out = await backup.createBackup(ctx.db, file, { appVersion: APP_VERSION, kind: 'manual', user: ctx.user });
      return { file: out.file, manifest: out.manifest };
    }
  });

  A.register('backup.chooseRestore', {
    access: A.ADMIN, async: true,
    fn: async (ctx) => {
      const res = await dialog.showOpenDialog(win(ctx), {
        title: 'Choose a backup to restore', defaultPath: paths.backupsDir, properties: ['openFile'],
        filters: [{ name: 'Canteen Stock backup', extensions: ['csbak'] }]
      });
      if (res.canceled || !res.filePaths.length) return { canceled: true };
      const manifest = backup.inspect(res.filePaths[0]);
      return { file: res.filePaths[0], manifest };
    }
  });

  A.register('backup.inspect', {
    access: A.ADMIN,
    fn: (ctx, p) => {
      const f = String(p.file || '');
      if (!/\.csbak$/i.test(f)) fail('VALIDATION', 'Choose a .csbak backup file.');
      return { file: f, manifest: backup.inspect(f) };
    }
  });

  A.register('backup.restore', {
    access: A.ADMIN, async: true,
    fn: async (ctx, p) => {
      const f = String(p.file || '');
      if (!/\.csbak$/i.test(f) || !fs.existsSync(f)) fail('VALIDATION', 'Choose a valid .csbak backup file.');
      if (p.confirm !== 'RESTORE') fail('VALIDATION', 'Type RESTORE to confirm.');
      const out = await backup.restore(f, { dbPath: paths.dbPath, backupsDir: paths.backupsDir, appVersion: APP_VERSION, user: ctx.user });
      setTimeout(() => { quitting = true; connection.close(); app.relaunch(); app.exit(0); }, 1500);
      return { restored: true, manifest: out.manifest, safetyBackup: out.safetyBackup };
    }
  });

  A.register('backup.openFolder', {
    access: A.ADMIN,
    fn: (ctx, p) => {
      const dir = p.which === 'data' ? path.dirname(paths.dbPath) : paths.backupsDir;
      fs.mkdirSync(dir, { recursive: true });
      shell.openPath(dir);
      return { ok: true };
    }
  });

  // ---- Excel import (admin)
  A.register('import.chooseFile', {
    access: A.ADMIN, async: true,
    fn: async (ctx) => {
      const res = await dialog.showOpenDialog(win(ctx), {
        title: 'Choose the Canteen Stock Excel export', defaultPath: lastDir(), properties: ['openFile'],
        filters: [{ name: 'Excel workbook', extensions: ['xlsx', 'xls'] }]
      });
      if (res.canceled || !res.filePaths.length) return { canceled: true };
      const file = res.filePaths[0];
      const st = fs.statSync(file);
      if (st.size > 30 * 1024 * 1024) fail('VALIDATION', 'The file is too large (maximum 30 MB).');
      return importSvc.preview(ctx, { buffer: fs.readFileSync(file), fileName: file });
    }
  });
}
