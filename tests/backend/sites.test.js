'use strict';
/* Canteen + warehouse sites: role-based site access, data isolation, warehouse rules. */
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const XLSX = require('xlsx-js-style');
const { createEnv } = require('../helpers');
const importSvc = require('../../backend/services/import');

const WH_PW = 'Wh-pass-12345';
const WH = { site: 'WAREHOUSE' };

describe('Canteen and warehouse sites', () => {
  let env;
  let wh; // warehouse staff token
  let whCats; // warehouse sections
  let canteenRice;
  let canteenBags;
  let whBags;
  let whBleach;

  const whCall = (action, payload = {}) => env.call(action, payload, wh);
  const whOk = (action, payload = {}) => env.ok(action, payload, wh);
  const whErr = (action, payload = {}) => env.err(action, payload, wh);
  const whInitial = (lines, extra = {}) => whOk('initialStock.submit', Object.assign({
    requestId: env.rid(), purchaseDate: '2026-12-01', supplierId: env.supplierId,
    lines: lines.map((l) => ({ itemName: l.name, categoryId: whCats[l.section || 'Office/Canteen'], unit: l.unit || 'pcs', quantity: l.qty, unitPrice: l.price }))
  }, extra));

  before(async () => {
    env = await createEnv();
    await env.ok('users.create', { fullName: 'Wendy Warehouse', username: 'wendy', role: 'WAREHOUSE_STAFF', password: WH_PW });
    const login = await env.ok('auth.login', { username: 'wendy', password: WH_PW });
    wh = login.token;
    assert.equal(login.user.role, 'WAREHOUSE_STAFF');
    assert.equal(login.user.site, 'WAREHOUSE');
    whCats = Object.fromEntries((await whOk('categories.list')).map((c) => [c.category_name, c.category_id]));
    const c = await env.initial([{ name: 'Rice', qty: 50, price: 48 }, { name: 'Garbage Bag Large', qty: 100, price: 5, cat: 'Cleaning Supplies', unit: 'pcs' }]);
    canteenRice = c.lines[0].itemId;
    canteenBags = c.lines[1].itemId;
  });
  after(() => env.close());

  test('roles: warehouse staff can be created; unknown roles are refused', async () => {
    const users = await env.ok('users.list');
    assert.equal(users.find((u) => u.username === 'wendy').site, 'WAREHOUSE');
    assert.equal(users.find((u) => u.username === 'staff').site, 'CANTEEN');
    assert.equal(users.find((u) => u.username === 'admin').site, null);
    const e = await env.err('users.create', { fullName: 'X', username: 'xx1', role: 'SUPERUSER', password: WH_PW });
    assert.equal(e.code, 'VALIDATION');
  });

  test('warehouse has its own sections (categories)', async () => {
    assert.deepEqual(Object.keys(whCats).sort(), ['Office/Canteen', 'Truck/Service']);
    const canteenCats = (await env.ok('categories.list')).map((c) => c.category_name);
    assert.ok(!canteenCats.includes('Truck/Service'));
    assert.ok(canteenCats.includes('Rice and Grains'));
  });

  test('warehouse stock-in: price optional, same item name allowed on both sites', async () => {
    const r = await whInitial([
      { name: 'Garbage Bag Large', qty: 330 },
      { name: 'Zonrox Bleach', unit: 'gallons', qty: 11, price: '' },
      { name: 'Tire Black', unit: 'mL', qty: 3050, section: 'Truck/Service', price: 0.15 }
    ]);
    [whBags, whBleach] = r.lines.map((l) => l.itemId);
    assert.notEqual(whBags, canteenBags, 'same name on another site is a different item');
    assert.equal(r.lines[0].unitPrice, 0);
    assert.equal(r.totalAmount, r.lines[2].totalCost);
    const db = env.db();
    assert.equal(db.prepare('SELECT site FROM items WHERE item_id = ?').get(whBags).site, 'WAREHOUSE');
    assert.equal(db.prepare('SELECT site FROM purchases WHERE purchase_id = ?').get(r.purchaseId).site, 'WAREHOUSE');
    // Canteen still requires a price.
    const e = await env.err('initialStock.submit', {
      requestId: env.rid(), purchaseDate: '2026-12-01', supplierId: env.supplierId,
      lines: [{ itemName: 'Salt', categoryId: env.cat('Cooking Ingredients'), unit: 'kg', quantity: 1, unitPrice: '' }]
    });
    assert.equal(e.code, 'VALIDATION');
    // Duplicate rule is per site.
    const dup = await whErr('newItem.submit', { requestId: env.rid(), purchaseDate: '2026-12-02', supplierId: env.supplierId,
      itemName: 'garbage bag large', categoryId: whCats['Office/Canteen'], unit: 'pcs', quantity: 1 });
    assert.equal(dup.code, 'DUPLICATE_ITEM');
  });

  test('isolation: each site sees only its own items, ledger, alerts and purchases', async () => {
    const whItems = (await whOk('inventory.list', { month: 12, year: 2026 })).items.map((i) => i.item_id).sort();
    assert.deepEqual(whItems, [whBags, whBleach, (await whOk('inventory.picker')).find((i) => i.item_name === 'Tire Black').item_id].sort());
    const cItems = (await env.ok('inventory.list', { month: 12, year: 2026 }, env.tokens.staff)).items.map((i) => i.item_id).sort();
    assert.deepEqual(cItems, [canteenRice, canteenBags].sort());
    // Admin switches with the site parameter.
    assert.equal((await env.ok('inventory.list', Object.assign({ month: 12, year: 2026 }, WH))).items.length, 3);
    const txns = await whOk('transactions.list', { month: 12, year: 2026, pageSize: 100 });
    assert.equal(txns.total, 3);
    assert.ok(txns.rows.every((t) => [whBags, whBleach].includes(t.item_id) || t.item_name === 'Tire Black'));
    assert.equal((await whOk('purchases.recent')).length, 1);
    const avail = await whOk('inventory.availability', { search: 'rice' });
    assert.equal(avail.items.length, 0, 'canteen rice is invisible to the warehouse');
    const sup = (await whOk('suppliers.list')).find((s) => s.supplier_id === env.supplierId);
    assert.equal(sup.purchase_count, 1, 'supplier purchase figures are per site');
  });

  test('cross-site access by staff is refused and audited', async () => {
    for (const [token, site] of [[wh, 'CANTEEN'], [env.tokens.staff, 'WAREHOUSE']]) {
      const e = await env.err('inventory.list', { site }, token);
      assert.equal(e.code, 'FORBIDDEN');
    }
    const denied = env.db().prepare(`SELECT COUNT(*) c FROM audit_log WHERE action = 'PERMISSION_DENIED' AND entity = 'SITE'`).get().c;
    assert.equal(denied, 2);
    // Using the other site's IDs directly.
    assert.equal((await whErr('inventory.details', { itemId: canteenRice })).code, 'NOT_FOUND');
    assert.equal((await whErr('additionalStock.lineInfo', { itemId: canteenRice })).code, 'NOT_FOUND');
    const before = env.balance(canteenRice);
    const out = await whCall('stockOut.submit', { requestId: env.rid(), consumptionDate: '2026-12-12',
      lines: [{ itemId: canteenRice, quantity: 1, purpose: 'x', issuedTo: 'x' }] });
    assert.equal(out.error.code, 'NOT_FOUND');
    const add = await whCall('additionalStock.submit', { requestId: env.rid(), purchaseDate: '2026-12-10', supplierId: env.supplierId,
      lines: [{ itemId: canteenRice, quantity: 5 }] });
    assert.equal(add.error.code, 'NOT_FOUND');
    assert.equal(env.balance(canteenRice), before, 'nothing was written to the canteen item');
    // Canteen category used for a warehouse item.
    const cat = await whErr('newItem.submit', { requestId: env.rid(), purchaseDate: '2026-12-02', supplierId: env.supplierId,
      itemName: 'Mop', categoryId: env.cat('Cleaning Supplies'), unit: 'pcs', quantity: 1 });
    assert.equal(cat.code, 'VALIDATION');
    // Admin editing a warehouse item while in canteen mode.
    assert.equal((await env.err('inventory.update', { itemId: whBags, itemName: 'X', categoryId: whCats['Office/Canteen'], unit: 'pcs' })).code, 'NOT_FOUND');
  });

  test('warehouse staff keep staff limits (admin-only actions refused)', async () => {
    assert.equal((await whErr('adjustments.submit', { requestId: env.rid(), itemId: whBags })).code, 'FORBIDDEN');
    assert.equal((await whErr('monthly.close', { requestId: env.rid(), month: 11, year: 2026 })).code, 'FORBIDDEN');
    assert.equal((await whErr('users.list')).code, 'FORBIDDEN');
    assert.equal((await whErr('categories.create', { categoryName: 'X' })).code, 'FORBIDDEN');
  });

  test('warehouse stock out requires "Issued to" and records it', async () => {
    const missing = await whCall('stockOut.submit', { requestId: env.rid(), consumptionDate: '2026-12-12',
      lines: [{ itemId: whBags, quantity: 30, purpose: 'Weekly cleaning' }] });
    assert.equal(missing.error.code, 'VALIDATION');
    assert.match(missing.error.message, /Issued to/);
    const res = await whOk('stockOut.submit', { requestId: env.rid(), consumptionDate: '2026-12-12',
      lines: [{ itemId: whBags, quantity: 30, purpose: 'Weekly cleaning', issuedTo: 'Canteen' }] });
    assert.equal(res.lines[0].newBalance, 300);
    const row = env.db().prepare('SELECT issued_to FROM stock_out WHERE transaction_id = ?').get(res.lines[0].transactionId);
    assert.equal(row.issued_to, 'Canteen');
    // Canteen stock out does not need it.
    const c = await env.consume(canteenRice, 5, { token: env.tokens.staff });
    assert.ok(c.ok);
  });

  test('monthly closing is independent per site', async () => {
    await env.ok('monthly.close', { requestId: env.rid(), month: 12, year: 2026 });
    // Canteen December is closed …
    const e = await env.consume(canteenRice, 1, { date: '2026-12-14', token: env.tokens.staff });
    assert.equal(e.error.code, 'PERIOD_CLOSED');
    // … the warehouse December is still open.
    const m = await whOk('monthly.get', { month: 12, year: 2026 });
    assert.equal(m.status, 'OPEN');
    assert.ok(m.rows.every((r) => r.item_id !== canteenRice));
    await whOk('stockOut.submit', { requestId: env.rid(), consumptionDate: '2026-12-14',
      lines: [{ itemId: whBleach, quantity: 1, purpose: 'Toilets', issuedTo: 'Office' }] });
    const closed = await env.ok('monthly.close', Object.assign({ requestId: env.rid(), month: 12, year: 2026 }, WH));
    assert.equal(closed.items, 3);
    const hist = await env.ok('monthly.history', WH);
    assert.equal(hist.find((h) => h.month === 12 && h.year === 2026).status, 'CLOSED');
    // Reopening the warehouse leaves the canteen closed.
    await env.ok('monthly.reopen', Object.assign({ requestId: env.rid(), month: 12, year: 2026, reason: 'Late warehouse count' }, WH));
    assert.equal((await env.ok('monthly.get', { month: 12, year: 2026 })).status, 'CLOSED');
    assert.equal((await whOk('monthly.get', { month: 12, year: 2026 })).status, 'OPEN');
  });

  test('dashboard and reports contain only the site\'s data', async () => {
    const d = await whOk('dashboard.get', { month: 12, year: 2026 });
    assert.equal(d.cards.totalItems, 3);
    assert.equal(d.cards.purchaseCount, 1);
    assert.ok(d.lists.recentTransactions.every((t) => t.item_id !== canteenRice && t.item_id !== canteenBags));
    assert.ok(d.lists.recentPurchases.every((p) => p.site === 'WAREHOUSE'));
    const r = await whOk('reports.data', { month: 12, year: 2026 });
    assert.equal(r.site, 'WAREHOUSE');
    assert.equal(r.canteenName, 'Warehouse');
    assert.ok(r.masterlist.every((i) => ![canteenRice, canteenBags].includes(i.item_id)));
    assert.ok(r.ledger.every((t) => ![canteenRice, canteenBags].includes(t.item_id)));
    assert.equal(r.stockOut[0].issued_to, 'Canteen');
    const html = (await whOk('reports.html', { month: 12, year: 2026 })).html;
    assert.match(html, /Warehouse Inventory Report/);
    assert.match(html, /Issued To/);
    assert.ok(!html.includes('Rice'), 'canteen item names never appear in the warehouse report');
    const cr = await env.ok('reports.data', { month: 12, year: 2026 });
    assert.ok(cr.masterlist.every((i) => ![whBags, whBleach].includes(i.item_id)));
  });

  test('Excel import goes into the site it was previewed for (sections from a "Section" column)', async () => {
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([
      ['Item Name', 'Unit', 'Quantity', 'Section'],
      ['Apron', 'pcs', 24, 'Office/Canteen'],
      ['Car Shampoo', 'mL', 32500, 'Truck/Service']
    ]), 'Warehouse');
    const file = path.join(env.dir, 'warehouse.xlsx');
    fs.writeFileSync(file, XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }));
    const admin = env.db().prepare(`SELECT * FROM users WHERE username = 'admin'`).get();
    const prev = importSvc.preview({ db: env.db(), user: admin, site: 'WAREHOUSE' }, { buffer: fs.readFileSync(file), fileName: file });
    assert.equal(prev.summary.toImport, 2);
    assert.deepEqual(prev.summary.newCategories, []);
    const wrong = await env.err('import.commit', { requestId: env.rid(), token: prev.token, cutoverDate: '2026-12-15' });
    assert.equal(wrong.code, 'VALIDATION', 'a warehouse preview cannot be committed into the canteen');
    const res = await env.ok('import.commit', Object.assign({ requestId: env.rid(), token: prev.token, cutoverDate: '2026-12-15' }, WH));
    assert.equal(res.itemsAdded, 2);
    const shampoo = (await whOk('inventory.list', { month: 12, year: 2026 })).items.find((i) => i.item_name === 'Car Shampoo');
    assert.equal(shampoo.category_name, 'Truck/Service');
    assert.equal(shampoo.available, 32500);
  });

  test('integrity: ledger equals batches on both sites; database refuses cross-site moves', async () => {
    const chk = await env.ok('diagnostics.integrity');
    assert.ok(chk.ok, JSON.stringify(chk.checks.filter((c) => !c.ok)));
    const db = env.db();
    assert.throws(() => db.prepare(`UPDATE items SET site = 'CANTEEN' WHERE item_id = ?`).run(whBags), /another site/);
    assert.throws(() => db.prepare('UPDATE items SET category_id = ? WHERE item_id = ?').run(env.cat('Rice and Grains'), whBags), /another site/);
  });
});
