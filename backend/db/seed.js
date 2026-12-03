'use strict';
/**
 * Seeds reference data that must always exist. Idempotent: only adds what is missing.
 * No users and no default passwords are created; the first administrator is
 * created by the first-run setup wizard.
 */
const { DEFAULT_CATEGORIES, DEFAULT_SUPPLIER, DEFAULT_SETTINGS } = require('../services/constants');
const { nextId, nowStamp } = require('../services/util');

function run(db) {
  db.transaction(() => {
    const hasCat = db.prepare('SELECT 1 FROM categories LIMIT 1').get();
    if (!hasCat) {
      const ins = db.prepare('INSERT INTO categories(category_id, category_name, description, status) VALUES (?,?,?,?)');
      for (const name of DEFAULT_CATEGORIES) ins.run(nextId(db, 'CAT'), name, '', 'ACTIVE');
    }
    const hasSup = db.prepare('SELECT 1 FROM suppliers LIMIT 1').get();
    if (!hasSup) {
      db.prepare(`INSERT INTO suppliers(supplier_id, supplier_name, remarks, status, created_at)
                  VALUES (?,?,?,?,?)`).run(nextId(db, 'SUP'), DEFAULT_SUPPLIER, 'Default supplier for market / walk-in purchases', 'ACTIVE', nowStamp());
    }
    const insSet = db.prepare('INSERT OR IGNORE INTO settings(setting_id, setting_value) VALUES (?, ?)');
    for (const [key, [def]] of Object.entries(DEFAULT_SETTINGS)) insSet.run(key, def);
  })();
}

module.exports = { run };
