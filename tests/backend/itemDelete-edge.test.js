'use strict';
/*
 * Edge cases for the release that removed Adjustments and added the permanent item delete:
 * - a v2 database with old adjustment rows, upgraded to v3 and used through the router;
 * - deleting an item that is part of a closed month, then viewing that month and its report;
 * - deleteAll on an empty site; staff calling the delete actions.
 */
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const { createEnv, tempDir, rid, ADMIN_PW, STAFF_PW } = require('../helpers');
const connection = require('../../backend/db/connection');
const router = require('../../backend/api/router');
const auth = require('../../backend/services/auth');
const { clock } = require('../../backend/services/util');
const v1 = require('../../backend/db/migrations/001_initial');
const v2 = require('../../backend/db/migrations/002_sites');
// Plain Node: require('electron') is only the binary path; the delete actions use no Electron API.
const { registerDesktopActions } = require('../../backend/api/desktop-actions');

let backupsDir = null;
let registered = false;
/** Registers the desktop actions once per process; backups go into the given folder. */
function useDesktopActions(dir) {
  backupsDir = path.join(dir, 'backups');
  if (registered) return;
  registered = true;
  registerDesktopActions(router, {
    paths: { userData: dir, dbPath: path.join(dir, 'x.db'), get backupsDir() { return backupsDir; } }, appVersion: '9.9.9-test',
    getMainWindow: () => null, relaunchAfterRestore: () => {}
  });
}
/** inventory.deleteAll payload in the hardened form: explicit site, per-site phrase, admin password, expected count. */
const deleteAllPayload = (site, expectedCount, extra = {}) => Object.assign({ site, confirm: `DELETE ALL ${site}`, password: ADMIN_PW, expectedCount }, extra);
const preDeleteBackups = () => (fs.existsSync(backupsDir) ? fs.readdirSync(backupsDir).filter((f) => /pre-delete\.csbak$/.test(f)) : []);

