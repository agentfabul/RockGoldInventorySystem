'use strict';
/**
 * One RockGold Inventory instance for the two-instance LAN end-to-end test (tests/e2e/lan-smoke.js).
 *
 *   electron <dir with a package.json whose main is this file> <userDataDir> <exportsDir>
 *   (spawned by lan-smoke.js with an IPC channel; the package.json carries the real app version, see appDir())
 *
 * - Runs the real app (electron/main.js) in its own user-data folder, never %APPDATA%.
 * - The LAN server binds to 127.0.0.1 through mode.js's `listenHost` test option, so no Windows Firewall prompt
 *   appears (binding "::" makes Windows ask). Nothing in the product changes for this.
 * - Discovery (ADR 0005) binds a random UDP port on 127.0.0.1 (never 4501) and queries go to 127.0.0.1 only
 *   (never a broadcast). The parent points a client at the server's bound port: main `h.setDiscoveryPort(n)`.
 * - app.setLoginItemSettings and tray balloons are recorders: no Windows startup entry, no real notification.
 * - The save dialog is stubbed: files go to <exportsDir>. The "clients are connected" close warning is answered
 *   "Close anyway" and reported to the parent.
 * - Commands from the parent (process.on('message')): { id, op, ... }
 *     js    { code }  runs `code` as an async function body in the window (the __t helpers are injected first)
 *     main  { code }  runs `code` as an async function body in this main process with `h` (helpers) in scope
 *     shot  { file }  saves a screenshot of the window
 *     click { selector }  real mouse click (sendInputEvent) at the centre of the element (user activation)
 *     quit            closes the window like a user (close warning, then the close backup and quit)
 *   Replies { id, ok, result | error }. Events { type: 'ready' | 'closeWarning' | 'console', ... }.
 */
const fs = require('fs');
const path = require('path');
const [userData, exportsDir] = process.argv.slice(-2);
const { app, BrowserWindow, dialog, clipboard } = require('electron');

app.setPath('userData', path.resolve(userData));
// Two windows overlap on one desktop: keep both painting so screenshots and timers are real.
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-background-timer-throttling');
fs.mkdirSync(exportsDir, { recursive: true });

const send = (m) => { try { if (process.send) process.send(m); } catch (e) { /* parent gone */ } };

// Bind the LAN server to loopback only (test-only option of createNetMode; main.js destructures it at require time).
// Discovery (ADR 0005): the responder binds a random UDP port on 127.0.0.1 (never 4501), and every query this
// instance sends goes to 127.0.0.1 only (never a broadcast onto the office network). The parent tells the client
// which UDP port the server actually bound (op main: h.setDiscoveryPort(n)); until then a discover finds nothing.
const modeModule = require('../../backend/net/mode');
const discoveryModule = require('../../backend/net/discovery');
const realCreateNetMode = modeModule.createNetMode;
let netMode = null;
modeModule.createNetMode = (o) => {
  netMode = realCreateNetMode(Object.assign({}, o, { listenHost: '127.0.0.1', discoveryHost: '127.0.0.1', discoveryPort: 0, discoveryTargets: ['127.0.0.1'] }));
  return netMode;
};
let discoveryTargetPort = null;
const realDiscover = discoveryModule.discover;
discoveryModule.discover = (o = {}) => {
  if (!discoveryTargetPort) return Promise.resolve([]);
  return realDiscover(Object.assign({}, o, { port: discoveryTargetPort, targets: ['127.0.0.1'] }));
};
/** The UDP port this instance's discovery responder is bound to (server), or null. */
const boundDiscoveryPort = () => {
  const r = netMode && typeof netMode._responder === 'function' ? netMode._responder() : null;
  return r && r.isRunning() ? r.port() : null;
};
const realCreateResponder = discoveryModule.createDiscoveryResponder;
discoveryModule.createDiscoveryResponder = (o) => {
  if (o.port !== 0 || (o.host && o.host !== '127.0.0.1')) throw new Error(`test harness: discovery must bind 127.0.0.1:0, got ${o.host}:${o.port}`);
  return realCreateResponder(o);
};

