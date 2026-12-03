'use strict';
/**
 * Stock Out (daily consumption). FIFO across eligible batches; one ledger
 * transaction per line plus one stock_out row per batch drawn (with FIFO unit cost).
 * Inventory can never go negative.
 * Warehouse stock out also records who/what the stock was issued to (required).
 */
const { TXN, SITES } = require('./constants');
const { fail, str, qty, r2, r3 } = require('./util');
const ledger = require('./ledger');
const batchSvc = require('./batch');
const settings = require('./settings');
const audit = require('./audit');
const inventory = require('./inventory');
const siteSvc = require('./site');

function submit(ctx, p = {}) {
  const db = ctx.db;
  const site = siteSvc.must(ctx.site);
  const warehouse = site === SITES.WAREHOUSE;
  const lines = Array.isArray(p.lines) ? p.lines : [];
  if (!lines.length) fail('VALIDATION', warehouse ? 'Add at least one item to issue.' : 'Add at least one item to consume.');
  if (lines.length > 200) fail('VALIDATION', 'A single submission can have at most 200 lines.');
  const excludeExpired = settings.getBool(db, 'BLOCK_EXPIRED_CONSUMPTION');

  // ---- validate fields first
  const valid = lines.map((l, i) => {
    const pre = lines.length > 1 ? `Line ${i + 1}: ` : '';
    const item = inventory.requireItem(db, l.itemId, site);
    return {
      item,
      date: ledger.txnDate(db, l.consumptionDate || p.consumptionDate, `${pre}${warehouse ? 'Issue date' : 'Consumption date'}`, site),
      quantity: qty(l.quantity, `${pre}${warehouse ? 'Quantity issued' : 'Quantity consumed'}`),
      purpose: str(l.purpose || p.purpose, 200, { label: `${pre}Purpose / usage`, required: true }),
      issuedTo: str(l.issuedTo || p.issuedTo, 120, { label: `${pre}Issued to`, required: warehouse }),
      remarks: str(l.remarks, 250, { label: `${pre}Remarks` }),
      pre
    };
  });

  // ---- write (any failure rolls back the whole submission)
  const results = [];
  for (const l of valid) {
    const batches = batchSvc.eligible(db, l.item.item_id, l.date, { excludeExpired });
    const usable = batchSvc.sumRemaining(batches);
    const plan = batchSvc.allocate(batches, l.quantity);
    if (!plan) {
      const expired = excludeExpired ? batchSvc.sumRemaining(batchSvc.eligible(db, l.item.item_id, l.date, { onlyExpired: true })) : 0;
      fail('INSUFFICIENT_STOCK',
        `${l.pre}Not enough stock of "${l.item.item_name}". Requested ${l.quantity} ${l.item.unit}, available ${usable} ${l.item.unit} on ${l.date}.`
        + (expired > 0 ? ` (${expired} ${l.item.unit} is expired and must be discarded with an "Expired" adjustment.)` : ''),
        { itemId: l.item.item_id, requested: l.quantity, available: usable, expired });
    }
    const previous = ledger.balance(db, l.item.item_id);
    batchSvc.draw(db, plan);
    const next = r3(previous - l.quantity);
    const amount = r2(batchSvc.cost(plan));
    const txnId = ledger.write(db, ctx, {
      date: l.date, item: l.item, type: TXN.STOCK_OUT, quantity: l.quantity, amount, previous, next,
      batchIds: plan.map((a) => a.batch.batch_id), reference: '',
      remarks: [l.issuedTo ? `Issued to ${l.issuedTo}` : '', l.purpose, l.remarks].filter(Boolean).join(' – ')
    });
    const ins = db.prepare(`INSERT INTO stock_out(transaction_id, item_id, batch_id, consumption_date, quantity_used, unit_cost, purpose, issued_to, recorded_by, remarks)
                            VALUES (?,?,?,?,?,?,?,?,?,?)`);
    for (const a of plan) ins.run(txnId, l.item.item_id, a.batch.batch_id, l.date, a.quantity, a.unitCost, l.purpose, l.issuedTo, ctx.user.full_name, l.remarks);
    if (ledger.balance(db, l.item.item_id) !== next || next < 0) fail('INTERNAL', 'Balance verification failed; nothing was saved.');
    results.push({
      itemId: l.item.item_id, itemName: l.item.item_name, unit: l.item.unit, transactionId: txnId, quantity: l.quantity, issuedTo: l.issuedTo,
      previousBalance: previous, newBalance: next, cost: amount,
      batches: plan.map((a) => ({ batchId: a.batch.batch_id, quantity: a.quantity, unitCost: a.unitCost }))
    });
  }
  audit.log(db, ctx.user, 'STOCK_OUT', 'TRANSACTIONS', results.map((r) => r.transactionId).join(', '),
    results.map((r) => `${r.itemName} −${r.quantity} ${r.unit}${r.issuedTo ? ` → ${r.issuedTo}` : ''}`).join(', '));
  return { lines: results, totalCost: r2(results.reduce((a, r) => a + r.cost, 0)) };
}

/** Recent consumption lines. */
function recent(ctx, p = {}) {
  const limit = Math.min(Number(p.limit) || 10, 100);
  return ctx.db.prepare(`SELECT t.*, i.unit FROM transactions t JOIN items i ON i.item_id = t.item_id
                         WHERE t.transaction_type = ? AND i.site = ? ORDER BY t.timestamp DESC, t.transaction_id DESC LIMIT ?`)
    .all(TXN.STOCK_OUT, siteSvc.must(ctx.site), limit);
}

module.exports = { submit, recent };