/** A version-2 database (as v1.2.0 left it) with one item that has an old ADJUSTMENT OUT, in a closed November. */
function makeV2WithAdjustments(file) {
  const db = new Database(file);
  db.pragma('foreign_keys = ON');
  db.exec('CREATE TABLE schema_version (version INTEGER NOT NULL)');
  v1.up(db);
  db.prepare('INSERT INTO schema_version VALUES (1)').run();
  const ts = '2026-11-30 10:00:00';
  db.exec(`
    INSERT INTO sequences VALUES ('CAT',1),('SUP',1),('ITM',2),('PUR',1),('BAT',3),('PDT',2),('TXN',5),('ADJ',2),('USR',1);
    INSERT INTO categories VALUES ('CAT-001','Cleaning Supplies','','ACTIVE');
    INSERT INTO suppliers(supplier_id, supplier_name, created_at) VALUES ('SUP-001','Market','${ts}');
    INSERT INTO items VALUES ('ITM-00001','Garbage Bag Large','garbage bag large','CAT-001','pcs',10,'','2026-11-01','ACTIVE','Ada','${ts}');
    INSERT INTO items VALUES ('ITM-00002','Bleach','bleach','CAT-001','L',0,'','2026-11-01','ACTIVE','Ada','${ts}');
    INSERT INTO purchases VALUES ('PUR-001','2026-11-01','SUP-001','INV-1',700,'INITIAL','Ada','','${ts}');
    INSERT INTO batches VALUES ('BAT-000001','ITM-00001','PUR-001','2026-11-01',100,70,5,NULL,'SUP-001','ACTIVE','PURCHASE','${ts}');
    INSERT INTO batches VALUES ('BAT-000002','ITM-00002','PUR-001','2026-11-01',20,20,10,NULL,'SUP-001','ACTIVE','PURCHASE','${ts}');
    INSERT INTO batches VALUES ('BAT-000003','ITM-00002',NULL,'2026-11-07',2,2,10,NULL,NULL,'ACTIVE','ADJUSTMENT','${ts}');
    INSERT INTO purchase_details VALUES ('PDT-001','PUR-001','ITM-00001','BAT-000001','INITIAL',100,'pcs',5,500,NULL);
    INSERT INTO purchase_details VALUES ('PDT-002','PUR-001','ITM-00002','BAT-000002','INITIAL',20,'L',10,200,NULL);
    INSERT INTO transactions VALUES ('TXN-0000001','2026-11-01','ITM-00001','Garbage Bag Large','INITIAL STOCK',100,500,0,100,'BAT-000001','INV-1','Ada','',NULL,'${ts}');
    INSERT INTO transactions VALUES ('TXN-0000002','2026-11-05','ITM-00001','Garbage Bag Large','STOCK OUT',20,100,100,80,'BAT-000001','','Ada','Cleaning',NULL,'${ts}');
    INSERT INTO transactions VALUES ('TXN-0000003','2026-11-06','ITM-00001','Garbage Bag Large','ADJUSTMENT OUT',10,50,80,70,'BAT-000001','ADJ-001','Ada','Damaged',NULL,'${ts}');
    INSERT INTO transactions VALUES ('TXN-0000004','2026-11-01','ITM-00002','Bleach','INITIAL STOCK',20,200,0,20,'BAT-000002','INV-1','Ada','',NULL,'${ts}');
    INSERT INTO transactions VALUES ('TXN-0000005','2026-11-07','ITM-00002','Bleach','ADJUSTMENT IN',2,20,20,22,'BAT-000003','ADJ-002','Ada','Physical Count Correction',NULL,'${ts}');
    INSERT INTO stock_in VALUES ('TXN-0000001','PUR-001','ITM-00001','BAT-000001','INITIAL','2026-11-01',100,5,500,'SUP-001',NULL,'INV-1','','Ada');
    INSERT INTO stock_in VALUES ('TXN-0000004','PUR-001','ITM-00002','BAT-000002','INITIAL','2026-11-01',20,10,200,'SUP-001',NULL,'INV-1','','Ada');
    INSERT INTO stock_out(transaction_id, item_id, batch_id, consumption_date, quantity_used, unit_cost, purpose, recorded_by, remarks)
      VALUES ('TXN-0000002','ITM-00001','BAT-000001','2026-11-05',20,5,'Cleaning','Ada','');
    INSERT INTO adjustments VALUES ('ADJ-001','2026-11-06','ITM-00001','Damaged','DECREASE',10,NULL,50,'Torn','Ada','','TXN-0000003','BAT-000001','${ts}');
    INSERT INTO adjustment_details(adjustment_id, batch_id, quantity, unit_cost) VALUES ('ADJ-001','BAT-000001',10,5);
    INSERT INTO adjustments VALUES ('ADJ-002','2026-11-07','ITM-00002','Physical Count Correction','INCREASE',2,22,20,'Recount','Ada','','TXN-0000005','BAT-000003','${ts}');
    INSERT INTO adjustment_details(adjustment_id, batch_id, quantity, unit_cost) VALUES ('ADJ-002','BAT-000003',2,10);
    INSERT INTO monthly_periods(month, year, status, closed_at, closed_by, totals_json) VALUES (11, 2026, 'CLOSED', '${ts}', 'Ada', '{"items":2,"purchase_cost":700,"consumption_cost":100,"entries":2}');
    INSERT INTO inventory_monthly(period_id, item_id, month, year, beginning_stock, initial_stock, additional_stock, total_stock_out,
      adjustment_in, adjustment_out, ending_stock, purchase_cost, consumption_cost, closing_date, closing_status, closed_by)
      VALUES (1,'ITM-00001',11,2026,0,100,0,20,0,10,70,500,100,'${ts}','CLOSED','Ada');
    INSERT INTO inventory_monthly(period_id, item_id, month, year, beginning_stock, initial_stock, additional_stock, total_stock_out,
      adjustment_in, adjustment_out, ending_stock, purchase_cost, consumption_cost, closing_date, closing_status, closed_by)
      VALUES (1,'ITM-00002',11,2026,0,20,0,0,2,0,22,200,0,'${ts}','CLOSED','Ada');
    INSERT INTO transactions VALUES ('TXN-0000006','2026-11-30','ITM-00001','Garbage Bag Large','MONTHLY CLOSING',0,0,70,70,'','CLOSE-2026-11','Ada','Monthly closing November 2026: ending 70',NULL,'${ts}');
    INSERT INTO transactions VALUES ('TXN-0000007','2026-11-30','ITM-00002','Bleach','MONTHLY CLOSING',0,0,22,22,'','CLOSE-2026-11','Ada','Monthly closing November 2026: ending 22',NULL,'${ts}');
    UPDATE sequences SET value = 7 WHERE name = 'TXN';
  `);
  db.prepare(`INSERT INTO users(user_id, full_name, username, role, password_hash, date_created) VALUES ('USR-001','Ada Admin','admin','ADMIN',?,?)`)
    .run(auth.hashPassword(ADMIN_PW), ts);
  db.pragma('foreign_keys = OFF');
  db.transaction(() => { v2.up(db); db.prepare('INSERT INTO schema_version VALUES (2)').run(); })();
  db.pragma('foreign_keys = ON');
  db.close();
}

