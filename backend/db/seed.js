'use strict';
/**
 * Seeds reference data that must always exist. Idempotent: only adds what is missing.
 * No users and no default passwords are created; the first administrator is
 * created by the first-run setup wizard.
 */
const { DEFAULT_CATEGORIES, WAREHOUSE_DEFAULT_CATEGORIES, DEFAULT_SUPPLIER, DEFAULT_SETTINGS, SITES } = require('../services/constants');
const { nextId, nowStamp } = require('../services/util');

/** Default categories per site (warehouse categories are shown as "sections"). */
const SITE_CATEGORIES = { [SITES.CANTEEN]: DEFAULT_CATEGORIES, [SITES.WAREHOUSE]: WAREHOUSE_DEFAULT_CATEGORIES };

function run(db) {
  db.transaction(() => {
    const ins = db.prepare('INSERT INTO categories(category_id, site, category_name, description, status) VALUES (?,?,?,?,?)');
    for (const [site, names] of Object.entries(SITE_CATEGORIES)) {
      if (db.prepare('SELECT 1 FROM categories WHERE site = ? LIMIT 1').get(site)) continue;
      for (const name of names) ins.run(nextId(db, 'CAT'), site, name, '', 'ACTIVE');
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
