'use strict';
/**
 * Backup and restore.
 * .csbak file = "CSBAK1\n" + uint32 manifest length + manifest JSON + SQLite database bytes.
 * The manifest holds the app version, schema version and SHA-256 checksum of the database bytes.
 * Backups use the SQLite online backup API, so they are consistent while the app runs.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const Database = require('better-sqlite3');
const connection = require('../db/connection');
const { fail, nowStamp, today, clock, pad } = require('./util');
const settings = require('./settings');
const audit = require('./audit');

const MAGIC = Buffer.from('CSBAK1\n', 'utf8');
const KEEP_AUTO = 30;
const REQUIRED_TABLES = ['items', 'batches', 'transactions', 'users', 'settings', 'schema_version', 'stock_in', 'stock_out'];

function tmpFile(ext) {
  return path.join(os.tmpdir(), `rginventory-${process.pid}-${crypto.randomBytes(6).toString('hex')}${ext}`);
}

function stampForFile() {
  const d = clock.now();
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

/** Creates a .csbak file at destPath from the open database. */
async function createBackup(db, destPath, { appVersion = '0.0.0', kind = 'manual', user = null } = {}) {
  const tmp = tmpFile('.db');
  try {
    await db.backup(tmp);
    const bytes = fs.readFileSync(tmp);
    const manifest = {
      format: 'canteen-stock-backup', formatVersion: 1, appVersion, kind,
      schemaVersion: db.prepare('SELECT MAX(version) v FROM schema_version').get().v,
      createdAt: nowStamp(), canteenName: settings.getAll(db).CANTEEN_NAME,
      dbSize: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
      counts: {
        items: db.prepare('SELECT COUNT(*) c FROM items').get().c,
        transactions: db.prepare('SELECT COUNT(*) c FROM transactions').get().c
      }
    };
    const mbuf = Buffer.from(JSON.stringify(manifest), 'utf8');
    const len = Buffer.alloc(4);
    len.writeUInt32BE(mbuf.length, 0);
    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    const part = `${destPath}.part`;
    fs.writeFileSync(part, Buffer.concat([MAGIC, len, mbuf, bytes]));
    fs.renameSync(part, destPath);
    settings.setInternal(db, 'LAST_BACKUP', manifest.createdAt);
    settings.setInternal(db, 'LAST_BACKUP_FILE', destPath);
    if (kind !== 'manual') settings.setInternal(db, 'LAST_AUTO_BACKUP_DATE', today());
    audit.log(db, user, 'BACKUP', 'DATABASE', path.basename(destPath), `${kind} backup → ${destPath}`);
    return { file: destPath, manifest };
  } finally {
    try { fs.unlinkSync(tmp); } catch (e) { /* ignore */ }
  }
}

/** Reads and validates a .csbak file. Returns the manifest and a temp copy of the database. */
function validateBackup(file) {
  let buf;
  try { buf = fs.readFileSync(file); } catch (e) { fail('BACKUP_INVALID', 'The backup file could not be read.'); }
  if (buf.length < MAGIC.length + 4 || !buf.subarray(0, MAGIC.length).equals(MAGIC)) {
    fail('BACKUP_INVALID', 'This is not a RockGold Inventory (Canteen Stock) backup file (.csbak).');
  }
  const mlen = buf.readUInt32BE(MAGIC.length);
  const mstart = MAGIC.length + 4;
  if (mlen <= 0 || mlen > 1e6 || mstart + mlen > buf.length) fail('BACKUP_INVALID', 'The backup file is damaged (bad manifest).');
  let manifest;
  try { manifest = JSON.parse(buf.subarray(mstart, mstart + mlen).toString('utf8')); } catch (e) { fail('BACKUP_INVALID', 'The backup file is damaged (unreadable manifest).'); }
  if (manifest.format !== 'canteen-stock-backup') fail('BACKUP_INVALID', 'This is not a RockGold Inventory (Canteen Stock) backup file.');
  const bytes = buf.subarray(mstart + mlen);
  const sum = crypto.createHash('sha256').update(bytes).digest('hex');
  if (bytes.length !== manifest.dbSize || sum !== manifest.sha256) fail('BACKUP_CORRUPT', 'The backup file is corrupted (checksum mismatch). It cannot be restored.');
  if (manifest.schemaVersion > connection.latestVersion()) {
    fail('BACKUP_TOO_NEW', `This backup was made by a newer version of RockGold Inventory (${manifest.appVersion}). Update the app first.`);
  }
  const tmp = tmpFile('.db');
  fs.writeFileSync(tmp, bytes);
  let probe;
  try {
    probe = new Database(tmp, { readonly: true, fileMustExist: true });
    const ok = probe.pragma('integrity_check', { simple: true });
    if (ok !== 'ok') fail('BACKUP_CORRUPT', `The database inside the backup failed the integrity check (${ok}).`);
    const tables = new Set(probe.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all().map((r) => r.name));
    const missing = REQUIRED_TABLES.filter((t) => !tables.has(t));
    if (missing.length) fail('BACKUP_INVALID', `The backup is missing required tables: ${missing.join(', ')}.`);
    // item_delete_allow is empty outside an item purge; rows here would unlock history deletes.
    if (tables.has('item_delete_allow') && probe.prepare('SELECT COUNT(*) c FROM item_delete_allow').get().c > 0) {
      fail('BACKUP_INVALID', 'The backup contains an unfinished item delete and cannot be restored.');
    }
  } catch (e) {
    if (probe) try { probe.close(); } catch (x) { /* ignore */ }
    try { fs.unlinkSync(tmp); } catch (x) { /* ignore */ }
    if (e.code && String(e.code).startsWith('BACKUP')) throw e;
    fail('BACKUP_CORRUPT', 'The database inside the backup could not be opened.');
  }
  probe.close();
  return { manifest, tmpDb: tmp };
}