describe('Upgrading a v2 database that has old adjustment rows', () => {
  const dir = tempDir();
  let token;
  const call = (action, payload = {}) => router.dispatch(action, payload, { token });
  const ok = async (action, payload = {}) => {
    const res = await call(action, payload);
    if (!res.ok) throw new Error(`${action} failed: ${res.error.code} ${res.error.message}`);
    return res.data;
  };
  const NOV = { month: 11, year: 2026 };
  const DEC = { month: 12, year: 2026 };

  before(async () => {
    const file = path.join(dir, 'v2.db');
    makeV2WithAdjustments(file);
    auth.clearSessions();
    clock.set(new Date(2026, 11, 15, 9, 0, 0));
    connection.open(file);
    useDesktopActions(dir);
    const login = await router.dispatch('auth.login', { username: 'admin', password: ADMIN_PW });
    assert.ok(login.ok, JSON.stringify(login.error));
    token = login.data.token;
  });
  after(() => { connection.close(); clock.reset(); fs.rmSync(dir, { recursive: true, force: true }); });

  test('opens at schema 3 and the integrity check passes with the old adjustment data', async () => {
    assert.equal(connection.get().prepare('SELECT MAX(version) v FROM schema_version').get().v, 3);
    const check = await ok('diagnostics.integrity');
    assert.equal(check.ok, true, JSON.stringify(check.checks.filter((x) => !x.ok)));
  });

  test('old adjustments still count in balances and the inventory list', async () => {
    const list = (await ok('inventory.list', DEC)).items;
    const bags = list.find((i) => i.item_id === 'ITM-00001');
    const bleach = list.find((i) => i.item_id === 'ITM-00002');
    assert.equal(bags.available, 70);
    assert.equal(bleach.available, 22);
    const nov = (await ok('inventory.list', NOV)).items;
    assert.equal(nov.find((i) => i.item_id === 'ITM-00001').adjustments, -10);
    assert.equal(nov.find((i) => i.item_id === 'ITM-00002').adjustments, 2);
  });

  test('old adjustments show in Transactions and in the item details', async () => {
    const tx = await ok('transactions.list', NOV);
    const types = tx.rows.map((r) => r.transaction_type);
    assert.ok(types.includes('ADJUSTMENT OUT') && types.includes('ADJUSTMENT IN'), types.join(','));
    const filtered = await ok('transactions.list', Object.assign({ type: 'ADJUSTMENT OUT' }, NOV));
    assert.deepEqual(filtered.rows.map((r) => r.transaction_id), ['TXN-0000003']);
    const d = await ok('inventory.details', { itemId: 'ITM-00001' });
    assert.equal(d.adjustments.length, 1);
    assert.equal(d.adjustments[0].adjustment_type, 'Damaged');
    assert.ok(d.history.some((h) => h.transaction_type === 'ADJUSTMENT OUT'));
  });

  test('closed November keeps its frozen Adj In / Adj Out; December rolls over from it', async () => {
    const nov = await ok('monthly.get', NOV);
    assert.equal(nov.status, 'CLOSED');
    const bags = nov.rows.find((r) => r.item_id === 'ITM-00001');
    assert.equal(bags.adj_out, 10);
    assert.equal(bags.ending, 70);
    assert.equal(nov.rows.find((r) => r.item_id === 'ITM-00002').adj_in, 2);
    const dec = await ok('monthly.get', DEC);
    assert.equal(dec.status, 'OPEN');
    assert.equal(dec.rows.find((r) => r.item_id === 'ITM-00001').beginning, 70);
    assert.equal(dec.rows.find((r) => r.item_id === 'ITM-00002').beginning, 22);
  });

  test('November report shows Adj In / Adj Out (summary and full); December does not', async () => {
    for (const contents of ['summary', 'full']) {
      const { html } = await ok('reports.html', Object.assign({ contents }, NOV));
      assert.match(html, /<th class="num">Adj In<\/th>/, contents);
      assert.match(html, /<th class="num">Adj Out<\/th>/, contents);
      assert.ok(!/Inventory Adjustments/.test(html));
    }
    const { html } = await ok('reports.html', DEC);
    assert.ok(!/Adj In|Adj Out/.test(html), 'no Adj columns without adjustment movement');
  });

  test('the adjustment actions are gone; new posting into the closed month is refused', async () => {
    assert.equal((await call('adjustments.submit', { requestId: rid() })).error.code, 'UNKNOWN_ACTION');
    assert.equal((await call('adjustments.list', {})).error.code, 'UNKNOWN_ACTION');
    const res = await call('stockOut.submit', { requestId: rid(), consumptionDate: '2026-11-20', lines: [{ itemId: 'ITM-00001', quantity: 1, purpose: 'x' }] });
    assert.equal(res.ok, false);
    assert.equal(connection.get().prepare(`SELECT COUNT(*) c FROM transactions WHERE item_id = 'ITM-00001'`).get().c, 4);
  });

  test('an upgraded item with old adjustments can be deleted; its adjustment rows go too', async () => {
    const res = await ok('inventory.delete', { itemId: 'ITM-00001', confirm: 'ITM-00001' });
    assert.equal(res.deleted, 1);
    const db = connection.get();
    assert.equal(db.prepare(`SELECT COUNT(*) c FROM adjustments WHERE item_id = 'ITM-00001'`).get().c, 0);
    assert.equal(db.prepare(`SELECT COUNT(*) c FROM adjustment_details WHERE adjustment_id = 'ADJ-001'`).get().c, 0);
    assert.equal(db.prepare(`SELECT COUNT(*) c FROM adjustments`).get().c, 1, 'Bleach keeps its adjustment');
    // Purchase PUR-001 keeps the Bleach line; its total drops by the purged 500.
    assert.equal(db.prepare(`SELECT total_amount t FROM purchases WHERE purchase_id = 'PUR-001'`).get().t, 200);
    const check = await ok('diagnostics.integrity');
    assert.equal(check.ok, true, JSON.stringify(check.checks.filter((x) => !x.ok)));
    const nov = await ok('monthly.get', NOV);
    assert.deepEqual(nov.rows.map((r) => r.item_id), ['ITM-00002']);
    assert.ok((await ok('reports.html', Object.assign({ contents: 'full' }, NOV))).html.includes('Bleach'));
  });
});

