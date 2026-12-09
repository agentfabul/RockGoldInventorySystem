'use strict';
/**
 * LAN mode actions (ADR 0004). All are `local`: they run on the PC with the window and are
 * refused over the network (NOT_AVAILABLE_REMOTELY).
 *
 *   connection.get         public  { mode, appVersion, schemaVersion, changeRequires, server, client: { host, port, serverName, fingerprint } }
 *                                  (never the pairing code)
 *   connection.test        public  { host, port } -> { serverName, appVersion, schemaVersion, fingerprint, compatible, thisAppVersion }
 *                                  reads the server's public facts only; nothing secret is sent
 *   connection.useServer   public* { host, port, pairingCode, fingerprint, admin? } -> saves, switches to client mode, reloads the window
 *   connection.useOffline  public* { admin? } switches back to this PC's database, reloads the window
 *   lan.status             admin   { mode, running, port, autoStart, addresses[], serverName, fingerprint, clients[{ ip, user, lastSeen }], lastError }
 *   lan.pairingCode        admin   { pairingCode } (Show / Copy on Settings → Network)
 *   lan.start              admin   { port?, autoStart? } starts listening now and saves mode "server"
 *   lan.stop               admin   stops listening and saves mode "offline"
 *   lan.newPairingCode     admin   rotates the pairing code -> { pairingCode }
 *
 * connection.* is public because a new client PC has no local account. *The two switches need
 * admin = { username, password } according to connection.get's changeRequires: 'localAdmin' (an administrator
 * of this PC's database), 'serverAdmin' (an administrator on the current server) or 'none' (fresh PC, or a
 * client that cannot reach its server and has no local administrator). They refuse to run on the server PC
 * (an administrator must use Stop LAN server). lan.start / stop / pairingCode / newPairingCode are refused on a client PC.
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
}

module.exports = { registerNetActions };
