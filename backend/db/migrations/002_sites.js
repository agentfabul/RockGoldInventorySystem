'use strict';
/**
 * Version 2: canteen + warehouse sites and the WAREHOUSE_STAFF role.
 *
 * - users:      role CHECK gains WAREHOUSE_STAFF                       (table rebuild)
 * - categories: + site; category names unique per site                 (table rebuild)
 * - items:      + site; item names / name keys unique per site         (table rebuild)
 * - purchases, monthly_periods: + site
 * - stock_out:  + issued_to (required for warehouse stock out)
 * - triggers:   an item's site never changes; an item's category is on the same site
 *
 * Existing data is all canteen data, so every existing row gets site = 'CANTEEN'.
 * SQLite cannot change column constraints in place, so tables are rebuilt with the
 * documented procedure (create new → copy → drop → rename). That needs foreign keys
 * OFF; the runner turns them off and runs PRAGMA foreign_key_check before committing.
 */
const SITE_COL = `site TEXT NOT NULL DEFAULT 'CANTEEN' CHECK (site IN ('CANTEEN','WAREHOUSE'))`;

module.exports = {
  version: 2,
  name: 'canteen and warehouse sites',
  foreignKeysOff: true,
  up(db) {
    db.exec(`
      -- users: new role -------------------------------------------------------
      CREATE TABLE users_new (
        user_id             TEXT PRIMARY KEY,
        full_name           TEXT NOT NULL,
        username            TEXT NOT NULL UNIQUE COLLATE NOCASE,
        role                TEXT NOT NULL CHECK (role IN ('ADMIN','STAFF','WAREHOUSE_STAFF')),
        status              TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','INACTIVE')),
        password_hash       TEXT NOT NULL,
        failed_attempts     INTEGER NOT NULL DEFAULT 0,
        locked_until        TEXT,
        last_login          TEXT,
        date_created        TEXT NOT NULL,
        password_changed_at TEXT
      );
      INSERT INTO users_new(user_id, full_name, username, role, status, password_hash, failed_attempts, locked_until, last_login, date_created, password_changed_at)
        SELECT user_id, full_name, username, role, status, password_hash, failed_attempts, locked_until, last_login, date_created, password_changed_at FROM users;
      DROP TABLE users;
      ALTER TABLE users_new RENAME TO users;

      -- categories: per site --------------------------------------------------
      CREATE TABLE categories_new (
        category_id   TEXT PRIMARY KEY,
        ${SITE_COL},
        category_name TEXT NOT NULL COLLATE NOCASE,
        description   TEXT NOT NULL DEFAULT '',
        status        TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','INACTIVE')),
        UNIQUE (site, category_name)
      );
      INSERT INTO categories_new(category_id, site, category_name, description, status)
        SELECT category_id, 'CANTEEN', category_name, description, status FROM categories;
      DROP TABLE categories;
      ALTER TABLE categories_new RENAME TO categories;

      -- items: per site -------------------------------------------------------
      CREATE TABLE items_new (
        item_id       TEXT PRIMARY KEY,
        ${SITE_COL},
        item_name     TEXT NOT NULL COLLATE NOCASE,
        name_key      TEXT NOT NULL,
        category_id   TEXT NOT NULL REFERENCES categories(category_id),
        unit          TEXT NOT NULL,
        minimum_stock REAL NOT NULL DEFAULT 0 CHECK (minimum_stock >= 0),
        description   TEXT NOT NULL DEFAULT '',
        date_created  TEXT NOT NULL,
        status        TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','INACTIVE')),
        created_by    TEXT NOT NULL,
        updated_at    TEXT NOT NULL,
        UNIQUE (site, item_name),
        UNIQUE (site, name_key)
      );
      INSERT INTO items_new(item_id, site, item_name, name_key, category_id, unit, minimum_stock, description, date_created, status, created_by, updated_at)
        SELECT item_id, 'CANTEEN', item_name, name_key, category_id, unit, minimum_stock, description, date_created, status, created_by, updated_at FROM items;
      DROP TABLE items;
      ALTER TABLE items_new RENAME TO items;
      CREATE INDEX ix_items_category ON items(category_id);
      CREATE INDEX ix_items_site ON items(site, item_id);

      -- headers that have no item column --------------------------------------
      ALTER TABLE purchases ADD COLUMN ${SITE_COL};
      CREATE INDEX ix_purchases_site_date ON purchases(site, purchase_date);
      ALTER TABLE monthly_periods ADD COLUMN ${SITE_COL};
      CREATE INDEX ix_periods_site_ym ON monthly_periods(site, year, month, status);

      -- warehouse stock out: who/what the stock was issued to -----------------
      ALTER TABLE stock_out ADD COLUMN issued_to TEXT NOT NULL DEFAULT '';

      -- integrity rules enforced by the database itself -----------------------
      CREATE TRIGGER trg_items_site_locked BEFORE UPDATE OF site ON items
      WHEN NEW.site IS NOT OLD.site
      BEGIN SELECT RAISE(ABORT, 'An item cannot be moved to another site'); END;

      CREATE TRIGGER trg_categories_site_locked BEFORE UPDATE OF site ON categories
      WHEN NEW.site IS NOT OLD.site
      BEGIN SELECT RAISE(ABORT, 'A category cannot be moved to another site'); END;

      CREATE TRIGGER trg_items_category_site_ins BEFORE INSERT ON items
      WHEN (SELECT site FROM categories WHERE category_id = NEW.category_id) IS NOT NEW.site
      BEGIN SELECT RAISE(ABORT, 'Item category belongs to another site'); END;

      CREATE TRIGGER trg_items_category_site_upd BEFORE UPDATE OF category_id ON items
      WHEN (SELECT site FROM categories WHERE category_id = NEW.category_id) IS NOT NEW.site
      BEGIN SELECT RAISE(ABORT, 'Item category belongs to another site'); END;
    `);
  }
};
