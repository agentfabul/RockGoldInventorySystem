'use strict';
/** Version 1: full schema. */
module.exports = {
  version: 1,
  name: 'initial schema',
  up(db) {
    db.exec(`
      CREATE TABLE sequences (
        name  TEXT PRIMARY KEY,
        value INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE categories (
        category_id   TEXT PRIMARY KEY,
        category_name TEXT NOT NULL UNIQUE COLLATE NOCASE,
        description   TEXT NOT NULL DEFAULT '',
        status        TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','INACTIVE'))
      );

      CREATE TABLE suppliers (
        supplier_id    TEXT PRIMARY KEY,
        supplier_name  TEXT NOT NULL,
        contact_person TEXT NOT NULL DEFAULT '',
        contact_number TEXT NOT NULL DEFAULT '',
        email          TEXT NOT NULL DEFAULT '',
        address        TEXT NOT NULL DEFAULT '',
        remarks        TEXT NOT NULL DEFAULT '',
        status         TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','INACTIVE')),
        created_at     TEXT NOT NULL
      );
      CREATE UNIQUE INDEX ux_suppliers_name ON suppliers(supplier_name COLLATE NOCASE);

      CREATE TABLE items (
        item_id       TEXT PRIMARY KEY,
        item_name     TEXT NOT NULL UNIQUE COLLATE NOCASE,
        name_key      TEXT NOT NULL UNIQUE,
        category_id   TEXT NOT NULL REFERENCES categories(category_id),
        unit          TEXT NOT NULL,
        minimum_stock REAL NOT NULL DEFAULT 0 CHECK (minimum_stock >= 0),
        description   TEXT NOT NULL DEFAULT '',
        date_created  TEXT NOT NULL,
        status        TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','INACTIVE')),
        created_by    TEXT NOT NULL,
        updated_at    TEXT NOT NULL
      );
      CREATE INDEX ix_items_category ON items(category_id);

      CREATE TABLE purchases (
        purchase_id      TEXT PRIMARY KEY,
        purchase_date    TEXT NOT NULL,
        supplier_id      TEXT NOT NULL REFERENCES suppliers(supplier_id),
        reference_number TEXT NOT NULL DEFAULT '',
        total_amount     REAL NOT NULL DEFAULT 0,
        entry_type       TEXT NOT NULL,
        recorded_by      TEXT NOT NULL,
        remarks          TEXT NOT NULL DEFAULT '',
        timestamp        TEXT NOT NULL
      );
      CREATE INDEX ix_purchases_date ON purchases(purchase_date);
      CREATE INDEX ix_purchases_supplier ON purchases(supplier_id);

      CREATE TABLE batches (
        batch_id           TEXT PRIMARY KEY,
        item_id            TEXT NOT NULL REFERENCES items(item_id),
        purchase_id        TEXT REFERENCES purchases(purchase_id),
        purchase_date      TEXT NOT NULL,
        initial_quantity   REAL NOT NULL CHECK (initial_quantity > 0),
        remaining_quantity REAL NOT NULL CHECK (remaining_quantity >= 0),
        unit_price         REAL NOT NULL DEFAULT 0 CHECK (unit_price >= 0),
        expiration_date    TEXT,
        supplier_id        TEXT REFERENCES suppliers(supplier_id),
        batch_status       TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (batch_status IN ('ACTIVE','DEPLETED')),
        source             TEXT NOT NULL DEFAULT 'PURCHASE',
        created_at         TEXT NOT NULL,
        CHECK (remaining_quantity <= initial_quantity + 0.0000001)
      );
      CREATE INDEX ix_batches_item ON batches(item_id, purchase_date, batch_id);
      CREATE INDEX ix_batches_expiry ON batches(expiration_date);

      CREATE TABLE purchase_details (
        purchase_detail_id TEXT PRIMARY KEY,
        purchase_id        TEXT NOT NULL REFERENCES purchases(purchase_id),
        item_id            TEXT NOT NULL REFERENCES items(item_id),
        batch_id           TEXT NOT NULL REFERENCES batches(batch_id),
        stock_type         TEXT NOT NULL,
        quantity           REAL NOT NULL CHECK (quantity > 0),
        unit               TEXT NOT NULL,
        unit_price         REAL NOT NULL CHECK (unit_price >= 0),
        total_cost         REAL NOT NULL CHECK (total_cost >= 0),
        expiration_date    TEXT
      );
      CREATE INDEX ix_pd_purchase ON purchase_details(purchase_id);
      CREATE INDEX ix_pd_item ON purchase_details(item_id);

      CREATE TABLE transactions (
        transaction_id   TEXT PRIMARY KEY,
        date             TEXT NOT NULL,
        item_id          TEXT NOT NULL REFERENCES items(item_id),
        item_name        TEXT NOT NULL,
        transaction_type TEXT NOT NULL CHECK (transaction_type IN ('INITIAL STOCK','ADDITIONAL STOCK',
                           'NEW ITEM REGISTRATION','STOCK OUT','ADJUSTMENT IN','ADJUSTMENT OUT','MONTHLY CLOSING')),
        quantity         REAL NOT NULL CHECK (quantity >= 0),
        amount           REAL NOT NULL DEFAULT 0,
        previous_balance REAL NOT NULL,
        new_balance      REAL NOT NULL,
        batch_ids        TEXT NOT NULL DEFAULT '',
        reference_number TEXT NOT NULL DEFAULT '',
        recorded_by      TEXT NOT NULL,
        remarks          TEXT NOT NULL DEFAULT '',
        request_id       TEXT,
        timestamp        TEXT NOT NULL
      );
      CREATE INDEX ix_txn_date ON transactions(date);
      CREATE INDEX ix_txn_item ON transactions(item_id, date);
      CREATE INDEX ix_txn_type ON transactions(transaction_type, date);

      CREATE TABLE stock_in (
        transaction_id   TEXT PRIMARY KEY REFERENCES transactions(transaction_id),
        purchase_id      TEXT NOT NULL REFERENCES purchases(purchase_id),
        item_id          TEXT NOT NULL REFERENCES items(item_id),
        batch_id         TEXT NOT NULL REFERENCES batches(batch_id),
        stock_type       TEXT NOT NULL CHECK (stock_type IN ('INITIAL','ADDITIONAL','NEW_ITEM')),
        purchase_date    TEXT NOT NULL,
        quantity_added   REAL NOT NULL CHECK (quantity_added > 0),
        unit_price       REAL NOT NULL,
        total_cost       REAL NOT NULL,
        supplier_id      TEXT NOT NULL REFERENCES suppliers(supplier_id),
        expiration_date  TEXT,
        reference_number TEXT NOT NULL DEFAULT '',
        remarks          TEXT NOT NULL DEFAULT '',
        recorded_by      TEXT NOT NULL
      );
      CREATE INDEX ix_stockin_item ON stock_in(item_id, purchase_date);
      CREATE INDEX ix_stockin_date ON stock_in(purchase_date);

      CREATE TABLE stock_out (
        id               INTEGER PRIMARY KEY AUTOINCREMENT,
        transaction_id   TEXT NOT NULL REFERENCES transactions(transaction_id),
        item_id          TEXT NOT NULL REFERENCES items(item_id),
        batch_id         TEXT NOT NULL REFERENCES batches(batch_id),
        consumption_date TEXT NOT NULL,
        quantity_used    REAL NOT NULL CHECK (quantity_used > 0),
        unit_cost        REAL NOT NULL DEFAULT 0,
        purpose          TEXT NOT NULL DEFAULT '',
        recorded_by      TEXT NOT NULL,
        remarks          TEXT NOT NULL DEFAULT ''
      );
      CREATE INDEX ix_stockout_item ON stock_out(item_id, consumption_date);
      CREATE INDEX ix_stockout_date ON stock_out(consumption_date);
      CREATE INDEX ix_stockout_txn ON stock_out(transaction_id);

      CREATE TABLE adjustments (
        adjustment_id    TEXT PRIMARY KEY,
        date             TEXT NOT NULL,
        item_id          TEXT NOT NULL REFERENCES items(item_id),
        adjustment_type  TEXT NOT NULL,
        direction        TEXT NOT NULL CHECK (direction IN ('INCREASE','DECREASE')),
        quantity         REAL NOT NULL CHECK (quantity > 0),
        counted_quantity REAL,
        amount           REAL NOT NULL DEFAULT 0,
        reason           TEXT NOT NULL,
        recorded_by      TEXT NOT NULL,
        remarks          TEXT NOT NULL DEFAULT '',
        transaction_id   TEXT NOT NULL REFERENCES transactions(transaction_id),
        batch_ids        TEXT NOT NULL DEFAULT '',
        timestamp        TEXT NOT NULL
      );
      CREATE INDEX ix_adj_item ON adjustments(item_id, date);
      CREATE INDEX ix_adj_date ON adjustments(date);

      CREATE TABLE adjustment_details (
        id            INTEGER PRIMARY KEY AUTOINCREMENT,
        adjustment_id TEXT NOT NULL REFERENCES adjustments(adjustment_id),
        batch_id      TEXT NOT NULL REFERENCES batches(batch_id),
        quantity      REAL NOT NULL CHECK (quantity > 0),
        unit_cost     REAL NOT NULL DEFAULT 0
      );
      CREATE INDEX ix_adjd_adj ON adjustment_details(adjustment_id);

      CREATE TABLE monthly_periods (
        period_id     INTEGER PRIMARY KEY AUTOINCREMENT,
        month         INTEGER NOT NULL,
        year          INTEGER NOT NULL,
        status        TEXT NOT NULL CHECK (status IN ('CLOSED','REOPENED')),
        closed_at     TEXT NOT NULL,
        closed_by     TEXT NOT NULL,
        reopened_at   TEXT,
        reopened_by   TEXT,
        reopen_reason TEXT,
        totals_json   TEXT NOT NULL DEFAULT '{}'
      );
      CREATE INDEX ix_periods_ym ON monthly_periods(year, month, status);

      CREATE TABLE inventory_monthly (
        record_id        INTEGER PRIMARY KEY AUTOINCREMENT,
        period_id        INTEGER NOT NULL REFERENCES monthly_periods(period_id),
        item_id          TEXT NOT NULL REFERENCES items(item_id),
        month            INTEGER NOT NULL,
        year             INTEGER NOT NULL,
        beginning_stock  REAL NOT NULL,
        initial_stock    REAL NOT NULL,
        additional_stock REAL NOT NULL,
        total_stock_out  REAL NOT NULL,
        adjustment_in    REAL NOT NULL,
        adjustment_out   REAL NOT NULL,
        ending_stock     REAL NOT NULL,
        purchase_cost    REAL NOT NULL DEFAULT 0,
        consumption_cost REAL NOT NULL DEFAULT 0,
        closing_date     TEXT NOT NULL,
        closing_status   TEXT NOT NULL CHECK (closing_status IN ('CLOSED','SUPERSEDED')),
        closed_by        TEXT NOT NULL
      );
      CREATE INDEX ix_im_period ON inventory_monthly(year, month, closing_status);
      CREATE INDEX ix_im_item ON inventory_monthly(item_id);

      CREATE TABLE users (
        user_id             TEXT PRIMARY KEY,
        full_name           TEXT NOT NULL,
        username            TEXT NOT NULL UNIQUE COLLATE NOCASE,
        role                TEXT NOT NULL CHECK (role IN ('ADMIN','STAFF')),
        status              TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','INACTIVE')),
        password_hash       TEXT NOT NULL,
        failed_attempts     INTEGER NOT NULL DEFAULT 0,
        locked_until        TEXT,
        last_login          TEXT,
        date_created        TEXT NOT NULL,
        password_changed_at TEXT
      );

      CREATE TABLE settings (
        setting_id    TEXT PRIMARY KEY,
        setting_value TEXT NOT NULL DEFAULT ''
      );

      CREATE TABLE requests (
        request_id  TEXT PRIMARY KEY,
        action      TEXT NOT NULL,
        user        TEXT NOT NULL,
        timestamp   TEXT NOT NULL,
        result_json TEXT NOT NULL
      );

      CREATE TABLE audit_log (
        log_id    INTEGER PRIMARY KEY AUTOINCREMENT,
        timestamp TEXT NOT NULL,
        user      TEXT NOT NULL,
        action    TEXT NOT NULL,
        entity    TEXT NOT NULL DEFAULT '',
        entity_id TEXT NOT NULL DEFAULT '',
        details   TEXT NOT NULL DEFAULT ''
      );
      CREATE INDEX ix_audit_ts ON audit_log(timestamp);

      -- Append-only ledger: the database itself refuses edits and deletes.
      CREATE TRIGGER trg_txn_no_update BEFORE UPDATE ON transactions
      BEGIN SELECT RAISE(ABORT, 'Ledger transactions are append-only'); END;
      CREATE TRIGGER trg_txn_no_delete BEFORE DELETE ON transactions
      BEGIN SELECT RAISE(ABORT, 'Ledger transactions are append-only'); END;
      CREATE TRIGGER trg_stockin_no_update BEFORE UPDATE ON stock_in
      BEGIN SELECT RAISE(ABORT, 'Stock-in records are append-only'); END;
      CREATE TRIGGER trg_stockin_no_delete BEFORE DELETE ON stock_in
      BEGIN SELECT RAISE(ABORT, 'Stock-in records are append-only'); END;
      CREATE TRIGGER trg_stockout_no_update BEFORE UPDATE ON stock_out
      BEGIN SELECT RAISE(ABORT, 'Stock-out records are append-only'); END;
      CREATE TRIGGER trg_stockout_no_delete BEFORE DELETE ON stock_out
      BEGIN SELECT RAISE(ABORT, 'Stock-out records are append-only'); END;
      CREATE TRIGGER trg_adj_no_update BEFORE UPDATE ON adjustments
      BEGIN SELECT RAISE(ABORT, 'Adjustments are append-only'); END;
      CREATE TRIGGER trg_adj_no_delete BEFORE DELETE ON adjustments
      BEGIN SELECT RAISE(ABORT, 'Adjustments are append-only'); END;
      CREATE TRIGGER trg_batch_no_delete BEFORE DELETE ON batches
      BEGIN SELECT RAISE(ABORT, 'Batches are never deleted'); END;
      CREATE TRIGGER trg_audit_no_update BEFORE UPDATE ON audit_log
      BEGIN SELECT RAISE(ABORT, 'Audit log is append-only'); END;
      CREATE TRIGGER trg_audit_no_delete BEFORE DELETE ON audit_log
      BEGIN SELECT RAISE(ABORT, 'Audit log is append-only'); END;
    `);
  }
};
