'use strict';
/* v1.2.0 rename: data is copied once from %APPDATA%\Canteen Stock to %APPDATA%\RockGold Inventory. */
const { test, describe, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const Database = require('better-sqlite3');
const { tempDir } = require('../helpers');
const connection = require('../../backend/db/connection');
const { migrateLegacyData } = require('../../backend/db/legacy-data');

/** Builds an "old app" data folder with a real, migrated database and some backups. */
function makeLegacy(appData, { keepOpen = false } = {}) {
  const oldDir = path.join(appData, 'Canteen Stock');
  const db = connection.open(path.join(oldDir, 'data', 'canteen.db'));
  db.prepare(`INSERT INTO suppliers(supplier_id, supplier_name, created_at) VALUES ('SUP-900', 'Legacy Supplier', '2026-11-30 10:00:00')`).run();
  fs.mkdirSync(path.join(oldDir, 'backups'), { recursive: true });
  fs.writeFileSync(path.join(oldDir, 'backups', 'CanteenStock-20261130-090000-auto.csbak'), 'backup-1');
  fs.writeFileSync(path.join(oldDir, 'backups', 'notes.txt'), 'not a backup');
  fs.writeFileSync(path.join(oldDir, 'window-state.json'), '{"width":1400,"height":900}');
  if (!keepOpen) connection.close();
  return oldDir;
}

const supplierCount = (file) => {
  const db = new Database(file, { readonly: true });
  try { return db.prepare(`SELECT COUNT(*) c FROM suppliers WHERE supplier_name = 'Legacy Supplier'`).get().c; } finally { db.close(); }
};

describe('Data move after the rename to RockGold Inventory', () => {
  const dirs = [];
  const fresh = () => { const d = tempDir(); dirs.push(d); return d; };
  after(() => { connection.close(); dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })); });

  test('copies the database, backups and window size; leaves the old folder intact', async () => {
    const appData = fresh();
    const oldDir = makeLegacy(appData);
    const oldBytes = fs.readFileSync(path.join(oldDir, 'data', 'canteen.db'));
    const newDir = path.join(appData, 'RockGold Inventory');
    const res = await migrateLegacyData({ appDataDir: appData, userDataDir: newDir });
    assert.equal(res.migrated, true);
    assert.equal(res.from, oldDir);
    assert.equal(res.backupsCopied, 1, 'only .csbak files are copied');
    const newDb = path.join(newDir, 'data', 'canteen.db');
    assert.equal(supplierCount(newDb), 1, 'data is in the new database');
    assert.ok(fs.existsSync(path.join(newDir, 'backups', 'CanteenStock-20261130-090000-auto.csbak')));
    assert.ok(!fs.existsSync(path.join(newDir, 'backups', 'notes.txt')));
    assert.ok(fs.existsSync(path.join(newDir, 'window-state.json')));
    assert.ok(!fs.existsSync(`${newDb}.migrating`), 'no temp file left behind');
    // Old folder: database untouched, a note explains the move.
    assert.deepEqual(fs.readFileSync(path.join(oldDir, 'data', 'canteen.db')), oldBytes);
    assert.match(fs.readFileSync(path.join(oldDir, 'MOVED-TO-RockGold-Inventory.txt'), 'utf8'), /RockGold Inventory/);
    // The app opens the copied database normally (schema current, all checks pass).
    const db = connection.open(newDb);
    assert.equal(db.pragma('integrity_check', { simple: true }), 'ok');
    assert.equal(db.prepare(`SELECT supplier_name FROM suppliers WHERE supplier_id = 'SUP-900'`).get().supplier_name, 'Legacy Supplier');
    connection.close();
  });

  test('runs only once: an existing new database is never overwritten', async () => {
    const appData = fresh();
    makeLegacy(appData);
    const newDir = path.join(appData, 'RockGold Inventory');
    assert.equal((await migrateLegacyData({ appDataDir: appData, userDataDir: newDir })).migrated, true);
    const newDb = path.join(newDir, 'data', 'canteen.db');
    const db = connection.open(newDb);
    db.prepare(`INSERT INTO suppliers(supplier_id, supplier_name, created_at) VALUES ('SUP-901', 'Added after the move', '2026-12-01 10:00:00')`).run();
    connection.close();
    const again = await migrateLegacyData({ appDataDir: appData, userDataDir: newDir });
    assert.deepEqual(again, { migrated: false, reason: 'already-has-data' });
    const check = new Database(newDb, { readonly: true });
    assert.equal(check.prepare(`SELECT COUNT(*) c FROM suppliers WHERE supplier_id = 'SUP-901'`).get().c, 1);
    check.close();
  });

  test('fresh install with no old data: nothing happens', async () => {
    const appData = fresh();
    const res = await migrateLegacyData({ appDataDir: appData, userDataDir: path.join(appData, 'RockGold Inventory') });
    assert.deepEqual(res, { migrated: false, reason: 'no-legacy-data' });
    assert.ok(!fs.existsSync(path.join(appData, 'RockGold Inventory', 'data', 'canteen.db')));
  });

  test('includes changes still in the WAL while the old app has the database open', async () => {
    const appData = fresh();
    makeLegacy(appData, { keepOpen: true }); // the "old app" still has it open; the insert may be only in the WAL
    const newDir = path.join(appData, 'RockGold Inventory');
    const res = await migrateLegacyData({ appDataDir: appData, userDataDir: newDir });
    connection.close();
    assert.equal(res.migrated, true);
    assert.equal(supplierCount(path.join(newDir, 'data', 'canteen.db')), 1);
  });

  test('a custom data folder (tests, test launchers) never picks up the real installation', async () => {
    const appData = fresh();
    makeLegacy(appData);
    const elsewhere = path.join(fresh(), 'some-test-profile');
    const res = await migrateLegacyData({ appDataDir: appData, userDataDir: elsewhere });
    assert.deepEqual(res, { migrated: false, reason: 'custom-location' });
    assert.ok(!fs.existsSync(path.join(elsewhere, 'data', 'canteen.db')));
    assert.ok(!fs.existsSync(path.join(appData, 'Canteen Stock', 'MOVED-TO-RockGold-Inventory.txt')), 'old folder untouched');
  });

  test('a damaged old database stops the move and creates nothing in the new folder', async () => {
    const appData = fresh();
    const oldDb = path.join(appData, 'Canteen Stock', 'data', 'canteen.db');
    fs.mkdirSync(path.dirname(oldDb), { recursive: true });
    fs.writeFileSync(oldDb, 'this is not a sqlite database'.repeat(200));
    const newDir = path.join(appData, 'RockGold Inventory');
    await assert.rejects(migrateLegacyData({ appDataDir: appData, userDataDir: newDir }), /could not be copied/);
    assert.ok(!fs.existsSync(path.join(newDir, 'data', 'canteen.db')), 'no new database, so the next start retries');
    assert.ok(!fs.existsSync(path.join(newDir, 'data', 'canteen.db.migrating')));
  });
});
