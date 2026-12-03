'use strict';
/**
 * Inventory adjustments (admin only): Spoiled, Expired, Damaged, Lost,
 * Physical Count Correction, Other. Every adjustment has a documented reason
 * and a ledger transaction. Increases create an ADJUSTMENT batch valued at the
 * last known unit price.
 */
const { TXN, ADJUSTMENT_TYPES, DECREASE_ONLY_TYPES } = require('./constants');
const { fail, str, qty, r2, r3, nextId, nowStamp, oneOf } = require('./util');
const ledger = require('./ledger');
const batchSvc = require('./batch');
const audit = require('./audit');
const inventory = require('./inventory');
const siteSvc = require('./site');

function submit(ctx, p = {}) {
  const db = ctx.db;
  const item = inventory.requireItem(db, p.itemId, ctx.site);
  const type = oneOf(p.adjustmentType, ADJUSTMENT_TYPES, 'Adjustment type');
  const date = ledger.txnDate(db, p.date, 'Adjustment date', ctx.site);
  const reason = str(p.reason, 300, { label: 'Reason', required: true });
  if (reason.length < 3) fail('VALIDATION', 'Please describe the reason for this adjustment.');
  const remarks = str(p.remarks, 250, { label: 'Remarks' });
  const current = ledger.balance(db, item.item_id);

  let direction;
  let quantity;
  let counted = null;
  if (type === 'Physical Count Correction') {
    counted = qty(p.countedQuantity, 'Counted quantity', { allowZero: true });
    // Compare against the balance as of the adjustment date's eligible batches == current total balance.
    const diff = r3(counted - current);
    if (diff === 0) fail('VALIDATION', `The counted quantity equals the system balance (${current} ${item.unit}). No adjustment is needed.`);
    direction = diff > 0 ? 'INCREASE' : 'DECREASE';
    quantity = Math.abs(diff);
  } else {
    direction = oneOf(String(p.direction || '').toUpperCase(), ['INCREASE', 'DECREASE'], 'Direction');
    if (DECREASE_ONLY_TYPES.includes(type) && direction !== 'DECREASE') {
      fail('VALIDATION', `"${type}" adjustments can only decrease stock.`);
    }
    quantity = qty(p.quantity, 'Quantity');
  }

  let plan = [];
  let batchIds = [];
  let amount = 0;
  let next;
  if (direction === 'DECREASE') {
    let candidates;
    if (p.batchId) {
      const b = db.prepare('SELECT * FROM batches WHERE batch_id = ? AND item_id = ?').get(String(p.batchId), item.item_id);
      if (!b) fail('VALIDATION', 'The selected batch does not belong to this item.');
      if (b.purchase_date > date) fail('VALIDATION', `Batch ${b.batch_id} was purchased on ${b.purchase_date}, after the adjustment date.`);
      if (type === 'Expired' && !batchSvc.isExpired(b, date)) fail('VALIDATION', `Batch ${b.batch_id} is not expired on ${date}.`);
      candidates = [b];
    } else if (type === 'Expired') {
      candidates = batchSvc.eligible(db, item.item_id, date, { onlyExpired: true });
      if (!candidates.length) fail('VALIDATION', `"${item.item_name}" has no expired batches on ${date}.`);
    } else {
      candidates = batchSvc.eligible(db, item.item_id, date, { excludeExpired: false });
    }
    plan = batchSvc.allocate(candidates, quantity);
    if (!plan) {
      const avail = batchSvc.sumRemaining(candidates);
      fail('INSUFFICIENT_STOCK', `Cannot decrease by ${quantity} ${item.unit}: only ${avail} ${item.unit} is available`
        + (p.batchId ? ` in batch ${p.batchId}` : type === 'Expired' ? ' in expired batches' : '') + ` on ${date}.`);
    }
    batchSvc.draw(db, plan);
    batchIds = plan.map((a) => a.batch.batch_id);
    amount = r2(batchSvc.cost(plan));
    next = r3(current - quantity);
  } else {
    const price = batchSvc.lastUnitPrice(db, item.item_id);
    const batchId = batchSvc.create(db, { itemId: item.item_id, date, quantity, unitPrice: price, source: 'ADJUSTMENT' });
    batchIds = [batchId];
    amount = r2(quantity * price);
    next = r3(current + quantity);
  }

  const adjustmentId = nextId(db, 'ADJ');
  const txnId = ledger.write(db, ctx, {
    date, item, type: direction === 'INCREASE' ? TXN.ADJ_IN : TXN.ADJ_OUT, quantity, amount, previous: current, next,
    batchIds, reference: adjustmentId, remarks: `${type}: ${reason}${remarks ? ` (${remarks})` : ''}`
  });
  db.prepare(`INSERT INTO adjustments(adjustment_id, date, item_id, adjustment_type, direction, quantity, counted_quantity, amount, reason,
              recorded_by, remarks, transaction_id, batch_ids, timestamp) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(adjustmentId, date, item.item_id, type, direction, quantity, counted, amount, reason, ctx.user.full_name, remarks, txnId,
      batchIds.join(', '), nowStamp());
  const insD = db.prepare('INSERT INTO adjustment_details(adjustment_id, batch_id, quantity, unit_cost) VALUES (?,?,?,?)');
  if (direction === 'DECREASE') for (const a of plan) insD.run(adjustmentId, a.batch.batch_id, a.quantity, a.unitCost);
  else insD.run(adjustmentId, batchIds[0], quantity, quantity ? amount / quantity : 0);
  if (ledger.balance(db, item.item_id) !== next || next < 0) fail('INTERNAL', 'Balance verification failed; nothing was saved.');
  audit.log(db, ctx.user, 'ADJUSTMENT', 'ADJUSTMENTS', adjustmentId,
    `${item.item_name}: ${type} ${direction === 'INCREASE' ? '+' : '−'}${quantity} ${item.unit}. Reason: ${reason}`);
  return {
    adjustmentId, transactionId: txnId, itemId: item.item_id, itemName: item.item_name, unit: item.unit, type, direction,
    quantity, previousBalance: current, newBalance: next, amount, batchIds
  };
}

function list(ctx, p = {}) {
  const where = ['i.site = ?'];
  const args = [siteSvc.must(ctx.site)];
  if (p.from) { where.push('a.date >= ?'); args.push(p.from); }
  if (p.to) { where.push('a.date <= ?'); args.push(p.to); }
  if (p.itemId) { where.push('a.item_id = ?'); args.push(p.itemId); }
  const limit = Math.min(Number(p.limit) || 500, 5000);
  const w = `WHERE ${where.join(' AND ')}`;
  return ctx.db.prepare(`SELECT a.*, i.item_name, i.unit FROM adjustments a JOIN items i ON i.item_id = a.item_id
                         ${w} ORDER BY a.timestamp DESC, a.adjustment_id DESC LIMIT ?`)
    .all(...args, limit);
}

module.exports = { submit, list, ADJUSTMENT_TYPES };
