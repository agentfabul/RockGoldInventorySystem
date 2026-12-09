'use strict';
/**
 * Two-instance LAN end-to-end test (ADR 0004): one real app instance is the LAN server, a second one on the
 * same machine is the LAN client. Both use temporary user-data folders (never %APPDATA%) and the server binds
 * to 127.0.0.1, so Windows Firewall does not ask anything.
 *
 *   node tests/e2e/lan-smoke.js [screenshotsDir] [--root <scratch folder>] [--keep]
 *
 * Screenshots: <screenshotsDir>/lan-*.png (default ./test-screenshots). Exit code 0 = every step passed.
 * Each instance is tests/e2e/lan-instance.js, driven over a Node IPC channel.
 */
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

const electronExe = require('electron');
const INSTANCE = path.join(__dirname, 'lan-instance.js');
const APP_PKG = require('../../package.json');
const args = process.argv.slice(2);
const rootArg = args.indexOf('--root');
const keep = args.includes('--keep');
const shotsDir = path.resolve(args.find((a, i) => !a.startsWith('--') && args[i - 1] !== '--root') || 'test-screenshots');
// Never run inside real app data (%APPDATA%\RockGold Inventory, Canteen Stock, or a developer's own test folder).
if (rootArg >= 0 && /rockgold inventory|canteen stock/i.test(path.resolve(String(args[rootArg + 1])))) {
  console.error(`Refusing --root ${args[rootArg + 1]}: use a scratch folder, never the app's data folder.`);
  process.exit(2);
}
const root = rootArg >= 0 ? fs.mkdtempSync(path.join(path.resolve(args[rootArg + 1]), 'rginventory-lan-')) : fs.mkdtempSync(path.join(os.tmpdir(), 'rginventory-lan-'));
fs.mkdirSync(shotsDir, { recursive: true });
const dirs = {
  server: path.join(root, 'server-userdata'), client: path.join(root, 'client-userdata'),
  serverExports: path.join(root, 'server-exports'), clientExports: path.join(root, 'client-exports')
};

const ADMIN = { user: 'admin', pass: 'Admin-pass-123' };
const problems = [];
const consoleErrors = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hex = (fp) => String(fp || '').replace(/[^0-9a-f]/gi, '').toUpperCase();

/**
 * Launch through a generated package.json so app.getVersion() is the real app version (1.3.0), not Electron's
 * (a script entry point reports Electron's version, which would make the version check meaningless).
 */
let appDirCache = null;
function appDir() {
  if (appDirCache) return appDirCache;
  appDirCache = path.join(root, 'app');
  fs.mkdirSync(appDirCache, { recursive: true });
  fs.writeFileSync(path.join(appDirCache, 'package.json'), JSON.stringify({
    name: APP_PKG.name, productName: APP_PKG.productName, version: APP_PKG.version,
    main: path.relative(appDirCache, INSTANCE).split(path.sep).join('/')
  }, null, 2));
  return appDirCache;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}

/** Listening TCP sockets of a process (Windows netstat). */
function listening(pid) {
  if (process.platform !== 'win32') return [];
  const out = [];
  for (const proto of ['TCP', 'TCPv6']) {
    const text = execFileSync('netstat', ['-ano', '-p', proto], { encoding: 'utf8' });
    for (const line of text.split(/\r?\n/)) {
      const c = line.trim().split(/\s+/);
      if (c.length >= 5 && /LISTEN/i.test(c[3]) && Number(c[4]) === pid) out.push(c[1]);
    }
  }
  return out;
}

class Instance {
  constructor(name, userData, exportsDir) {
    Object.assign(this, { name, userData, exportsDir, seq: 0, pending: new Map(), events: [] });
  }

  start() {
    fs.mkdirSync(this.userData, { recursive: true });
    // Window position: server on the left, client on the right (not maximized).
    fs.writeFileSync(path.join(this.userData, 'window-state.json'),
      JSON.stringify({ x: this.name === 'server' ? 0 : 560, y: this.name === 'server' ? 0 : 60, width: 1366, height: 820, maximized: false }));
    const log = fs.createWriteStream(path.join(root, `${this.name}.log`), { flags: 'a' });
    this.child = spawn(electronExe, [appDir(), this.userData, this.exportsDir], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
    this.child.stdout.pipe(log);
    this.child.stderr.pipe(log);
    this.exited = new Promise((r) => this.child.once('exit', (code) => { this.exitCode = code; log.write(`\n[exit ${code}]\n`); r(code); }));
    this.child.on('error', (e) => log.write(`\n[child error ${e.message}]\n`));
    this.child.on('message', (m) => {
      if (m && m.id && this.pending.has(m.id)) {
        const p = this.pending.get(m.id);
        this.pending.delete(m.id);
        if (m.ok) p.resolve(m.result); else p.reject(new Error(m.error));
        return;
      }
      if (m && m.type === 'console') consoleErrors.push(`${this.name}: ${m.message}`);
      if (m && (m.type === 'errorBox' || m.type === 'fatal')) consoleErrors.push(`${this.name} ${m.type}: ${m.title || ''} ${m.content || m.error || ''}`);
      this.events.push(m);
    });
    instances.push(this);
    return this.waitEvent('ready', 60000).then((ev) => { this.pid = ev.pid; return this; });
  }

  async waitEvent(type, ms = 15000) {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      const ev = this.events.find((e) => e && e.type === type && !e.seen);
      if (ev) { ev.seen = true; return ev; }
      if (type === 'ready' && this.exitCode !== undefined) throw new Error(`${this.name} exited with ${this.exitCode}`);
      await sleep(100);
    }
    throw new Error(`${this.name}: no ${type} event`);
  }

  send(msg, ms = 60000) {
    if (this.exitCode !== undefined || !this.child.connected) return Promise.reject(new Error(`${this.name} is not running (exit ${this.exitCode})`));
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`${this.name} ${msg.op} timed out`)); }, ms);
      this.pending.set(id, { resolve: (v) => { clearTimeout(timer); resolve(v); }, reject: (e) => { clearTimeout(timer); reject(e); } });
      this.child.send(Object.assign({ id }, msg));
    });
  }

  js(code, ms) { return this.send({ op: 'js', code }, ms); }
  main(code, ms) { return this.send({ op: 'main', code }, ms); }
  click(selector) { return this.send({ op: 'click', selector }); }

  /** Runs code until it succeeds (the page may be reloading). */
  async until(code, ms = 20000) {
    const t0 = Date.now();
    let last;
    while (Date.now() - t0 < ms) {
      try { return await this.js(code, 10000); } catch (e) { last = e; await sleep(300); }
    }
    throw last || new Error('timeout');
  }

  async shot(name) {
    try { await this.send({ op: 'shot', file: path.join(shotsDir, `${name}.png`) }); } catch (e) { console.log(`  (screenshot ${name} skipped: ${e.message})`); }
  }

  async quit() {
    try { await this.send({ op: 'quit' }, 5000); } catch (e) { /* exiting */ }
    const code = await Promise.race([this.exited, sleep(30000).then(() => 'timeout')]);
    if (code === 'timeout') { this.child.kill(); throw new Error(`${this.name} did not quit`); }
    return code;
  }

  kill() { if (this.child && this.exitCode === undefined) this.child.kill(); }
}

