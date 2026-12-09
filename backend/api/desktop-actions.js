'use strict';
/**
 * Desktop-only API actions. These need the Electron runtime: native save/open dialogs,
 * PDF rendering, printing, Explorer, backup/restore, the Excel import file picker and the
 * permanent item delete (it needs the backups folder for its safety backup).
 *
 * They are registered into the same router as ./actions.js, so the frontend calls them
 * the same way: window.api.call('reports.exportPdf', ...).
 * This is the only file under backend/ that imports 'electron'.
 *
 * LAN mode (docs/adr/0004-lan-mode.md). Every action here works in all three modes:
 * - `local: true` actions run on the PC where the window is and never touch ctx.db. They get
 *   their data through ctx.call(action, payload), which dispatches on this PC in Offline / LAN
 *   server mode and to the server in LAN client mode, then do the local work (dialog, PDF,
 *   print, file write).
 * - backup.* need the server's disk: `serverOnly: true`. The router answers NOT_AVAILABLE_ON_CLIENT
 *   on a LAN client (with `clientMessage`) and refuses them over the network, so they only run for
 *   an admin at the server PC (or an Offline PC).
 * - inventory.delete / deleteAll are remotable: on a client they are forwarded, so they run on the
 *   server and the safety backup goes to the server's backups folder.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { fileURLToPath } = require('url');
const settingsSvc = require('../services/settings');
const backup = require('../services/backup');
const importSvc = require('../services/import');
const inventory = require('../services/inventory');
const report = require('../services/report');
const { fail } = require('../services/util');
const { USER, ADMIN } = require('./actions');

/* ---- files and HTML that come from a LAN server are untrusted on this PC */

/** Largest workbook accepted from the server (same order as the LAN response limit). */
const MAX_WORKBOOK_BYTES = 80 * 1024 * 1024;
const MAX_REPORT_HTML_CHARS = 60 * 1024 * 1024;
const WIN_RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i;

/**
 * A safe default file name for the save dialog: no folders, no characters Windows forbids,
 * no reserved device names, at most 150 characters, always ending in `ext` ('.xlsx' / '.pdf').
 */
