'use strict';
/**
 * Electron helper for tests/security/report-render.test.js (LAN review fix M1).
 * Usage: electron tests/e2e/report-render.js <report.html> <workDir>
 * Prints one JSON line: { identical, plainSize, protectedSize, evilPlainSize, evilProtectedSize,
 *   otherFileBlocked, tempFileLoads, errors }.
 *
 * 1. The real report rendered the old way (plain hidden window) and through reports.exportPdf
 *    (report CSP + its own session) must give the same PDF, apart from its timestamps.
 * 2. Report HTML that embeds a local image (and a UNC one) must not load them through exportPdf.
 * 3. The report session refuses any file that is not the current temporary report.
 */
const fs = require('fs');
const path = require('path');
const { app, BrowserWindow, session, nativeImage } = require('electron');
const desktop = require('../../backend/api/desktop-actions');

const [htmlFile, workDir] = process.argv.slice(-2);
app.disableHardwareAcceleration();
// Several hidden windows open and close one after another; without this the app starts quitting
// when the first one closes (the real app always has its main window open).
app.on('window-all-closed', () => {});

const PDF_OPTS = { landscape: true, pageSize: 'A4', printBackground: true, margins: { marginType: 'default' } };
const normalize = (buf) => buf.toString('latin1').replace(/\/(CreationDate|ModDate) \([^)]*\)/g, '');

async function plainPdf(htmlText, name) {
  const f = path.join(workDir, `${name}.html`);
  fs.writeFileSync(f, htmlText, 'utf8');
  const w = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, javascript: false } });
  try {
    await w.loadFile(f);
    return await w.webContents.printToPDF(PDF_OPTS);
  } finally {
    w.destroy();
  }
}

app.whenReady().then(async () => {
  const out = { errors: [] };
  try {
    const html = fs.readFileSync(htmlFile, 'utf8');
    let savePath = null;
    const defs = {};
    desktop.registerDesktopActions({ register: (n, d) => { defs[n] = d; } }, {
      paths: { userData: workDir, dbPath: path.join(workDir, 'none.db'), backupsDir: path.join(workDir, 'b') },
      appVersion: 'test', getMainWindow: () => null, relaunchAfterRestore: () => {},
      electron: { app, BrowserWindow, session, shell: {}, dialog: { showSaveDialog: async () => ({ canceled: false, filePath: savePath }) } }
    });
    const exportPdf = async (htmlText, name) => {
      savePath = path.join(workDir, `${name}.pdf`);
      const ctx = {
        isClient: true, extra: {}, user: null, site: null,
        get db() { throw new Error('no db on a client'); },
        call: async (action) => (action === 'reports.html' ? { html: htmlText, fileStem: name } : { logged: true })
      };
      await defs['reports.exportPdf'].fn(ctx, {});
      return fs.readFileSync(savePath);
    };

    // 1. identical rendering
    const plain = await plainPdf(html, 'plain');
    const prot = await exportPdf(html, 'protected');
    out.plainSize = plain.length;
    out.protectedSize = prot.length;
    out.identical = normalize(plain) === normalize(prot);

    // 2. a hostile report that embeds a large local image (and a UNC one)
    const W = 400;
    const pixels = require('crypto').randomBytes(W * W * 4);
    for (let i = 3; i < pixels.length; i += 4) pixels[i] = 255;
    const png = path.join(workDir, 'secret.png');
    fs.writeFileSync(png, nativeImage.createFromBitmap(pixels, { width: W, height: W }).toPNG());
    const localImg = `<img src="${require('url').pathToFileURL(png).href}" width="${W}" height="${W}">`;
    const evilPlain = `<!DOCTYPE html><html><head><title>x</title></head><body><p>Report</p>${localImg}</body></html>`;
    const evil = evilPlain.replace('</body>', '<img src="file://127.0.0.1/rg-test-share/x.png"></body>');
    out.evilPlainSize = (await plainPdf(evilPlain, 'evil-plain')).length;
    out.evilProtectedSize = (await exportPdf(evil, 'evil-protected')).length;

    // 3. the report session refuses other files
    const other = path.join(workDir, 'other.html');
    fs.writeFileSync(other, '<p>other</p>');
    const w = new BrowserWindow({ show: false, webPreferences: { partition: desktop.REPORT_PARTITION, sandbox: true, javascript: false } });
    try {
      await w.loadFile(other);
      out.otherFileBlocked = false;
    } catch (e) {
      out.otherFileBlocked = /ERR_BLOCKED_BY_CLIENT/.test(String(e && e.message));
    } finally {
      w.destroy();
    }
    out.tempFileLoads = out.protectedSize > 1000;
  } catch (e) {
    out.errors.push(String(e && e.stack || e));
  }
  console.log(`RESULT ${JSON.stringify(out)}`);
  app.exit(0);
});