let failed = 0;
const instances = [];
const STATE = `return { user: window.App && App.user && App.user.username, mode: window.App && App.connection.mode, login: !!document.querySelector('#login-form'),
  loginErr: (document.querySelector('#login-err') || {}).textContent, modal: (document.querySelector('.modal.show') || {}).textContent, toasts: __t.toasts(),
  banner: document.getElementById('conn-banner') && !document.getElementById('conn-banner').hidden, page: window.App && App.current };`;
async function step(name, fn) {
  try {
    const r = await fn();
    console.log(`  ✔ ${name}${r !== undefined && r !== null && typeof r !== 'object' ? ` (${r})` : ''}`);
    return r;
  } catch (e) {
    failed++;
    problems.push(`${name}: ${e.message}`);
    console.log(`  ✖ ${name}: ${e.message}`);
    for (const i of instances) {
      if (i.exitCode !== undefined) continue;
      try { console.log(`      ${i.name} state: ${JSON.stringify(await i.js(STATE, 5000)).replace(/\\s+/g, ' ').slice(0, 400)}`); } catch (x) { console.log(`      ${i.name} state: ${x.message}`); }
      await i.shot(`FAIL-${i.name}-${name.replace(/[^a-z0-9]+/gi, '_').slice(0, 50)}`);
    }
    return undefined;
  }
}
const assert = (cond, msg) => { if (!cond) throw new Error(msg); };

/* ------------------------------------------------------------ renderer snippets */
const setupAdmin = (canteen, user, pass) => `
  await __t.waitFor('#setup-form [name=canteenName]', 30000);
  __t.set('#setup-form [name=canteenName]', ${JSON.stringify(canteen)}); document.querySelector('#setup-form [type=submit]').click();
  await __t.waitFor('#setup-form [name=fullName]');
  __t.set('#setup-form [name=fullName]', 'Ada Admin'); __t.set('#setup-form [name=username]', ${JSON.stringify(user)});
  __t.set('#setup-form [name=password]', ${JSON.stringify(pass)}); __t.set('#setup-form [name=confirmPassword]', ${JSON.stringify(pass)});
  document.querySelector('#setup-form [type=submit]').click();
  // The app reopens the last page used on this PC (kept in localStorage), so wait for the shell, not the dashboard.
  await __t.waitUntil(() => App.user && App.user.username === ${JSON.stringify(user)} && !document.getElementById('app-shell').classList.contains('d-none'), 20000, 'setup finished');
  await __t.idle();`;

const initialStock = (lines) => `
  await App.go('initial'); await __t.idle();
  const rows = document.querySelectorAll('#is-lines tr');
  const lines = ${JSON.stringify(lines)};
  lines.forEach((l, i) => {
    const tr = rows[i];
    __t.set(tr.querySelector('[data-f=itemName]'), l.name);
    const cs = tr.querySelector('[data-f=categoryId]'); cs.value = [...cs.options].find((o) => o.text === l.cat).value; cs.dispatchEvent(new Event('change', { bubbles: true }));
    __t.set(tr.querySelector('[data-f=unit]'), l.unit); __t.set(tr.querySelector('[data-f=quantity]'), l.qty); __t.set(tr.querySelector('[data-f=unitPrice]'), l.price);
    if (l.expDays) { const d = new Date(); d.setDate(d.getDate() + l.expDays); __t.set(tr.querySelector('[data-f=expirationDate]'), d.toISOString().slice(0, 10)); }
  });
  await __t.sleep(500);
  document.querySelector('#is-form [type=submit]').click();
  await __t.clickOk();
  await __t.waitFor('.modal.show .bi-check-circle-fill', 20000);
  await __t.closeModals();`;

/** Fills the Connection dialog (already open) and tests it. Returns the result box state and the fingerprint shown. */
const fillAndTest = (port, code) => `
  await __t.waitFor('.modal.show #cn-form'); await __t.sleep(300);
  if (!document.querySelector('#cn-lan').checked) document.querySelector('#cn-lan').click();
  await __t.sleep(100);
  __t.set('#cn-host', '127.0.0.1'); __t.set('#cn-port', '${port}'); __t.set('#cn-code', ${JSON.stringify(code)});
  document.querySelector('#cn-test').click();
  const res = await __t.waitFor('#cn-result .alert', 20000); await __t.sleep(200);
  const dd = [...document.querySelectorAll('#cn-result dt')].find((d) => d.textContent === 'Fingerprint');
  return { ok: res.classList.contains('alert-success'), text: document.querySelector('#cn-result').textContent.replace(/\\s+/g, ' ').trim(),
    fingerprint: dd ? dd.nextElementSibling.textContent : '', saveDisabled: document.querySelector('#cn-save').disabled };`;

/** Fills "Admin account on the server / this PC" when the dialog asks for it, then clicks Save. */
const ACCOUNTS = { server: ['admin', 'Admin-pass-123'], local: ['localadmin', 'Local-pass-123'] };
const saveConnBody = `
    const kind = document.querySelector('#cn-admin-kind');
    if (kind && document.querySelector('#cn-admin-user')) {
      const acc = /server/i.test(kind.textContent) ? ${JSON.stringify(ACCOUNTS.server)} : ${JSON.stringify(ACCOUNTS.local)};
      __t.set('#cn-admin-user', acc[0]); __t.set('#cn-admin-pw', acc[1]); window.__adminAsked = kind.textContent.trim();
    } else window.__adminAsked = null;
    window.__beforeReload = true;
    document.querySelector('#cn-save').click();`;
const saveConn = () => saveConnBody;
async function currentCode(inst) {
  return inst.js(`const pc = await API.call('lan.pairingCode').catch(() => null); if (pc && pc.pairingCode) return pc.pairingCode; return (await API.call('lan.status')).pairingCode;`);
}

const waitClientLogin = `
  await __t.waitUntil(() => !window.__beforeReload && window.App && App.connection && App.connection.mode === 'client' && document.querySelector('#login-form') && document.querySelector('#auth-conn-change'), 20000, 'client sign-in screen after reload');
  return document.querySelector('#auth-conn').textContent.replace(/\\s+/g, ' ').trim();`;

