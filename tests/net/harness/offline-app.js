'use strict';
/**
 * Electron harness for tests/net/offline-no-listen.test.js: starts the real app (electron/main.js) in a fresh
 * user-data folder (no network.json = Offline mode), waits until the window has loaded, then reports every
 * listening TCP socket owned by this main process and exits. Prints one line: RESULT {json}.
 * With the argument "client <port>" it first writes a client-mode network.json pointing at 127.0.0.1:<port>
 * and also reports what the page gets from setup.status / connection.get, and whether a local database was made.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { app, BrowserWindow } = require('electron');

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'rginventory-offline-'));
app.setPath('userData', userData);
const argi = process.argv.indexOf('client');
const clientPort = argi > 0 ? Number(process.argv[argi + 1]) : 0;
if (clientPort) {
  fs.writeFileSync(path.join(userData, 'network.json'), JSON.stringify({
    mode: 'client', client: { host: '127.0.0.1', port: clientPort, fingerprint: 'AB:'.repeat(31) + 'AB', pairingCode: 'AAAA-BBBB-CCCC', serverName: 'Test server' }
  }));
}
// Re-discovery (ADR 0005) must not send UDP to the real network: ask only 127.0.0.1, on a port nothing uses.
// main.js destructures createNetMode at require time, so patch the module export first.
const modeModule = require('../../../backend/net/mode');
const realCreateNetMode = modeModule.createNetMode;
modeModule.createNetMode = (o) => realCreateNetMode(Object.assign({}, o, { discoveryPort: clientPort || 9, discoveryTargets: ['127.0.0.1'] }));
require('../../../electron/main.js');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function listeningPorts(pid) {
  if (process.platform !== 'win32') return null;
  const out = [];
  for (const proto of ['TCP', 'TCPv6']) {
    const text = execFileSync('netstat', ['-ano', '-p', proto], { encoding: 'utf8' });
    for (const line of text.split(/\r?\n/)) {
      const cols = line.trim().split(/\s+/);
      if (cols.length >= 5 && /LISTEN/i.test(cols[3]) && Number(cols[4]) === pid) out.push(cols[1]);
    }
  }
  return out;
}

(async () => {
  let result;
  try {
    await app.whenReady();
    let win = null;
    for (let i = 0; i < 150 && !win; i++) {
      win = BrowserWindow.getAllWindows().find((w) => !w.isDestroyed() && w.webContents.getURL().endsWith('index.html')) || null;
      if (!win) await sleep(200);
    }
    if (!win) throw new Error('main window did not open');
    if (win.webContents.isLoading()) await new Promise((r) => win.webContents.once('did-finish-load', r));
    await sleep(2000);
    const page = clientPort ? await win.webContents.executeJavaScript(
      '(async () => ({ setup: await window.api.call("setup.status", {}), conn: await window.api.call("connection.get", {}) }))()', true) : null;
    result = {
      page,
      localDb: fs.existsSync(path.join(userData, 'data', 'canteen.db')),
      ok: true,
      networkJson: !clientPort && fs.existsSync(path.join(userData, 'network.json')),
      lanDir: fs.existsSync(path.join(userData, 'lan')),
      tcpServers: process.getActiveResourcesInfo().filter((r) => r === 'TCPServerWrap').length,
      listening: listeningPorts(process.pid)
    };
  } catch (e) {
    result = { ok: false, error: e.message };
  }
  console.log(`RESULT ${JSON.stringify(result)}`);
  app.exit(0);
  try { fs.rmSync(userData, { recursive: true, force: true }); } catch (e) { /* ignore */ }
})();