describe('Deleting an item that is part of a closed month', () => {
  let env;
  let rice;
  let oil;
  const NOV = { month: 11, year: 2026 };
  const DEC = { month: 12, year: 2026 };

  before(async () => {
    env = await createEnv();
    useDesktopActions(env.dir);
    // One November purchase with two lines (Rice 50 × 48 = 2400, Oil 10 × 90 = 900).
    const c = await env.initial([{ name: 'Rice', qty: 50, price: 48 }, { name: 'Cooking Oil', qty: 10, unit: 'L', price: 90, cat: 'Cooking Ingredients' }], { date: '2026-11-05' });
    [rice, oil] = c.lines.map((l) => l.itemId);
    assert.ok((await env.consume(rice, 5, { date: '2026-11-10' })).ok);
    assert.ok((await env.consume(oil, 2, { date: '2026-11-11' })).ok);
    env.legacyAdjustment(rice, { quantity: 1, date: '2026-11-12' });
    await env.ok('monthly.close', Object.assign({ requestId: env.rid() }, NOV));
    await env.additional(rice, 10, { date: '2026-12-02', price: 52 });
    assert.ok((await env.consume(rice, 3, { date: '2026-12-05' })).ok);
  });
  after(() => env.close());

  test('setup: November is closed with both items', async () => {
    const nov = await env.ok('monthly.get', NOV);
    assert.equal(nov.status, 'CLOSED');
    assert.deepEqual(nov.rows.map((r) => r.item_id).sort(), [rice, oil].sort());
  });

  test('after deleting Rice, closed November still opens and shows only Cooking Oil, with totals matching its rows', async () => {
    await env.ok('inventory.delete', { itemId: rice, confirm: rice });
    const nov = await env.ok('monthly.get', NOV);
    assert.equal(nov.status, 'CLOSED');
    assert.deepEqual(nov.rows.map((r) => r.item_id), [oil]);
    assert.equal(nov.totals.items, 1);
    assert.equal(nov.totals.purchase_cost, 900);
    assert.equal(nov.totals.consumption_cost, 180);
    const oilRow = nov.rows[0];
    assert.equal(oilRow.beginning + oilRow.initial + oilRow.additional - oilRow.stock_out + oilRow.adj_in - oilRow.adj_out, oilRow.ending);
  });

  test('the November report (summary and full) renders without Rice; figures add up', async () => {
    for (const contents of ['summary', 'full']) {
      const res = await env.ok('reports.html', Object.assign({ contents }, NOV));
      assert.ok(!res.html.includes('Rice'), `${contents}: Rice still in the report`);
      assert.ok(res.html.includes('Cooking Oil'));
      assert.ok(!/Adj In|Adj Out/.test(res.html), 'Rice held the only adjustment; no Adj columns left');
    }
    const d = await env.ok('reports.data', NOV);
    assert.equal(d.totals.purchaseExpense, 900, 'the shared purchase header is reduced to the Oil line');
    assert.equal(d.totals.initialCost, 900);
    assert.equal(d.purchases.length, 1);
    assert.equal(d.purchases[0].line_count, 1);
  });

  test('Excel export of the closed month still builds (summary and full)', async () => {
    const excel = require('../../backend/services/excel');
    const d = await env.ok('reports.data', NOV);
    for (const contents of ['summary', 'full']) assert.ok(excel.toBuffer(d, { contents }).length > 1000);
  });

  test('the month history and the transaction list no longer show Rice', async () => {
    const hist = await env.ok('monthly.history');
    const nov = hist.find((h) => h.month === 11 && h.year === 2026);
    assert.equal(nov.status, 'CLOSED');
    const tx = await env.ok('transactions.list', Object.assign({ includeClosing: true }, NOV));
    assert.ok(tx.rows.every((r) => r.item_id === oil));
  });

  test('closed-month rules still hold for the remaining item, and December can be closed', async () => {
    const res = await env.consume(oil, 1, { date: '2026-11-20' });
    assert.equal(res.ok, false, 'posting into closed November must still be refused');
    // Dec beginning must still equal the Nov closing for every remaining item (Dec has started on 15 Dec, so it can be closed).
    await env.ok('monthly.close', Object.assign({ requestId: env.rid() }, DEC));
    const check = await env.ok('diagnostics.integrity');
    assert.equal(check.ok, true, JSON.stringify(check.checks.filter((x) => !x.ok)));
  });

  test('a new item with the deleted name gets a new ID (IDs are never reused)', async () => {
    await env.ok('monthly.reopen', Object.assign({ requestId: env.rid(), reason: 'QA: re-register test' }, DEC));
    const r = await env.ok('newItem.submit', { requestId: env.rid(), purchaseDate: '2026-12-14', supplierId: env.supplierId, itemName: 'Rice', categoryId: env.cat('Rice and Grains'), unit: 'kg', quantity: 3, unitPrice: 50 });
    const newId = r.lines[0].itemId;
    assert.match(newId, /^ITM-\d+$/);
    assert.notEqual(newId, rice);
    assert.equal(env.db().prepare(`SELECT COUNT(*) c FROM audit_log WHERE entity_id = ? AND action = 'DELETE_ITEM'`).get(rice).c, 1, 'audit of the old ID stays');
  });
});

