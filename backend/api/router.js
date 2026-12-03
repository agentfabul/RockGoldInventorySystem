'use strict';
/**
 * API router: action → handler (the action list lives in ./actions.js), with authentication, role check, one SQLite
 * transaction per write and request-ID idempotency (REQUESTS table).
 *
 * Handler signature: (ctx, payload) where ctx = { db, user, token, requestId, site, extra }.
 * ctx.site (CANTEEN / WAREHOUSE) is resolved here from the user's role; see services/site.js.
 * Response shape: { ok: true, data } | { ok: false, error: { code, message, details } }.
 */
const connection = require('../db/connection');
const { AppError, nowStamp } = require('../services/util');
const auth = require('../services/auth');
const audit = require('../services/audit');
const constants = require('../services/constants');
const siteSvc = require('../services/site');
const { actions, PUBLIC, USER, ADMIN } = require('./actions');

const REQUEST_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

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
    const ctx = { db, user: null, token: meta.token || null, requestId: null, site: null, extra: meta.extra || {} };
    if (def.access !== PUBLIC) {
      ctx.user = auth.authenticate(db, ctx.token);
      if (def.access === ADMIN && ctx.user.role !== constants.ROLES.ADMIN) {
        audit.log(db, ctx.user, 'PERMISSION_DENIED', 'ACTION', action, 'Administrator role required');
        throw new AppError('FORBIDDEN', 'This action requires an administrator account.');
      }
      // Which inventory site this request works on. Staff are locked to their own site.
      try {
        ctx.site = siteSvc.forUser(ctx.user, p.site);
      } catch (e) {
        if (e.crossSite) audit.log(db, ctx.user, 'PERMISSION_DENIED', 'SITE', action, `Tried to access site ${e.crossSite}`);
        throw e;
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
