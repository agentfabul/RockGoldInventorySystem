'use strict';
/**
 * Version 3: admins can permanently delete an item together with all of its history.
 *
 * History tables stay append-only. The no-delete triggers from version 1 are recreated
 * with one exception: a row may be deleted while its item is listed in item_delete_allow.
 * Only backend/services/itemPurge.js fills that table, inside a transaction, and empties
 * it again before the transaction commits, so outside a purge the table is always empty
 * and every DELETE on history is refused exactly as before.
 *
 * item_delete_allow has no site column: it holds item ids only and joins to items(site).
 * The no-UPDATE triggers and the audit_log triggers are not touched.
 */
module.exports = {
  version: 3,
  name: 'permanent item delete',
  up(db) {
    db.exec(`
      CREATE TABLE item_delete_allow (
        item_id TEXT PRIMARY KEY
      );

      DROP TRIGGER trg_txn_no_delete;
      CREATE TRIGGER trg_txn_no_delete BEFORE DELETE ON transactions
      WHEN NOT EXISTS (SELECT 1 FROM item_delete_allow a WHERE a.item_id = OLD.item_id)
      BEGIN SELECT RAISE(ABORT, 'Ledger transactions are append-only'); END;

      DROP TRIGGER trg_stockin_no_delete;
      CREATE TRIGGER trg_stockin_no_delete BEFORE DELETE ON stock_in
      WHEN NOT EXISTS (SELECT 1 FROM item_delete_allow a WHERE a.item_id = OLD.item_id)
      BEGIN SELECT RAISE(ABORT, 'Stock-in records are append-only'); END;

      DROP TRIGGER trg_stockout_no_delete;
      CREATE TRIGGER trg_stockout_no_delete BEFORE DELETE ON stock_out
      WHEN NOT EXISTS (SELECT 1 FROM item_delete_allow a WHERE a.item_id = OLD.item_id)
      BEGIN SELECT RAISE(ABORT, 'Stock-out records are append-only'); END;

      DROP TRIGGER trg_adj_no_delete;
      CREATE TRIGGER trg_adj_no_delete BEFORE DELETE ON adjustments
      WHEN NOT EXISTS (SELECT 1 FROM item_delete_allow a WHERE a.item_id = OLD.item_id)
      BEGIN SELECT RAISE(ABORT, 'Adjustments are append-only'); END;

      DROP TRIGGER trg_batch_no_delete;
      CREATE TRIGGER trg_batch_no_delete BEFORE DELETE ON batches
      WHEN NOT EXISTS (SELECT 1 FROM item_delete_allow a WHERE a.item_id = OLD.item_id)
      BEGIN SELECT RAISE(ABORT, 'Batches are never deleted'); END;
    `);
  }
};
