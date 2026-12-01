'use strict';
/**
 * IPC router: action → handler, with authentication, role check, one SQLite
 * transaction per write and request-ID idempotency (REQUESTS table).
 *
 * Handler signature: (ctx, payload) where ctx = { db, user, token, requestId, extra }.
 * Response shape: { ok: true, data } | { ok: false, error: { code, message, details } }.
 */
const connection = require('../db/connection');
const { AppError, nowStamp } = require('../services/util');
const auth = require('../services/auth');
const audit = require('../services/audit');
const settingsSvc = require('../services/settings');
const constants = require('../services/constants');
const category = require('../services/category');
const supplier = require('../services/supplier');
const inventory = require('../services/inventory');
const initialStock = require('../services/initialStock');
const additionalStock = require('../services/additionalStock');
const newItem = require('../services/newItem');
const stockOut = require('../services/stockOut');
const adjustment = require('../services/adjustment');
const monthly = require('../services/monthly');
const dashboard = require('../services/dashboard');
const report = require('../services/report');
const purchase = require('../services/purchase');
const importSvc = require('../services/import');

const PUBLIC = 'public';
const USER = 'user';
const ADMIN = 'admin';

const REQUEST_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

/**
 * access: public | user | admin
 * write: run inside a transaction
 * idempotent: requires a client request ID; repeated IDs return the original result
 */
const actions = {
  // ---- setup & auth
  'setup.status': { access: PUBLIC, fn: (ctx) => auth.setupStatus(ctx.db) },
  'setup.complete': { access: PUBLIC, fn: (ctx, p) => auth.completeSetup(ctx.db, p) },
  'auth.login': { access: PUBLIC, fn: (ctx, p) => auth.login(ctx.db, p) },
  'auth.logout': { access: USER, fn: (ctx) => auth.logout(ctx.db, ctx.token, 'LOGOUT') },
  'auth.lock': { access: USER, fn: (ctx) => auth.logout(ctx.db, ctx.token, 'LOCK') },
  'auth.ping': { access: USER, fn: () => ({ ok: true }) },
  'auth.me': { access: USER, fn: (ctx) => ({ user: auth.publicUser(ctx.user), settings: settingsSvc.getAll(ctx.db) }) },
  'auth.changePassword': { access: USER, write: true, fn: auth.changePassword },

  // ---- reference data
  'meta.constants': {
    access: USER,
    fn: () => ({
      txnTypes: constants.TXN_TYPES, adjustmentTypes: constants.ADJUSTMENT_TYPES, decreaseOnly: constants.DECREASE_ONLY_TYPES,
      units: constants.DEFAULT_UNITS, roles: Object.values(constants.ROLES)
    })
  },
  'settings.get': { access: USER, fn: (ctx) => settingsSvc.getAll(ctx.db) },
  'settings.save': { access: ADMIN, write: true, fn: settingsSvc.save },

  'categories.list': { access: USER, fn: category.list },
  'categories.create': { access: ADMIN, write: true, fn: category.create },
  'categories.update': { access: ADMIN, write: true, fn: category.update },

  'suppliers.list': { access: USER, fn: supplier.list },
  'suppliers.details': { access: USER, fn: supplier.details },
  'suppliers.create': { access: USER, write: true, fn: supplier.create },
  'suppliers.update': { access: ADMIN, write: true, fn: supplier.update },

  // ---- inventory
  'inventory.list': { access: USER, fn: inventory.list },
  'inventory.picker': { access: USER, fn: inventory.picker },
  'inventory.details': { access: USER, fn: inventory.details },
  'inventory.checkName': { access: USER, fn: inventory.checkName },
  'inventory.update': { access: ADMIN, write: true, fn: inventory.update },
  'inventory.availability': { access: USER, fn: inventory.availability },
  'inventory.notifications': { access: USER, fn: inventory.notifications },
  'transactions.list': { access: USER, fn: inventory.transactions },
  'purchases.recent': { access: USER, fn: purchase.recent },

  // ---- stock operations
  'initialStock.submit': { access: USER, write: true, idempotent: true, fn: initialStock.submit },
  'additionalStock.submit': { access: USER, write: true, idempotent: true, fn: additionalStock.submit },
  'additionalStock.lineInfo': { access: USER, fn: additionalStock.lineInfo },
  'newItem.submit': { access: USER, write: true, idempotent: true, fn: newItem.submit },
  'stockOut.submit': { access: USER, write: true, idempotent: true, fn: stockOut.submit },
  'stockOut.recent': { access: USER, fn: stockOut.recent },
  'adjustments.submit': { access: ADMIN, write: true, idempotent: true, fn: adjustment.submit },
  'adjustments.list': { access: USER, fn: adjustment.list },

  // ---- monthly
  'monthly.get': { access: USER, fn: monthly.getMonth },
  'monthly.history': { access: USER, fn: monthly.history },
  'monthly.close': { access: ADMIN, write: true, idempotent: true, fn: monthly.closeMonth },
  'monthly.reopen': { access: ADMIN, write: true, idempotent: true, fn: monthly.reopenMonth },

  // ---- dashboard & reports
  'dashboard.get': { access: USER, fn: dashboard.get },
  'reports.data': { access: USER, fn: report.getData },
  'reports.html': { access: USER, fn: report.html },

  // ---- administration
  'users.list': { access: ADMIN, fn: auth.listUsers },
  'users.create': { access: ADMIN, write: true, fn: auth.createUser },
  'users.update': { access: ADMIN, write: true, fn: auth.updateUser },
  'users.resetPassword': { access: ADMIN, write: true, fn: auth.resetPassword },
  'users.unlock': { access: ADMIN, write: true, fn: auth.unlockUser },
  'users.delete': { access: ADMIN, write: true, fn: auth.deleteUser },
  'import.commit': { access: ADMIN, write: true, idempotent: true, fn: importSvc.commit },
  'audit.list': { access: ADMIN, fn: audit.list },
  'diagnostics.integrity': { access: ADMIN, fn: inventory.integrityCheck }
};

