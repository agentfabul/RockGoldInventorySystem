'use strict';
/**
 * Permanent item delete ("purge"): removes items together with all of their history.
 *
 * History tables are append-only; their no-delete triggers (migration 003) only let a
 * row go while its item is listed in item_delete_allow. purgeItems fills that table,
 * deletes every dependent row in foreign-key order, deletes the items and empties the
 * table again, all inside one savepoint, so a failure anywhere rolls the whole purge back.
 *
 * The caller is responsible for permission and site checks and for the audit_log entry;
 * this module only takes item ids. audit_log is never touched.
 */
const { fail, r2 } = require('./util');

/** Every table that references items(item_id), directly or through a batch/adjustment. Checked by tests. */
const COVERED_TABLES = [
  'adjustment_details', 'adjustments', 'stock_out', 'stock_in', 'purchase_details',
  'transactions', 'batches', 'inventory_monthly', 'purchases', 'items'
];

/**
 * Permanently deletes the given items and every row that belongs to them.
 * Runs synchronously; nests inside the caller's transaction as a savepoint.
 * Unknown ids are ignored (they count as 0 items).
 * @param {import('better-sqlite3').Database} db
 * @param {string[]} itemIds
 * @returns {{ items: number, rows: Object<string, number>, purchases: { removed: string[], reduced: string[] } }}
 * purchases: ids of purchase headers deleted (no lines left) or whose total was reduced (for the audit entry).
 */
function purgeItems(db, itemIds) {
  if (!Array.isArray(itemIds)) fail('VALIDATION', 'Item ids must be a list.');
  const ids = [...new Set(itemIds)];
  if (ids.some((id) => typeof id !== 'string' || !id.trim())) fail('VALIDATION', 'Every item id must be a non-empty text value.');
  const rows = Object.fromEntries(COVERED_TABLES.filter((t) => t !== 'items').map((t) => [t, 0]));
  const purchases = { removed: [], reduced: [] };
  if (!ids.length) return { items: 0, rows, purchases };

  return db.transaction(() => {
    db.prepare('DELETE FROM item_delete_allow').run();
    const allow = db.prepare('INSERT OR IGNORE INTO item_delete_allow(item_id) VALUES (?)');
    for (const id of ids) allow.run(id);

    // Purchases touched by these items, and how much of each purchase's total the purged lines account for.
    const touched = db.prepare(`
      SELECT p.purchase_id,
             COALESCE((SELECT SUM(d.total_cost) FROM purchase_details d
                       WHERE d.purchase_id = p.purchase_id AND d.item_id IN (SELECT item_id FROM item_delete_allow)), 0) AS purged_cost
      FROM purchases p
      WHERE p.purchase_id IN (SELECT purchase_id FROM purchase_details WHERE item_id IN (SELECT item_id FROM item_delete_allow))
         OR p.purchase_id IN (SELECT purchase_id FROM batches WHERE item_id IN (SELECT item_id FROM item_delete_allow) AND purchase_id IS NOT NULL)
         OR p.purchase_id IN (SELECT purchase_id FROM stock_in WHERE item_id IN (SELECT item_id FROM item_delete_allow))`).all();

    // Children before parents (foreign keys are immediate).
    rows.adjustment_details = db.prepare(`
      DELETE FROM adjustment_details
      WHERE adjustment_id IN (SELECT adjustment_id FROM adjustments WHERE item_id IN (SELECT item_id FROM item_delete_allow))
         OR batch_id IN (SELECT batch_id FROM batches WHERE item_id IN (SELECT item_id FROM item_delete_allow))`).run().changes;
    rows.adjustments = db.prepare(`DELETE FROM adjustments WHERE item_id IN (SELECT item_id FROM item_delete_allow)`).run().changes;
    rows.stock_out = db.prepare(`DELETE FROM stock_out WHERE item_id IN (SELECT item_id FROM item_delete_allow)`).run().changes;
    rows.stock_in = db.prepare(`DELETE FROM stock_in WHERE item_id IN (SELECT item_id FROM item_delete_allow)`).run().changes;
    rows.purchase_details = db.prepare(`
      DELETE FROM purchase_details
      WHERE item_id IN (SELECT item_id FROM item_delete_allow) OR batch_id IN (SELECT batch_id FROM batches WHERE item_id IN (SELECT item_id FROM item_delete_allow))`).run().changes;
    rows.transactions = db.prepare(`DELETE FROM transactions WHERE item_id IN (SELECT item_id FROM item_delete_allow)`).run().changes;
    rows.batches = db.prepare(`DELETE FROM batches WHERE item_id IN (SELECT item_id FROM item_delete_allow)`).run().changes;
    rows.inventory_monthly = db.prepare(`DELETE FROM inventory_monthly WHERE item_id IN (SELECT item_id FROM item_delete_allow)`).run().changes;

    // Purchase headers: drop the ones left with no lines; reduce the total of the others.
    const orphan = db.prepare(`
      DELETE FROM purchases WHERE purchase_id = ?
        AND NOT EXISTS (SELECT 1 FROM purchase_details WHERE purchase_id = ?)
        AND NOT EXISTS (SELECT 1 FROM batches WHERE purchase_id = ?)
        AND NOT EXISTS (SELECT 1 FROM stock_in WHERE purchase_id = ?)`);
    const reduce = db.prepare('UPDATE purchases SET total_amount = ? WHERE purchase_id = ?');
    const totalOf = db.prepare('SELECT total_amount FROM purchases WHERE purchase_id = ?');
    for (const p of touched) {
      const removed = orphan.run(p.purchase_id, p.purchase_id, p.purchase_id, p.purchase_id).changes;
      rows.purchases += removed;
      if (removed) purchases.removed.push(p.purchase_id);
      else if (p.purged_cost) {
        const cur = totalOf.get(p.purchase_id).total_amount;
        reduce.run(Math.max(0, r2(cur - p.purged_cost)), p.purchase_id);
        purchases.reduced.push(p.purchase_id);
      }
    }

    const items = db.prepare(`DELETE FROM items WHERE item_id IN (SELECT item_id FROM item_delete_allow)`).run().changes;
    db.prepare('DELETE FROM item_delete_allow').run();
    return { items, rows, purchases };
  })();
}

module.exports = { purgeItems, COVERED_TABLES };
