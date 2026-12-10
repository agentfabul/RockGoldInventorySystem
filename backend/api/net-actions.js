'use strict';
/**
 * LAN mode actions (ADR 0004, ADR 0005). All are `local`: they run on the PC with the window and are
 * refused over the network (NOT_AVAILABLE_REMOTELY).
 *
 *   connection.get         public  { mode, appVersion, schemaVersion, changeRequires, server,
 *                                    client: { host, port, serverName, fingerprint, paired: 'device' | 'code' | null, movedFrom? } }
 *                                  (never the pairing code or device key; movedFrom only once, after re-discovery saved a new address)
 *   connection.test        public  { host, port } -> { serverName, appVersion, schemaVersion, fingerprint, compatible, thisAppVersion }
 *                                  reads the server's public facts only; nothing secret is sent
 *   connection.useServer   public* { host, port, pairingCode, fingerprint, admin? } -> saves, switches to client mode, reloads the window
 *   connection.useOffline  public* { admin? } switches back to this PC's database, reloads the window
 *   lan.status             admin   { mode, running, port, autoStart, addresses[], serverName, fingerprint,
 *                                    clients[{ ip, user, lastSeen, pcName }], discovery: { running, error }, pairRequests, lastError }
 *   lan.pairingCode        admin   { pairingCode } (Show / Copy on Settings → Network)
 *   lan.start              admin   { port?, autoStart? } starts listening now and saves mode "server"
 *   lan.stop               admin   stops listening and saves mode "offline"
 *   lan.newPairingCode     admin   rotates the pairing code -> { pairingCode } (code-paired clients only; approved devices keep working)
 *
 * Approve-on-server pairing (ADR 0005). Client PC (offline or client mode; NOT_CLIENT on the server PC):
 *   lan.discover           public  { timeoutMs? = 2000 } -> [{ name, host, port, fingerprint, appVersion, schemaVersion, compatible }]
 *   lan.pairStart          public* { host, port, fingerprint?, admin? } -> { requestId, code, pcName, serverName, expiresAt, expiresInMs }
 *   lan.pairStatus         public  { requestId } -> { status: 'waiting', expiresInMs } | { status: 'denied' | 'expired' }
 *                                  | { status: 'approved', serverName, reloading: true } (saved and switched like connection.useServer)
 *   lan.pairCancel         public  { requestId } -> { ok: true }
 * Server PC (server mode; NOT_SERVER elsewhere):
 *   lan.pairRequests       public  {} -> [{ requestId, pcName, ip, code, requestedAt, expiresAt }] (waiting only; times in ms)
 *   lan.pairApprove        public** { requestId, admin? } -> { deviceId, pcName }
 *   lan.pairDeny           public** { requestId, admin? } -> { ok: true }
 *   lan.devices            admin   {} -> [{ deviceId, pcName, lastIp, approvedAt, approvedBy, lastSeen, online }]
 *   lan.removeDevice       admin   { deviceId } -> { ok: true } (its key stops working and its sessions end at once)
 *
 * connection.* and the client pairing actions are public because a new client PC has no local account. *The
 * switches (useServer, useOffline, pairStart) need admin = { username, password } according to connection.get's
 * changeRequires: 'localAdmin' (an administrator of this PC's database), 'serverAdmin' (an administrator on the
 * current server) or 'none' (fresh PC, or a client that cannot reach its server and has no local administrator).
 * They refuse to run on the server PC. lan.start / stop / pairingCode / newPairingCode are refused on a client PC.
 * **pairApprove / pairDeny run when the signed-in user is an ADMIN; otherwise admin = { username, password } of an
 * active ADMIN is required (normal sign-in check: wrong passwords count toward the lockout). pairRequests is public
 * so the server's sign-in screen can show requests; the match code is not a secret.
 */
const { PUBLIC, ADMIN } = require('./actions');

/**
 * @param A    a router (backend/api/router.js or a createRouter() instance)
 * @param net  the mode instance (backend/net/mode.js createNetMode)
 */
function registerNetActions(A, net) {
  const user = (ctx) => (ctx.user ? { full_name: ctx.user.full_name, username: ctx.user.username } : null);

  A.register('connection.get', { access: PUBLIC, local: true, async: true, fn: () => net.connectionInfo() });
  A.register('connection.test', { access: PUBLIC, local: true, async: true, fn: (ctx, p) => net.testConnection(p) });
  A.register('connection.useServer', { access: PUBLIC, local: true, async: true, fn: (ctx, p) => net.useServer(p) });
  A.register('connection.useOffline', { access: PUBLIC, local: true, async: true, fn: (ctx, p) => net.useOffline(p) });

  A.register('lan.status', { access: ADMIN, local: true, fn: () => net.lanStatus() });
  A.register('lan.pairingCode', { access: ADMIN, local: true, fn: () => net.lanPairingCode() });
  A.register('lan.start', {
    access: ADMIN, local: true, async: true,
    fn: (ctx, p) => net.startServer({ port: p.port, autoStart: p.autoStart === undefined ? undefined : p.autoStart !== false }, user(ctx))
  });
  A.register('lan.stop', { access: ADMIN, local: true, async: true, fn: (ctx) => net.stopServer(user(ctx)) });
  A.register('lan.newPairingCode', { access: ADMIN, local: true, fn: (ctx) => net.newPairingCode(user(ctx)) });

  // ADR 0005: client PC
  A.register('lan.discover', { access: PUBLIC, local: true, async: true, fn: (ctx, p) => net.discover(p) });
  A.register('lan.pairStart', { access: PUBLIC, local: true, async: true, fn: (ctx, p) => net.pairStart(p) });
  A.register('lan.pairStatus', { access: PUBLIC, local: true, async: true, fn: (ctx, p) => net.pairStatus(p) });
  A.register('lan.pairCancel', { access: PUBLIC, local: true, async: true, fn: (ctx, p) => net.pairCancel(p) });

  // ADR 0005: server PC
  A.register('lan.pairRequests', { access: PUBLIC, local: true, fn: () => net.pairRequests() });
  A.register('lan.pairApprove', { access: PUBLIC, local: true, fn: (ctx, p) => net.pairApprove(p, { db: ctx.db, token: ctx.token }) });
  A.register('lan.pairDeny', { access: PUBLIC, local: true, fn: (ctx, p) => net.pairDeny(p, { db: ctx.db, token: ctx.token }) });
  A.register('lan.devices', { access: ADMIN, local: true, fn: () => net.devicesList() });
  A.register('lan.removeDevice', { access: ADMIN, local: true, fn: (ctx, p) => net.removeDevice(p, user(ctx)) });
}

module.exports = { registerNetActions };
