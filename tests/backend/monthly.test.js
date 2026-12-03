'use strict';
/* Spec tests 8 and 9: monthly closing, rollover and filtering. */
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { createEnv } = require('../helpers');
const { clock } = require('../../backend/services/util');

describe('Monthly monitoring, closing and rollover', () => {
  let env;
  let rice;
  before(async () => {
    env = await createEnv({ now: new Date(2026, 11, 20, 10, 0, 0) });
    rice = (await env.initial([{ name: 'Rice', qty: 50, price: 48 }], { date: '2026-12-01' })).lines[0].itemId;
    await env.additional(rice, 10, { date: '2026-12-10', price: 52 });
    assert.ok((await env.consume(rice, 5, { date: '2026-12-12' })).ok);
    await env.ok('adjustments.submit', { requestId: env.rid(), itemId: rice, adjustmentType: 'Spoiled', direction: 'DECREASE', quantity: 2, reason: 'Wet sack', date: '2026-12-13' });
  });
  after(() => env.close());

  test('9. Monthly filtering: Dec 2026 shows only December transactions', async () => {
    // Back-dated November purchase (before closing anything)
    const sugar = (await env.initial([{ name: 'Sugar', qty: 8, price: 60, cat: 'Baking Ingredients' }], { date: '2026-11-28' })).lines[0].itemId;
    const dec = await env.ok('transactions.list', { month: 12, year: 2026, pageSize: 500 });
    assert.ok(dec.rows.length >= 4);
    assert.ok(dec.rows.every((r) => r.date >= '2026-12-01' && r.date <= '2026-12-31'));
    assert.ok(!dec.rows.some((r) => r.item_id === sugar));
    const nov = await env.ok('transactions.list', { month: 11, year: 2026 });
    assert.equal(nov.total, 1);
    const m = await env.ok('monthly.get', { month: 12, year: 2026 });
    const r = m.rows.find((x) => x.item_id === rice);
    assert.deepEqual([r.beginning, r.initial, r.additional, r.stock_out, r.adj_in, r.adj_out, r.ending], [0, 50, 10, 5, 0, 2, 53]);
    const s = m.rows.find((x) => x.item_id === sugar);
    assert.equal(s.beginning, 8, 'November purchase is December beginning stock');
    assert.equal(s.initial, 0, 'not counted again as December initial stock');
    const inv = await env.ok('inventory.list', { month: 12, year: 2026 });
    assert.equal(inv.items.find((i) => i.item_id === rice).initial, 50);
    // dashboard month filter
    const dash = await env.ok('dashboard.get', { month: 12, year: 2026 });
    assert.equal(dash.cards.initialEntries, 1);
    assert.equal(dash.cards.additionalEntries, 1);
    assert.equal(dash.cards.consumptionEntries, 1);
    assert.equal(dash.cards.consumptionCost, 5 * 48);
    const dashNov = await env.ok('dashboard.get', { month: 11, year: 2026 });
    assert.equal(dashNov.cards.initialEntries, 1);
    assert.equal(dashNov.cards.consumptionEntries, 0);
  });

  test('8. Rollover: close Dec 2026 → Jan 2027 beginning 53; Initial not double-counted; Dec entries blocked; snapshot unchanged', async () => {
    // December cannot be closed while November (with activity) is open
    const early = await env.err('monthly.close', { requestId: env.rid(), month: 12, year: 2026 });
    assert.equal(early.code, 'PREVIOUS_OPEN');
    // Months that have not started cannot be closed
    assert.match((await env.err('monthly.close', { requestId: env.rid(), month: 1, year: 2027 })).message, /not started/);
    // Staff cannot close
    assert.equal((await env.err('monthly.close', { requestId: env.rid(), month: 11, year: 2026 }, env.tokens.staff)).code, 'FORBIDDEN');
    await env.ok('monthly.close', { requestId: env.rid(), month: 11, year: 2026 });

    clock.set(new Date(2027, 0, 5, 8, 0, 0)); // 5 Jan 2027
    const env2Login = await env.ok('auth.login', { username: 'admin', password: 'Admin-pass-123' });
    env.tokens.admin = env2Login.token;
    const closed = await env.ok('monthly.close', { requestId: env.rid(), month: 12, year: 2026 });
    assert.equal(closed.label, 'December 2026');
    const snap = await env.ok('monthly.get', { month: 12, year: 2026 });
    assert.equal(snap.status, 'CLOSED');
    assert.equal(snap.source, 'SNAPSHOT');
    const decRice = snap.rows.find((r) => r.item_id === rice);
    assert.equal(decRice.ending, 53);

    // Closing rows written with zero quantity
    const closingRows = env.db().prepare(`SELECT * FROM transactions WHERE transaction_type = 'MONTHLY CLOSING' AND item_id = ? AND date = '2026-12-31'`).all(rice);
    assert.equal(closingRows.length, 1);
    assert.equal(closingRows[0].quantity, 0);
    assert.equal(closingRows[0].new_balance, 53);

    // January: beginning 53, initial 0 (not double-counted)
    const jan = await env.ok('monthly.get', { month: 1, year: 2027 });
    const janRice = jan.rows.find((r) => r.item_id === rice);
    assert.equal(janRice.beginning, 53);
    assert.equal(janRice.initial, 0);
    assert.equal(janRice.ending, 53);

    // December-dated entries are blocked
    const blocked = await env.consume(rice, 1, { date: '2026-12-30' });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.error.code, 'PERIOD_CLOSED');
    const blockedAdd = await env.call('additionalStock.submit', { requestId: env.rid(), purchaseDate: '2026-12-31', supplierId: env.supplierId, lines: [{ itemId: rice, quantity: 1, unitPrice: 1 }] });
    assert.equal(blockedAdd.error.code, 'PERIOD_CLOSED');

    // January activity does not change the December snapshot
    assert.ok((await env.consume(rice, 3, { date: '2027-01-04' })).ok);
    await env.additional(rice, 20, { date: '2027-01-04', price: 55 });
    const snap2 = await env.ok('monthly.get', { month: 12, year: 2026 });
    assert.deepEqual(snap2.rows, snap.rows);
    const jan2 = await env.ok('monthly.get', { month: 1, year: 2027 });
    const j = jan2.rows.find((r) => r.item_id === rice);
    assert.deepEqual([j.beginning, j.initial, j.additional, j.stock_out, j.ending], [53, 0, 20, 3, 70]);
    assert.equal(env.balance(rice), 70);
  });

  test('Reopen: latest closed only, requires reason, keeps superseded snapshot, re-close works', async () => {
    assert.match((await env.err('monthly.reopen', { requestId: env.rid(), month: 11, year: 2026, reason: 'Fix November' })).message, /latest closed/);
    assert.equal((await env.err('monthly.reopen', { requestId: env.rid(), month: 12, year: 2026, reason: '' })).code, 'VALIDATION');
    await env.ok('monthly.reopen', { requestId: env.rid(), month: 12, year: 2026, reason: 'Late delivery receipt found' });
    const db = env.db();
    assert.equal(db.prepare(`SELECT COUNT(*) c FROM inventory_monthly WHERE month = 12 AND year = 2026 AND closing_status = 'SUPERSEDED'`).get().c > 0, true);
    assert.equal(db.prepare(`SELECT status FROM monthly_periods WHERE month = 12 AND year = 2026`).get().status, 'REOPENED');
    // December entries allowed again
    await env.additional(rice, 2, { date: '2026-12-30', price: 50 });
    const dec = await env.ok('monthly.get', { month: 12, year: 2026 });
    assert.equal(dec.status, 'OPEN');
    assert.equal(dec.rows.find((r) => r.item_id === rice).ending, 55);
    await env.ok('monthly.close', { requestId: env.rid(), month: 12, year: 2026 });
    const jan = await env.ok('monthly.get', { month: 1, year: 2027 });
    assert.equal(jan.rows.find((r) => r.item_id === rice).beginning, 55);
    const hist = await env.ok('monthly.history');
    const decH = hist.find((h) => h.month === 12 && h.year === 2026);
    assert.equal(decH.status, 'CLOSED');
    assert.equal(decH.reopenCount, 1);
    assert.equal(hist.find((h) => h.month === 1 && h.year === 2027).status, 'OPEN');
    const check = await env.ok('diagnostics.integrity');
    assert.equal(check.ok, true);
  });
});