// Never touch this PC's Windows startup entries; never pop real Windows notifications.
const loginItemWrites = [];
app.setLoginItemSettings = (s) => { loginItemWrites.push(s); send({ type: 'loginItem', settings: s }); };
const balloons = [];
const { Tray } = require('electron');
Tray.prototype.displayBalloon = function displayBalloon(o) { balloons.push(o && o.content); send({ type: 'balloon', content: o && o.content }); };
const saved = [];
dialog.showSaveDialog = async (w, opts) => {
  const o = opts || w || {};
  let file = path.join(exportsDir, path.basename(o.defaultPath || `export-${Date.now()}`));
  for (let n = 2; fs.existsSync(file); n++) file = file.replace(/(-\d+)?(\.\w+)$/, `-${n}$2`);
  saved.push(file);
  return { canceled: false, filePath: file };
};
const realShowMessageBoxSync = dialog.showMessageBoxSync.bind(dialog);
dialog.showMessageBoxSync = (w, opts) => {
  const o = opts || w || {};
  if (/Other PCs are using this LAN server/.test(String(o.message))) {
    send({ type: 'closeWarning', message: o.message, detail: o.detail, buttons: o.buttons });
    return 1; // "Close anyway"
  }
  return realShowMessageBoxSync(w, opts);
};
dialog.showErrorBox = (title, content) => send({ type: 'errorBox', title, content });

// Record every request the session sees, and whether main.js's filter cancelled it (M1: file:// URLs with a host).
function recordRequests(ses, label) {
  const wr = ses.webRequest;
  if (wr.__rgWrapped) return;
  wr.__rgWrapped = true;
  const real = wr.onBeforeRequest.bind(wr);
  wr.onBeforeRequest = (...a) => {
    const fn = a[a.length - 1];
    if (typeof fn !== 'function') return real(...a);
    return real(...a.slice(0, -1), (details, cb) => fn(details, (res) => {
      if (!/^(file:\/\/\/|devtools:|data:)/i.test(details.url) || /win\.ini|rg-m1/i.test(details.url)) {
        send({ type: 'request', session: label, url: String(details.url).slice(0, 200), cancelled: !!(res && res.cancel) });
      }
      cb(res);
    }));
  };
}
app.once('ready', () => {
  const { session } = require('electron');
  recordRequests(session.defaultSession, 'default');
  // The hidden PDF / print window has its own partition (desktop-actions.js): record that session too.
  const realFromPartition = session.fromPartition.bind(session);
  session.fromPartition = (name, opts) => { const s = realFromPartition(name, opts); recordRequests(s, `partition:${name}`); return s; };
});
// Hidden report windows: report their console (CSP / "Not allowed to load local resource") and never open
// the real Windows print dialog. The page is fully loaded before print() is called, so loads are still tested.
app.on('web-contents-created', (e, contents) => {
  contents.on('console-message', (ev) => send({ type: 'consoleAny', url: contents.getURL().slice(0, 120), message: String(ev.message || '').slice(0, 300) }));
  contents.print = (opts, cb) => {
    send({ type: 'print', url: contents.getURL().slice(0, 200) });
    setTimeout(() => { if (typeof cb === 'function') cb(true, ''); }, 200);
  };
});

require('../../electron/main.js');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const HELPERS = `
if (!window.__t) window.__t = {
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  async waitFor(sel, t = 15000) { const s = Date.now(); while (Date.now() - s < t) { const e = document.querySelector(sel); if (e && e.offsetParent !== null) return e; await this.sleep(50); } throw new Error('timeout waiting for ' + sel); },
  async waitUntil(fn, t = 15000, what = 'condition') { const s = Date.now(); while (Date.now() - s < t) { try { const v = await fn(); if (v) return v; } catch (e) { /* retry */ } await this.sleep(100); } throw new Error('timeout waiting for ' + what); },
  set(el, v) { if (typeof el === 'string') el = document.querySelector(el); el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); },
  async idle() { await this.sleep(150); for (let i = 0; i < 100 && document.querySelector('.loading-block, .spinner-border-sm'); i++) await this.sleep(50); await this.sleep(150); },
  async clickOk() { const b = await this.waitFor('.modal.show [data-ok]'); b.click(); await this.sleep(600); },
  // Retries: a modal that is still fading in ignores hide().
  async closeModals() { for (let n = 0; n < 20 && document.querySelector('.modal.show'); n++) { for (const m of document.querySelectorAll('.modal.show')) { const i = bootstrap.Modal.getInstance(m); if (i) i.hide(); } await this.sleep(300); } await this.sleep(200); },
  toasts() { return [...document.querySelectorAll('#toast-root .toast')].map((t) => t.textContent.trim()).join(' | '); },
  async pick(input, text) {
    input.focus(); this.set(input, text); await this.sleep(250);
    const first = input.parentElement.querySelector('.picker-item');
    if (first) first.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
    else input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await this.sleep(250);
    if (!input.closest('tr').dataset.item) throw new Error('picker did not select ' + text);
  },
  async login(user, pass) {
    await this.waitFor('#login-form');
    this.set('#login-form [name=username]', user); this.set('#login-form [name=password]', pass);
    document.querySelector('#login-form [type=submit]').click();
    // Sign-in reopens the last page, so wait for the shell and the user, not for the dashboard.
    await this.waitUntil(() => window.App && App.user && App.user.username === user && !document.getElementById('app-shell').classList.contains('d-none'), 20000, 'sign-in as ' + user);
    await this.idle();
  }
};
0;`;

