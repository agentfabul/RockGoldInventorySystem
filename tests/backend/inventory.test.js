'use strict';
/* Spec tests 1–7, 10–12, 15–17: inventory engine. */
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { createEnv } = require('../helpers');

describe('Inventory engine (specification scenario)', () => {
  let env;
  let rice;
  before(async () => { env = await createEnv(); });
  after(() => env.close());

  test('1. Initial Stock: Rice 50 kg → 50; registering "rice" again is rejected', async () => {
    const res = await env.initial([{ name: 'Rice', qty: 50, price: 48, min: 10 }]);
    assert.equal(res.lines.length, 1);
    rice = res.lines[0].itemId;
    assert.match(rice, /^ITM-\d{5}$/);
    assert.equal(env.balance(rice), 50);
    const txn = env.db().prepare('SELECT * FROM transactions WHERE item_id = ?').all(rice);
    assert.equal(txn.length, 1);
    assert.equal(txn[0].transaction_type, 'INITIAL STOCK');
    assert.equal(txn[0].previous_balance, 0);
    assert.equal(txn[0].new_balance, 50);
    for (const name of ['rice', '  RICE ', 'Rice']) {
      const e = await env.err('initialStock.submit', {
        requestId: env.rid(), purchaseDate: '2026-12-01', supplierId: env.supplierId,
        lines: [{ itemName: name, categoryId: env.cat('Rice and Grains'), unit: 'kg', quantity: 5, unitPrice: 1 }]
      });
      assert.equal(e.code, 'DUPLICATE_ITEM');
      assert.match(e.message, /Additional Stock/);
    }
    assert.equal(env.db().prepare('SELECT COUNT(*) c FROM items').get().c, 1);
  });

  test('2. Additional Stock: +10 kg → 60; original batch unchanged; new batch; no duplicate item', async () => {
    const before = env.batches(rice);
    const res = await env.additional(rice, 10, { price: 52 });
    assert.equal(res.lines[0].previousBalance, 50);
    assert.equal(res.lines[0].newBalance, 60);
    assert.equal(env.balance(rice), 60);
    const after = env.batches(rice);
    assert.equal(after.length, 2);
    assert.deepEqual(after[0], before[0], 'original batch must be unchanged');
    assert.equal(after[1].initial_quantity, 10);
    assert.equal(after[1].unit_price, 52);
    assert.equal(env.db().prepare(`SELECT COUNT(*) c FROM items WHERE name_key = 'rice'`).get().c, 1);
    assert.equal(env.db().prepare('SELECT COUNT(*) c FROM stock_in WHERE item_id = ?').get(rice).c, 2);
  });

  test('3. New Item: Margarine 5 packs gets a new ID; "Rices" triggers the similar-name warning', async () => {
    const res = await env.ok('newItem.submit', {
      requestId: env.rid(), purchaseDate: '2026-12-05', supplierId: env.supplierId, itemName: 'Margarine',
      categoryId: env.cat('Dairy and Eggs'), unit: 'packs', quantity: 5, unitPrice: 35
    });
    const marg = res.lines[0].itemId;
    assert.notEqual(marg, rice);
    assert.equal(env.balance(marg), 5);
    assert.equal(env.db().prepare('SELECT transaction_type FROM transactions WHERE item_id = ?').get(marg).transaction_type, 'NEW ITEM REGISTRATION');
    const payload = {
      requestId: env.rid(), purchaseDate: '2026-12-05', supplierId: env.supplierId, itemName: 'Rices',
      categoryId: env.cat('Rice and Grains'), unit: 'kg', quantity: 1, unitPrice: 1
    };
    const e = await env.err('newItem.submit', payload);
    assert.equal(e.code, 'SIMILAR_NAMES');
    assert.equal(e.details[0].similar[0].item_name, 'Rice');
    assert.equal(env.db().prepare(`SELECT COUNT(*) c FROM items WHERE item_name = 'Rices'`).get().c, 0, 'nothing written before confirmation');
    // Other similar-name rules
    const sim = await env.ok('inventory.checkName', { itemName: 'Margarin' });
    assert.equal(sim.similar[0].item_name, 'Margarine');
    const sim2 = await env.ok('inventory.checkName', { itemName: 'Brown Rice' });
    assert.ok(sim2.similar.some((s) => s.item_name === 'Rice'));
  });

  test('4. Stock Out: 5 kg Rice → 55', async () => {
    const res = await env.consume(rice, 5);
    assert.ok(res.ok, res.error && res.error.message);
    assert.equal(res.data.lines[0].newBalance, 55);
    assert.equal(env.balance(rice), 55);
    // FIFO from the oldest batch at its cost
    assert.equal(res.data.lines[0].cost, 5 * 48);
  });

  test('5. Insufficient stock: 100 kg rejected and nothing written', async () => {
    const counts = () => env.db().prepare(`SELECT (SELECT COUNT(*) FROM transactions) t, (SELECT COUNT(*) FROM stock_out) o,
      (SELECT SUM(remaining_quantity) FROM batches) b, (SELECT COUNT(*) FROM requests) r`).get();
    const before = counts();
    const res = await env.consume(rice, 100);
    assert.equal(res.ok, false);
    assert.equal(res.error.code, 'INSUFFICIENT_STOCK');
    assert.deepEqual(counts(), before);
    // Multi-line submission where the second line fails must roll back the first line too
    const res2 = await env.call('stockOut.submit', {
      requestId: env.rid(), consumptionDate: '2026-12-12',
      lines: [{ itemId: rice, quantity: 1, purpose: 'Lunch' }, { itemId: rice, quantity: 999, purpose: 'Lunch' }]
    });
    assert.equal(res2.ok, false);
    assert.deepEqual(counts(), before);
    assert.equal(env.balance(rice), 55);
  });

  test('6. Adjustments were removed: no actions to create or list them; nothing is written', async () => {
    const before = env.db().prepare('SELECT (SELECT COUNT(*) FROM adjustments) a, (SELECT COUNT(*) FROM transactions) t').get();
    for (const action of ['adjustments.submit', 'adjustments.list']) {
      const e = await env.err(action, {
        requestId: env.rid(), itemId: rice, adjustmentType: 'Spoiled', direction: 'DECREASE', quantity: 2, reason: 'Wet sack', date: '2026-12-13'
      });
      assert.equal(e.code, 'UNKNOWN_ACTION', action);
    }
    assert.deepEqual(env.db().prepare('SELECT (SELECT COUNT(*) FROM adjustments) a, (SELECT COUNT(*) FROM transactions) t').get(), before);
    const meta = await env.ok('meta.constants');
    assert.equal(meta.adjustmentTypes, undefined);
    assert.equal(meta.decreaseOnly, undefined);
    assert.ok(meta.txnTypes.includes('ADJUSTMENT IN') && meta.txnTypes.includes('ADJUSTMENT OUT'), 'old ledger rows keep their type labels');
  });

  test('6b. Old ADJUSTMENT data still counts in balances and still displays', async () => {
    // Rice: an adjustment recorded by an older version (2 kg spoiled) → 53.
    const old = env.legacyAdjustment(rice, { quantity: 2, date: '2026-12-13', type: 'Spoiled', reason: 'Weevils found in sack' });
    assert.equal(old.newBalance, 53);
    assert.equal(env.balance(rice), 53);
    // Flour: an old increase (count correction) created an ADJUSTMENT batch.
    const flour = (await env.initial([{ name: 'Flour', qty: 20, price: 40, cat: 'Baking Ingredients' }])).lines[0].itemId;
    env.legacyAdjustment(flour, { quantity: 2, date: '2026-12-14', type: 'Physical Count Correction', direction: 'INCREASE' });
    assert.equal(env.balance(flour), 22);
    assert.equal(env.batches(flour).find((x) => x.source === 'ADJUSTMENT').unit_price, 40);
    // FIFO stock out can draw from the old adjustment batch too.
    assert.ok((await env.consume(flour, 21, { date: '2026-12-14' })).ok);
    assert.equal(env.balance(flour), 1);
    // Inventory list and monthly figures include the adjustments.
    const riceRow = await env.itemByName('Rice');
    assert.deepEqual([riceRow.adj_in, riceRow.adj_out, riceRow.adjustments, riceRow.available], [0, 2, -2, 53]);
    const m = await env.ok('monthly.get', { month: 12, year: 2026 });
    const fr = m.rows.find((r) => r.item_id === flour);
    assert.deepEqual([fr.initial, fr.adj_in, fr.stock_out, fr.ending], [20, 2, 21, 1]);
    // Item details and the transaction list still show them.
    const d = await env.ok('inventory.details', { itemId: rice });
    assert.equal(d.adjustments.length, 1);
    assert.equal(d.adjustments[0].reason, 'Weevils found in sack');
    const tl = await env.ok('transactions.list', { type: 'ADJUSTMENT OUT' });
    assert.ok(tl.rows.some((r) => r.item_id === rice && r.quantity === 2));
    const dash = await env.ok('dashboard.get', { month: 12, year: 2026 });
    const adjOut = dash.charts.movementByType.find((x) => x.type === 'ADJUSTMENT OUT');
    assert.equal(adjOut.counts[11], 1);
    assert.equal(dash.lists.recentAdjustments, undefined);
    assert.equal(dash.cards.adjustments, undefined);
  });

  test('7. FIFO: 50/25/15 batches, consume 60 → 0/15/15, DEPLETED kept, FIFO cost correct', async () => {
    const sugar = (await env.initial([{ name: 'Sugar', qty: 50, price: 60, cat: 'Baking Ingredients' }], { date: '2026-12-01' })).lines[0].itemId;
    await env.additional(sugar, 25, { date: '2026-12-10', price: 62 });
    await env.additional(sugar, 15, { date: '2026-12-11', price: 65 });
    const res = await env.consume(sugar, 60, { date: '2026-12-14' });
    assert.ok(res.ok, res.error && res.error.message);
    const b = env.batches(sugar);
    assert.deepEqual(b.map((x) => x.remaining_quantity), [0, 15, 15]);
    assert.deepEqual(b.map((x) => x.batch_status), ['DEPLETED', 'ACTIVE', 'ACTIVE']);
    assert.equal(res.data.lines[0].cost, 50 * 60 + 10 * 62);
    const rows = env.db().prepare('SELECT batch_id, quantity_used, unit_cost FROM stock_out WHERE transaction_id = ? ORDER BY id').all(res.data.lines[0].transactionId);
    assert.deepEqual(rows.map((r) => [r.quantity_used, r.unit_cost]), [[50, 60], [10, 62]]);
    assert.equal(env.db().prepare('SELECT COUNT(*) c FROM transactions WHERE transaction_id = ?').get(res.data.lines[0].transactionId).c, 1);
    // A batch cannot be consumed before its purchase date
    const early = await env.consume(sugar, 20, { date: '2026-12-10' });
    assert.equal(early.ok, false, 'only 15 kg (batch of Dec 10) is available on Dec 10');
    assert.equal(early.error.code, 'INSUFFICIENT_STOCK');
    // Deleting history is refused by the database
    assert.throws(() => env.db().prepare('DELETE FROM transactions').run(), /append-only/);
    assert.throws(() => env.db().prepare('DELETE FROM batches').run(), /never deleted/);
  });

  test('10. Item search: Rice shows the correct available stock and last consumption date', async () => {
    const r = await env.ok('inventory.availability', { search: 'ric' });
    const row = r.items.find((i) => i.item_id === rice);
    assert.equal(row.available, 53);
    assert.equal(row.last_consumption, '2026-12-12');
    assert.equal(row.last_purchase, '2026-12-10');
    const byId = await env.ok('inventory.availability', { search: rice });
    assert.equal(byId.items.length, 1);
    const byCat = await env.ok('inventory.availability', { search: 'dairy' });
    assert.ok(byCat.items.some((i) => i.item_name === 'Margarine'));
  });

  test('11. Low stock: minimum 10, stock 8 → LOW STOCK', async () => {
    const oil = (await env.initial([{ name: 'Cooking Oil', qty: 12, unit: 'L', min: 10, cat: 'Cooking Ingredients' }])).lines[0].itemId;
    let row = (await env.itemByName('Cooking Oil'));
    assert.ok(!row.flags.includes('LOW STOCK'));
    const r = await env.consume(oil, 4);
    assert.ok(r.ok);
    row = await env.itemByName('Cooking Oil');
    assert.equal(row.available, 8);
    assert.ok(row.flags.includes('LOW STOCK'));
    const low = await env.ok('inventory.availability', { filter: 'LOW' });
    assert.ok(low.items.some((i) => i.item_id === oil));
    const n = await env.ok('inventory.notifications');
    assert.ok(n.lowStock.some((i) => i.item_id === oil));
  });

  test('12. Expiration: expiring within 7 days flagged; expired batch excluded from Stock Out but discardable', async () => {
    // today is 2026-12-15 (fixed clock)
    const milk = (await env.initial([{ name: 'Fresh Milk', qty: 10, unit: 'L', cat: 'Dairy and Eggs', expiry: '2026-12-20' }], { date: '2026-12-02' })).lines[0].itemId;
    let row = await env.itemByName('Fresh Milk');
    assert.ok(row.flags.includes('EXPIRING SOON'));
    assert.equal(row.nearest_expiry, '2026-12-20');
    const eggs = (await env.initial([{ name: 'Eggs', qty: 30, unit: 'pcs', cat: 'Dairy and Eggs', expiry: '2026-12-10' }], { date: '2026-12-02' })).lines[0].itemId;
    await env.additional(eggs, 12, { date: '2026-12-14', expiry: '2027-01-05', price: 9 });
    row = await env.itemByName('Eggs');
    assert.ok(row.flags.includes('EXPIRED'));
    assert.equal(row.expired_qty, 30);
    // Only the 12 fresh eggs can be consumed
    const tooMany = await env.consume(eggs, 13, { date: '2026-12-15' });
    assert.equal(tooMany.ok, false);
    assert.match(tooMany.error.message, /expired/i);
    const okRes = await env.consume(eggs, 2, { date: '2026-12-15' });
    assert.ok(okRes.ok);
    assert.equal(okRes.data.lines[0].batches[0].batchId, env.batches(eggs)[1].batch_id, 'drawn from the non-expired batch');
    assert.deepEqual(env.batches(eggs).map((b) => b.remaining_quantity), [30, 10]);
    // The error no longer points to the removed Expired adjustment.
    const again = await env.consume(eggs, 11, { date: '2026-12-15' });
    assert.match(again.error.message, /30 pcs is expired and cannot be used/);
    assert.doesNotMatch(again.error.message, /adjustment/i);
    // An expired batch discarded by an older version (Expired adjustment) clears the EXPIRED flag.
    env.legacyAdjustment(eggs, { quantity: 30, date: '2026-12-15', type: 'Expired', onlyExpired: true });
    assert.deepEqual(env.batches(eggs).map((b) => b.remaining_quantity), [0, 10]);
    row = await env.itemByName('Eggs');
    assert.ok(!row.flags.includes('EXPIRED'));
  });

  test('15. Ledger completeness: every movement has a transaction; ledger balance = batch balance', async () => {
    const db = env.db();
    const orphan = db.prepare(`SELECT
      (SELECT COUNT(*) FROM stock_in s LEFT JOIN transactions t ON t.transaction_id = s.transaction_id WHERE t.transaction_id IS NULL) +
      (SELECT COUNT(*) FROM stock_out s LEFT JOIN transactions t ON t.transaction_id = s.transaction_id WHERE t.transaction_id IS NULL) +
      (SELECT COUNT(*) FROM adjustments a LEFT JOIN transactions t ON t.transaction_id = a.transaction_id WHERE t.transaction_id IS NULL) AS n`).get().n;
    assert.equal(orphan, 0);
    const ledger = require('../../backend/services/ledger');
    for (const it of db.prepare('SELECT item_id FROM items').all()) {
      assert.equal(ledger.ledgerBalance(db, it.item_id), ledger.balance(db, it.item_id), it.item_id);
    }
    const check = await env.ok('diagnostics.integrity');
    assert.equal(check.ok, true, JSON.stringify(check.checks.filter((c) => !c.ok)));
    const staff = await env.err('diagnostics.integrity', {}, env.tokens.staff);
    assert.equal(staff.code, 'FORBIDDEN');
  });

  test('16. Duplicate submission: the same request ID is applied once', async () => {
    const id = env.rid();
    const before = env.balance(rice);
    const a = await env.consume(rice, 1, { requestId: id });
    const b = await env.consume(rice, 1, { requestId: id });
    assert.ok(a.ok && b.ok);
    assert.equal(b.replayed, true);
    assert.deepEqual(b.data, a.data);
    assert.equal(env.balance(rice), before - 1);
    const addId = env.rid();
    await env.additional(rice, 4, { requestId: addId });
    await env.additional(rice, 4, { requestId: addId });
    assert.equal(env.balance(rice), before + 3);
    const missing = await env.call('stockOut.submit', { consumptionDate: '2026-12-12', lines: [{ itemId: rice, quantity: 1, purpose: 'x' }] });
    assert.equal(missing.ok, false);
  });

  test('17. Concurrency: rapid back-to-back submissions give the correct final balance', async () => {
    const beans = (await env.initial([{ name: 'Mung Beans', qty: 20, cat: 'Rice and Grains' }])).lines[0].itemId;
    const results = await Promise.all(Array.from({ length: 25 }, () => env.consume(beans, 1, { date: '2026-12-15' })));
    assert.equal(results.filter((r) => r.ok).length, 20);
    assert.equal(results.filter((r) => !r.ok && r.error.code === 'INSUFFICIENT_STOCK').length, 5);
    assert.equal(env.balance(beans), 0);
    const adds = await Promise.all(Array.from({ length: 10 }, (_, i) => env.additional(beans, 1.5, { date: '2026-12-15', price: 30 + i })));
    assert.equal(adds.length, 10);
    assert.equal(env.balance(beans), 15);
    const txns = env.db().prepare('SELECT previous_balance, new_balance FROM transactions WHERE item_id = ? ORDER BY transaction_id').all(beans);
    for (let i = 1; i < txns.length; i++) assert.equal(txns[i].previous_balance, txns[i - 1].new_balance);
  });

  test('Validation: negative/too-precise quantities, future dates, expiry before purchase', async () => {
    const base = { requestId: env.rid(), purchaseDate: '2026-12-01', supplierId: env.supplierId };
    const line = (o) => Object.assign({ itemName: 'Salt', categoryId: env.cat('Condiments and Sauces'), unit: 'kg', quantity: 1, unitPrice: 10 }, o);
    assert.match((await env.err('initialStock.submit', Object.assign({}, base, { lines: [line({ quantity: -1 })] }))).message, /greater than zero/);
    assert.match((await env.err('initialStock.submit', Object.assign({}, base, { lines: [line({ quantity: 1.2345 })] }))).message, /3 decimal/);
    assert.match((await env.err('initialStock.submit', Object.assign({}, base, { lines: [line({ unitPrice: -5 })] }))).message, /negative/);
    assert.match((await env.err('initialStock.submit', Object.assign({}, base, { purchaseDate: '2026-12-31', lines: [line({})] }))).message, /future/);
    assert.match((await env.err('initialStock.submit', Object.assign({}, base, { lines: [line({ expirationDate: '2026-11-01' })] }))).message, /before the purchase date/);
    assert.match((await env.err('initialStock.submit', Object.assign({}, base, { lines: [line({}), line({ itemName: ' salt' })] }))).message, /more than once/);
    assert.equal(env.db().prepare(`SELECT COUNT(*) c FROM items WHERE item_name = 'Salt'`).get().c, 0);
  });
});
