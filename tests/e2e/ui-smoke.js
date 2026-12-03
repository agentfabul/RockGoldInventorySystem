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
    await __t.sleep(800); if (!tr.querySelector('[data-warn]').textContent.includes('Already exists')) throw new Error('no duplicate warning');`);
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

  await step('adjustment modal', `
    await App.go('inventory'); await __t.idle();
    const rice = (await API.call('inventory.picker')).find((i) => i.item_name === 'Rice');
    Adjustments.open(rice.item_id); await __t.waitFor('#adj-form');
    await __t.sleep(400);
    const t = document.querySelector('#adj-form [name=adjustmentType]'); t.value = 'Spoiled'; t.dispatchEvent(new Event('change', { bubbles: true }));
    __t.set('#adj-form [name=quantity]', '2'); __t.set('#adj-form [name=reason]', 'Wet sack');
    await __t.sleep(200);
    if (!document.querySelector('#adj-inc').disabled) throw new Error('increase should be disabled for Spoiled');
    document.querySelector('#adj-save').click(); await __t.clickOk(); await __t.sleep(600);
    const after = (await API.call('inventory.picker')).find((i) => i.item_name === 'Rice');
    if (after.available !== 58) throw new Error('expected 58 after adjustment, got ' + after.available);`);

  const pages = ['dashboard', 'inventory', 'availability', 'monthly', 'transactions', 'reports', 'categories', 'suppliers', 'adjustments', 'settings'];
  let n = 7;
  for (const p of pages) {
    await step(`page ${p}`, `await App.go('${p}'); await __t.idle(); await __t.sleep(${p === 'reports' || p === 'dashboard' ? 900 : 300}); if (document.querySelector('#page .alert-danger')) throw new Error(document.querySelector('#page .alert-danger').textContent);`);
    await shot(`${String(n++).padStart(2, '0')}-${p}`);
  }
  await step('item details modal', `const it = (await API.call('inventory.picker'))[0]; await Shared.itemDetails(it.item_id); await __t.waitFor('.modal.show #dt-batches'); await __t.sleep(400);`);
  await shot(`${String(n++).padStart(2, '0')}-item-details`);
  await step('close', 'await __t.closeModals();');
  for (const tab of ['users', 'backup', 'import', 'diagnostics', 'audit', 'about']) {
    await step(`settings tab ${tab}`, `await App.go('settings', { tab: '${tab}' }); await __t.idle(); await __t.sleep(300); if (document.querySelector('#set-body .alert-danger')) throw new Error(document.querySelector('#set-body .alert-danger').textContent);`);
  }
  await step('diagnostics pass', `await App.go('settings', { tab: 'diagnostics' }); await __t.waitFor('#dg-out .alert'); if (!document.querySelector('#dg-out .alert-success')) throw new Error('integrity check failed');`);
  await shot(`${String(n++).padStart(2, '0')}-diagnostics`);
  await step('notifications bell', `document.getElementById('notif-btn').click(); await __t.sleep(600); if (!document.querySelector('#notif-menu').textContent.includes('Fresh Milk')) throw new Error('expiring item missing from notifications');`);
  await shot(`${String(n++).padStart(2, '0')}-notifications`);
  win.setSize(1024, 700);
  await step('narrow window 1024x700', `bootstrap.Dropdown.getOrCreateInstance(document.getElementById('notif-btn')).hide(); await App.go('dashboard'); await __t.idle(); await __t.sleep(800);
    if (document.documentElement.scrollWidth > window.innerWidth + 2) throw new Error('horizontal overflow at 1024px');`);
  await shot(`${String(n++).padStart(2, '0')}-dashboard-1024`);
  await step('lock returns to login', `document.getElementById('menu-lock').click(); await __t.waitFor('#login-form');`);
  await step('wrong password rejected', `__t.set('#login-form [name=username]', 'admin'); __t.set('#login-form [name=password]', 'nope'); document.querySelector('#login-form [type=submit]').click(); await __t.waitFor('#login-err');`);
  await shot(`${String(n++).padStart(2, '0')}-login`);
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
