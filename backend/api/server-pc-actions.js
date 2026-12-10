'use strict';
/**
 * Server-PC options (docs/adr/0005-easy-lan-pairing.md). Registered by electron/main.js next to registerNetActions.
 *
 *   lan.serverOptions     admin  {} -> { startWithWindows, stayAwake, canStartWithWindows, reason? }
 *   lan.setServerOptions  admin  { startWithWindows?, stayAwake? } (booleans) -> same shape as lan.serverOptions
 *                                writes LAN_SERVER_OPTIONS to the audit log when a value changes
 *
 * Both are `local` (refused over the network with NOT_AVAILABLE_REMOTELY). They work on the LAN server PC and in
 * Offline mode (so an administrator who stopped the LAN server can still turn Start with Windows off); on a LAN
 * client PC they fail with NOT_SERVER.
 * `reason` is present only when canStartWithWindows is false (for example when not packaged). Turning
 * startWithWindows on then fails with NOT_AVAILABLE; turning it off always works.
 *
 * The options themselves (server-pc.json, tray, stay awake, the Windows login item) live in electron/server-pc.js;
 * this file only checks the request and writes the audit entry.
 */
const audit = require('../services/audit');
const { AppError } = require('../services/util');
const { ADMIN } = require('./actions');

const MSG_NOT_SERVER = "These options are only for the LAN server PC, not for a PC that uses another PC's data.";
const KEYS = ['startWithWindows', 'stayAwake'];
const LABELS = { startWithWindows: 'Start with Windows', stayAwake: 'Keep this PC awake while serving' };

/** { startWithWindows?, stayAwake? } with boolean values only; unknown keys are ignored. */
function validChanges(p) {
  const out = {};
  for (const k of KEYS) {
    if (p[k] === undefined) continue;
    if (typeof p[k] !== 'boolean') throw new AppError('VALIDATION', `${LABELS[k]} must be on or off.`);
    out[k] = p[k];
  }
  return out;
}

/**
 * @param A         a router (backend/api/router.js or a createRouter() instance)
 * @param net       the mode instance (backend/net/mode.js), for net.mode()
 * @param serverPc  electron/server-pc.js createServerPc() (getOptions / setOptions)
 */
function registerServerPcActions(A, { net, serverPc }) {
  const requireServer = () => {
    if (net.mode() === 'client') throw new AppError('NOT_SERVER', MSG_NOT_SERVER);
  };

  A.register('lan.serverOptions', {
    access: ADMIN, local: true,
    fn: () => { requireServer(); return serverPc.getOptions(); }
  });

  A.register('lan.setServerOptions', {
    access: ADMIN, local: true,
    fn: (ctx, p) => {
      requireServer();
      const changes = validChanges(p);
      const before = serverPc.getOptions();
      const after = serverPc.setOptions(changes);
      const changed = KEYS.filter((k) => before[k] !== after[k]);
      if (changed.length && ctx.db) {
        const onOff = (v) => (v ? 'on' : 'off');
        audit.log(ctx.db, ctx.user, 'LAN_SERVER_OPTIONS', 'LAN', 'server-pc',
          changed.map((k) => `${LABELS[k]}: ${onOff(before[k])} → ${onOff(after[k])}`).join('; '));
      }
      return after;
    }
  });
}

module.exports = { registerServerPcActions };