describe('deleteAll on an empty site, and staff calling the delete actions', () => {
  let env;
  let rice;
  let whToken;
  before(async () => {
    env = await createEnv();
    useDesktopActions(env.dir);
    rice = (await env.initial([{ name: 'Rice', qty: 5 }])).lines[0].itemId;
    await env.ok('users.create', { fullName: 'Wendy Warehouse', username: 'wendy', role: 'WAREHOUSE_STAFF', password: 'Wh-pass-12345' });
    whToken = (await env.ok('auth.login', { username: 'wendy', password: 'Wh-pass-12345' })).token;
  });
  after(() => env.close());

  test('deleteAll on a site that never had items: NOT_FOUND, no backup, no audit entry, other site untouched', async () => {
    const e = await env.err('inventory.deleteAll', deleteAllPayload('WAREHOUSE', 0));
    assert.equal(e.code, 'NOT_FOUND');
    assert.match(e.message, /no warehouse items/i);
    assert.equal(preDeleteBackups().length, 0);
    assert.equal(env.db().prepare(`SELECT COUNT(*) c FROM audit_log WHERE action IN ('DELETE_ITEM', 'DELETE_ALL_ITEMS')`).get().c, 0, 'no success entry');
    assert.equal(env.balance(rice), 5);
  });

  test('staff (canteen and warehouse) are refused, the refusal is audited, nothing is backed up or deleted', async () => {
    const staff = (await env.ok('auth.login', { username: 'staff', password: STAFF_PW })).token;
    const wh = (await env.ok('auth.login', { username: 'wendy', password: 'Wh-pass-12345' })).token;
    whToken = wh;
    for (const [tok, label] of [[staff, 'staff'], [wh, 'warehouse staff']]) {
      assert.equal((await env.err('inventory.delete', { itemId: rice, confirm: rice }, tok)).code, 'FORBIDDEN', label);
      assert.equal((await env.err('inventory.deleteAll', deleteAllPayload('WAREHOUSE', 0, { password: 'Wh-pass-12345' }), tok)).code, 'FORBIDDEN', label);
      assert.equal((await env.err('inventory.deleteAll', deleteAllPayload('CANTEEN', 1, { password: STAFF_PW }), tok)).code, 'FORBIDDEN', label);
    }
    const denied = env.db().prepare(`SELECT COUNT(*) c FROM audit_log WHERE action = 'PERMISSION_DENIED' AND entity_id IN ('inventory.delete','inventory.deleteAll')`).get().c;
    assert.equal(denied, 6);
    assert.equal(preDeleteBackups().length, 0);
    assert.equal(env.balance(rice), 5);
  });

  test('no session / bad token is refused', async () => {
    const res = await router.dispatch('inventory.delete', { itemId: rice, confirm: rice }, { token: 'not-a-token' });
    assert.equal(res.ok, false);
    assert.notEqual(res.error.code, 'INTERNAL');
    assert.equal(env.balance(rice), 5);
  });

  test('payload type confusion is rejected without INTERNAL errors', async () => {
    for (const p of [{ itemId: [rice], confirm: [rice] }, { itemId: { x: 1 }, confirm: rice }, { itemId: rice, confirm: { toString: () => rice } }, { itemId: null, confirm: null }]) {
      const e = await env.err('inventory.delete', p);
      assert.notEqual(e.code, 'INTERNAL', JSON.stringify(p));
    }
    for (const extra of [{ confirm: ['DELETE ALL CANTEEN'] }, { expectedCount: '1; DROP' }, { expectedCount: -1 }, { password: ['x'] }, { site: ['CANTEEN'] }]) {
      const e = await env.err('inventory.deleteAll', deleteAllPayload('CANTEEN', 1, extra));
      assert.notEqual(e.code, 'INTERNAL', JSON.stringify(extra));
    }
    assert.equal(env.balance(rice), 5);
    assert.equal(preDeleteBackups().length, 0);
  });
});

describe('deleteAll on a brand-new database', () => {
  let fresh;
  before(async () => { fresh = await createEnv({ staff: false }); useDesktopActions(fresh.dir); });
  after(() => fresh.close());

  test('no items on either site: NOT_FOUND for both, no backup taken', async () => {
    for (const site of ['CANTEEN', 'WAREHOUSE']) {
      assert.equal((await fresh.err('inventory.deleteAll', deleteAllPayload(site, 0))).code, 'NOT_FOUND', site);
    }
    assert.equal(preDeleteBackups().length, 0);
  });
});
