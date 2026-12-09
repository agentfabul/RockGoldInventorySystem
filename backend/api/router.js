'use strict';
/**
 * API router: action → handler (the action list lives in ./actions.js), with authentication, role check, one SQLite
 * transaction per write and request-ID idempotency (REQUESTS table).
 *
 * Handler signature: (ctx, payload) where
 *   ctx = { db, user, token, requestId, site, extra, remote, isClient, call }.
 * ctx.site (CANTEEN / WAREHOUSE) is resolved here from the user's role; see services/site.js.
 * ctx.call(action, payload) -> Promise<data> runs another action as the same user (throws AppError on failure).
 * Response shape: { ok: true, data } | { ok: false, error: { code, message, details } }.
 *
 * LAN mode (docs/adr/0004-lan-mode.md). Action flags:
 *   local: true       runs only on the PC with the window (dialogs, PDF, print, connection.*, lan.*).
 *                     Refused over the network with NOT_AVAILABLE_REMOTELY.
 *   serverOnly: true  needs the server PC's disk (backup/restore). Returns NOT_AVAILABLE_ON_CLIENT on a
 *                     client PC, and is refused over the network with NOT_AVAILABLE_REMOTELY.
 * Over the network the rule is deny by default: only the actions in REMOTE_ACTIONS below are reachable
 * (and never a local / serverOnly one). tests/net/remote-allowlist.test.js keeps a snapshot of the list.
 * meta.remote = { ip } marks a request that arrived over the LAN (set only by backend/net/lanServer.js).
 * Client mode (setTransport({ isClient: true, forward })): every action that is not local is forwarded to the
 * server; local actions run here with ctx.db = null, after the token is checked with auth.me on the server.
 */
const connection = require('../db/connection');
const { AppError, nowStamp } = require('../services/util');
const auth = require('../services/auth');
const audit = require('../services/audit');
const constants = require('../services/constants');
const siteSvc = require('../services/site');
const { actions, PUBLIC, USER, ADMIN } = require('./actions');

const REQUEST_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

/**
 * The only actions a LAN client may call on the server (deny by default). Adding a name here makes it
 * reachable from every paired PC on the network, so update the snapshot test and ask for a security review.
 * Not listed on purpose: setup.complete (a server is always set up on the server PC itself), and every
 * local / serverOnly action (dialogs, PDF, print, app.info, files.reveal, backup.*, connection.*, lan.*).
 */
const REMOTE_ACTIONS = Object.freeze([
  'setup.status',
  'auth.login', 'auth.logout', 'auth.lock', 'auth.ping', 'auth.me', 'auth.changePassword',
  'meta.constants', 'settings.get', 'settings.save',
  'categories.list', 'categories.create', 'categories.update',
  'suppliers.list', 'suppliers.details', 'suppliers.create', 'suppliers.update',
  'inventory.list', 'inventory.picker', 'inventory.details', 'inventory.checkName', 'inventory.update',
  'inventory.availability', 'inventory.notifications', 'inventory.delete', 'inventory.deleteAll',
  'transactions.list', 'purchases.recent',
  'initialStock.submit', 'additionalStock.submit', 'additionalStock.lineInfo', 'newItem.submit',
  'stockOut.submit', 'stockOut.recent',
  'monthly.get', 'monthly.history', 'monthly.close', 'monthly.reopen',
  'dashboard.get', 'reports.data', 'reports.html', 'reports.excel', 'reports.logExport',
  'users.list', 'users.create', 'users.update', 'users.resetPassword', 'users.unlock', 'users.delete',
  'import.preview', 'import.commit', 'audit.list', 'diagnostics.integrity'
]);
const REMOTE_SET = new Set(REMOTE_ACTIONS);

const MSG_REMOTE = 'This action can only be used on the server PC itself, not from another PC on the network.';
const MSG_CLIENT = 'This can only be done on the server PC.';

function toError(e) {
  if (e instanceof AppError) return { code: e.code, message: e.message, details: e.details };
  const msg = String(e && e.message || e);
  if (/append-only|never deleted/i.test(msg)) return { code: 'FORBIDDEN', message: 'Historical records cannot be changed or deleted.' };
  if (/CHECK constraint failed/i.test(msg) && /remaining_quantity/i.test(msg)) return { code: 'INSUFFICIENT_STOCK', message: 'Not enough stock. Inventory cannot go negative.' };
  if (/UNIQUE constraint failed: items\./i.test(msg)) return { code: 'DUPLICATE_ITEM', message: 'An item with this name already exists.' };
  if (/UNIQUE constraint failed: requests/i.test(msg)) return { code: 'DUPLICATE_REQUEST', message: 'This submission was already processed.' };
  if (/constraint failed/i.test(msg)) return { code: 'CONSTRAINT', message: `The data could not be saved because it breaks a database rule (${msg}).` };
  if (e && e.code === 'SCHEMA_TOO_NEW') return { code: e.code, message: msg };
  console.error('[router] internal error:', e);
  return { code: 'INTERNAL', message: 'An unexpected error occurred. Nothing was saved. Please try again.' };
}

const errorRes = (code, message) => ({ ok: false, error: { code, message } });

/** Turns a response into data, or throws its error as an AppError. */
function unwrap(res) {
  if (res && res.ok) return res.data;
  const err = (res && res.error) || {};
  throw new AppError(err.code || 'INTERNAL', err.message || 'An unexpected error occurred.', err.details);
}

