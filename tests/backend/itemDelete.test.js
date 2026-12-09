'use strict';
/* Permanent item delete (Item Availability page): inventory.delete / inventory.deleteAll. */
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { createEnv, ADMIN_PW } = require('../helpers');
const router = require('../../backend/api/router');
const backup = require('../../backend/services/backup');
const connection = require('../../backend/db/connection');
// In plain Node, require('electron') is just the binary path, so the desktop actions can be
// registered here; the delete actions use no Electron API.
const { registerDesktopActions } = require('../../backend/api/desktop-actions');

const WH_PW = 'Wh-pass-12345';
const WH = { site: 'WAREHOUSE' };

describe('Permanent item delete', () => {
  let env;
  let backupsDir;
  let wh;
  let rice;
  let oil;
  let whBags;
  let whTape;

  const preDeleteBackups = () => (fs.existsSync(backupsDir) ? fs.readdirSync(backupsDir).filter((f) => /-pre-delete\.csbak$/.test(f)) : []);
  const count = (sql, ...args) => env.db().prepare(sql).get(...args).c;
  const itemRows = (id) => count(`SELECT
      (SELECT COUNT(*) FROM items WHERE item_id = ?) + (SELECT COUNT(*) FROM batches WHERE item_id = ?) +
      (SELECT COUNT(*) FROM transactions WHERE item_id = ?) + (SELECT COUNT(*) FROM stock_in WHERE item_id = ?) +
      (SELECT COUNT(*) FROM stock_out WHERE item_id = ?) + (SELECT COUNT(*) FROM adjustments WHERE item_id = ?) AS c`, id, id, id, id, id, id);
  const lastAudit = (action) => env.db().prepare('SELECT * FROM audit_log WHERE action = ? ORDER BY log_id DESC LIMIT 1').get(action);
  const auditCount = (action) => count('SELECT COUNT(*) c FROM audit_log WHERE action = ?', action);
  const adminRow = () => env.db().prepare(`SELECT failed_attempts, locked_until FROM users WHERE username = 'admin'`).get();
  const whAll = (o = {}) => Object.assign({ site: 'WAREHOUSE', confirm: 'DELETE ALL WAREHOUSE', password: ADMIN_PW, expectedCount: 2 }, o);

  before(async () => {
    env = await createEnv();
    backupsDir = path.join(env.dir, 'backups');
    registerDesktopActions(router, {
      paths: { userData: env.dir, dbPath: env.dbPath, backupsDir }, appVersion: '9.9.9-test',
      getMainWindow: () => null, relaunchAfterRestore: () => {}
    });
    await env.ok('users.create', { fullName: 'Wendy Warehouse', username: 'wendy', role: 'WAREHOUSE_STAFF', password: WH_PW });
    wh = (await env.ok('auth.login', { username: 'wendy', password: WH_PW })).token;

    const c = await env.initial([{ name: 'Rice', qty: 50, price: 48 }, { name: 'Cooking Oil', qty: 10, unit: 'L', price: 90, cat: 'Cooking Ingredients' }]);
    [rice, oil] = c.lines.map((l) => l.itemId);
    await env.additional(rice, 10, { price: 52 });
    assert.ok((await env.consume(rice, 5)).ok);
    env.legacyAdjustment(rice, { quantity: 2, date: '2026-12-13' });

    const whCats = Object.fromEntries((await env.ok('categories.list', WH, wh)).map((x) => [x.category_name, x.category_id]));
    const w = await env.ok('initialStock.submit', {
      requestId: env.rid(), purchaseDate: '2026-12-01', supplierId: env.supplierId,
      lines: [{ itemName: 'Garbage Bag Large', categoryId: whCats['Office/Canteen'], unit: 'pcs', quantity: 100, unitPrice: 5 },
        { itemName: 'Packing Tape', categoryId: whCats['Truck/Service'], unit: 'rolls', quantity: 20, unitPrice: 30 }]
    }, wh);
    [whBags, whTape] = w.lines.map((l) => l.itemId);
  });
  after(() => env.close());

  test('only administrators can delete; staff and warehouse staff are refused and nothing changes', async () => {
    assert.equal((await env.err('inventory.delete', { itemId: rice, confirm: rice }, env.tokens.staff)).code, 'FORBIDDEN');
    assert.equal((await env.err('inventory.deleteAll', { site: 'CANTEEN', confirm: 'DELETE ALL CANTEEN', password: 'x', expectedCount: 2 }, env.tokens.staff)).code, 'FORBIDDEN');
    assert.equal((await env.err('inventory.delete', Object.assign({ itemId: whBags, confirm: whBags }, WH), wh)).code, 'FORBIDDEN');
    assert.equal((await env.err('inventory.deleteAll', whAll({ password: WH_PW }), wh)).code, 'FORBIDDEN');
    assert.equal(env.balance(rice), 53);
    assert.equal(env.balance(whBags), 100);
    assert.equal(preDeleteBackups().length, 0);
  });

  test('inventory.delete: wrong confirmation or another site\'s item is refused before any backup, and audited', async () => {
    const wrong = await env.err('inventory.delete', { itemId: rice, confirm: 'yes' });
    assert.equal(wrong.code, 'VALIDATION');
    assert.match(wrong.message, new RegExp(`type its item ID ${rice}`));
    const failed = lastAudit('DELETE_ITEM_FAILED');
    assert.equal(failed.entity_id, rice);
    assert.match(failed.details, /^VALIDATION: /);
    assert.doesNotMatch(failed.details, /\n\s+at /, 'no stack trace');
    assert.equal((await env.err('inventory.delete', { itemId: rice })).code, 'VALIDATION');
    // Admin in canteen mode cannot reach a warehouse item, even with the right confirmation.
    assert.equal((await env.err('inventory.delete', { itemId: whBags, confirm: whBags })).code, 'NOT_FOUND');
    assert.match(lastAudit('DELETE_ITEM_FAILED').details, /^NOT_FOUND: /);
    assert.equal((await env.err('inventory.delete', { itemId: 'ITM-99999', confirm: 'ITM-99999' })).code, 'NOT_FOUND');
    assert.equal(auditCount('DELETE_ITEM_FAILED'), 4);
    assert.equal(preDeleteBackups().length, 0, 'no backup for a refused request');
    assert.ok(itemRows(rice) > 0 && itemRows(whBags) > 0);
  });

  test('inventory.deleteAll: site must be sent and match; phrase must name the site', async () => {
    // No site: never falls back to the canteen.
    const noSite = await env.err('inventory.deleteAll', { confirm: 'DELETE ALL CANTEEN', password: ADMIN_PW, expectedCount: 2 });
    assert.equal(noSite.code, 'VALIDATION');
    assert.match(noSite.message, /Choose which inventory/);
    assert.match(lastAudit('DELETE_ALL_FAILED').details, /requested site: none/);
    assert.equal((await env.err('inventory.deleteAll', whAll({ site: 'warehouse' }))).code, 'VALIDATION');
    // Phrase for the other site, the old phrase, or a near miss.
    for (const confirm of ['DELETE ALL CANTEEN', 'DELETE ALL', 'delete all warehouse', 'DELETE ALL  WAREHOUSE', undefined]) {
      const e = await env.err('inventory.deleteAll', whAll({ confirm }));
      assert.equal(e.code, 'VALIDATION', String(confirm));
      assert.match(e.message, /Type DELETE ALL WAREHOUSE/);
    }
    assert.equal(lastAudit('DELETE_ALL_FAILED').entity_id, 'WAREHOUSE');
    assert.equal(adminRow().failed_attempts, 0, 'shape errors are checked before the password');
    assert.equal(preDeleteBackups().length, 0);
    assert.equal(count(`SELECT COUNT(*) c FROM items WHERE site = 'WAREHOUSE'`), 2);
  });

  test('inventory.deleteAll: wrong or missing password is refused, audited and counts toward the lockout', async () => {
    const missing = await env.err('inventory.deleteAll', whAll({ password: undefined }));
    assert.equal(missing.code, 'VALIDATION');
    assert.match(missing.message, /Enter your password/);
    assert.match(lastAudit('DELETE_ALL_FAILED').details, /^VALIDATION: Enter your password/);
    const wrong = await env.err('inventory.deleteAll', whAll({ password: 'not-my-password' }));
    assert.equal(wrong.code, 'AUTH_FAILED');
    assert.match(wrong.message, /4 attempt\(s\) left/);
    assert.match(lastAudit('DELETE_ALL_FAILED').details, /^AUTH_FAILED: /);
    assert.equal(adminRow().failed_attempts, 1);
    assert.equal(preDeleteBackups().length, 0, 'password is checked before the backup');
    // The same counter as login: a correct password resets it.
    await env.err('inventory.deleteAll', whAll({ password: 'nope', expectedCount: 99 }));
    assert.equal(adminRow().failed_attempts, 2);
    const mismatch = await env.err('inventory.deleteAll', whAll({ expectedCount: 99 }));
    assert.equal(mismatch.code, 'VALIDATION');
    assert.equal(adminRow().failed_attempts, 0);
    assert.equal(count(`SELECT COUNT(*) c FROM items WHERE site = 'WAREHOUSE'`), 2);
  });

  test('inventory.deleteAll: five wrong passwords lock the account; the open session is not ended', async () => {
    for (let i = 0; i < 4; i++) assert.equal((await env.err('inventory.deleteAll', whAll({ password: 'wrong' }))).code, 'AUTH_FAILED');
    const locked = await env.err('inventory.deleteAll', whAll({ password: 'wrong' }));
    assert.equal(locked.code, 'ACCOUNT_LOCKED');
    assert.ok(lastAudit('ACCOUNT_LOCKED'));
    // While locked even the right password is refused, and sign-in is blocked as after failed logins.
    assert.equal((await env.err('inventory.deleteAll', whAll())).code, 'ACCOUNT_LOCKED');
    assert.equal((await env.err('auth.login', { username: 'admin', password: ADMIN_PW }, null)).code, 'ACCOUNT_LOCKED');
    assert.ok(await env.ok('auth.ping'), 'current session keeps working');
    assert.equal(count(`SELECT COUNT(*) c FROM items WHERE site = 'WAREHOUSE'`), 2);
    assert.equal(preDeleteBackups().length, 0);
    // Reset for the next tests (another admin would use users.unlock).
    env.db().prepare(`UPDATE users SET failed_attempts = 0, locked_until = NULL WHERE username = 'admin'`).run();
  });

  test('inventory.deleteAll: expectedCount must match the site\'s item count', async () => {
    for (const expectedCount of [1, 3, undefined, '', 'two']) {
      const e = await env.err('inventory.deleteAll', whAll({ expectedCount }));
      assert.equal(e.code, 'VALIDATION', String(expectedCount));
    }
    assert.match((await env.err('inventory.deleteAll', whAll({ expectedCount: 3 }))).message,
      /^The item list changed; reopen Delete all and try again\.$/);
    assert.equal(preDeleteBackups().length, 0);
    assert.equal(count(`SELECT COUNT(*) c FROM items WHERE site = 'WAREHOUSE'`), 2);
  });

  test('inventory.delete: safety backup first, then the item and all its history are gone', async () => {
    const res = await env.ok('inventory.delete', { itemId: rice, confirm: rice });
    assert.equal(res.deleted, 1);
    assert.match(path.basename(res.backup), /^RockGoldInventory-\d{8}-\d{6}-pre-delete\.csbak$/);
    assert.equal(path.dirname(res.backup), backupsDir);
    // The backup still holds the item (taken before the delete).
    const manifest = backup.inspect(res.backup);
    assert.equal(manifest.kind, 'pre-delete');
    assert.equal(manifest.counts.items, 4);
    assert.equal(itemRows(rice), 0);
    assert.equal(count('SELECT COUNT(*) c FROM item_delete_allow'), 0);
    // Other items untouched.
    assert.equal(env.balance(oil), 10);
    assert.equal(env.balance(whBags), 100);
    assert.equal((await env.err('inventory.details', { itemId: rice })).code, 'NOT_FOUND');
    const log = env.db().prepare(`SELECT * FROM audit_log WHERE action = 'DELETE_ITEM'`).all();
    assert.equal(log.length, 1);
    assert.equal(log[0].entity_id, rice);
    assert.match(log[0].details, /"Rice"/);
    assert.match(log[0].details, new RegExp(path.basename(res.backup)));
    assert.match(log[0].user, /admin/);
    // Rice shared its Initial Stock purchase with Oil (total reduced); its Additional Stock purchase is gone.
    const purchases = env.db().prepare('SELECT purchase_id, total_amount FROM purchases WHERE site = ?').all('CANTEEN');
    assert.equal(purchases.length, 1);
    assert.equal(purchases[0].total_amount, 900);
    assert.match(log[0].details, new RegExp(`purchase totals reduced: ${purchases[0].purchase_id}\\.`));
    assert.match(log[0].details, /Purchases removed: PUR-[^;]+;/);
    // History stays append-only outside a purge.
    assert.throws(() => env.db().prepare('DELETE FROM transactions WHERE item_id = ?').run(oil), /append-only/);
    // Repeating the request finds nothing to delete.
    assert.equal((await env.err('inventory.delete', { itemId: rice, confirm: rice })).code, 'NOT_FOUND');
    const check = await env.ok('diagnostics.integrity');
    assert.equal(check.ok, true, JSON.stringify(check.checks.filter((x) => !x.ok)));
  });

  test('inventory.deleteAll deletes every item of the chosen site only', async () => {
    const before = preDeleteBackups().length;
    const res = await env.ok('inventory.deleteAll', whAll());
    assert.equal(res.deleted, 2);
    assert.ok(fs.existsSync(res.backup));
    // Same second as the previous delete (frozen clock): the earlier backup is kept, not overwritten.
    assert.match(path.basename(res.backup), /^RockGoldInventory-\d{8}-\d{6}-2-pre-delete\.csbak$/);
    assert.equal(preDeleteBackups().length, before + 1);
    assert.equal(count(`SELECT COUNT(*) c FROM items WHERE site = 'WAREHOUSE'`), 0);
    assert.equal(itemRows(whBags) + itemRows(whTape), 0);
    assert.equal(count(`SELECT COUNT(*) c FROM items WHERE site = 'CANTEEN'`), 1);
    assert.equal(env.balance(oil), 10);
    assert.equal(count(`SELECT COUNT(*) c FROM purchases WHERE site = 'WAREHOUSE'`), 0);
    const log = lastAudit('DELETE_ALL_ITEMS');
    assert.equal(log.entity_id, 'WAREHOUSE');
    assert.match(log.details, /all 2 warehouse item\(s\)/);
    assert.match(log.details, /Purchases removed: PUR-\S+; purchase totals reduced: none\./);
    // Nothing left: a clear message, no extra backup.
    const empty = await env.err('inventory.deleteAll', whAll({ expectedCount: 0 }));
    assert.equal(empty.code, 'NOT_FOUND');
    assert.match(empty.message, /no warehouse items/);
    assert.equal(preDeleteBackups().length, before + 1);
    assert.deepEqual((await env.ok('inventory.list', WH, wh)).items, []);
  });

  test('if the safety backup fails, nothing is deleted and the failure is audited', async () => {
    const inventory = require('../../backend/services/inventory');
    const ctx = { db: env.db(), user: env.db().prepare(`SELECT * FROM users WHERE username = 'admin'`).get(), site: 'CANTEEN' };
    // A file where the backups folder should be makes the backup fail.
    const blocked = path.join(env.dir, 'not-a-folder');
    fs.writeFileSync(blocked, 'x');
    await assert.rejects(inventory.deleteWithBackup(ctx, { itemId: oil, confirm: oil }, 'ITEM', { backupsDir: blocked, appVersion: 't' }));
    assert.equal(env.balance(oil), 10);
    assert.ok(itemRows(oil) > 0);
    const failed = lastAudit('DELETE_ITEM_FAILED');
    assert.equal(failed.entity_id, oil);
    assert.match(failed.details, /^INTERNAL: /);
    assert.doesNotMatch(failed.details, /\n/);
  });

  test('a leftover item_delete_allow row is cleared on open and a backup containing one is rejected', async () => {
    const db = env.db();
    db.prepare('INSERT INTO item_delete_allow(item_id) VALUES (?)').run(oil);
    const file = path.join(env.dir, 'tampered.csbak');
    await backup.createBackup(db, file, { appVersion: 't', kind: 'manual' });
    assert.throws(() => backup.inspect(file), (e) => e.code === 'BACKUP_INVALID' && /unfinished item delete/.test(e.message));
    await assert.rejects(backup.restore(file, { dbPath: env.dbPath, backupsDir, appVersion: 't', user: null }),
      (e) => e.code === 'BACKUP_INVALID');
    // Restart: the allow list is emptied, so history is protected again.
    connection.close();
    connection.open(env.dbPath);
    assert.equal(count('SELECT COUNT(*) c FROM item_delete_allow'), 0);
    assert.throws(() => env.db().prepare('DELETE FROM transactions WHERE item_id = ?').run(oil), /append-only/);
    assert.equal(env.balance(oil), 10);
  });
});
