'use strict';
/* Permanent item delete (services/itemPurge.js + migration 003): history goes with the item, nothing else does. */
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { createEnv } = require('../helpers');
const { purgeItems, COVERED_TABLES } = require('../../backend/services/itemPurge');

const WH = { site: 'WAREHOUSE' };
// Tables whose rows belong to one item (directly or via its batch / adjustment).
const PER_ITEM = {
  transactions: 'SELECT COUNT(*) c FROM transactions WHERE item_id = ?',
  stock_in: 'SELECT COUNT(*) c FROM stock_in WHERE item_id = ?',
  stock_out: 'SELECT COUNT(*) c FROM stock_out WHERE item_id = ?',
  adjustments: 'SELECT COUNT(*) c FROM adjustments WHERE item_id = ?',
  adjustment_details: `SELECT COUNT(*) c FROM adjustment_details d JOIN batches b ON b.batch_id = d.batch_id WHERE b.item_id = ?`,
  batches: 'SELECT COUNT(*) c FROM batches WHERE item_id = ?',
  purchase_details: 'SELECT COUNT(*) c FROM purchase_details WHERE item_id = ?',
  inventory_monthly: 'SELECT COUNT(*) c FROM inventory_monthly WHERE item_id = ?',
  items: 'SELECT COUNT(*) c FROM items WHERE item_id = ?'
};

