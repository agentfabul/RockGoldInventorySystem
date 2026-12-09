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
  return fs.mkdtempSync(path.join(os.tmpdir(), 'rginventory-test-'));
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
  /**
   * Writes an adjustment the way older app versions did (the Adjustment feature was removed),
   * so tests can check that old ADJUSTMENT data still counts and displays.
   * opts: { quantity, date, type = 'Spoiled', direction = 'DECREASE', onlyExpired, reason }
   */
  env.legacyAdjustment = (itemId, opts) => {
    const db = connection.get();
    const ledger = require('../backend/services/ledger');
    const batchSvc = require('../backend/services/batch');
    const { nextId, nowStamp, r2, r3 } = require('../backend/services/util');
    const { TXN } = require('../backend/services/constants');
    const o = Object.assign({ type: 'Spoiled', direction: 'DECREASE', reason: 'Legacy adjustment' }, opts);
    return db.transaction(() => {
      const item = db.prepare('SELECT * FROM items WHERE item_id = ?').get(itemId);
      const previous = ledger.balance(db, itemId);
      let plan = [];
      let batchIds;
      let amount;
      if (o.direction === 'DECREASE') {
        plan = batchSvc.allocate(batchSvc.eligible(db, itemId, o.date, { excludeExpired: false, onlyExpired: !!o.onlyExpired }), o.quantity);
        if (!plan) throw new Error('legacyAdjustment: not enough stock');
        batchSvc.draw(db, plan);
        batchIds = plan.map((a) => a.batch.batch_id);
        amount = r2(batchSvc.cost(plan));
      } else {
        const price = batchSvc.lastUnitPrice(db, itemId);
        batchIds = [batchSvc.create(db, { itemId, date: o.date, quantity: o.quantity, unitPrice: price, source: 'ADJUSTMENT' })];
        amount = r2(o.quantity * price);
      }
      const next = r3(o.direction === 'DECREASE' ? previous - o.quantity : previous + o.quantity);
      const adjustmentId = nextId(db, 'ADJ');
      const txnId = ledger.write(db, { user: { full_name: 'Ada Admin' } }, {
        date: o.date, item, type: o.direction === 'DECREASE' ? TXN.ADJ_OUT : TXN.ADJ_IN, quantity: o.quantity, amount,
        previous, next, batchIds, reference: adjustmentId, remarks: `${o.type}: ${o.reason}`
      });
      db.prepare(`INSERT INTO adjustments(adjustment_id, date, item_id, adjustment_type, direction, quantity, counted_quantity, amount, reason,
                  recorded_by, remarks, transaction_id, batch_ids, timestamp) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(adjustmentId, o.date, itemId, o.type, o.direction === 'DECREASE' ? 'DECREASE' : 'INCREASE', o.quantity, null, amount,
          o.reason, 'Ada Admin', '', txnId, batchIds.join(', '), nowStamp());
      const insD = db.prepare('INSERT INTO adjustment_details(adjustment_id, batch_id, quantity, unit_cost) VALUES (?,?,?,?)');
      if (plan.length) for (const a of plan) insD.run(adjustmentId, a.batch.batch_id, a.quantity, a.unitCost);
      else insD.run(adjustmentId, batchIds[0], o.quantity, o.quantity ? amount / o.quantity : 0);
      return { adjustmentId, transactionId: txnId, newBalance: next };
    })();
  };
  env.itemByName = async (name) => (await env.ok('inventory.list', { month: 12, year: 2026 })).items.find((i) => i.item_name === name);
  env.balance = (itemId) => require('../backend/services/ledger').balance(connection.get(), itemId);
  env.batches = (itemId) => connection.get().prepare('SELECT * FROM batches WHERE item_id = ? ORDER BY purchase_date, batch_id').all(itemId);
  env.db = () => connection.get();
  return env;
}

module.exports = { createEnv, rid, ADMIN_PW, STAFF_PW, tempDir };
