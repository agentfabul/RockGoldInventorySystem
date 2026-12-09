'use strict';
/**
 * SQLite connection (better-sqlite3). One connection for the whole main process;
 * better-sqlite3 is synchronous, so writes are naturally serialized.
 */
const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const migrations = require('./migrations');
const seed = require('./seed');

let db = null;
let dbFile = null;

function applyPragmas(conn) {
  conn.pragma('journal_mode = WAL');
  conn.pragma('foreign_keys = ON');
  conn.pragma('synchronous = NORMAL');
  conn.pragma('busy_timeout = 5000');
}

function currentVersion(conn) {
  conn.exec('CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)');
  const row = conn.prepare('SELECT MAX(version) AS v FROM schema_version').get();
  return row && row.v ? row.v : 0;
}

function migrate(conn) {
  const from = currentVersion(conn);
  for (const m of migrations) {
    if (m.version <= from) continue;
    // Table rebuilds need foreign keys off (SQLite ignores this pragma inside a transaction,
    // so it is switched before). References are verified before the migration commits.
    if (m.foreignKeysOff) conn.pragma('foreign_keys = OFF');
    try {
      conn.transaction(() => {
        m.up(conn);
        if (m.foreignKeysOff) {
          const bad = conn.pragma('foreign_key_check');
          if (bad.length) throw new Error(`Migration ${m.version} broke ${bad.length} foreign key reference(s); nothing was changed.`);
        }
        conn.prepare('INSERT INTO schema_version(version) VALUES (?)').run(m.version);
      })();
    } finally {
      if (m.foreignKeysOff) conn.pragma('foreign_keys = ON');
    }
  }
  return currentVersion(conn);
}

function latestVersion() {
  return migrations.reduce((v, m) => Math.max(v, m.version), 0);
}

/** Opens (creating if needed) the database file, migrates and seeds it. */
function open(file) {
  if (db) close();
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const conn = new Database(file);
  applyPragmas(conn);
  const ver = currentVersion(conn);
  if (ver > latestVersion()) {
    conn.close();
    const err = new Error(`This database was created by a newer version of RockGold Inventory (schema v${ver}). Please update the application.`);
    err.code = 'SCHEMA_TOO_NEW';
    throw err;
  }
  migrate(conn);
  // item_delete_allow is only filled inside an item purge transaction (services/itemPurge.js),
  // so it must be empty at startup; clear anything left over so no history delete is ever allowed.
  conn.prepare('DELETE FROM item_delete_allow').run();
  seed.run(conn);
  db = conn;
  dbFile = file;
  return db;
}

function get() {
  if (!db) throw new Error('Database is not open.');
  return db;
}

function file() { return dbFile; }

function isOpen() { return !!db; }

function close() {
  if (db) {
    try { db.pragma('wal_checkpoint(TRUNCATE)'); } catch (e) { /* ignore */ }
    db.close();
  }
  db = null;
}

/** Runs fn inside one SQLite transaction (rolls back on any thrown error). */
function tx(fn) {
  return get().transaction(fn)();
}

module.exports = { open, get, file, isOpen, close, tx, migrate, latestVersion, applyPragmas };