let win = null;
async function getWindow() {
  for (let i = 0; i < 150; i++) {
    const w = BrowserWindow.getAllWindows().find((x) => !x.isDestroyed() && x.webContents.getURL().endsWith('index.html'));
    if (w) return w;
    await sleep(200);
  }
  throw new Error('main window did not open');
}

async function inWindow(code) {
  await win.webContents.executeJavaScript(HELPERS, true);
  return win.webContents.executeJavaScript(`(async () => { ${code} })()`, true);
}

async function realClick(selector) {
  const r = await inWindow(`const e = await __t.waitFor(${JSON.stringify(selector)}); e.scrollIntoView({ block: 'center' }); await __t.sleep(150);
    const b = e.getBoundingClientRect(); return { x: Math.round(b.left + b.width / 2), y: Math.round(b.top + b.height / 2) };`);
  win.webContents.focus();
  win.webContents.sendInputEvent({ type: 'mouseMove', x: r.x, y: r.y });
  win.webContents.sendInputEvent({ type: 'mouseDown', x: r.x, y: r.y, button: 'left', clickCount: 1 });
  win.webContents.sendInputEvent({ type: 'mouseUp', x: r.x, y: r.y, button: 'left', clickCount: 1 });
  return r;
}

const h = {
  app, BrowserWindow, dialog, clipboard, fs, path, userData: path.resolve(userData), exportsDir, saved, sleep, require,
  boundDiscoveryPort, setDiscoveryPort: (n) => { discoveryTargetPort = Number(n) || null; return discoveryTargetPort; },
  loginItemWrites, balloons, serverPc: () => require('../../electron/server-pc').activeInstance()
};
const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;

process.on('message', async (m) => {
  if (!m || typeof m !== 'object') return;
  const reply = (ok, v) => send(ok ? { id: m.id, ok: true, result: v } : { id: m.id, ok: false, error: String(v && v.message || v) });
  try {
    if (m.op === 'js') return reply(true, await inWindow(m.code));
    if (m.op === 'main') return reply(true, await new AsyncFunction('h', 'win', m.code)(h, win));
    if (m.op === 'click') return reply(true, await realClick(m.selector));
    if (m.op === 'shot') {
      await sleep(400);
      // Make sure the current DOM has been painted (a freshly shown window can still hold its first frame).
      win.webContents.invalidate();
      await win.webContents.executeJavaScript('new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(0))))', true);
      await sleep(200);
      const img = await win.webContents.capturePage();
      fs.writeFileSync(m.file, img.toPNG());
      return reply(true, m.file);
    }
    // Quit like a user does: with the LAN server running, closing the window only hides it to the tray (ADR 0005),
    // so use the tray's Quit; otherwise close the window. Both run the clients warning (app.quit() would skip it).
    if (m.op === 'quit') {
      reply(true, 'closing');
      const sp = require('../../electron/server-pc').activeInstance();
      if (sp && sp.trayActive()) sp.quit();
      else if (win && !win.isDestroyed()) win.close();
      else app.quit();
      return undefined;
    }
    return reply(false, `unknown op ${m.op}`);
  } catch (e) {
    return reply(false, e);
  }
});
process.on('disconnect', () => app.exit(0));

(async () => {
  await app.whenReady();
  win = await getWindow();
  win.setSize(1366, 820);
  win.webContents.setBackgroundThrottling(false);
  win.webContents.on('console-message', (e) => {
    const level = e.level !== undefined ? e.level : e.params && e.params.level;
    if (level === 'error' || level === 3) send({ type: 'console', message: e.message });
  });
  win.webContents.on('render-process-gone', (e, d) => send({ type: 'console', message: `renderer crashed: ${d.reason}` }));
  if (win.webContents.isLoading()) await new Promise((r) => win.webContents.once('did-finish-load', r));
  send({ type: 'ready', pid: process.pid });
})().catch((e) => { send({ type: 'fatal', error: String(e && e.stack || e) }); app.exit(1); });