async function run() {
  const port = await freePort();
  console.log(`LAN two-instance smoke test\n  scratch: ${root}\n  port: ${port}\n`);
  const server = await new Instance('server', dirs.server, dirs.serverExports).start();
  const client = await new Instance('client', dirs.client, dirs.clientExports).start();
  const S = { code: null, fp: null, name: null };

  /* ---------------- server: setup and Start LAN server ---------------- */
  console.log('Server PC');
  await step('server: setup wizard and first administrator', () => server.js(setupAdmin('LAN Server Canteen', ADMIN.user, ADMIN.pass)));
  await step('server: offline PC listens on no port', () => {
    const l = listening(server.pid);
    assert(l.length === 0, `listening before Start LAN server: ${l.join(', ')}`);
  });
  await step('server: Settings → Network → Start LAN server', () => server.js(`
    await App.go('settings', { tab: 'network' }); await __t.idle();
    await __t.waitFor('#net-start');
    __t.set('#net-port', '${port}');
    if (!document.querySelector('#net-auto').checked) throw new Error('auto start should default to on');
    document.querySelector('#net-start [type=submit]').click();
    await __t.waitFor('#net-code-show', 20000); await __t.idle();`));
  await step('server: pairing code and fingerprint shown to the admin', async () => {
    const r = await server.js(`
      document.querySelector('#net-code-show').click(); await __t.sleep(200);
      const st = await API.call('lan.status');
      const pc = await API.call('lan.pairingCode').catch(() => null);
      st.code = (pc && pc.pairingCode) || st.pairingCode;
      await __t.waitUntil(() => !document.querySelector('#net-code').textContent.includes('•'), 5000, 'code shown');
      return { shown: document.querySelector('#net-code').textContent.trim(), fpShown: document.querySelector('#net-fp').textContent, st,
        badge: document.querySelector('#conn-badge').textContent.trim() };`);
    assert(r.st.running && r.st.port === port, `lan.status: ${JSON.stringify(r.st)}`);
    assert(r.shown === r.st.code, `code on screen ${r.shown} != ${r.st.code}`);
    assert(!('pairingCode' in r.st) || r.st.pairingCode === r.st.code, 'lan.status and lan.pairingCode disagree');
    assert(hex(r.fpShown) === hex(r.st.fingerprint) && hex(r.st.fingerprint).length === 64, 'fingerprint on screen differs from lan.status');
    assert(/LAN server/.test(r.badge), `badge: ${r.badge}`);
    Object.assign(S, { code: r.st.code, fp: r.st.fingerprint, name: r.st.serverName, addresses: r.st.addresses });
    return `code ${S.code}, fingerprint ${hex(S.fp).slice(0, 16)}…`;
  });
  await server.shot('lan-01-server-network-running');
  await step('server: listens on 127.0.0.1 only (test bind, no firewall prompt)', () => {
    const l = listening(server.pid);
    assert(l.length === 1 && l[0] === `127.0.0.1:${port}`, `listening: ${l.join(', ')}`);
    return l[0];
  });
  await step('server: Copy buttons put the values on the clipboard (real mouse clicks)', async () => {
    // Electron 45's main-process clipboard is async (readText() returns a Promise) and text-only here.
    await server.main('h.savedClip = await h.clipboard.readText();');
    const results = [];
    try {
      const targets = [['#net-code-copy', S.code, 'Pairing code copied']];
      targets.push(['[data-copy-label=port]', String(port), 'Copied port']);
      if (S.addresses && S.addresses.length) targets.push([`[data-copy="${S.addresses[0]}"]`, S.addresses[0], `Copied IP address ${S.addresses[0]}`]);
      for (const [sel, expected, toast] of targets) {
        await server.main(`await h.clipboard.writeText('__before__');`);
        await server.click(sel);
        await sleep(700);
        const got = await server.main('return h.clipboard.readText();');
        const toasts = await server.js('return __t.toasts();');
        results.push(`${sel}: ${got === expected ? 'ok' : `clipboard "${got}" (expected "${expected}")`}`);
        assert(got === expected, `${sel} copied "${got}", expected "${expected}"; toasts: ${toasts}`);
        assert(toasts.includes(toast), `${sel}: no "${toast}" toast: ${toasts}`);
      }
    } finally {
      await server.main('if (typeof h.savedClip === "string" && h.savedClip) await h.clipboard.writeText(h.savedClip); else await h.clipboard.clear();');
    }
    return results.length + ' buttons';
  });
  await server.shot('lan-02-server-copy-toast');

  /* ---------------- client: pair from the setup screen ---------------- */
  console.log('Client PC');
  await step('client: setup screen → "This PC will use another PC\'s data" opens the Connection dialog', () => client.js(`
    const b = await __t.waitFor('#setup-client', 30000);
    if (!b.textContent.includes("This PC will use another PC's data")) throw new Error('button text: ' + b.textContent);
    b.click(); await __t.waitFor('.modal.show #cn-form'); await __t.sleep(300);
    if (!document.querySelector('#cn-lan').checked) throw new Error('LAN not preselected');`));
  await step('client: wrong pairing code is refused (Test or Save) and nothing is saved', async () => {
    const r = await client.js(fillAndTest(port, 'WRONG-CODE-123'));
    if (!r.ok) {
      assert(/pairing code is wrong/i.test(r.text), `message: ${r.text}`);
      return `refused by Test: ${r.text.slice(0, 70)}`;
    }
    const after = await client.js(`${saveConnBody}
      const res = await __t.waitUntil(() => document.querySelector('#cn-save-err .alert-danger, #cn-result .alert-danger'), 20000, 'save error');
      await __t.sleep(200);
      return { text: res.textContent.replace(/\\s+/g, ' ').trim(), codeFlagged: document.querySelector('#cn-code').classList.contains('is-invalid'), mode: App.connection.mode };`);
    assert(/pairing code/i.test(after.text) && after.codeFlagged && after.mode === 'offline', JSON.stringify(after));
    const nj = path.join(dirs.client, 'network.json');
    assert(!fs.existsSync(nj) || JSON.parse(fs.readFileSync(nj, 'utf8')).mode !== 'client', 'network.json switched to client with a wrong code');
    return `refused on Save: ${after.text.slice(0, 70)}`;
  });
  await step('client: Test connection shows the server fingerprint, matching the server screen', async () => {
    const r = await client.js(fillAndTest(port, S.code));
    assert(r.ok, `test failed: ${r.text}`);
    assert(hex(r.fingerprint) === hex(S.fp), `fingerprint ${hex(r.fingerprint)} != server ${hex(S.fp)}`);
    assert(r.text.includes(S.name), `server name ${S.name} not shown: ${r.text}`);
    assert(!r.saveDisabled, 'Save disabled after a good test');
  });
  await client.shot('lan-03-client-test-connection');
  await step('client: Save and reload → sign-in screen says connected to the server', async () => {
    await client.js(saveConn());
    const conn = await client.until(waitClientLogin, 30000);
    assert(conn.includes(S.name), `auth-conn: ${conn}`);
    const nj = JSON.parse(fs.readFileSync(path.join(dirs.client, 'network.json'), 'utf8'));
    assert(nj.mode === 'client' && nj.client.host === '127.0.0.1' && nj.client.port === port && hex(nj.client.fingerprint) === hex(S.fp), `network.json: ${JSON.stringify(nj)}`);
    return conn;
  });
  await client.shot('lan-04-client-login');
  await step('client: signs in with the server\'s admin account; badge says LAN · server', async () => {
    const badge = await client.js(`await __t.login('${ADMIN.user}', '${ADMIN.pass}'); return document.querySelector('#conn-badge').textContent.trim();`);
    assert(badge.includes('LAN · ') && badge.includes(S.name), `badge: ${badge}`);
    return badge;
  });
  await step('client: LAN client listens on no port', () => {
    const l = listening(client.pid);
    assert(l.length === 0, `client listening: ${l.join(', ')}`);
  });

  /* ---------------- client: stock in / stock out ---------------- */
  await step('client: Stock In (initial stock: Rice 50 @48, Fresh Milk 6 @95 expiring)', () => client.js(initialStock([
    { name: 'Rice', cat: 'Rice and Grains', unit: 'kg', qty: '50', price: '48' },
    { name: 'Fresh Milk', cat: 'Dairy and Eggs', unit: 'L', qty: '6', price: '95', expDays: 4 }
  ])));
  await step('client: Stock In (additional stock: Rice +10 @52)', () => client.js(`
    await App.go('additional'); await __t.idle();
    const tr = document.querySelector('#as-lines tr');
    await __t.pick(tr.querySelector('[data-pick]'), 'Rice');
    __t.set(tr.querySelector('[data-f=quantity]'), '10'); __t.set(tr.querySelector('[data-f=unitPrice]'), '52');
    await __t.sleep(300);
    document.querySelector('#as-form [type=submit]').click(); await __t.clickOk();
    await __t.waitFor('.modal.show .bi-check-circle-fill', 20000); await __t.closeModals();`));
  await step('client: Stock Out (Rice 55, FIFO across both batches)', () => client.js(`
    await App.go('stockout'); await __t.idle();
    __t.set('#so-form [name=purpose]', 'Lunch service');
    const tr = document.querySelector('#so-lines tr');
    await __t.pick(tr.querySelector('[data-pick]'), 'Rice');
    __t.set(tr.querySelector('[data-f=quantity]'), '55'); await __t.sleep(200);
    document.querySelector('#so-form [type=submit]').click(); await __t.clickOk();
    await __t.waitFor('.modal.show .bi-check-circle-fill', 20000);`));
  await client.shot('lan-05-client-stockout-saved');
  await client.js('await __t.closeModals();').catch(() => {});

  /* ---------------- server sees it ---------------- */
  await step('server: stock posted by the client is on the server (Rice 5 left, FIFO cost, milk 6)', async () => {
    const r = await server.js(`
      const items = await API.call('inventory.picker');
      const rice = items.find((i) => i.item_name === 'Rice'); const milk = items.find((i) => i.item_name === 'Fresh Milk');
      await App.go('inventory'); await __t.idle(); await __t.sleep(400);
      return { rice: rice && rice.available, milk: milk && milk.available };`);
    assert(r.rice === 5 && r.milk === 6, `server balances: ${JSON.stringify(r)}`);
    return `Rice ${r.rice}, Fresh Milk ${r.milk}`;
  });
  await server.shot('lan-06-server-inventory');
  await step('server: audit log records the client IP for remote actions', async () => {
    const r = await server.js(`const a = await API.call('audit.list', { pageSize: 200 }); return JSON.stringify(a).match(/\\[LAN [^\\]]+\\]/g) || [];`);
    assert(r.length > 0 && r.every((x) => x === '[LAN 127.0.0.1]'), `audit markers: ${JSON.stringify(r.slice(0, 5))}`);
    return `${r.length} entries marked [LAN 127.0.0.1]`;
  });
  await step('server: Network tab lists the client PC with its user', async () => {
    const t = await server.js(`
      await App.go('settings', { tab: 'network' }); await __t.idle(); await __t.waitFor('#net-clients table', 10000);
      return { table: document.querySelector('#net-clients').textContent.replace(/\\s+/g, ' '), title: document.querySelector('#net-clients-h').textContent,
        badge: document.querySelector('#conn-badge').textContent.trim() };`);
    assert(t.table.includes('127.0.0.1') && t.table.includes(ADMIN.user), `clients table: ${t.table}`);
    assert(t.title.includes('(1)'), `title: ${t.title}`);
    return `${t.title}; badge "${t.badge}"`;
  });
  await server.shot('lan-07-server-clients-table');

  /* ---------------- client: reports ---------------- */
  await step('client: Reports preview renders from the server\'s data', async () => {
    const r = await client.js(`
      await App.go('reports'); await __t.idle();
      const f = await __t.waitFor('#rp-body iframe', 30000); await __t.sleep(800);
      return f.srcdoc.includes('Rice');`, 60000);
    assert(r, 'preview does not contain Rice');
  });
  await client.shot('lan-08-client-reports-preview');
  for (const [btn, ext, magic, label] of [['#rp-pdf', '.pdf', '%PDF', 'PDF'], ['#rp-xlsx', '.xlsx', 'PK', 'Excel']]) {
    await step(`client: ${label} export (save dialog stubbed) writes a valid file on the client PC`, async () => {
      const before = new Set(fs.existsSync(dirs.clientExports) ? fs.readdirSync(dirs.clientExports) : []);
      const r = await client.js(`
        document.querySelector('${btn}').click();
        const m = await __t.waitFor('.modal.show [data-reveal]', 90000); await __t.sleep(300);
        const text = document.querySelector('.modal.show').textContent; await __t.closeModals(); return text;`, 120000);
      const added = fs.readdirSync(dirs.clientExports).filter((f) => !before.has(f) && f.endsWith(ext));
      assert(added.length === 1, `files: ${added.join(', ')} (modal: ${r})`);
      const head = fs.readFileSync(path.join(dirs.clientExports, added[0])).subarray(0, 4).toString('latin1');
      assert(head.startsWith(magic), `${added[0]} starts with ${JSON.stringify(head)}`);
      assert(!fs.existsSync(dirs.serverExports) || fs.readdirSync(dirs.serverExports).length === 0, 'export landed on the server');
      return `${added[0]} (${fs.statSync(path.join(dirs.clientExports, added[0])).size} bytes)`;
    });
  }
  /* M1: a hostile (or compromised) server returns report HTML that points at file:// URLs. The client must load
     none of them: file://<host>/... is a UNC path (SMB, leaks the Windows login hash) and file:///C:/... reads local
     files. The hostile server also drops its own CSP, so only the client's defences count. Checked for the preview,
     the PDF export and print (the real print dialog is stubbed in lan-instance.js; the page is loaded first). */
  const HOSTILE = /rg-m1|win\.ini|^file:\/\/[^/]/i;
  await step('server (test setup): reports.html returns hostile file:// / UNC markup without a CSP', () => server.main(`
    const router = h.require('../../backend/api/router');
    const def = router.actions['reports.html'];
    h.realReportsHtml = def;
    const EVIL = '<img id="m1a" src="file://127.0.0.1/c$/rg-m1-probe.png"><img id="m1b" src="file:///C:/Windows/rg-m1-local.png">'
      + '<iframe id="m1c" src="file:///C:/Windows/win.ini"></iframe><iframe src="file://127.0.0.1/c$/rg-m1-frame.html"></iframe>'
      + '<link rel="stylesheet" href="file://127.0.0.1/c$/rg-m1.css"><object data="file://127.0.0.1/c$/rg-m1-object.pdf"></object>'
      + '<div style="background:url(file://127.0.0.1/c$/rg-m1-bg.png)">x</div>';
    router.register('reports.html', Object.assign({}, def, { fn: (ctx, p) => { // sync, like the real action
      const out = def.fn(ctx, p);
      const html = String(out.html).replace(/<meta[^>]*Content-Security-Policy[^>]*>/gi, '').replace(/<\\/body>/i, EVIL + '</body>');
      return Object.assign({}, out, { html });
    } }));`));
  const m1Check = (startAt, label) => {
    const evs = client.events.slice(startAt);
    const reqs = evs.filter((e) => e && e.type === 'request' && HOSTILE.test(e.url));
    const allowed = reqs.filter((r) => !r.cancelled);
    assert(allowed.length === 0, `${label}: hostile loads allowed: ${JSON.stringify(allowed)}`);
    const blockedMsgs = evs.filter((e) => e && (e.type === 'consoleAny' || e.type === 'console') && /rg-m1|win\.ini/i.test(e.message)).map((e) => e.message.slice(0, 60));
    return `${reqs.length} reached a session filter (all cancelled), ${blockedMsgs.length} refused in the page`;
  };
  try {
    await step('client M1: report preview loads no file:// or UNC resource', async () => {
      const startAt = client.events.length;
      const pv = await client.js(`
        await App.go('reports'); await __t.idle();
        const f = await __t.waitFor('#rp-body iframe', 30000); await __t.sleep(1500);
        return { injected: f.srcdoc.includes('rg-m1-probe'), csp: /Content-Security-Policy/i.test(f.srcdoc.slice(0, 600)), sandbox: f.getAttribute('sandbox') };`, 60000);
      assert(pv.injected, 'the hostile markup did not reach the client (test setup)');
      assert(pv.csp, 'the preview iframe has no client-side CSP at the top of the document');
      assert(pv.sandbox !== null && !/allow-scripts|allow-same-origin/.test(pv.sandbox), `iframe sandbox: ${pv.sandbox}`);
      await sleep(500);
      return `${m1Check(startAt, 'preview')}; CSP first, sandbox="${pv.sandbox}"`;
    });
    await client.shot('lan-08b-client-hostile-report-preview');
    await step('client M1: PDF export of the hostile report loads no file:// or UNC resource', async () => {
      const startAt = client.events.length;
      const before = new Set(fs.readdirSync(dirs.clientExports));
      await client.js(`document.querySelector('#rp-pdf').click(); await __t.waitFor('.modal.show [data-reveal]', 90000); await __t.sleep(400); await __t.closeModals();
        await __t.waitUntil(() => !document.querySelector('.modal.show'), 5000, 'modal closed');`, 120000);
      await sleep(800);
      const pdf = fs.readdirSync(dirs.clientExports).filter((f) => !before.has(f) && f.endsWith('.pdf'));
      assert(pdf.length === 1, 'PDF not written');
      return m1Check(startAt, 'PDF');
    });
    await step('client M1: Print of the hostile report loads no file:// or UNC resource (print dialog stubbed)', async () => {
      const startAt = client.events.length;
      await client.js(`document.querySelector('#rp-print').click(); await __t.sleep(300); await __t.idle();`, 60000);
      const t0 = Date.now();
      while (!client.events.slice(startAt).some((e) => e && e.type === 'print') && Date.now() - t0 < 30000) await sleep(200);
      assert(client.events.slice(startAt).some((e) => e && e.type === 'print'), 'print was not reached');
      await sleep(500);
      return m1Check(startAt, 'print');
    });
  } finally {
    await server.main(`h.require('../../backend/api/router').register('reports.html', h.realReportsHtml);`);
  }
  await step('server: exports from the client are audited on the server', async () => {
    const r = await server.js(`const a = await API.call('audit.list', { pageSize: 200 }); const s = JSON.stringify(a); return { pdf: /PDF/.test(s), excel: /EXCEL|Excel/.test(s) };`);
    assert(r.pdf && r.excel, JSON.stringify(r));
  });

  /* ---------------- client: availability delete -> backup on the server ---------------- */
  const listBackups = (d) => (fs.existsSync(path.join(d, 'backups')) ? fs.readdirSync(path.join(d, 'backups')) : []);
  await step('client: Availability delete removes the item; the safety backup lands in the server\'s folder', async () => {
    const sBefore = new Set(listBackups(dirs.server));
    const cBefore = listBackups(dirs.client).length;
    const r = await client.js(`
      await __t.closeModals(); await App.go('availability'); await __t.idle();
      const milk = (await API.call('inventory.picker')).find((i) => i.item_name === 'Fresh Milk');
      (await __t.waitFor('[data-del="' + milk.item_id + '"]')).click();
      await __t.waitFor('.modal.show #del-confirm'); await __t.sleep(300);
      __t.set('.modal.show #del-confirm', milk.item_id);
      document.querySelector('.modal.show [data-ok]').click();
      await __t.waitUntil(() => !document.querySelector('.modal.show #del-confirm'), 60000, 'delete modal to close');
      await __t.idle();
      return { still: (await API.call('inventory.picker')).some((i) => i.item_name === 'Fresh Milk'), toasts: __t.toasts() };`, 90000);
    assert(!r.still, 'Fresh Milk still exists');
    assert(/Backup/i.test(r.toasts), `toast: ${r.toasts}`);
    const added = listBackups(dirs.server).filter((f) => !sBefore.has(f));
    assert(added.length >= 1, 'no new backup in the server\'s backups folder');
    assert(listBackups(dirs.client).length === cBefore, 'a backup was written on the client PC');
    const gone = await server.js(`return !(await API.call('inventory.picker')).some((i) => i.item_name === 'Fresh Milk');`);
    assert(gone, 'the server still has Fresh Milk');
    return added.join(', ');
  });
  await client.shot('lan-09-client-availability-after-delete');
  await step('client: Backup tab says backups are made on the server PC; no Network tab', async () => {
    const r = await client.js(`
      await App.go('settings', { tab: 'backup' }); await __t.idle(); await __t.sleep(300);
      let code = null; try { await API.call('backup.now', { toBackupsFolder: true }); } catch (e) { code = e.code + ': ' + e.message; }
      return { text: document.querySelector('#set-body').textContent, buttons: !!document.querySelector('#bk-now, #bk-restore'), network: !!document.querySelector('[data-tab=network]'), code };`);
    assert(/made on the server PC/.test(r.text), 'note missing');
    assert(!r.buttons && !r.network, `buttons ${r.buttons}, network tab ${r.network}`);
    assert(/^NOT_AVAILABLE_ON_CLIENT/.test(r.code || ''), `backup.now from the client: ${r.code}`);
    return r.code;
  });
  await client.shot('lan-10-client-backup-tab');

  /* ---------------- staff user site lock (through the server) ---------------- */
  await step('client: warehouse staff (created over LAN) is locked to the warehouse', async () => {
    const r = await client.js(`
      await API.call('users.create', { fullName: 'Wendy Warehouse', username: 'wendy', role: 'WAREHOUSE_STAFF', password: 'Wendy-pass-123' });
      document.getElementById('menu-logout').click();
      await __t.login('wendy', 'Wendy-pass-123');
      let refused = null; try { await API.call('inventory.picker', { site: 'CANTEEN' }); } catch (e) { refused = e.code; }
      let postRefused = null;
      try { await API.call('stockOut.submit', { site: 'CANTEEN', purpose: 'x', lines: [{ itemId: 'X', quantity: 1 }] }); } catch (e) { postRefused = e.code; }
      return { site: App.site, switcherHidden: document.getElementById('site-switch').classList.contains('d-none'),
        sawRice: (await API.call('inventory.picker')).some((i) => i.item_name === 'Rice'), refused, postRefused,
        badge: document.querySelector('#conn-badge').textContent.trim() };`, 60000);
    assert(r.site === 'WAREHOUSE' && r.switcherHidden && !r.sawRice && r.refused === 'FORBIDDEN' && r.postRefused === 'FORBIDDEN', JSON.stringify(r));
    return `site ${r.site}, cross-site read ${r.refused}, cross-site stock out ${r.postRefused}`;
  });
  await client.shot('lan-11-client-warehouse-staff');
  await step('client: admin signs back in', () => client.js(`document.getElementById('menu-logout').click(); await __t.login('${ADMIN.user}', '${ADMIN.pass}');`));
  await step('client: 5 wrong remote sign-ins give TOO_MANY_ATTEMPTS for that user from this PC; the account itself is not locked', async () => {
    const r = await client.js(`
      await API.call('users.create', { fullName: 'Carl Canteen', username: 'carl', role: 'STAFF', password: 'Carl-pass-123' });
      const codes = [];
      for (let i = 0; i < 6; i++) { try { await API.call('auth.login', { username: 'carl', password: 'nope-' + i }); codes.push('ok'); } catch (e) { codes.push(e.code); } }
      let right = null; try { await API.call('auth.login', { username: 'carl', password: 'Carl-pass-123' }); right = 'ok'; } catch (e) { right = e.code + ': ' + e.message; }
      return { codes, right };`);
    // Failures 1-4 say AUTH_FAILED; the 5th failure blocks (like the local 5-try lockout) and answers TOO_MANY_ATTEMPTS.
    assert(r.codes.slice(0, 4).every((c) => c === 'AUTH_FAILED') && r.codes.slice(4).every((c) => c === 'TOO_MANY_ATTEMPTS'), JSON.stringify(r));
    assert(/^TOO_MANY_ATTEMPTS/.test(r.right), `right password from the blocked PC: ${r.right}`);
    const local = await server.main(`const router = h.require('../../backend/api/router');
      const res = await router.dispatch('auth.login', { username: 'carl', password: 'Carl-pass-123' }, {});
      if (res.ok) await router.dispatch('auth.logout', {}, { token: res.data.token });
      return res.ok ? 'ok' : res.error.code;`);
    assert(local === 'ok', `carl cannot sign in on the server PC: ${local}`);
    const still = await client.js('return (await API.call("auth.ping")) && App.user.username;');
    assert(still === ADMIN.user, `the client session changed: ${still}`);
    return `codes ${r.codes.join(',')}; on the server PC carl signs in: ${local}`;
  });
  await step('server: clients table shows the latest user', async () => {
    const t = await server.js(`await __t.sleep(200); const st = await API.call('lan.status'); return st.clients;`);
    assert(t.length === 1 && t[0].ip === '127.0.0.1' && t[0].user === ADMIN.user, JSON.stringify(t));
  });

  /* ---------------- server down -> banner; up again -> Retry clears it ---------------- */
  await step('server: Stop LAN server', () => server.js(`
    await App.go('settings', { tab: 'network' }); await __t.idle();
    (await __t.waitFor('#net-stop')).click(); await __t.clickOk();
    await __t.waitFor('#net-start', 15000);`));
  await step('server: no port open after Stop', () => { const l = listening(server.pid); assert(l.length === 0, l.join(', ')); });
  await step('client: the "Cannot reach the server" banner appears', async () => {
    const t = await client.js(`
      await App.go('inventory'); await __t.idle();
      const b = await __t.waitUntil(() => { const x = document.getElementById('conn-banner'); return !x.hidden && x; }, 20000, 'banner');
      return { text: b.textContent.replace(/\\s+/g, ' ').trim(), badge: document.querySelector('#conn-badge').textContent.trim() };`, 30000);
    assert(t.text.includes(`127.0.0.1:${port}`) && /RockGold Inventory is open/.test(t.text), t.text);
    return t.text.slice(0, 90);
  });
  await client.shot('lan-12-client-server-down-banner');
  await step('server: Start LAN server again (same port, same certificate)', async () => {
    const st = await server.js(`
      const f = await __t.waitFor('#net-start');
      if (document.querySelector('#net-port').value !== '${port}') throw new Error('port not remembered: ' + document.querySelector('#net-port').value);
      f.querySelector('[type=submit]').click(); await __t.waitFor('#net-code-show', 20000); return API.call('lan.status');`);
    assert(st.running && hex(st.fingerprint) === hex(S.fp), JSON.stringify(st));
    assert(await currentCode(server) === S.code, 'pairing code changed on restart');
  });
  await step('client: Retry clears the banner', async () => {
    const r = await client.js(`
      document.getElementById('conn-retry').click();
      await __t.waitUntil(() => document.getElementById('conn-banner').hidden, 15000, 'banner hidden');
      await __t.idle(); return document.querySelector('#page .alert-danger') ? document.querySelector('#page .alert-danger').textContent : 'ok';`);
    assert(r === 'ok', `page error after retry: ${r}`);
  });
  await client.shot('lan-13-client-after-retry');

  /* ---------------- new pairing code -> PAIRING_FAILED ---------------- */
  await step('server: New pairing code', async () => {
    const st = await server.js(`
      (await __t.waitFor('#net-newcode')).click(); await __t.clickOk();
      await __t.sleep(800); return API.call('lan.status');`);
    const code = await currentCode(server);
    assert(code && code !== S.code, 'code did not change');
    S.oldCode = S.code; S.code = code;
    return S.code;
  });
  await step('client: next call fails with PAIRING_FAILED and a clear message', async () => {
    const r = await client.js(`
      let err = null; try { await API.call('inventory.picker'); } catch (e) { err = { code: e.code, message: e.message }; }
      await App.go('inventory'); await __t.idle(); await __t.sleep(400);
      const shown = document.querySelector('#page .alert-danger, .modal.show .modal-body');
      return { err, shown: shown ? shown.textContent.replace(/\\s+/g, ' ').trim() : null, toasts: __t.toasts(), banner: !document.getElementById('conn-banner').hidden };`);
    assert(r.err && r.err.code === 'PAIRING_FAILED', JSON.stringify(r));
    assert(/pairing code is wrong or has been changed/i.test(r.err.message), r.err.message);
    assert(r.shown || r.toasts, `nothing shown to the user: ${JSON.stringify(r)}`);
    return `shown: ${(r.shown || r.toasts).slice(0, 90)}`;
  });
  await client.shot('lan-14-client-pairing-failed');
  await step('client: sign out still reaches the sign-in screen, and Connection re-pairs with the new code', async () => {
    const conn = await client.js(`
      await __t.closeModals();
      document.getElementById('menu-logout').click(); await __t.waitFor('#login-form');
      document.querySelector('#auth-conn-change').click();`);
    const r = await client.js(fillAndTest(port, S.code));
    assert(r.ok && hex(r.fingerprint) === hex(S.fp), r.text);
    await client.js(saveConn());
    await client.until(waitClientLogin, 30000);
    await client.js(`await __t.login('${ADMIN.user}', '${ADMIN.pass}');`);
    return conn;
  });

  /* ---------------- certificate change -> SERVER_CERT_CHANGED ---------------- */
  await step('server: certificate recreated (stop, delete lan/cert.pem + key.pem, start)', async () => {
    await server.js(`await App.go('settings', { tab: 'network' }); await __t.idle(); (await __t.waitFor('#net-stop')).click(); await __t.clickOk(); await __t.waitFor('#net-start', 15000);`);
    for (const f of ['cert.pem', 'key.pem']) fs.rmSync(path.join(dirs.server, 'lan', f));
    const st = await server.js(`document.querySelector('#net-start [type=submit]').click(); await __t.waitFor('#net-code-show', 20000); return API.call('lan.status');`);
    assert(st.running && hex(st.fingerprint).length === 64 && hex(st.fingerprint) !== hex(S.fp), 'fingerprint did not change');
    S.oldFp = S.fp; S.fp = st.fingerprint;
    return `${hex(S.oldFp).slice(0, 8)}… → ${hex(S.fp).slice(0, 8)}…`;
  });
  await step('client: SERVER_CERT_CHANGED modal appears and points to the Connection dialog', async () => {
    const r = await client.js(`
      await App.go('dashboard');
      const b = await __t.waitFor('.modal.show [data-open-conn]', 20000); await __t.sleep(300);
      return document.querySelector('.modal.show').textContent.replace(/\\s+/g, ' ').trim();`, 30000);
    assert(/certificate/i.test(r) && /Settings → Network/.test(r), r);
    return r.slice(0, 80);
  });
  await client.shot('lan-15-client-cert-changed');
  await step('client: Open Connection settings → pair again with the new fingerprint', async () => {
    await client.js(`document.querySelector('.modal.show [data-open-conn]').click(); await __t.waitFor('.modal.show #cn-form'); await __t.sleep(400);
      if (document.querySelector('#cn-host').value !== '127.0.0.1') throw new Error('host not prefilled');`);
    const r = await client.js(fillAndTest(port, S.code));
    assert(r.ok && hex(r.fingerprint) === hex(S.fp), `${r.text}`);
    await client.js(saveConn());
    await client.until(waitClientLogin, 30000);
    await client.js(`await __t.login('${ADMIN.user}', '${ADMIN.pass}');`);
  });

  /* ---------------- autoStart: restart the server app ---------------- */
  await step('server: closing the app warns that clients are connected', async () => {
    await server.quit();
    const ev = server.events.find((e) => e.type === 'closeWarning');
    assert(ev, 'no close warning although a client was active');
    return ev.detail;
  });
  const server2 = await step('server: restarted app listens again before anyone signs in (autoStart)', async () => {
    const s2 = await new Instance('server', dirs.server, dirs.serverExports).start();
    const onLogin = await s2.until(`await __t.waitFor('#login-form', 20000); return !App.user;`, 30000);
    const l = listening(s2.pid);
    assert(onLogin && l.includes(`127.0.0.1:${port}`), `listening ${l.join(', ')}`);
    return s2;
  });
  if (server2) await server2.shot('lan-16-server-restarted-login');
  await step('client: after the server restart it signs in again (sessions are in memory) without pairing again', async () => {
    const r = await client.js(`
      let first = null; try { await API.call('auth.ping'); first = 'ok'; } catch (e) { first = e.code; }
      if (first !== 'SESSION_EXPIRED' && first !== 'ok') throw new Error('first call after restart: ' + first);
      if (first === 'SESSION_EXPIRED') { await __t.waitFor('#login-form'); await __t.login('${ADMIN.user}', '${ADMIN.pass}'); }
      await App.go('inventory'); await __t.idle(); await __t.sleep(300);
      return { err: document.querySelector('#page .alert-danger') ? document.querySelector('#page .alert-danger').textContent : null, banner: !document.getElementById('conn-banner').hidden,
        rice: ((await API.call('inventory.picker')).find((i) => i.item_name === 'Rice') || {}).available };`);
    assert(!r.err && !r.banner && r.rice === 5, JSON.stringify(r));
  });

  /* ---------------- H1: changing the connection needs an administrator ---------------- */
  /** Opens the Connection dialog from the sign-in screen and picks a mode. Returns the administrator requirement shown. */
  const openConn = (choice) => `
    if (!document.querySelector('#login-form') || document.getElementById('auth-screen').classList.contains('d-none')) { document.getElementById('menu-logout').click(); await __t.waitFor('#login-form'); }
    document.querySelector('#auth-conn-change').click(); await __t.waitFor('.modal.show #cn-form', 20000); await __t.sleep(300);
    document.querySelector(${JSON.stringify(choice === 'offline' ? '#cn-off' : '#cn-lan')}).click(); await __t.sleep(150);
    const kind = document.querySelector('#cn-admin-kind');
    return { kind: kind ? kind.textContent.trim() : null, fields: !!document.querySelector('#cn-admin-user'), text: (document.querySelector('#cn-admin') || {}).textContent };`;
  /** Fills the administrator fields and saves. Resolves { error } or { reloading: true }. */
  const tryAdmin = async (u, pw) => {
    try {
      return await client.js(`
        document.querySelector('#cn-save-err').innerHTML = '';
        __t.set('#cn-admin-user', ${JSON.stringify(u)}); __t.set('#cn-admin-pw', ${JSON.stringify(pw)});
        window.__beforeReload = true;
        document.querySelector('#cn-save').click();
        const r = await __t.waitUntil(() => document.querySelector('#cn-save-err .alert-danger') || document.querySelector('#cn-form .alert-info'), 20000, 'save result');
        await __t.sleep(150);
        if (!r.classList.contains('alert-danger')) return { reloading: true };
        window.__beforeReload = false;
        return { error: r.textContent.replace(/\\s+/g, ' ').trim(), pwCleared: document.querySelector('#cn-admin-pw').value === '', mode: App.connection.mode };`, 30000);
    } catch (e) {
      if (/WebFrame|destroyed|disposed/i.test(e.message)) return { reloading: true }; // the reload won the race
      throw e;
    }
  };
  const netMode = () => { try { return JSON.parse(fs.readFileSync(path.join(dirs.client, 'network.json'), 'utf8')).mode; } catch (e) { return 'offline'; } };

  await step('client H1: switching to Offline asks for a server administrator; a wrong password and a staff account are refused', async () => {
    const o = await client.js(openConn('offline'));
    assert(o.fields && /server/i.test(o.kind), `requirement shown: ${JSON.stringify(o)}`);
    const wrong = await tryAdmin(ADMIN.user, 'Wrong-pass-999');
    assert(wrong.error && wrong.pwCleared && wrong.mode === 'client' && netMode() === 'client', `wrong password: ${JSON.stringify(wrong)}`);
    const staff = await tryAdmin('wendy', 'Wendy-pass-123');
    assert(staff.error && /administrator/i.test(staff.error) && netMode() === 'client', `staff account: ${JSON.stringify(staff)}`);
    return `"${o.kind}"; wrong: "${wrong.error.slice(0, 60)}"; staff: "${staff.error.slice(0, 60)}"`;
  });
  await client.shot('lan-17a-client-h1-server-admin-refused');
  await step('client H1: the right server administrator switches it to Offline → its (empty) local data is back, no server data', async () => {
    const ok = await tryAdmin(ADMIN.user, ADMIN.pass);
    assert(ok.reloading, JSON.stringify(ok));
    const r = await client.until(`await __t.waitUntil(() => !window.__beforeReload && App.connection.mode === 'offline' && document.querySelector('#setup-form, #login-form'), 20000, 'offline screen');
      const st = await API.call('setup.status'); return { st, auth: document.querySelector('#auth-conn').textContent.replace(/\\s+/g, ' ').trim() };`, 30000);
    assert(r.st.needsSetup === true, `local database is no longer empty: ${JSON.stringify(r.st)}`);
    assert(/This PC \(offline\)/.test(r.auth), r.auth);
    const nj = JSON.parse(fs.readFileSync(path.join(dirs.client, 'network.json'), 'utf8'));
    assert(nj.mode === 'offline' && !(nj.client && (nj.client.pairingCode || nj.client.fingerprint)), `network.json keeps secrets: ${JSON.stringify(nj)}`);
  });
  await client.shot('lan-17-client-offline-again');
  let onServer = null;
  await step('client H1: with its own administrator, pairing asks for THIS PC\'s administrator (wrong refused, right accepted)', async () => {
    await client.js(`${setupAdmin('Client Local Canteen', 'localadmin', 'Local-pass-123')}
      ${initialStock([{ name: 'Local Beans', cat: 'Rice and Grains', unit: 'kg', qty: '7', price: '30' }])}`, 60000);
    const o = await client.js(openConn('lan'));
    assert(o.fields && /this PC/i.test(o.kind), `requirement shown: ${JSON.stringify(o)}`);
    const t = await client.js(fillAndTest(port, S.code));
    assert(t.ok, t.text);
    const wrong = await tryAdmin('localadmin', 'Wrong-pass-999');
    assert(wrong.error && wrong.mode === 'offline' && netMode() !== 'client', `wrong local admin: ${JSON.stringify(wrong)}`);
    const serverAcc = await tryAdmin(ADMIN.user, ADMIN.pass); // an account that exists only on the server
    assert(serverAcc.error && netMode() !== 'client', `server account accepted for this PC: ${JSON.stringify(serverAcc)}`);
    await client.shot('lan-17b-client-h1-local-admin-refused');
    const ok = await tryAdmin('localadmin', 'Local-pass-123');
    assert(ok.reloading, JSON.stringify(ok));
    await client.until(waitClientLogin, 30000);
    onServer = await client.js(`await __t.login('${ADMIN.user}', '${ADMIN.pass}'); return (await API.call('inventory.picker')).map((i) => i.item_name);`);
    assert(onServer.includes('Rice') && !onServer.includes('Local Beans'), `server items seen: ${onServer}`);
    return `"${o.kind}"; wrong: "${wrong.error.slice(0, 50)}"; server-only account: "${serverAcc.error.slice(0, 50)}"`;
  });
  await step('server: closed while the client is connected (server down)', async () => {
    await (server2 || server).quit();
    const l = listening((server2 || server).pid);
    assert(l.length === 0, l.join(', '));
  });
  await step('client H1: back to Offline while the server is down still needs this PC\'s administrator; local data unchanged', async () => {
    const o = await client.js(openConn('offline'));
    assert(o.fields && /this PC/i.test(o.kind), `requirement shown with the server down: ${JSON.stringify(o)}`);
    const wrong = await tryAdmin('localadmin', 'Wrong-pass-999');
    assert(wrong.error && netMode() === 'client', `wrong password: ${JSON.stringify(wrong)}`);
    const ok = await tryAdmin('localadmin', 'Local-pass-123');
    assert(ok.reloading, JSON.stringify(ok));
    await client.until(`await __t.waitUntil(() => !window.__beforeReload && App.connection.mode === 'offline' && document.querySelector('#login-form'), 20000, 'offline login'); return true;`, 30000);
    const local = await client.js(`await __t.login('localadmin', 'Local-pass-123'); return { items: (await API.call('inventory.picker')).map((i) => i.item_name + '=' + i.available), name: document.getElementById('brand-canteen').textContent };`);
    assert(local.items.join() === 'Local Beans=7' && /Client Local Canteen/.test(local.name), JSON.stringify(local));
    return `local: ${local.items.join()}, server had: ${(onServer || []).join()}`;
  });
  await client.shot('lan-18-client-local-data');

  console.log(`\nScreenshots: ${shotsDir}\nScratch: ${root}`);
  if (consoleErrors.length) { console.log(`\nRenderer console errors (${consoleErrors.length}):`); consoleErrors.forEach((e) => console.log(`  - ${e}`)); }
  if (problems.length) {
    console.log(`\n${problems.length} problem(s):`);
    problems.forEach((p) => console.log(`  - ${p}`));
  } else console.log('\nLAN smoke test passed.');
  for (const i of [client, server2 || server]) { try { await i.quit(); } catch (e) { i.kill(); } }
  return failed;
}

run().then((n) => {
  if (!keep) try { fs.rmSync(root, { recursive: true, force: true }); } catch (e) { /* ignore */ }
  process.exit(n ? 1 : 0);
}).catch((e) => { console.error(e); process.exit(1); });
