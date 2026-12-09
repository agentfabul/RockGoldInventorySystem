'use strict';
/**
 * End-to-end UI smoke test against the real application (npm run test:ui).
 * Uses a temporary user-data folder, completes the setup wizard, records stock
 * through the real forms, opens every page, and fails on any renderer error or
 * any attempted network request. Screenshots go to the folder given as the
 * first argument (default: ./test-screenshots).
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { app, BrowserWindow } = require('electron');

const shotsDir = path.resolve(process.argv.find((a, i) => i > 1 && !a.startsWith('-') && !a.endsWith('.js')) || 'test-screenshots');
const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'rginventory-ui-'));
app.setPath('userData', userData);
fs.mkdirSync(shotsDir, { recursive: true });

const problems = [];
let blocked = 0;
const origWarn = console.warn;
console.warn = (...a) => { if (String(a[0]).includes('[security] blocked request')) { blocked++; problems.push(`network request blocked: ${a[1]}`); } origWarn(...a); };

require('../../electron/main.js');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getWindow() {
  for (let i = 0; i < 100; i++) {
    const w = BrowserWindow.getAllWindows().find((x) => !x.isDestroyed() && x.webContents.getURL().endsWith('index.html'));
    if (w) return w;
    await sleep(200);
  }
  throw new Error('main window did not open');
}

const HELPERS = `
window.__t = {
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  async waitFor(sel, t = 10000) { const s = Date.now(); while (Date.now() - s < t) { const e = document.querySelector(sel); if (e && e.offsetParent !== null) return e; await this.sleep(50); } throw new Error('timeout waiting for ' + sel); },
  set(el, v) { if (typeof el === 'string') el = document.querySelector(el); el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); },
  async idle() { await this.sleep(150); for (let i = 0; i < 100 && document.querySelector('.loading-block, .spinner-border-sm'); i++) await this.sleep(50); await this.sleep(150); },
  async clickOk() { const b = await this.waitFor('.modal.show [data-ok]'); b.click(); await this.sleep(600); },
  async closeModals() { for (const m of document.querySelectorAll('.modal.show')) { const i = bootstrap.Modal.getInstance(m); if (i) i.hide(); } await this.sleep(450); },
  async pick(input, text) {
    input.focus(); this.set(input, text); await this.sleep(200);
    const first = input.parentElement.querySelector('.picker-item');
    if (first) first.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
    else input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await this.sleep(200);
    if (!input.closest('tr').dataset.item) throw new Error('picker did not select ' + text);
  }
};`;

async function run() {
  await app.whenReady();
  const win = await getWindow();
  win.setSize(1366, 820);
  win.webContents.on('console-message', (e) => {
    const level = e.level !== undefined ? e.level : e.params && e.params.level;
    if (level === 'error' || level === 3) problems.push(`console error: ${e.message}`);
  });
  win.webContents.on('render-process-gone', (e, d) => problems.push(`renderer crashed: ${d.reason}`));
  await new Promise((r) => (win.webContents.isLoading() ? win.webContents.once('did-finish-load', r) : r()));
  const js = (code) => win.webContents.executeJavaScript(`(async () => { ${code} })()`, true);
  // Screenshots are best-effort: capture can fail when the desktop is locked or the window is occluded.
  const shot = async (name) => {
    await sleep(500);
    try {
      const img = await win.webContents.capturePage();
      fs.writeFileSync(path.join(shotsDir, `${name}.png`), img.toPNG());
    } catch (e) { console.log(`  (screenshot ${name} skipped: ${e.message})`); }
  };
  const step = async (name, code) => {
    try { await js(code); console.log(`  ✔ ${name}`); } catch (e) {
      problems.push(`${name}: ${e.message}`);
      console.log(`  ✖ ${name}: ${e.message}`);
      await shot(`FAIL-${name.replace(/[^a-z0-9]+/gi, '_')}`);
    }
  };

  await js(HELPERS);
  console.log('UI smoke test');
  await step('setup wizard shown', `await __t.waitFor('#setup-form [name=canteenName]');`);
  await shot('01-setup');
  await step('setup: connection line and LAN client path', `
    const conn = await __t.waitFor('#auth-conn');
    if (!conn.textContent.includes('This PC (offline)')) throw new Error('connection line: ' + conn.textContent);
    if (!document.querySelector('#auth-conn-change')) throw new Error('no Change link');
    const client = document.querySelector('#setup-client');
    if (!client || !client.textContent.includes('LAN client')) throw new Error('LAN client choice missing on the wizard');
    client.click();
    await __t.waitFor('.modal.show #cn-form'); await __t.sleep(300);
    if (!document.querySelector('#cn-lan').checked) throw new Error('LAN choice not preselected from the wizard');
    const req = (await API.call('connection.get')).changeRequires;
    if (req !== undefined && req !== 'none') throw new Error('a PC that is not set up yet should not need an admin, got ' + req);
    if (!document.querySelector('#cn-admin').hidden) throw new Error('admin sign-in shown before setup');
    const save = document.querySelector('#cn-save');
    if (!save.disabled) throw new Error('save enabled before a test');
    document.querySelector('#cn-test').click(); await __t.sleep(150);
    if (!document.querySelector('#cn-host').classList.contains('is-invalid')) throw new Error('empty IP not flagged');
    __t.set('#cn-host', '192.168.1.10'); __t.set('#cn-port', '99999'); __t.set('#cn-code', 'ABCD-EFGH-JK');
    document.querySelector('#cn-test').click(); await __t.sleep(150);
    if (!document.querySelector('#cn-port').classList.contains('is-invalid')) throw new Error('port 99999 not flagged');
    if (document.querySelector('#cn-host').classList.contains('is-invalid')) throw new Error('valid IP flagged');
    if (!save.disabled) throw new Error('save enabled after failed validation');`);
  await shot('01b-setup-connection-dialog');
  await step('close connection dialog', `await __t.closeModals(); await __t.waitFor('#setup-form [name=canteenName]');`);
  await step('complete setup', `
    __t.set('#setup-form [name=canteenName]', 'Smoke Test Canteen'); document.querySelector('#setup-form [type=submit]').click();
    await __t.waitFor('#setup-form [name=fullName]');
    __t.set('#setup-form [name=fullName]', 'Ada Admin'); __t.set('#setup-form [name=username]', 'admin');
    __t.set('#setup-form [name=password]', 'Admin-pass-123'); __t.set('#setup-form [name=confirmPassword]', 'Admin-pass-123');
    document.querySelector('#setup-form [type=submit]').click();
    await __t.waitFor('#app-shell .stat-card'); await __t.idle();`);
  await shot('02-dashboard-empty');

  await step('initial stock via form', `
    await App.go('initial'); await __t.idle();
    const rows = document.querySelectorAll('#is-lines tr');
    const fill = (tr, name, cat, unit, q, p, exp, min) => {
      __t.set(tr.querySelector('[data-f=itemName]'), name);
      const cs = tr.querySelector('[data-f=categoryId]'); cs.value = [...cs.options].find((o) => o.text === cat).value; cs.dispatchEvent(new Event('change', { bubbles: true }));
      __t.set(tr.querySelector('[data-f=unit]'), unit); __t.set(tr.querySelector('[data-f=quantity]'), q); __t.set(tr.querySelector('[data-f=unitPrice]'), p);
      if (exp) __t.set(tr.querySelector('[data-f=expirationDate]'), exp); if (min) __t.set(tr.querySelector('[data-f=minimumStock]'), min);
    };
    const d = new Date(); d.setDate(d.getDate() + 4); const soon = d.toISOString().slice(0, 10);
    fill(rows[0], 'Rice', 'Rice and Grains', 'kg', '50', '48', '', '10');
    fill(rows[1], 'Cooking Oil', 'Cooking Ingredients', 'L', '12', '120', '', '10');
    fill(rows[2], 'Fresh Milk', 'Dairy and Eggs', 'L', '6', '95', soon, '2');
    await __t.sleep(500);
    document.querySelector('#is-form [type=submit]').click();
    await __t.clickOk();
    await __t.waitFor('.modal.show .bi-check-circle-fill');`);
  await shot('03-initial-saved');
  await step('close result', 'await __t.closeModals();');

  await step('duplicate name warning in Initial Stock', `
    const tr = document.querySelector('#is-lines tr'); __t.set(tr.querySelector('[data-f=itemName]'), 'rice');
    // 350 ms debounce + inventory.checkName round trip: poll instead of a fixed sleep (a busy PC can take longer than 800 ms).
    for (let i = 0; i < 50 && !tr.querySelector('[data-warn]').textContent.includes('Already exists'); i++) await __t.sleep(100);
    if (!tr.querySelector('[data-warn]').textContent.includes('Already exists')) throw new Error('no duplicate warning after 5 s: ' + tr.querySelector('[data-warn]').textContent);`);
  await shot('04-initial-duplicate-warning');

  await step('additional stock via form', `
    await App.go('additional'); await __t.idle();
    const tr = document.querySelector('#as-lines tr');
    await __t.pick(tr.querySelector('[data-pick]'), 'Rice');
    __t.set(tr.querySelector('[data-f=quantity]'), '10'); __t.set(tr.querySelector('[data-f=unitPrice]'), '52');
    await __t.sleep(200);
    if (!tr.querySelector('[data-preview]').textContent.includes('60')) throw new Error('preview did not show 50 + 10 = 60: ' + tr.querySelector('[data-preview]').textContent);
    document.querySelector('#as-form [type=submit]').click(); await __t.clickOk();
    await __t.waitFor('.modal.show .bi-check-circle-fill');`);
  await shot('05-additional-saved');
  await step('close result', 'await __t.closeModals();');

  await step('new item via form', `
    await App.go('newitem'); await __t.idle();
    __t.set('#ni-form [name=itemName]', 'Margarine');
    const cs = document.querySelector('#ni-form [name=categoryId]'); cs.value = [...cs.options].find((o) => o.text === 'Dairy and Eggs').value;
    __t.set('#ni-form [name=unit]', 'packs'); __t.set('#ni-form [name=quantity]', '5'); __t.set('#ni-form [name=unitPrice]', '35');
    document.querySelector('#ni-form [type=submit]').click(); await __t.clickOk();
    await __t.waitFor('.modal.show .bi-check-circle-fill');`);
  await step('close result', 'await __t.closeModals();');

  await step('stock out via form (with over-quantity guard)', `
    await App.go('stockout'); await __t.idle();
    __t.set('#so-form [name=purpose]', 'Lunch service');
    const tr = document.querySelector('#so-lines tr');
    await __t.pick(tr.querySelector('[data-pick]'), 'Cooking Oil');
    __t.set(tr.querySelector('[data-f=quantity]'), '99'); await __t.sleep(150);
    if (!tr.querySelector('[data-f=quantity]').classList.contains('is-invalid')) throw new Error('over-quantity not flagged');
    __t.set(tr.querySelector('[data-f=quantity]'), '4'); await __t.sleep(150);
    document.querySelector('#so-form [type=submit]').click(); await __t.clickOk();
    await __t.waitFor('.modal.show .bi-check-circle-fill');`);
  await shot('06-stockout-saved');
  await step('close result', 'await __t.closeModals();');

  await step('adjustments feature removed', `
    if (typeof window.Adjustments !== 'undefined' || App.pages.adjustments) throw new Error('adjustments page still registered');
    if (document.querySelector('#nav [data-page=adjustments]')) throw new Error('adjustments still in the navigation');`);

  const pages = ['dashboard', 'inventory', 'availability', 'monthly', 'transactions', 'reports', 'categories', 'suppliers', 'settings'];
  let n = 7;
  for (const p of pages) {
    await step(`page ${p}`, `await App.go('${p}'); await __t.idle(); await __t.sleep(${p === 'reports' || p === 'dashboard' ? 900 : 300}); if (document.querySelector('#page .alert-danger')) throw new Error(document.querySelector('#page .alert-danger').textContent);`);
    await shot(`${String(n++).padStart(2, '0')}-${p}`);
  }
  await step('item details modal', `const it = (await API.call('inventory.picker'))[0]; await Shared.itemDetails(it.item_id); await __t.waitFor('.modal.show #dt-batches'); await __t.sleep(400);`);
  await shot(`${String(n++).padStart(2, '0')}-item-details`);
  await step('close', 'await __t.closeModals();');
  for (const tab of ['users', 'backup', 'network', 'import', 'diagnostics', 'audit', 'about']) {
    await step(`settings tab ${tab}`, `await App.go('settings', { tab: '${tab}' }); await __t.idle(); await __t.sleep(300); if (document.querySelector('#set-body .alert-danger')) throw new Error(document.querySelector('#set-body .alert-danger').textContent);`);
  }
  await step('connection badge and footer (offline)', `
    await App.go('dashboard'); await __t.idle();
    const b = document.querySelector('#conn-badge .conn-badge');
    if (!b || !b.textContent.includes('Offline')) throw new Error('badge: ' + (b && b.textContent));
    if (!/v\\S+ · Offline/.test(document.getElementById('sidebar-foot').textContent)) throw new Error('footer: ' + document.getElementById('sidebar-foot').textContent);
    b.click(); await __t.idle(); await __t.sleep(300);
    if (!document.querySelector('#net-root')) throw new Error('badge did not open Settings → Network');`);
  await step('network tab (offline): explanation, defaults and port validation', `
    await App.go('settings', { tab: 'network' }); await __t.idle();
    const root = await __t.waitFor('#net-root');
    if (!root.textContent.includes('office network')) throw new Error('no LAN explanation');
    if (!document.querySelector('#net-start')) {
      if (!root.textContent.includes('not available')) throw new Error('neither the start form nor the not-available note');
      return; // backend without lan.* yet
    }
    const port = document.querySelector('#net-port');
    if (port.value !== '4500') throw new Error('default port is ' + port.value);
    if (!document.querySelector('#net-auto').checked) throw new Error('auto start should default to on');
    if (!document.querySelector('label[for=net-auto]').textContent.includes('Start automatically when the app opens')) throw new Error('auto start label');
    __t.set(port, '80'); document.querySelector('#net-start [type=submit]').click(); await __t.sleep(200);
    if (!port.classList.contains('is-invalid')) throw new Error('port 80 not flagged');
    if ((await API.call('connection.get')).mode !== 'offline') throw new Error('server started with an invalid port');
    __t.set(port, '4500');`);
  await shot(`${String(n++).padStart(2, '0')}-settings-network`);
  await step('about shows the connection mode', `
    await App.go('settings', { tab: 'about' }); await __t.idle();
    if (!document.querySelector('#set-body').textContent.includes('Offline (this PC only)')) throw new Error('mode missing from About');`);
  await step('client mode (simulated): badge, banner, backup note, no Network tab', `
    window.__savedConn = App.connection;
    App.connection = { mode: 'client', appVersion: App.connection.appVersion, changeRequires: 'serverAdmin', client: { host: '192.168.1.10', port: 4500, serverName: 'Office PC', fingerprint: 'AB'.repeat(32) } };
    App.renderConnection();
    const badge = document.querySelector('#conn-badge .conn-badge');
    if (!badge.textContent.includes('LAN · "Office PC"')) throw new Error('client badge (server name must be quoted): ' + badge.textContent);
    if (!badge.title.includes('192.168.1.10:4500')) throw new Error('badge title lacks host:port: ' + badge.title);
    App.renderAuthConnection();
    const line = document.querySelector('#auth-conn').textContent.replace(/\s+/g, ' ');
    if (!line.includes('Connected to: "Office PC" (192.168.1.10:4500 · ABAB ABAB…)')) throw new Error('sign-in connection line: ' + line);
    if (!document.getElementById('sidebar-foot').textContent.includes('LAN client')) throw new Error('client footer');
    App.onNetwork({ type: 'down' });
    const banner = document.getElementById('conn-banner');
    if (banner.hidden || !banner.textContent.includes('192.168.1.10:4500') || !banner.textContent.includes('RockGold Inventory is open')) throw new Error('banner not shown: ' + banner.textContent);
    await App.go('settings', { tab: 'backup' }); await __t.idle();
    if (document.querySelector('[data-tab=network]')) throw new Error('Network tab visible on a client');
    if (!document.querySelector('#set-body').textContent.includes('Backups are made on the server PC.')) throw new Error('backup note missing');
    if (document.querySelector('#bk-now, #bk-restore')) throw new Error('backup buttons visible on a client');`);
  await shot(`${String(n++).padStart(2, '0')}-client-banner-backup`);
  await step('client mode (simulated): Retry clears the banner after a successful call', `
    document.getElementById('conn-retry').click();
    for (let i = 0; i < 50 && !document.getElementById('conn-banner').hidden; i++) await __t.sleep(100);
    if (!document.getElementById('conn-banner').hidden) throw new Error('banner still shown after a successful call');
    await __t.idle();`);
  await step('client mode (simulated): certificate change points to the Connection dialog', `
    App.onNetwork({ type: 'cert', error: new API.ApiError({ code: 'SERVER_CERT_CHANGED', message: 'Certificate changed' }) });
    const open = await __t.waitFor('.modal.show [data-open-conn]'); await __t.sleep(300);
    if (!document.querySelector('.modal.show').textContent.includes('Settings → Network')) throw new Error('modal does not point to the server screen');
    open.click();
    await __t.waitFor('.modal.show #cn-form'); await __t.sleep(300);
    if (!document.querySelector('#cn-lan').checked || document.querySelector('#cn-host').value !== '192.168.1.10') throw new Error('dialog not prefilled with the server');
    if (document.querySelector('#cn-code').value) throw new Error('pairing code should never be prefilled');
    const adminBox = document.querySelector('#cn-admin');
    if (!adminBox || adminBox.hidden || !adminBox.textContent.includes('Administrator sign-in required') || !adminBox.textContent.includes('Admin account on the server')) throw new Error('server admin sign-in section missing');
    if (document.querySelector('#cn-admin-user').autocomplete !== 'off' || document.querySelector('#cn-admin-pw').autocomplete !== 'current-password' || document.querySelector('#cn-admin-pw').type !== 'password') throw new Error('admin field autocomplete/type');`);
  await shot(`${String(n++).padStart(2, '0')}-client-cert-dialog`);
  await step('client mode (simulated): switching needs the admin sign-in; a failed switch clears the password', `
    document.querySelector('#cn-off').click(); await __t.sleep(100);
    const save = document.querySelector('#cn-save');
    if (save.disabled) throw new Error('switching to offline should be possible from a client');
    const user = document.querySelector('#cn-admin-user'); const pw = document.querySelector('#cn-admin-pw');
    const orig = API.call; const calls = [];
    // Stub the switch so nothing is changed or reloaded; every other action goes to the real backend.
    API.call = async (a, p) => { if (a.startsWith('connection.use')) { calls.push(p); throw new API.ApiError({ code: 'INVALID_CREDENTIALS', message: 'Wrong administrator username or password.' }); } return orig(a, p); };
    try {
      save.click(); await __t.sleep(200);
      if (!user.classList.contains('is-invalid') || calls.length) throw new Error('empty admin username not flagged, or switch sent');
      __t.set(user, 'admin'); save.click(); await __t.sleep(200);
      if (!pw.classList.contains('is-invalid') || calls.length) throw new Error('empty admin password not flagged, or switch sent');
      __t.set(pw, 'wrong-password'); save.click();
      const err = await __t.waitFor('#cn-save-err .alert-danger');
      if (calls.length !== 1 || !calls[0].admin || calls[0].admin.username !== 'admin' || calls[0].admin.password !== 'wrong-password') throw new Error('admin credentials not sent: ' + JSON.stringify(calls.map((c) => Object.keys(c))));
      if (pw.value !== '') throw new Error('password kept after a failed switch');
      if (user.value !== 'admin') throw new Error('username should be kept');
      if (!err.textContent.includes('Wrong administrator')) throw new Error('error not shown: ' + err.textContent);
      if (document.querySelector('#cn-form .alert-info')) throw new Error('shows reloading after a failure');
    } finally { API.call = orig; }`);
  await shot(`${String(n++).padStart(2, '0')}-client-admin-required`);
  await step('back to offline', `
    await __t.closeModals();
    App.connection = window.__savedConn; delete window.__savedConn; App.renderConnection();
    await App.go('settings', { tab: 'about' }); await __t.idle();
    if (!document.querySelector('[data-tab=network]')) throw new Error('Network tab missing after restoring offline');`);
  await step('diagnostics pass', `await App.go('settings', { tab: 'diagnostics' }); await __t.waitFor('#dg-out .alert'); if (!document.querySelector('#dg-out .alert-success')) throw new Error('integrity check failed');`);
  await shot(`${String(n++).padStart(2, '0')}-diagnostics`);
  await step('notifications bell', `document.getElementById('notif-btn').click(); await __t.sleep(600); if (!document.querySelector('#notif-menu').textContent.includes('Fresh Milk')) throw new Error('expiring item missing from notifications');`);
  await shot(`${String(n++).padStart(2, '0')}-notifications`);
  await step('reports contents selector', `
    bootstrap.Dropdown.getOrCreateInstance(document.getElementById('notif-btn')).hide();
    await App.go('reports'); await __t.idle();
    if (!document.querySelector('#rp-cs').checked) throw new Error('summary should be the default contents');
    document.querySelector('label[for=rp-cf]').click(); await __t.sleep(300); await __t.idle(); await __t.sleep(600);
    if (!document.querySelector('#rp-cf').checked) throw new Error('full report not selected');
    if (document.querySelector('#rp-body .alert-danger')) throw new Error(document.querySelector('#rp-body .alert-danger').textContent);
    if (!document.querySelector('#rp-body iframe')) throw new Error('no preview after switching contents');`);
  await shot(`${String(n++).padStart(2, '0')}-reports-full`);
  await step('availability delete: trash opens confirm only, button gated by item ID', `
    await App.go('availability'); await __t.idle();
    if (!document.querySelector('#av-del-all')) throw new Error('delete all button missing for admin');
    const marg = (await API.call('inventory.picker')).find((i) => i.item_name === 'Margarine');
    const trash = document.querySelector('[data-del="' + marg.item_id + '"]');
    if (!trash) throw new Error('trash button missing on card');
    trash.click(); await __t.waitFor('.modal.show #del-confirm'); await __t.sleep(300);
    if (document.querySelector('.modal.show #dt-batches')) throw new Error('trash click also opened item details');
    const ok = document.querySelector('.modal.show [data-ok]');
    if (!ok.disabled) throw new Error('delete enabled before typing the ID');
    __t.set('.modal.show #del-confirm', 'wrong'); if (!ok.disabled) throw new Error('delete enabled with wrong ID');
    __t.set('.modal.show #del-confirm', marg.item_id); if (ok.disabled) throw new Error('delete still disabled with the right ID');`);
  await shot(`${String(n++).padStart(2, '0')}-availability-delete-confirm`);
  await step('availability delete: item removed with backup', `
    document.querySelector('.modal.show [data-ok]').click();
    for (let i = 0; i < 100 && document.querySelector('.modal.show'); i++) await __t.sleep(100);
    if (document.querySelector('.modal.show')) throw new Error('delete modal did not close: ' + ([...document.querySelectorAll('#toast-root .toast')].map((t) => t.textContent.trim()).join(' | ')));
    await __t.idle();
    if ((await API.call('inventory.picker')).some((i) => i.item_name === 'Margarine')) throw new Error('Margarine still exists');
    if ([...document.querySelectorAll('#av-grid .avail-card')].some((c) => c.textContent.includes('Margarine'))) throw new Error('card still shown');
    if (!document.querySelector('#toast-root').textContent.includes('Backup')) throw new Error('toast does not name the backup');`);
  await step('availability delete all: count, site phrase and password gate the button', `
    document.querySelector('#av-del-all').click(); await __t.waitFor('.modal.show #del-confirm'); await __t.sleep(300);
    const body = document.querySelector('.modal.show .modal-body').textContent;
    if (!/all 3 items/.test(body)) throw new Error('expected 3 items in the delete-all modal: ' + body);
    if (!body.includes('DELETE ALL CANTEEN')) throw new Error('site-specific phrase not shown');
    if (!body.includes('audit log keeps a record')) throw new Error('audit note missing');
    const pw = document.querySelector('.modal.show #del-password');
    if (!pw || pw.type !== 'password' || pw.autocomplete !== 'current-password') throw new Error('password field missing or wrong type');
    const ok = document.querySelector('.modal.show [data-ok]');
    __t.set('.modal.show #del-confirm', 'DELETE ALL'); __t.set(pw, 'x'); if (!ok.disabled) throw new Error('phrase without site accepted');
    __t.set('.modal.show #del-confirm', 'DELETE ALL WAREHOUSE'); if (!ok.disabled) throw new Error('other site phrase accepted');
    __t.set('.modal.show #del-confirm', 'DELETE ALL CANTEEN'); __t.set(pw, ''); if (!ok.disabled) throw new Error('enabled without a password');
    __t.set(pw, 'x'); if (ok.disabled) throw new Error('phrase + password did not enable the button');`);
  await shot(`${String(n++).padStart(2, '0')}-availability-delete-all`);
  await step('availability delete all: wrong password keeps modal open, clears password, deletes nothing', `
    const pw = document.querySelector('.modal.show #del-password');
    __t.set(pw, 'not-the-password'); document.querySelector('.modal.show [data-ok]').click();
    const err = await __t.waitFor('.modal.show [data-err]:not(.d-none)');
    await __t.sleep(200);
    if (!document.querySelector('.modal.show #del-confirm')) throw new Error('modal closed after a failed attempt');
    if (pw.value !== '') throw new Error('password not cleared after the failed attempt');
    if (!document.querySelector('.modal.show [data-ok]').disabled) throw new Error('button enabled with an empty password');
    if (!/password/i.test(err.textContent)) throw new Error('inline error is not the wrong-password message: ' + err.textContent);
    await __t.closeModals();
    if ((await API.call('inventory.picker')).length !== 3) throw new Error('items changed after a failed delete-all');`);
  win.setSize(1024, 700);
  await step('narrow window 1024x700', `bootstrap.Dropdown.getOrCreateInstance(document.getElementById('notif-btn')).hide(); await App.go('dashboard'); await __t.idle(); await __t.sleep(800);
    if (document.documentElement.scrollWidth > window.innerWidth + 2) throw new Error('horizontal overflow at 1024px');`);
  await shot(`${String(n++).padStart(2, '0')}-dashboard-1024`);
  await step('lock returns to login', `document.getElementById('menu-lock').click(); await __t.waitFor('#login-form');`);
  await step('wrong password rejected', `__t.set('#login-form [name=username]', 'admin'); __t.set('#login-form [name=password]', 'nope'); document.querySelector('#login-form [type=submit]').click(); await __t.waitFor('#login-err');`);
  await shot(`${String(n++).padStart(2, '0')}-login`);
  await step('login: Connection dialog validates and a failed test keeps Save disabled', `
    if (!document.querySelector('#auth-conn').textContent.includes('This PC (offline)')) throw new Error('connection line missing on sign-in');
    document.querySelector('#auth-conn-change').click();
    await __t.waitFor('.modal.show #cn-form', 20000); await __t.sleep(300);
    if (!document.querySelector('#cn-off').checked) throw new Error('offline should be selected on an offline PC');
    const req = (await API.call('connection.get')).changeRequires;
    if (req !== undefined) { // backend with H1
      if (req !== 'localAdmin') throw new Error('a set-up offline PC should need its local admin, got ' + req);
      const box = document.querySelector('#cn-admin');
      if (!box || box.hidden || !box.textContent.includes('Admin account on this PC')) throw new Error('local admin section missing');
    } else if (!document.querySelector('#cn-admin').hidden) throw new Error('admin section shown without changeRequires');
    const save = document.querySelector('#cn-save');
    if (!save.disabled) throw new Error('save enabled for the current mode');
    if (!document.querySelector('#cn-fields').hidden) throw new Error('LAN fields shown for offline');
    document.querySelector('#cn-lan').click(); await __t.sleep(100);
    if (document.querySelector('#cn-fields').hidden) throw new Error('LAN fields not shown');
    __t.set('#cn-host', 'server-pc'); __t.set('#cn-port', '9'); __t.set('#cn-code', 'short');
    document.querySelector('#cn-test').click(); await __t.sleep(150);
    for (const id of ['#cn-host', '#cn-port']) if (!document.querySelector(id).classList.contains('is-invalid')) throw new Error(id + ' not flagged');
    if (document.querySelector('#cn-result .alert')) throw new Error('invalid form was sent to the backend');
    __t.set('#cn-host', '127.0.0.1'); __t.set('#cn-port', '4599'); __t.set('#cn-code', 'not-a-real-code');
    document.querySelector('#cn-test').click();
    const res = await __t.waitFor('#cn-result .alert', 20000);
    if (res.classList.contains('alert-success')) throw new Error('test succeeded against a closed port');
    if (!save.disabled) throw new Error('save enabled after a failed test');`);
  await shot(`${String(n++).padStart(2, '0')}-login-connection-dialog`);
  await step('close connection dialog', 'await __t.closeModals();');
  await step('sign back in', `__t.set('#login-form [name=password]', 'Admin-pass-123'); document.querySelector('#login-form [type=submit]').click(); await __t.waitFor('#app-shell .stat-card');`);
  /* ---------------- warehouse site ---------------- */
  await step('admin switches to warehouse', `
    document.querySelector('#site-switch [data-site=WAREHOUSE]').click(); await __t.sleep(400); await __t.idle();
    if (App.site !== 'WAREHOUSE' || !document.body.classList.contains('site-warehouse')) throw new Error('warehouse theme not applied');
    if (!document.getElementById('brand-canteen').textContent.includes('Warehouse') || !document.title.includes('Warehouse')) throw new Error('brand not switched: ' + document.getElementById('brand-canteen').textContent);
    if (!document.getElementById('brand-name').textContent.includes('RockGold Inventory')) throw new Error('product name missing');
    if (!document.querySelector('#nav').textContent.includes('Sections')) throw new Error('nav does not say Sections');
    if ((await API.call('inventory.picker')).some((i) => i.item_name === 'Rice')) throw new Error('canteen item visible in warehouse');`);
  await shot(`${String(n++).padStart(2, '0')}-warehouse-dashboard`);
  await step('warehouse initial stock without prices', `
    await App.go('initial'); await __t.idle();
    const rows = document.querySelectorAll('#is-lines tr');
    const fill = (tr, name, sec, unit, q) => {
      __t.set(tr.querySelector('[data-f=itemName]'), name);
      const cs = tr.querySelector('[data-f=categoryId]'); cs.value = [...cs.options].find((o) => o.text === sec).value; cs.dispatchEvent(new Event('change', { bubbles: true }));
      __t.set(tr.querySelector('[data-f=unit]'), unit); __t.set(tr.querySelector('[data-f=quantity]'), q);
    };
    if (rows[0].querySelector('[data-f=unitPrice]').required) throw new Error('price should be optional in the warehouse');
    fill(rows[0], 'Apron', 'Office/Canteen', 'pcs', '24');
    fill(rows[1], 'Car Shampoo 1 Gal', 'Truck/Service', 'gallons', '3');
    await __t.sleep(500);
    document.querySelector('#is-form [type=submit]').click();
    await __t.clickOk();
    await __t.waitFor('.modal.show .bi-check-circle-fill');`);
  await step('close result', 'await __t.closeModals();');
  await step('warehouse stock out requires Issued to', `
    await App.go('stockout'); await __t.idle();
    if (!document.querySelector('.op-header h2').textContent.includes('Issue')) throw new Error('stock out not in issue wording');
    __t.set('#so-form [name=purpose]', 'Office cleaning');
    const tr = document.querySelector('#so-lines tr');
    await __t.pick(tr.querySelector('[data-pick]'), 'Apron');
    __t.set(tr.querySelector('[data-f=quantity]'), '4'); await __t.sleep(150);
    document.querySelector('#so-form [type=submit]').click(); await __t.sleep(400);
    if (document.querySelector('.modal.show [data-ok]')) throw new Error('submitted without Issued to');
    if (!document.querySelector('#so-form [name=issuedTo]').classList.contains('is-invalid')) throw new Error('missing Issued to not flagged');
    __t.set('#so-form [name=issuedTo]', 'Office');
    document.querySelector('#so-form [type=submit]').click(); await __t.clickOk();
    await __t.waitFor('.modal.show .bi-check-circle-fill');`);
  await shot(`${String(n++).padStart(2, '0')}-warehouse-stockout`);
  await step('close result', 'await __t.closeModals();');
  await step('warehouse balances and Issued to stored', `
    const apron = (await API.call('inventory.picker')).find((i) => i.item_name === 'Apron');
    if (!apron || apron.available !== 20) throw new Error('expected 20 aprons, got ' + (apron && apron.available));
    const tx = await API.call('transactions.list', { itemId: apron.item_id });
    const rows = tx.rows || tx.items || tx;
    if (!JSON.stringify(rows).includes('Issued to Office')) throw new Error('Issued to not recorded');`);
  for (const p of ['inventory', 'availability', 'categories', 'monthly', 'transactions', 'reports', 'dashboard']) {
    await step(`warehouse page ${p}`, `await App.go('${p}'); await __t.idle(); await __t.sleep(${p === 'reports' || p === 'dashboard' ? 900 : 300}); if (document.querySelector('#page .alert-danger')) throw new Error(document.querySelector('#page .alert-danger').textContent);`);
    if (['inventory', 'categories', 'reports'].includes(p)) await shot(`${String(n++).padStart(2, '0')}-warehouse-${p}`);
  }
  await step('create warehouse staff user', `await API.call('users.create', { fullName: 'Wendy Warehouse', username: 'wendy', role: 'WAREHOUSE_STAFF', password: 'Wendy-pass-123' });`);
  await step('warehouse staff signs in to the warehouse only', `
    document.getElementById('menu-logout').click(); await __t.waitFor('#login-form');
    __t.set('#login-form [name=username]', 'wendy'); __t.set('#login-form [name=password]', 'Wendy-pass-123');
    document.querySelector('#login-form [type=submit]').click(); await __t.waitFor('#app-shell .stat-card'); await __t.idle();
    if (App.site !== 'WAREHOUSE' || !document.body.classList.contains('site-warehouse')) throw new Error('warehouse staff not in warehouse theme');
    if (!document.getElementById('site-switch').classList.contains('d-none')) throw new Error('site switcher visible to staff');
    if ((await API.call('inventory.picker')).some((i) => i.item_name === 'Rice')) throw new Error('canteen item visible to warehouse staff');
    await App.go('availability'); await __t.idle();
    if (document.querySelector('#av-del-all, [data-del]')) throw new Error('delete controls visible to staff');
    await App.go('dashboard'); await __t.idle(); // sign-in reopens the last page; the next step expects the dashboard
    let refused = false;
    try { await API.call('inventory.picker', { site: 'CANTEEN' }); } catch (e) { refused = e.code === 'FORBIDDEN'; }
    if (!refused) throw new Error('cross-site request was not refused');`);
  await shot(`${String(n++).padStart(2, '0')}-warehouse-staff`);
  await step('admin signs back in', `
    document.getElementById('menu-logout').click(); await __t.waitFor('#login-form');
    __t.set('#login-form [name=username]', 'admin'); __t.set('#login-form [name=password]', 'Admin-pass-123');
    document.querySelector('#login-form [type=submit]').click(); await __t.waitFor('#app-shell .stat-card'); await __t.idle();
    document.querySelector('#site-switch [data-site=CANTEEN]').click(); await __t.sleep(400); await __t.idle();
    if (!document.body.classList.contains('site-canteen')) throw new Error('canteen theme not restored');`);
  await step('preload exposes only api.call', `if (Object.keys(window.api).join() !== 'call') throw new Error('unexpected API surface'); if (typeof require !== 'undefined' || typeof process !== 'undefined') throw new Error('node exposed to renderer');`);
  await step('external navigation blocked', `location.href = 'https://example.com/'; await __t.sleep(800); if (!location.href.startsWith('file:')) throw new Error('navigated away');`);

  // the attempted navigation above is expected to be blocked and must not count as a failure
  const realProblems = problems.filter((p) => !p.includes('example.com'));
  console.log(`\nScreenshots: ${shotsDir}`);
  if (realProblems.length) {
    console.log(`\n${realProblems.length} problem(s):`);
    realProblems.forEach((p) => console.log(`  - ${p}`));
  } else console.log('\nUI smoke test passed: no renderer errors, no network requests.');
  try { fs.rmSync(userData, { recursive: true, force: true }); } catch (e) { /* ignore */ }
  app.exit(realProblems.length ? 1 : 0);
}

run().catch((e) => { console.error(e); app.exit(1); });
