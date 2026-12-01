'use strict';
/**
 * Batch management and FIFO allocation.
 * FIFO order: oldest purchase date first, tie-break by batch ID.
 * Exhausted batches are kept and marked DEPLETED (never deleted).
 */
const { fail, r3, r4, nextId, nowStamp } = require('./util');

const FIFO_ORDER = 'ORDER BY purchase_date ASC, batch_id ASC';

function isExpired(b, onDate) {
  return !!(b.expiration_date && b.expiration_date < onDate);
}

/**
 * Batches that can be drawn from on `onDate`:
 * remaining > 0, purchased on/before the date, and (optionally) not expired on that date.
 */
function eligible(db, itemId, onDate, { excludeExpired = true, onlyExpired = false } = {}) {
  const rows = db.prepare(`SELECT * FROM batches WHERE item_id = ? AND remaining_quantity > 0 AND purchase_date <= ? ${FIFO_ORDER}`)
    .all(itemId, onDate);
  if (onlyExpired) return rows.filter((b) => isExpired(b, onDate));
  if (excludeExpired) return rows.filter((b) => !isExpired(b, onDate));
  return rows;
}

function sumRemaining(batches) {
  return r3(batches.reduce((a, b) => a + b.remaining_quantity, 0));
}

/** Plans a FIFO allocation of qty over the given (already ordered) batches. */
function allocate(batches, qty) {
  const plan = [];
  let left = r3(qty);
  for (const b of batches) {
    if (left <= 0) break;
    const take = r3(Math.min(b.remaining_quantity, left));
    if (take <= 0) continue;
    plan.push({ batch: b, quantity: take, unitCost: b.unit_price });
    left = r3(left - take);
  }
  if (left > 0) return null;
  return plan;
}

/** Applies an allocation plan: reduces remaining quantities and marks depleted batches. */
function draw(db, plan) {
  const sel = db.prepare('SELECT remaining_quantity FROM batches WHERE batch_id = ?');
  const upd = db.prepare('UPDATE batches SET remaining_quantity = ?, batch_status = ? WHERE batch_id = ?');
  for (const a of plan) {
    const rem = r3(sel.get(a.batch.batch_id).remaining_quantity - a.quantity);
    if (rem < 0) fail('INSUFFICIENT_STOCK', `Batch ${a.batch.batch_id} does not have enough remaining quantity.`);
    upd.run(rem, rem <= 0 ? 'DEPLETED' : 'ACTIVE', a.batch.batch_id);
  }
}

function cost(plan) {
  return plan.reduce((s, a) => s + a.quantity * a.unitCost, 0);
}

function create(db, b) {
  const id = nextId(db, 'BAT');
  db.prepare(`INSERT INTO batches(batch_id, item_id, purchase_id, purchase_date, initial_quantity, remaining_quantity,
              unit_price, expiration_date, supplier_id, batch_status, source, created_at)
              VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    id, b.itemId, b.purchaseId || null, b.date, r3(b.quantity), r3(b.quantity), r4(b.unitPrice || 0),
    b.expirationDate || null, b.supplierId || null, 'ACTIVE', b.source || 'PURCHASE', nowStamp());
  return id;
}

/** Last known unit price (latest purchase batch with a price). */
function lastUnitPrice(db, itemId) {
  const r = db.prepare(`SELECT unit_price FROM batches WHERE item_id = ? AND unit_price > 0
                        ORDER BY (source = 'PURCHASE') DESC, purchase_date DESC, batch_id DESC LIMIT 1`).get(itemId);
  return r ? r.unit_price : 0;
}

function listForItem(db, itemId) {
  return db.prepare(`SELECT b.*, s.supplier_name FROM batches b LEFT JOIN suppliers s ON s.supplier_id = b.supplier_id
                     WHERE b.item_id = ? ${FIFO_ORDER.replace(/purchase_date/g, 'b.purchase_date').replace('batch_id', 'b.batch_id')}`).all(itemId);
}

module.exports = { FIFO_ORDER, isExpired, eligible, sumRemaining, allocate, draw, cost, create, lastUnitPrice, listForItem };
