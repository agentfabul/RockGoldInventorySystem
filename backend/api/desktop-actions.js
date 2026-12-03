'use strict';
/**
 * Desktop-only API actions. These need the Electron runtime: native save/open dialogs,
 * PDF rendering, printing, Explorer, backup/restore and the Excel import file picker.
 *
 * They are registered into the same router as ./actions.js, so the frontend calls them
 * the same way: window.api.call('reports.exportPdf', ...).
 * This is the only file under backend/ that imports 'electron'.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { app, BrowserWindow, dialog, shell } = require('electron');
const connection = require('../db/connection');
const settingsSvc = require('../services/settings');
const backup = require('../services/backup');
const report = require('../services/report');
const excel = require('../services/excel');
const importSvc = require('../services/import');
const audit = require('../services/audit');
const { fail } = require('../services/util');

/**
 * @param A router (backend/api/router.js)
 * @param deps.paths { userData, dbPath, backupsDir }
 * @param deps.appVersion app version string
 * @param deps.getMainWindow () => BrowserWindow | null
 * @param deps.relaunchAfterRestore () => void  closes the database and restarts the app
 */
function registerDesktopActions(A, { paths, appVersion, getMainWindow, relaunchAfterRestore }) {
  const APP_VERSION = appVersion;

  // ---- helpers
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
    return BrowserWindow.fromWebContents(ctx.extra.sender) || getMainWindow();
  }

  async function renderPdf(htmlText) {
    const tmp = path.join(os.tmpdir(), `rginventory-report-${process.pid}-${Date.now()}.html`);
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
        title: 'Save PDF report', defaultPath: path.join(lastDir(), `${d.siteLabel}_Inventory_${safeName(d.period.label)}.pdf`),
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
        title: 'Save Excel workbook', defaultPath: path.join(lastDir(), `${d.siteLabel}_Inventory_${safeName(d.period.label)}.xlsx`),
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
      const tmp = path.join(os.tmpdir(), `rginventory-print-${process.pid}-${Date.now()}.html`);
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
        file = path.join(paths.backupsDir, `RockGoldInventory-${backup.stampForFile()}-manual.csbak`);
      } else {
        const res = await dialog.showSaveDialog(win(ctx), {
          title: 'Save backup (choose a folder or USB drive)',
          defaultPath: path.join(lastDir(), `RockGoldInventory-Backup-${backup.stampForFile()}.csbak`),
          filters: [{ name: 'RockGold Inventory backup', extensions: ['csbak'] }]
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
        filters: [{ name: 'RockGold Inventory backup', extensions: ['csbak'] }]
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
      setTimeout(relaunchAfterRestore, 1500);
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
        title: 'Choose the Excel file to import', defaultPath: lastDir(), properties: ['openFile'],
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

module.exports = { registerDesktopActions };