/** Registers additional (e.g. Electron-specific) actions. */
function register(name, def) {
  actions[name] = def;
}

function toError(e) {
  if (e instanceof AppError) return { code: e.code, message: e.message, details: e.details };
  const msg = String(e && e.message || e);
  if (/append-only|never deleted/i.test(msg)) return { code: 'FORBIDDEN', message: 'Historical records cannot be changed or deleted. Use an adjustment instead.' };
  if (/CHECK constraint failed/i.test(msg) && /remaining_quantity/i.test(msg)) return { code: 'INSUFFICIENT_STOCK', message: 'Not enough stock. Inventory cannot go negative.' };
  if (/UNIQUE constraint failed: items\./i.test(msg)) return { code: 'DUPLICATE_ITEM', message: 'An item with this name already exists.' };
  if (/UNIQUE constraint failed: requests/i.test(msg)) return { code: 'DUPLICATE_REQUEST', message: 'This submission was already processed.' };
  if (/constraint failed/i.test(msg)) return { code: 'CONSTRAINT', message: `The data could not be saved because it breaks a database rule (${msg}).` };
  if (e && e.code === 'SCHEMA_TOO_NEW') return { code: e.code, message: msg };
  console.error('[router] internal error:', e);
  return { code: 'INTERNAL', message: 'An unexpected error occurred. Nothing was saved. Please try again.' };
}

/**
 * Dispatches an action. Returns a promise of { ok, data | error }.
 * meta: { token, extra } — `extra` carries Electron helpers for registered actions.
 */
async function dispatch(action, payload, meta = {}) {
  const def = Object.prototype.hasOwnProperty.call(actions, action) ? actions[action] : null;
  if (!def) return { ok: false, error: { code: 'UNKNOWN_ACTION', message: `Unknown action: ${String(action).slice(0, 60)}` } };
  const p = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {};
  try {
    const db = connection.get();
    const ctx = { db, user: null, token: meta.token || null, requestId: null, extra: meta.extra || {} };
    if (def.access !== PUBLIC) {
      ctx.user = auth.authenticate(db, ctx.token);
      if (def.access === ADMIN && ctx.user.role !== constants.ROLES.ADMIN) {
        audit.log(db, ctx.user, 'PERMISSION_DENIED', 'ACTION', action, 'Administrator role required');
        throw new AppError('FORBIDDEN', 'This action requires an administrator account.');
      }
    }
    if (def.idempotent) {
      const rid = typeof p.requestId === 'string' ? p.requestId : '';
      if (!REQUEST_ID_RE.test(rid)) throw new AppError('VALIDATION', 'Missing or invalid request ID. Please reload the form and try again.');
      ctx.requestId = rid;
    }
    if (def.async) {
      const data = await def.fn(ctx, p);
      return { ok: true, data };
    }
    if (!def.write) return { ok: true, data: def.fn(ctx, p) };

    let replayed = false;
    const data = db.transaction(() => {
      if (ctx.requestId) {
        const prev = db.prepare('SELECT action, result_json FROM requests WHERE request_id = ?').get(ctx.requestId);
        if (prev) {
          if (prev.action !== action) throw new AppError('DUPLICATE_REQUEST', 'This request ID was already used for a different action.');
          replayed = true;
          return JSON.parse(prev.result_json);
        }
      }
      const result = def.fn(ctx, p);
      if (ctx.requestId) {
        db.prepare('INSERT INTO requests(request_id, action, user, timestamp, result_json) VALUES (?,?,?,?,?)')
          .run(ctx.requestId, action, ctx.user ? ctx.user.username : '', nowStamp(), JSON.stringify(result === undefined ? null : result));
      }
      return result;
    })();
    return replayed ? { ok: true, data, replayed: true } : { ok: true, data };
  } catch (e) {
    return { ok: false, error: toError(e) };
  }
}

module.exports = { dispatch, register, actions, PUBLIC, USER, ADMIN };