function clientFileName(name, ext, fallback = 'Inventory_Report') {
  let base = String(name === null || name === undefined ? '' : name).split(/[\\/]/).pop();
  base = base.replace(/[<>:"|?*\u0000-\u001F\u007F]/g, '_');
  if (base.toLowerCase().endsWith(ext)) base = base.slice(0, -ext.length);
  base = base.replace(/[. ]+$/g, '').replace(/^[. ]+/g, '').slice(0, 150).replace(/[. ]+$/g, '');
  if (!base) base = fallback;
  if (WIN_RESERVED.test(base)) base = `_${base}`;
  return `${base}${ext}`;
}

/** The chosen save path with the right extension (the dialog may return one without it). */
function withExt(file, ext) {
  return String(file).toLowerCase().endsWith(ext) ? file : `${file}${ext}`;
}

/** Decodes the server's workbook and checks it is a sane .xlsx (a ZIP: "PK\x03\x04"). */
function decodeWorkbook(base64) {
  const bad = () => fail('INVALID_RESPONSE', 'The server sent a file that is not an Excel workbook. Nothing was saved.');
  if (typeof base64 !== 'string' || !base64 || base64.length > Math.ceil(MAX_WORKBOOK_BYTES / 3) * 4) bad();
  const buf = Buffer.from(base64, 'base64');
  if (buf.length < 22 || buf.length > MAX_WORKBOOK_BYTES || buf[0] !== 0x50 || buf[1] !== 0x4B || buf[2] !== 0x03 || buf[3] !== 0x04) bad();
  return buf;
}

/** Checks the report HTML from reports.html and puts the report CSP first. */
function safeReportHtml(rep) {
  if (!rep || typeof rep.html !== 'string' || !rep.html || rep.html.length > MAX_REPORT_HTML_CHARS) {
    fail('INVALID_RESPONSE', 'The server sent a report that could not be read. Nothing was saved.');
  }
  return report.withReportCsp(rep.html);
}

/**
 * Request filter of the hidden PDF / print window's own session: only the one temporary report
 * file (and data: images) may load. Anything else, above all file://server/share (UNC, which
 * would send the Windows login hash) and other local files, is cancelled.
 */
function reportRequestAllowed(url, allowedFiles) {
  if (/^data:/i.test(url)) return true;
  try {
    const u = new URL(url);
    if (u.protocol !== 'file:' || u.hostname) return false;
    return allowedFiles.has(path.normalize(fileURLToPath(u)).toLowerCase());
  } catch (e) {
    return false;
  }
}
const REPORT_PARTITION = 'rg-report-render'; // in memory (no "persist:" prefix)

/**
 * This PC's connection mode: 'client' when the router forwards to a server, otherwise the mode saved
 * in userData/network.json ('server' or 'offline'). Offline when this build has no backend/net.
 */
function currentMode(ctx, userData) {
  if (ctx.isClient) return 'client';
  try {
    return require('../net/config').load(userData).mode === 'server' ? 'server' : 'offline';
  } catch (e) {
    // backend/net is not part of this build: there is no LAN mode, so the PC is Offline.
    return 'offline';
  }
}

/**
 * @param A router (backend/api/router.js, or a router.createRouter() instance); only A.register is used
 * @param deps.paths { userData, dbPath, backupsDir }
 * @param deps.appVersion app version string
 * @param deps.getMainWindow () => BrowserWindow | null
 * @param deps.relaunchAfterRestore () => void  closes the database and restarts the app
 * @param deps.electron optional stand-in for require('electron') (tests)
 */
function registerDesktopActions(A, { paths, appVersion, getMainWindow, relaunchAfterRestore, electron }) {
  const { app, BrowserWindow, dialog, shell, session } = electron || require('electron');
  const APP_VERSION = appVersion;

  // ---- helpers
  // Last export folder. Saved in the local database when there is one; a LAN client must not
  // change its local database, so there it is only kept for this session.
  let sessionDir = null;
  function lastDir(ctx) {
    let d = sessionDir;
    if (!ctx.isClient && ctx.db) d = settingsSvc.getInternal(ctx.db, 'LAST_EXPORT_DIR') || d;
    return d && fs.existsSync(d) ? d : app.getPath('documents');
  }
  function rememberDir(ctx, file) {
    sessionDir = path.dirname(file);
    if (!ctx.isClient && ctx.db) settingsSvc.setInternal(ctx.db, 'LAST_EXPORT_DIR', sessionDir);
  }
  function win(ctx) {
    const sender = ctx.extra && ctx.extra.sender;
    return (sender && BrowserWindow.fromWebContents(sender)) || getMainWindow();
  }
  /** For actions that use this PC's database. Never true for a routed LAN client; this guards against misrouting. */
  function needsLocalDb(ctx, message) {
    if (ctx.isClient || !ctx.db) fail('NOT_AVAILABLE_ON_CLIENT', message);
  }
  const BACKUP_ON_SERVER = 'Backups are made on the server PC.';

  /** Audits a finished export (on the server in client mode). Only the file name is sent. */
  async function logExport(ctx, p, format, file) {
    try {
      await ctx.call('reports.logExport', Object.assign({}, p, { format, file: path.basename(file) }));
    } catch (e) {
      // The file is already saved. Losing the audit entry (for example the server went away
      // mid-export) must not report a saved file as a failure.
      console.warn(`[desktop] export audit not recorded: ${e && e.message}`);
    }
  }

  // The hidden PDF / print window uses its own session, which allows only the current temp file.
  const reportFiles = new Set();
  let reportSession = null;
  function reportSessionReady() {
    if (!reportSession) {
      reportSession = session.fromPartition(REPORT_PARTITION);
      reportSession.webRequest.onBeforeRequest((details, cb) => {
        const ok = reportRequestAllowed(details.url, reportFiles);
        if (!ok) console.warn('[security] report window: blocked request', String(details.url).slice(0, 200));
        cb({ cancel: !ok });
      });
      reportSession.setPermissionRequestHandler((wc, perm, cb) => cb(false));
      reportSession.setPermissionCheckHandler(() => false);
    }
    return reportSession;
  }

  async function withHiddenWindow(htmlText, prefix, work) {
    reportSessionReady();
    const tmp = path.join(os.tmpdir(), `rginventory-${prefix}-${process.pid}-${crypto.randomBytes(8).toString('hex')}.html`);
    const key = path.normalize(tmp).toLowerCase();
    fs.writeFileSync(tmp, htmlText, 'utf8');
    reportFiles.add(key);
    const w = new BrowserWindow({
      show: false,
      webPreferences: { partition: REPORT_PARTITION, sandbox: true, contextIsolation: true, nodeIntegration: false, javascript: false }
    });
    try {
      await w.loadFile(tmp);
      return await work(w);
    } finally {
      reportFiles.delete(key);
      w.destroy();
      try { fs.unlinkSync(tmp); } catch (e) { /* already gone */ }
    }
  }

  // ---- this PC
  A.register('app.info', {
    access: USER, local: true,
    fn: (ctx) => {
      const client = !!ctx.isClient;
      return {
        version: APP_VERSION, electron: process.versions.electron, platform: `${os.type()} ${os.release()} ${os.arch()}`,
        mode: currentMode(ctx, paths.userData), userData: paths.userData,
        // A LAN client's data lives on the server; its local database and backups are not in use.
        dbPath: client ? null : paths.dbPath, backupsDir: client ? null : paths.backupsDir,
        schemaVersion: client ? null : ctx.db.prepare('SELECT MAX(version) v FROM schema_version').get().v
      };
    }
  });

  A.register('reports.exportPdf', {
    access: USER, async: true, local: true,
    fn: async (ctx, p) => {
      const rep = await ctx.call('reports.html', p);
      const htmlText = safeReportHtml(rep);
      const res = await dialog.showSaveDialog(win(ctx), {
        title: 'Save PDF report', defaultPath: path.join(lastDir(ctx), clientFileName(rep.fileStem, '.pdf')),
        filters: [{ name: 'PDF document', extensions: ['pdf'] }]
      });
      if (res.canceled || !res.filePath) return { canceled: true };
      const file = withExt(res.filePath, '.pdf');
      const pdf = await withHiddenWindow(htmlText, 'report', (w) => w.webContents.printToPDF({
        landscape: true, pageSize: 'A4', printBackground: true, margins: { marginType: 'default' }
      }));
      fs.writeFileSync(file, pdf);
      rememberDir(ctx, file);
      await logExport(ctx, p, 'PDF', file);
      return { file };
    }
  });

  A.register('reports.exportExcel', {
    access: USER, async: true, local: true,
    fn: async (ctx, p) => {
      // The workbook comes first: the server builds the default file name, and a bad period is
      // reported before the save dialog opens.
      // The server's name and bytes are checked here: they are not trusted on this PC.
      const out = await ctx.call('reports.excel', p);
      const bytes = decodeWorkbook(out && out.base64);
      const res = await dialog.showSaveDialog(win(ctx), {
        title: 'Save Excel workbook', defaultPath: path.join(lastDir(ctx), clientFileName(out.fileName, '.xlsx')),
        filters: [{ name: 'Excel workbook', extensions: ['xlsx'] }]
      });
      if (res.canceled || !res.filePath) return { canceled: true };
      const file = withExt(res.filePath, '.xlsx');
      fs.writeFileSync(file, bytes);
      rememberDir(ctx, file);
      await logExport(ctx, p, 'EXCEL', file);
      return { file };
    }
  });

  A.register('reports.print', {
    access: USER, async: true, local: true,
    fn: async (ctx, p) => {
      const rep = await ctx.call('reports.html', p);
      const ok = await withHiddenWindow(safeReportHtml(rep), 'print', (w) => new Promise((resolve) => {
        w.webContents.print({ silent: false, printBackground: true, landscape: true }, (success) => resolve(success));
      }));
      return { printed: ok };
    }
  });

  A.register('files.reveal', {
    access: USER, local: true,
    fn: (ctx, p) => {
      const f = String(p.file || '');
      if (!f || !fs.existsSync(f)) fail('NOT_FOUND', 'File not found.');
      if (!/\.(pdf|xlsx|csbak)$/i.test(f)) fail('FORBIDDEN', 'Only exported files can be shown.');
      shell.showItemInFolder(f);
      return { ok: true };
    }
  });

  // ---- backup / restore (admin, on the server PC only)
  A.register('backup.info', {
    access: ADMIN, serverOnly: true, clientMessage: BACKUP_ON_SERVER,
    fn: (ctx) => {
      needsLocalDb(ctx, BACKUP_ON_SERVER);
      return Object.assign(backup.info(ctx.db, paths), { appVersion: APP_VERSION });
    }
  });

  A.register('backup.now', {
    access: ADMIN, async: true, serverOnly: true, clientMessage: BACKUP_ON_SERVER,
    fn: async (ctx, p) => {
      needsLocalDb(ctx, BACKUP_ON_SERVER);
      let file;
      if (p.toBackupsFolder) {
        file = path.join(paths.backupsDir, `RockGoldInventory-${backup.stampForFile()}-manual.csbak`);
      } else {
        const res = await dialog.showSaveDialog(win(ctx), {
          title: 'Save backup (choose a folder or USB drive)',
          defaultPath: path.join(lastDir(ctx), `RockGoldInventory-Backup-${backup.stampForFile()}.csbak`),
          filters: [{ name: 'RockGold Inventory backup', extensions: ['csbak'] }]
        });
        if (res.canceled || !res.filePath) return { canceled: true };
        file = res.filePath;
        rememberDir(ctx, file);
      }
      const out = await backup.createBackup(ctx.db, file, { appVersion: APP_VERSION, kind: 'manual', user: ctx.user });
      return { file: out.file, manifest: out.manifest };
    }
  });

  A.register('backup.chooseRestore', {
    access: ADMIN, async: true, serverOnly: true, clientMessage: BACKUP_ON_SERVER,
    fn: async (ctx) => {
      needsLocalDb(ctx, BACKUP_ON_SERVER);
      const res = await dialog.showOpenDialog(win(ctx), {
        title: 'Choose a backup to restore', defaultPath: paths.backupsDir, properties: ['openFile'],
        filters: [{ name: 'RockGold Inventory backup', extensions: ['csbak'] }]
      });
      if (res.canceled || !res.filePaths.length) return { canceled: true };
      const manifest = backup.inspect(res.filePaths[0]);
      return { file: res.filePaths[0], manifest };
    }
  });

  A.register('backup.inspect', {
    access: ADMIN, serverOnly: true, clientMessage: BACKUP_ON_SERVER,
    fn: (ctx, p) => {
      needsLocalDb(ctx, BACKUP_ON_SERVER);
      const f = String(p.file || '');
      if (!/\.csbak$/i.test(f)) fail('VALIDATION', 'Choose a .csbak backup file.');
      return { file: f, manifest: backup.inspect(f) };
    }
  });

  A.register('backup.restore', {
    access: ADMIN, async: true, serverOnly: true, clientMessage: BACKUP_ON_SERVER,
    fn: async (ctx, p) => {
      needsLocalDb(ctx, BACKUP_ON_SERVER);
      const f = String(p.file || '');
      if (!/\.csbak$/i.test(f) || !fs.existsSync(f)) fail('VALIDATION', 'Choose a valid .csbak backup file.');
      if (p.confirm !== 'RESTORE') fail('VALIDATION', 'Type RESTORE to confirm.');
      const out = await backup.restore(f, { dbPath: paths.dbPath, backupsDir: paths.backupsDir, appVersion: APP_VERSION, user: ctx.user });
      setTimeout(relaunchAfterRestore, 1500);
      return { restored: true, manifest: out.manifest, safetyBackup: out.safetyBackup };
    }
  });

  A.register('backup.openFolder', {
    access: ADMIN, serverOnly: true, clientMessage: BACKUP_ON_SERVER,
    fn: (ctx, p) => {
      needsLocalDb(ctx, BACKUP_ON_SERVER);
      const dir = p.which === 'data' ? path.dirname(paths.dbPath) : paths.backupsDir;
      fs.mkdirSync(dir, { recursive: true });
      shell.openPath(dir);
      return { ok: true };
    }
  });

  // ---- permanent item delete (admin, Item Availability page)
  // Desktop actions because they need paths.backupsDir and the app version for the pre-delete
  // safety backup. Remotable: a LAN client forwards them, so they run on the server against the
  // server's database and backups folder. The router does not wrap async actions in a
  // transaction, so inventory.deleteWithBackup takes the backup first and then deletes inside one transaction.
  const DELETE_ON_SERVER = 'Items are deleted on the server PC. Check the connection and try again.';
  A.register('inventory.delete', {
    access: ADMIN, async: true,
    fn: (ctx, p) => {
      needsLocalDb(ctx, DELETE_ON_SERVER);
      return inventory.deleteWithBackup(ctx, p, 'ITEM', { backupsDir: paths.backupsDir, appVersion: APP_VERSION });
    }
  });

  A.register('inventory.deleteAll', {
    access: ADMIN, async: true,
    fn: (ctx, p) => {
      needsLocalDb(ctx, DELETE_ON_SERVER);
      return inventory.deleteWithBackup(ctx, p, 'ALL', { backupsDir: paths.backupsDir, appVersion: APP_VERSION });
    }
  });

  // ---- Excel import (admin): the file is read on this PC and previewed where the data lives.
  A.register('import.chooseFile', {
    access: ADMIN, async: true, local: true,
    fn: async (ctx) => {
      const res = await dialog.showOpenDialog(win(ctx), {
        title: 'Choose the Excel file to import', defaultPath: lastDir(ctx), properties: ['openFile'],
        filters: [{ name: 'Excel workbook', extensions: ['xlsx', 'xls'] }]
      });
      if (res.canceled || !res.filePaths.length) return { canceled: true };
      const file = res.filePaths[0];
      // Checked here too, so a huge file is never read into memory or sent over the network.
      if (fs.statSync(file).size > importSvc.MAX_FILE_BYTES) fail('VALIDATION', 'The file is too large (maximum 30 MB).');
      const base64 = fs.readFileSync(file).toString('base64');
      return ctx.call('import.preview', { fileName: path.basename(file), base64 });
    }
  });
}

module.exports = { registerDesktopActions, clientFileName, withExt, decodeWorkbook, reportRequestAllowed, REPORT_PARTITION };
