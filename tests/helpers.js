'use strict';
/**
 * Test helpers: every test file gets its own temporary database file and talks
 * to the app exactly like the frontend does — through the API router (backend/api/router.js).
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const connection = require('../backend/db/connection');
const router = require('../backend/api/router');
const auth = require('../backend/services/auth');
const { clock } = require('../backend/services/util');

const ADMIN_PW = 'Admin-pass-123';
const STAFF_PW = 'Staff-pass-123';

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'canteenstock-test-'));
}

let reqSeq = 0;
function rid() {
  reqSeq += 1;
  return `test-${process.pid}-${reqSeq}-${crypto.randomBytes(4).toString('hex')}`;
}

/** Opens a brand-new database, completes setup and returns a test environment. */
async function createEnv(opts = {}) {
  auth.clearSessions();
  clock.set(opts.now || new Date(2026, 11, 15, 9, 0, 0)); // 15 Dec 2026, 09:00 local
  const dir = tempDir();
  const dbPath = path.join(dir, 'canteen.db');
  connection.open(dbPath);
  const env = { dir, dbPath, tokens: {} };

  env.call = async (action, payload = {}, token = env.tokens.admin) => router.dispatch(action, payload, { token });
  /** Calls and asserts success; returns data. */
  env.ok = async (action, payload = {}, token) => {
    const res = await env.call(action, payload, token);
    if (!res.ok) throw new Error(`${action} failed: ${res.error.code} ${res.error.message}`);
    return res.data;
  };
  /** Calls and asserts failure; returns the error. */
  env.err = async (action, payload = {}, token) => {
    const res = await env.call(action, payload, token);
    if (res.ok) throw new Error(`${action} unexpectedly succeeded`);
    return res.error;
  };

  const setup = await router.dispatch('setup.complete', {
    canteenName: 'Test Canteen', fullName: 'Ada Admin', username: 'admin', password: ADMIN_PW
  });
  if (!setup.ok) throw new Error(setup.error.message);
  env.tokens.admin = setup.data.token;
  if (opts.staff !== false) {
    await env.ok('users.create', { fullName: 'Sam Staff', username: 'staff', role: 'STAFF', password: STAFF_PW });
    env.tokens.staff = (await env.ok('auth.login', { username: 'staff', password: STAFF_PW })).token;
  }
  const cats = await env.ok('categories.list');
  env.cat = (name) => cats.find((c) => c.category_name === name).category_id;
  env.supplierId = (await env.ok('suppliers.list'))[0].supplier_id;
  env.rid = rid;
  env.close = () => {
    connection.close();
    clock.reset();
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* ignore */ }
  };

  /** Convenience: register items via Initial Stock. lines: [{name, unit, qty, price, cat, min, expiry}] */
  env.initial = (lines, extra = {}) => env.ok('initialStock.submit', Object.assign({
    requestId: rid(), purchaseDate: extra.date || '2026-12-01', supplierId: env.supplierId, referenceNumber: extra.ref || 'INV-1',
    lines: lines.map((l) => ({
      itemName: l.name, categoryId: env.cat(l.cat || 'Rice and Grains'), unit: l.unit || 'kg', quantity: l.qty,
      unitPrice: l.price === undefined ? 50 : l.price, minimumStock: l.min || 0, expirationDate: l.expiry || ''
    }))
  }, extra.payload || {}), extra.token);
  env.additional = (itemId, qtyV, extra = {}) => env.ok('additionalStock.submit', {
    requestId: extra.requestId || rid(), purchaseDate: extra.date || '2026-12-10', supplierId: env.supplierId,
    lines: [{ itemId, quantity: qtyV, unitPrice: extra.price === undefined ? 52 : extra.price, expirationDate: extra.expiry || '' }]
  }, extra.token);
  env.consume = (itemId, qtyV, extra = {}) => env.call('stockOut.submit', {
    requestId: extra.requestId || rid(), consumptionDate: extra.date || '2026-12-12',
    lines: [{ itemId, quantity: qtyV, purpose: extra.purpose || 'Lunch service' }]
  }, extra.token);
  env.itemByName = async (name) => (await env.ok('inventory.list', { month: 12, year: 2026 })).items.find((i) => i.item_name === name);
  env.balance = (itemId) => require('../backend/services/ledger').balance(connection.get(), itemId);
  env.batches = (itemId) => connection.get().prepare('SELECT * FROM batches WHERE item_id = ? ORDER BY purchase_date, batch_id').all(itemId);
  env.db = () => connection.get();
  return env;
}

module.exports = { createEnv, rid, ADMIN_PW, STAFF_PW, tempDir };
