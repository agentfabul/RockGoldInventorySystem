'use strict';
const { DEFAULT_SETTINGS } = require('./constants');
const { str, fail } = require('./util');
const audit = require('./audit');

/** All editable settings as a plain object of strings. */
function getAll(db) {
  const out = {};
  for (const [k, [def]] of Object.entries(DEFAULT_SETTINGS)) out[k] = def;
  for (const r of db.prepare('SELECT setting_id, setting_value FROM settings').all()) {
    if (r.setting_id in DEFAULT_SETTINGS) out[r.setting_id] = r.setting_value;
  }
  return out;
}

function getNum(db, key) {
  const v = Number(getAll(db)[key]);
  return Number.isFinite(v) ? v : Number(DEFAULT_SETTINGS[key][0]);
}

function getBool(db, key) {
  return String(getAll(db)[key]).toUpperCase() === 'TRUE';
}

/** Internal (non-editable) key/value storage, e.g. last backup time. */
function getInternal(db, key, def = '') {
  const r = db.prepare('SELECT setting_value FROM settings WHERE setting_id = ?').get(`_${key}`);
  return r ? r.setting_value : def;
}
function setInternal(db, key, value) {
  db.prepare(`INSERT INTO settings(setting_id, setting_value) VALUES (?, ?)
              ON CONFLICT(setting_id) DO UPDATE SET setting_value = excluded.setting_value`).run(`_${key}`, String(value));
}

/** Admin: save settings. Validates every value. */
function save(ctx, p = {}) {
  const db = ctx.db;
  const current = getAll(db);
  const changed = [];
  const upsert = db.prepare(`INSERT INTO settings(setting_id, setting_value) VALUES (?, ?)
                             ON CONFLICT(setting_id) DO UPDATE SET setting_value = excluded.setting_value`);
  for (const [key, [, type]] of Object.entries(DEFAULT_SETTINGS)) {
    if (!(key in p)) continue;
    let val;
    if (type === 'int') {
      const n = Number(p[key]);
      const [min, max] = key === 'IDLE_LOCK_MINUTES' ? [1, 240] : [1, 365];
      if (!Number.isInteger(n) || n < min || n > max) fail('VALIDATION', `${key.replace(/_/g, ' ').toLowerCase()} must be a whole number between ${min} and ${max}.`);
      val = String(n);
    } else if (type === 'bool') {
      val = p[key] === true || String(p[key]).toUpperCase() === 'TRUE' ? 'TRUE' : 'FALSE';
    } else {
      const isName = key === 'CANTEEN_NAME' || key === 'WAREHOUSE_NAME';
      val = str(p[key], isName ? 100 : 80, { label: key.replace(/_/g, ' ').toLowerCase() });
      if (isName && !val) fail('VALIDATION', `${key === 'CANTEEN_NAME' ? 'Canteen' : 'Warehouse'} name is required.`);
      if (key === 'CURRENCY_SYMBOL' && !val) fail('VALIDATION', 'Currency symbol is required.');
    }
    if (current[key] !== val) {
      upsert.run(key, val);
      changed.push(`${key}: "${current[key]}" → "${val}"`);
    }
  }
  if (changed.length) audit.log(db, ctx.user, 'UPDATE_SETTINGS', 'SETTINGS', '', changed.join('; '));
  return getAll(db);
}

module.exports = { getAll, getNum, getBool, getInternal, setInternal, save };
