'use strict';
/**
 * OPTION B – Additional Stock: adds purchased quantity to EXISTING items.
 * Never creates items and never overwrites earlier stock-in records; each line
 * gets its own transaction and batch.
 */
const purchase = require('./purchase');
const ledger = require('./ledger');
const batchSvc = require('./batch');
const inventory = require('./inventory');

function submit(ctx, p = {}) {
  return purchase.record(ctx, 'ADDITIONAL', p);
}

/** Prefill data for a line: current balance and last purchase price. */
function lineInfo(ctx, p = {}) {
  const it = inventory.requireItem(ctx.db, p.itemId, ctx.site);
  return {
    item_id: it.item_id, item_name: it.item_name, unit: it.unit,
    available: ledger.balance(ctx.db, it.item_id), last_unit_price: batchSvc.lastUnitPrice(ctx.db, it.item_id)
  };
}

module.exports = { submit, lineInfo };
