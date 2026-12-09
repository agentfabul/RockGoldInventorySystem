'use strict';
/* Schema upgrades (v1 → v2 sites, v2 → v3 permanent item delete) on an existing database keep every row and every reference. */
const { test, describe, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const Database = require('better-sqlite3');
const { tempDir } = require('../helpers');
const connection = require('../../backend/db/connection');
const v1 = require('../../backend/db/migrations/001_initial');
const v2 = require('../../backend/db/migrations/002_sites');

/** A version-1 database with one of everything, written with raw SQL (as the old app stored it). */
function makeV1(file) {
  const db = new Database(file);
  db.pragma('foreign_keys = ON');
  db.exec('CREATE TABLE schema_version (version INTEGER NOT NULL)');
  v1.up(db);
  db.prepare('INSERT INTO schema_version VALUES (1)').run();
  const ts = '2026-11-30 10:00:00';
  db.exec(`
    INSERT INTO sequences VALUES ('CAT',1),('SUP',1),('ITM',1),('PUR',1),('BAT',1),('PDT',1),('TXN',3),('ADJ',1),('USR',2);
    INSERT INTO categories VALUES ('CAT-001','Cleaning Supplies','','ACTIVE');
    INSERT INTO suppliers(supplier_id, supplier_name, created_at) VALUES ('SUP-001','Market','${ts}');
    INSERT INTO items VALUES ('ITM-00001','Garbage Bag Large','garbage bag large','CAT-001','pcs',10,'','2026-11-01','ACTIVE','Ada','${ts}');
    INSERT INTO purchases VALUES ('PUR-001','2026-11-01','SUP-001','INV-1',500,'INITIAL','Ada','','${ts}');
    INSERT INTO batches VALUES ('BAT-000001','ITM-00001','PUR-001','2026-11-01',100,70,5,NULL,'SUP-001','ACTIVE','PURCHASE','${ts}');
    INSERT INTO purchase_details VALUES ('PDT-001','PUR-001','ITM-00001','BAT-000001','INITIAL',100,'pcs',5,500,NULL);
    INSERT INTO transactions VALUES ('TXN-0000001','2026-11-01','ITM-00001','Garbage Bag Large','INITIAL STOCK',100,500,0,100,'BAT-000001','INV-1','Ada','',NULL,'${ts}');
    INSERT INTO transactions VALUES ('TXN-0000002','2026-11-05','ITM-00001','Garbage Bag Large','STOCK OUT',20,100,100,80,'BAT-000001','','Ada','Cleaning',NULL,'${ts}');
    INSERT INTO transactions VALUES ('TXN-0000003','2026-11-06','ITM-00001','Garbage Bag Large','ADJUSTMENT OUT',10,50,80,70,'BAT-000001','ADJ-001','Ada','Damaged',NULL,'${ts}');
    INSERT INTO stock_in VALUES ('TXN-0000001','PUR-001','ITM-00001','BAT-000001','INITIAL','2026-11-01',100,5,500,'SUP-001',NULL,'INV-1','','Ada');
    INSERT INTO stock_out(transaction_id, item_id, batch_id, consumption_date, quantity_used, unit_cost, purpose, recorded_by, remarks)
      VALUES ('TXN-0000002','ITM-00001','BAT-000001','2026-11-05',20,5,'Cleaning','Ada','');
    INSERT INTO adjustments VALUES ('ADJ-001','2026-11-06','ITM-00001','Damaged','DECREASE',10,NULL,50,'Torn','Ada','','TXN-0000003','BAT-000001','${ts}');
    INSERT INTO adjustment_details(adjustment_id, batch_id, quantity, unit_cost) VALUES ('ADJ-001','BAT-000001',10,5);
    INSERT INTO monthly_periods(month, year, status, closed_at, closed_by) VALUES (11, 2026, 'CLOSED', '${ts}', 'Ada');
    INSERT INTO inventory_monthly(period_id, item_id, month, year, beginning_stock, initial_stock, additional_stock, total_stock_out,
      adjustment_in, adjustment_out, ending_stock, closing_date, closing_status, closed_by) VALUES (1,'ITM-00001',11,2026,0,100,0,20,0,10,70,'${ts}','CLOSED','Ada');
    INSERT INTO users(user_id, full_name, username, role, password_hash, date_created) VALUES ('USR-001','Ada','admin','ADMIN','x','${ts}');
    INSERT INTO users(user_id, full_name, username, role, password_hash, date_created) VALUES ('USR-002','Sam','staff','STAFF','x','${ts}');
  `);
  const tables = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`).all().map((r) => r.name);
  const counts = Object.fromEntries(tables.map((t) => [t, db.prepare(`SELECT COUNT(*) c FROM ${t}`).get().c]));
  db.close();
  return counts;
}

describe('Schema migration v1 → v2 (canteen + warehouse sites)', () => {
  const dir = tempDir();
  after(() => { connection.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  test('keeps all data, marks it CANTEEN, and keeps every rule working', () => {
    const file = path.join(dir, 'v1.db');
    const before = makeV1(file);
    const db = connection.open(file);
    assert.equal(db.prepare('SELECT MAX(version) v FROM schema_version').get().v, connection.latestVersion());
    for (const [t, n] of Object.entries(before)) {
      if (['schema_version', 'categories', 'settings'].includes(t)) continue; // seed adds rows here
      assert.equal(db.prepare(`SELECT COUNT(*) c FROM ${t}`).get().c, n, `row count of ${t}`);
    }
    assert.equal(db.prepare(`SELECT COUNT(*) c FROM categories WHERE site = 'CANTEEN'`).get().c, 1);
    assert.equal(db.prepare(`SELECT COUNT(*) c FROM categories WHERE site = 'WAREHOUSE'`).get().c, 2, 'warehouse sections seeded');
    assert.equal(db.prepare(`SELECT site FROM items`).get().site, 'CANTEEN');
    assert.equal(db.prepare(`SELECT site FROM purchases`).get().site, 'CANTEEN');
    assert.equal(db.prepare(`SELECT site FROM monthly_periods`).get().site, 'CANTEEN');
    assert.equal(db.prepare(`SELECT issued_to FROM stock_out`).get().issued_to, '');
    assert.deepEqual(db.pragma('foreign_key_check'), []);
    assert.equal(db.pragma('foreign_keys', { simple: true }), 1, 'foreign keys are switched back on');
    assert.equal(db.pragma('integrity_check', { simple: true }), 'ok');
    // Old protections still hold.
    assert.throws(() => db.prepare('DELETE FROM transactions').run(), /append-only/);
    assert.throws(() => db.prepare('DELETE FROM items').run(), /FOREIGN KEY/);
    // New role is accepted; unknown roles are not.
    db.prepare(`UPDATE users SET role = 'WAREHOUSE_STAFF' WHERE user_id = 'USR-002'`).run();
    assert.throws(() => db.prepare(`UPDATE users SET role = 'ROOT' WHERE user_id = 'USR-002'`).run(), /CHECK/);
  });

  test('reopening an already-migrated database changes nothing', () => {
    connection.close();
    const db = connection.open(path.join(dir, 'v1.db'));
    assert.equal(db.prepare('SELECT COUNT(*) c FROM schema_version').get().c, connection.latestVersion());
    assert.equal(db.prepare(`SELECT COUNT(*) c FROM categories WHERE site = 'WAREHOUSE'`).get().c, 2);
  });
});

describe('Schema migration v2 → v3 (permanent item delete)', () => {
  const dir = tempDir();
  after(() => { connection.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  test('keeps all data; history deletes are still refused unless the item is on the allow list', () => {
    const file = path.join(dir, 'v2.db');
    makeV1(file);
    // Bring the file to exactly version 2, the way a v1.2.0 install left it.
    const raw = new Database(file);
    raw.pragma('foreign_keys = OFF');
    raw.transaction(() => { v2.up(raw); raw.prepare('INSERT INTO schema_version VALUES (2)').run(); })();
    raw.pragma('foreign_keys = ON');
    const tables = raw.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`).all().map((r) => r.name);
    const before = Object.fromEntries(tables.map((t) => [t, raw.prepare(`SELECT COUNT(*) c FROM ${t}`).get().c]));
    const triggersBefore = raw.prepare(`SELECT name FROM sqlite_master WHERE type = 'trigger' ORDER BY name`).all().map((r) => r.name);
    raw.close();

    const db = connection.open(file);
    assert.equal(db.prepare('SELECT MAX(version) v FROM schema_version').get().v, 3);
    for (const [t, n] of Object.entries(before)) {
      if (['schema_version', 'categories', 'settings'].includes(t)) continue; // seed adds rows here
      assert.equal(db.prepare(`SELECT COUNT(*) c FROM ${t}`).get().c, n, `row count of ${t}`);
    }
    assert.equal(db.prepare('SELECT COUNT(*) c FROM item_delete_allow').get().c, 0);
    const triggersAfter = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'trigger' ORDER BY name`).all().map((r) => r.name);
    assert.deepEqual(triggersAfter, triggersBefore, 'same set of triggers');
    assert.deepEqual(db.pragma('foreign_key_check'), []);
    assert.equal(db.pragma('integrity_check', { simple: true }), 'ok');

    // Without the allow list nothing changed.
    db.prepare(`INSERT INTO audit_log(timestamp, user, action) VALUES ('2026-12-01 08:00:00', 'Ada', 'LOGIN')`).run();
    assert.throws(() => db.prepare('DELETE FROM transactions').run(), /append-only/);
    assert.throws(() => db.prepare('DELETE FROM stock_in').run(), /append-only/);
    assert.throws(() => db.prepare('DELETE FROM stock_out').run(), /append-only/);
    assert.throws(() => db.prepare('DELETE FROM adjustments').run(), /append-only/);
    assert.throws(() => db.prepare('DELETE FROM batches').run(), /never deleted/);
    assert.throws(() => db.prepare('DELETE FROM audit_log').run(), /append-only/);
    assert.throws(() => db.prepare(`UPDATE transactions SET remarks = 'x'`).run(), /append-only/);

    // With the item on the allow list its history can be deleted (rolled back here); UPDATE stays blocked.
    assert.throws(() => db.transaction(() => {
      db.prepare(`INSERT INTO item_delete_allow VALUES ('ITM-00001')`).run();
      assert.throws(() => db.prepare(`UPDATE transactions SET remarks = 'x'`).run(), /append-only/);
      db.prepare('DELETE FROM adjustment_details').run();
      db.prepare('DELETE FROM adjustments').run();
      db.prepare('DELETE FROM stock_out').run();
      db.prepare('DELETE FROM stock_in').run();
      db.prepare('DELETE FROM purchase_details').run();
      assert.equal(db.prepare('DELETE FROM transactions').run().changes, 3);
      assert.equal(db.prepare('DELETE FROM batches').run().changes, 1);
      throw new Error('rollback');
    })(), /rollback/);
    assert.equal(db.prepare('SELECT COUNT(*) c FROM transactions').get().c, 3);
    assert.equal(db.prepare('SELECT COUNT(*) c FROM item_delete_allow').get().c, 0);
  });
});