function inspect(file) {
  const { manifest, tmpDb } = validateBackup(file);
  try { fs.unlinkSync(tmpDb); } catch (e) { /* ignore */ }
  return manifest;
}

/**
 * Restores a backup over the live database. A safety backup of the current data is taken first.
 * Re-opens the connection afterwards (the desktop app then restarts).
 */
async function restore(file, { dbPath, backupsDir, appVersion, user }) {
  const { manifest, tmpDb } = validateBackup(file);
  let safety;
  try {
    safety = await createBackup(connection.get(), path.join(backupsDir, `RockGoldInventory-${stampForFile()}-pre-restore.csbak`),
      { appVersion, kind: 'pre-restore', user });
    connection.close();
    for (const ext of ['-wal', '-shm']) { try { fs.unlinkSync(dbPath + ext); } catch (e) { /* ignore */ } }
    fs.copyFileSync(tmpDb, dbPath);
  } finally {
    try { fs.unlinkSync(tmpDb); } catch (e) { /* ignore */ }
  }
  const db = connection.open(dbPath);
  audit.log(db, user, 'RESTORE', 'DATABASE', path.basename(file),
    `Restored backup created ${manifest.createdAt} (app ${manifest.appVersion}); safety backup: ${safety.file}`);
  return { manifest, safetyBackup: safety.file };
}

function listBackups(dir) {
  let files = [];
  try { files = fs.readdirSync(dir).filter((f) => f.toLowerCase().endsWith('.csbak')); } catch (e) { return []; }
  return files.map((f) => {
    const st = fs.statSync(path.join(dir, f));
    return { name: f, file: path.join(dir, f), size: st.size, modified: st.mtime.toISOString() };
  }).sort((a, b) => b.name.localeCompare(a.name));
}

/** Automatic backup into the app backups folder; keeps the newest 30 automatic copies. */
async function autoBackup(db, dir, { appVersion, kind = 'auto' }) {
  const file = path.join(dir, `RockGoldInventory-${stampForFile()}-${kind}.csbak`);
  const res = await createBackup(db, file, { appVersion, kind });
  pruneAuto(dir);
  return res;
}

function pruneAuto(dir, keep = KEEP_AUTO) {
  const auto = listBackups(dir).filter((b) => /-(auto|daily|close)\.csbak$/i.test(b.name));
  for (const b of auto.slice(keep)) { try { fs.unlinkSync(b.file); } catch (e) { /* ignore */ } }
}

function dailyDue(db) {
  return settings.getInternal(db, 'LAST_AUTO_BACKUP_DATE') !== today();
}

function info(db, { dbPath, backupsDir }) {
  let size = 0;
  try { size = fs.statSync(dbPath).size; } catch (e) { /* ignore */ }
  return {
    dbPath, backupsDir, dbSize: size,
    lastBackup: settings.getInternal(db, 'LAST_BACKUP') || null,
    lastBackupFile: settings.getInternal(db, 'LAST_BACKUP_FILE') || null,
    backups: listBackups(backupsDir).slice(0, 50)
  };
}

module.exports = { MAGIC, createBackup, validateBackup, inspect, restore, listBackups, autoBackup, pruneAuto, dailyDue, info, stampForFile };