/**
 * Creates a router. The app uses the default instance exported below; tests may create a second
 * one (e.g. a client-mode router in the same process). `own` holds actions registered on this
 * instance only; lookups fall back to the shared catalogue in ./actions.js.
 */
function createRouter({ own } = {}) {
  const local = own || Object.create(null);
  let transport = null; // null = this PC's database; { isClient: true, forward(action, payload, token) }

  function lookup(action) {
    if (Object.prototype.hasOwnProperty.call(local, action)) return local[action];
    return Object.prototype.hasOwnProperty.call(actions, action) ? actions[action] : null;
  }

  /** Registers additional (e.g. Electron-specific or LAN) actions on this router. */
  function register(name, def) {
    local[name] = def;
  }

  function setTransport(t) {
    transport = t && t.isClient ? t : null;
  }

  const isClient = () => !!transport;

  function makeCall(ctx, meta) {
    return (action, payload) => {
      const pl = Object.assign({}, payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {});
      if (pl.site === undefined && ctx.site) pl.site = ctx.site;
      return dispatch(String(action), pl, { token: ctx.token, remote: meta.remote, extra: meta.extra }).then(unwrap);
    };
  }

  /** Runs an action against this PC's database (offline and server mode, and remote requests). */
  async function runHere(action, def, p, meta) {
    const db = connection.get();
    const ctx = {
      db, user: null, token: meta.token || null, requestId: null, site: null, extra: meta.extra || {},
      remote: meta.remote || null, isClient: false
    };
    ctx.call = makeCall(ctx, meta);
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
  }

  /**
   * Client mode: a local action runs on this PC without a database. The token is checked by
   * asking the server (auth.me), then the usual role and site checks apply to that user.
   */
  async function runLocalOnClient(action, def, p, meta) {
    const ctx = {
      db: null, user: null, token: meta.token || null, requestId: null, site: null, extra: meta.extra || {},
      remote: null, isClient: true
    };
    ctx.call = makeCall(ctx, meta);
    if (def.access !== PUBLIC) {
      const me = unwrap(await transport.forward('auth.me', {}, ctx.token));
      if (!me || !me.user || !me.user.role) throw new AppError('SESSION_EXPIRED', 'Your session has ended. Please sign in again.');
      ctx.user = me.user;
      if (def.access === ADMIN && ctx.user.role !== constants.ROLES.ADMIN) {
        throw new AppError('FORBIDDEN', 'This action requires an administrator account.');
      }
      ctx.site = siteSvc.forUser(ctx.user, p.site);
    }
    if (def.write) throw new AppError('NOT_AVAILABLE_ON_CLIENT', def.clientMessage || MSG_CLIENT);
    if (def.idempotent) {
      const rid = typeof p.requestId === 'string' ? p.requestId : '';
      if (!REQUEST_ID_RE.test(rid)) throw new AppError('VALIDATION', 'Missing or invalid request ID. Please reload the form and try again.');
      ctx.requestId = rid;
    }
    const data = await def.fn(ctx, p);
    return { ok: true, data };
  }

  /**
   * Dispatches an action. Returns a promise of { ok, data | error }.
   * meta: { token, extra, remote } — `extra` carries Electron helpers for registered actions;
   * `remote` = { ip } for requests that arrived over the LAN.
   */
  /** True when a request from the network may run this action here. */
  function remoteAllowed(action, def) {
    return REMOTE_SET.has(action) && !!def && !def.local && !def.serverOnly && !isClient();
  }

  async function dispatch(action, payload, meta = {}) {
    const remote = meta.remote && typeof meta.remote === 'object' ? { ip: String(meta.remote.ip || '') } : null;
    const def = lookup(action);
    // Over the network: deny by default (before even saying whether the action exists).
    if (remote && !remoteAllowed(action, def)) return errorRes('NOT_AVAILABLE_REMOTELY', MSG_REMOTE);
    if (!def) return errorRes('UNKNOWN_ACTION', `Unknown action: ${String(action).slice(0, 60)}`);
    const p = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {};
    const m = { token: typeof meta.token === 'string' ? meta.token : null, extra: meta.extra || {}, remote };
    try {
      if (remote) return await audit.withRemote(remote.ip, () => runHere(action, def, p, m));
      if (isClient()) {
        if (def.serverOnly) return errorRes('NOT_AVAILABLE_ON_CLIENT', def.clientMessage || MSG_CLIENT);
        if (!def.local) return await transport.forward(action, p, m.token);
        return await runLocalOnClient(action, def, p, m);
      }
      return await runHere(action, def, p, m);
    } catch (e) {
      return { ok: false, error: toError(e) };
    }
  }

  /** Names of the registered actions a LAN client can reach on this router (for the snapshot test). */
  function remoteReachable() {
    const names = new Set([...Object.keys(actions), ...Object.keys(local)]);
    return [...names].filter((n) => remoteAllowed(n, lookup(n))).sort();
  }

  return { dispatch, register, setTransport, isClient, lookup, remoteReachable };
}

const main = createRouter({ own: actions });

module.exports = {
  dispatch: main.dispatch,
  register: main.register,
  setTransport: main.setTransport,
  isClient: main.isClient,
  remoteReachable: main.remoteReachable,
  REMOTE_ACTIONS,
  createRouter,
  unwrap,
  actions, PUBLIC, USER, ADMIN
};
