'use strict';
/* Spec test 19: backup and restore. */
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { createEnv } = require('../helpers');
const backup = require('../../backend/services/backup');
const connection = require('../../backend/db/connection');

function balances(db) {
  return db.prepare('SELECT item_id, SUM(remaining_quantity) b FROM batches GROUP BY item_id ORDER BY item_id').all();
}

describe('Backup and restore', () => {
  let env;
  let rice;
  before(async () => {
    env = await createEnv();
    rice = (await env.initial([{ name: 'Rice', qty: 50 }, { name: 'Corn', qty: 12 }])).lines[0].itemId;
    assert.ok((await env.consume(rice, 7.5)).ok);
  });
  after(() => env.close());

  test('19. backup then restore reproduces identical balances', async () => {
    const db = connection.get();
    const snapshot = balances(db);
    const txCount = db.prepare('SELECT COUNT(*) c FROM transactions').get().c;
    const file = path.join(env.dir, 'usb', 'canteen-backup.csbak');
    const res = await backup.createBackup(db, file, { appVersion: '1.0.0', kind: 'manual' });
    assert.ok(fs.existsSync(file));
    assert.equal(res.manifest.appVersion, '1.0.0');
    assert.match(res.manifest.sha256, /^[a-f0-9]{64}$/);
    assert.equal(backup.inspect(file).counts.transactions, txCount);

    // Change data after the backup
    assert.ok((await env.consume(rice, 10)).ok);
    await env.initial([{ name: 'Beans', qty: 3 }]);
    assert.notDeepEqual(balances(connection.get()), snapshot);

    const backupsDir = path.join(env.dir, 'backups');
    const out = await backup.restore(file, { dbPath: env.dbPath, backupsDir, appVersion: '1.0.0', user: null });
    assert.ok(fs.existsSync(out.safetyBackup), 'safety backup taken before restoring');
    const restored = connection.get();
    assert.deepEqual(balances(restored), snapshot);
    assert.equal(restored.prepare('SELECT COUNT(*) c FROM transactions').get().c, txCount);
    assert.equal(restored.prepare(`SELECT COUNT(*) c FROM items WHERE item_name = 'Beans'`).get().c, 0);
    // The safety backup holds the post-change data
    assert.equal(backup.inspect(out.safetyBackup).counts.items, 3);
  });

  test('19b. corrupted, truncated or foreign files are rejected and the live data is untouched', async () => {
    const db = connection.get();
    const before = balances(db);
    const good = path.join(env.dir, 'good.csbak');
    await backup.createBackup(db, good, { appVersion: '1.0.0' });
    const buf = fs.readFileSync(good);
    const flipped = Buffer.from(buf);
    flipped[flipped.length - 100] ^= 0xff;
    const bad = path.join(env.dir, 'bad.csbak');
    fs.writeFileSync(bad, flipped);
    assert.throws(() => backup.validateBackup(bad), (e) => e.code === 'BACKUP_CORRUPT');
    await assert.rejects(backup.restore(bad, { dbPath: env.dbPath, backupsDir: path.join(env.dir, 'backups'), appVersion: '1.0.0' }), (e) => e.code === 'BACKUP_CORRUPT');
    const trunc = path.join(env.dir, 'trunc.csbak');
    fs.writeFileSync(trunc, buf.subarray(0, buf.length - 4096));
    assert.throws(() => backup.validateBackup(trunc), (e) => e.code === 'BACKUP_CORRUPT');
    const foreign = path.join(env.dir, 'foreign.csbak');
    fs.writeFileSync(foreign, 'hello world, not a backup');
    assert.throws(() => backup.validateBackup(foreign), (e) => e.code === 'BACKUP_INVALID');
    assert.deepEqual(balances(connection.get()), before);
  });

  test('automatic backups keep only the newest 30 copies', async () => {
    const dir = path.join(env.dir, 'auto');
    fs.mkdirSync(dir, { recursive: true });
    for (let i = 0; i < 33; i++) fs.writeFileSync(path.join(dir, `CanteenStock-20260101-0000${String(i).padStart(2, '0')}-auto.csbak`), 'x');
    fs.writeFileSync(path.join(dir, 'CanteenStock-20260101-000000-pre-restore.csbak'), 'x');
    await backup.autoBackup(connection.get(), dir, { appVersion: '1.0.0', kind: 'daily' });
    const files = fs.readdirSync(dir);
    assert.equal(files.filter((f) => /-(auto|daily|close)\.csbak$/.test(f)).length, 30);
    assert.ok(files.includes('CanteenStock-20260101-000000-pre-restore.csbak'), 'manual/safety backups are not pruned');
    assert.equal(backup.dailyDue(connection.get()), false);
  });
});
