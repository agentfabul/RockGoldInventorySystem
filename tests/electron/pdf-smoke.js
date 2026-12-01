'use strict';
/**
 * Electron helper used by the test suite: renders an HTML report with
 * webContents.printToPDF (the same call the app uses) and writes the PDF.
 * Usage: electron tests/electron/pdf-smoke.js <input.html> <output.pdf>
 */
const fs = require('fs');
const path = require('path');
const { app, BrowserWindow, session } = require('electron');

const [htmlFile, pdfFile] = process.argv.slice(-2);
app.disableHardwareAcceleration();

app.whenReady().then(async () => {
  let blocked = 0;
  session.defaultSession.webRequest.onBeforeRequest((details, cb) => {
    const ok = /^(file|data|devtools):/i.test(details.url);
    if (!ok) blocked++;
    cb({ cancel: !ok });
  });
  const win = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, javascript: false } });
  try {
    await win.loadFile(path.resolve(htmlFile));
    const pdf = await win.webContents.printToPDF({ landscape: true, pageSize: 'A4', printBackground: true });
    fs.writeFileSync(pdfFile, pdf);
    if (blocked) { console.error(`${blocked} external request(s) attempted`); app.exit(2); return; }
    app.exit(0);
  } catch (e) {
    console.error(e);
    app.exit(1);
  }
});