describe('Permanent item delete (purge)', () => {
  let env;
  let db;
  let rice; let sugar; let whRice; let whBags;
  let sharedPurchase; let ricePurchase;
  const count = (id) => Object.fromEntries(Object.entries(PER_ITEM).map(([t, sql]) => [t, db.prepare(sql).get(id).c]));
  const total = (t) => db.prepare(`SELECT COUNT(*) c FROM ${t}`).get().c;

  before(async () => {
    env = await createEnv();
    db = env.db();
    // Canteen: Rice + Sugar bought together in November, then more rice, consumption and adjustments.
    const init = await env.initial([{ name: 'Rice', qty: 50, price: 48 }, { name: 'Sugar', qty: 20, price: 60, cat: 'Cooking Ingredients' }],
      { date: '2026-11-20' });
    sharedPurchase = init.purchaseId;
    [rice, sugar] = init.lines.map((l) => l.itemId);
    ricePurchase = (await env.additional(rice, 30)).purchaseId;
    assert.equal((await env.consume(rice, 60)).ok, true); // spans two batches
    assert.equal((await env.consume(sugar, 5)).ok, true);
    // Adjustment history as older versions wrote it (the adjustments screen may no longer exist,
    // but databases in the field still hold these rows). Balances stay consistent with the batch.
    const b = env.batches(rice).find((x) => x.remaining_quantity >= 2);
    const bal = env.balance(rice);
    db.prepare(`INSERT INTO transactions(transaction_id, date, item_id, item_name, transaction_type, quantity, amount, previous_balance, new_balance,
                batch_ids, reference_number, recorded_by, remarks, request_id, timestamp)
                VALUES ('TXN-ADJ-T1','2026-12-13',?,'Rice','ADJUSTMENT OUT',2,?,?,?,?,'ADJ-T1','Ada Admin','Weevils',NULL,'2026-12-13 10:00:00')`)
      .run(rice, 2 * b.unit_price, bal, bal - 2, b.batch_id);
    db.prepare(`INSERT INTO adjustments(adjustment_id, date, item_id, adjustment_type, direction, quantity, amount, reason, recorded_by, transaction_id, batch_ids, timestamp)
                VALUES ('ADJ-T1','2026-12-13',?,'Spoiled','DECREASE',2,?,'Weevils','Ada Admin','TXN-ADJ-T1',?,'2026-12-13 10:00:00')`)
      .run(rice, 2 * b.unit_price, b.batch_id);
    db.prepare(`INSERT INTO adjustment_details(adjustment_id, batch_id, quantity, unit_cost) VALUES ('ADJ-T1',?,2,?)`).run(b.batch_id, b.unit_price);
    db.prepare('UPDATE batches SET remaining_quantity = remaining_quantity - 2 WHERE batch_id = ?').run(b.batch_id);
    await env.ok('monthly.close', { requestId: env.rid(), month: 11, year: 2026 });
    // Warehouse: an item with the same name, plus another one.
    const whCats = Object.fromEntries((await env.ok('categories.list', WH)).map((c) => [c.category_name, c.category_id]));
    const wh = await env.ok('initialStock.submit', Object.assign({
      requestId: env.rid(), purchaseDate: '2026-12-01', supplierId: env.supplierId,
      lines: [{ itemName: 'Rice', categoryId: whCats['Office/Canteen'], unit: 'kg', quantity: 40, unitPrice: 45 },
        { itemName: 'Garbage Bag Large', categoryId: whCats['Office/Canteen'], unit: 'pcs', quantity: 100, unitPrice: 5 }]
    }, WH));
    [whRice, whBags] = wh.lines.map((l) => l.itemId);
    await env.ok('stockOut.submit', Object.assign({ requestId: env.rid(), consumptionDate: '2026-12-12',
      lines: [{ itemId: whRice, quantity: 4, purpose: 'Meals', issuedTo: 'Canteen' }] }, WH));
  });
  after(() => env.close());

  test('the test data really has history in every table', () => {
    const c = count(rice);
    for (const [t, n] of Object.entries(c)) assert.ok(n > 0, `rice has rows in ${t}`);
    assert.ok(count(sugar).inventory_monthly > 0);
  });

  test('plain DELETE on history is still refused (and UPDATE too)', () => {
    assert.throws(() => db.prepare('DELETE FROM transactions WHERE item_id = ?').run(rice), /append-only/);
    assert.throws(() => db.prepare('DELETE FROM batches WHERE item_id = ?').run(rice), /never deleted/);
    assert.throws(() => db.prepare('DELETE FROM stock_in WHERE item_id = ?').run(rice), /append-only/);
    assert.throws(() => db.prepare('DELETE FROM stock_out WHERE item_id = ?').run(rice), /append-only/);
    assert.throws(() => db.prepare('DELETE FROM adjustments WHERE item_id = ?').run(rice), /append-only/);
    assert.throws(() => db.prepare('DELETE FROM audit_log').run(), /append-only/);
    assert.throws(() => db.prepare(`UPDATE transactions SET remarks = 'x' WHERE item_id = ?`).run(rice), /append-only/);
    assert.throws(() => db.prepare('DELETE FROM items WHERE item_id = ?').run(rice), /FOREIGN KEY/);
    assert.equal(count(rice).transactions > 0, true);
  });

  test('every table that references an item is covered by the purge', () => {
    const tables = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`).all().map((r) => r.name);
    const parents = new Set(['items']);
    let grew = true;
    while (grew) { // tables that point at items, or at a table that points at items, ...
      grew = false;
      for (const t of tables) {
        if (parents.has(t)) continue;
        if (db.pragma(`foreign_key_list(${t})`).some((fk) => parents.has(fk.table))) { parents.add(t); grew = true; }
      }
    }
    for (const t of parents) assert.ok(COVERED_TABLES.includes(t), `${t} references items but is not purged`);
  });

  test('a purge that fails later in the caller\'s transaction rolls back completely', () => {
    const before = count(rice);
    assert.throws(() => db.transaction(() => {
      purgeItems(db, [rice]);
      throw new Error('caller failed');
    })(), /caller failed/);
    assert.deepEqual(count(rice), before);
    assert.equal(total('item_delete_allow'), 0);
  });

  test('purging one canteen item removes all of its history and nothing else', async () => {
    const auditBefore = total('audit_log');
    const sugarBefore = count(sugar);
    const whBefore = [count(whRice), count(whBags)];
    const expected = count(rice);
    const sugarLine = db.prepare('SELECT total_cost FROM purchase_details WHERE purchase_id = ? AND item_id = ?').get(sharedPurchase, sugar).total_cost;

    const res = db.transaction(() => purgeItems(db, [rice, rice, 'ITM-NOPE']))();

    assert.equal(res.items, 1);
    for (const t of ['transactions', 'stock_in', 'stock_out', 'adjustments', 'adjustment_details', 'batches', 'purchase_details', 'inventory_monthly']) {
      assert.equal(res.rows[t], expected[t], `reported count for ${t}`);
    }
    assert.equal(res.rows.purchases, 1, 'the rice-only purchase is removed');
    for (const [t, n] of Object.entries(count(rice))) assert.equal(n, 0, `rice rows left in ${t}`);
    // The purchase shared with Sugar stays, with Sugar's line only.
    assert.equal(db.prepare('SELECT total_amount FROM purchases WHERE purchase_id = ?').get(sharedPurchase).total_amount, sugarLine);
    assert.equal(db.prepare('SELECT COUNT(*) c FROM purchases WHERE purchase_id = ?').get(ricePurchase).c, 0);
    // Other items and the other site are untouched.
    assert.deepEqual(count(sugar), sugarBefore);
    assert.deepEqual([count(whRice), count(whBags)], whBefore);
    assert.equal(db.prepare('SELECT site FROM items WHERE item_id = ?').get(whRice).site, 'WAREHOUSE');
    // Audit log is left alone; the allow list is empty again; protections are back.
    assert.equal(total('audit_log'), auditBefore);
    assert.equal(total('item_delete_allow'), 0);
    assert.throws(() => db.prepare('DELETE FROM transactions WHERE item_id = ?').run(sugar), /append-only/);
    // Database and ledger stay consistent.
    assert.deepEqual(db.pragma('foreign_key_check'), []);
    assert.equal((await env.ok('diagnostics.integrity')).ok, true);
    assert.equal((await env.ok('diagnostics.integrity', WH)).ok, true);
  });

  test('purging all items of the warehouse leaves the canteen intact', async () => {
    const canteenBefore = count(sugar);
    const ids = db.prepare(`SELECT item_id FROM items WHERE site = 'WAREHOUSE'`).all().map((r) => r.item_id);
    assert.equal(ids.length, 2);
    const res = purgeItems(db, ids); // also works without a caller transaction
    assert.equal(res.items, 2);
    assert.equal(db.prepare(`SELECT COUNT(*) c FROM items WHERE site = 'WAREHOUSE'`).get().c, 0);
    assert.equal(db.prepare(`SELECT COUNT(*) c FROM purchases WHERE site = 'WAREHOUSE'`).get().c, 0);
    for (const id of ids) for (const [t, n] of Object.entries(count(id))) assert.equal(n, 0, `${id} rows left in ${t}`);
    assert.deepEqual(count(sugar), canteenBefore);
    assert.equal(total('item_delete_allow'), 0);
    assert.deepEqual(db.pragma('foreign_key_check'), []);
    assert.equal((await env.ok('diagnostics.integrity')).ok, true);
  });

  test('input is validated; an empty list does nothing', () => {
    assert.throws(() => purgeItems(db, 'ITM-00001'), /list/);
    assert.throws(() => purgeItems(db, ['']), /non-empty/);
    assert.throws(() => purgeItems(db, [42]), /non-empty/);
    assert.equal(purgeItems(db, []).items, 0);
    assert.equal(count(sugar).items, 1);
  });
});
