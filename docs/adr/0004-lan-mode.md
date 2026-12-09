# ADR 0004: LAN mode (one server PC, many client PCs) and Offline mode

Status: Accepted (2026-12-09)

## Context

The owner wants several PCs on the same office network to share one inventory. Today every PC has its own
SQLite database (`%APPDATA%\RockGold Inventory\data\canteen.db`), so data cannot be shared.

Options considered:

- **A. One PC runs the app as a LAN server, and the other PCs run it in client mode.** Chosen.
- **B. A PostgreSQL server on the LAN.** Rejected for now. It means a full backend rewrite to async queries,
  rewriting the triggers and migrations, and changing backup and restore.
- **C. `canteen.db` in a shared network folder.** Rejected. SQLite locking and WAL mode do not work over SMB,
  and the database gets corrupted.

## Decision

The app gets three connection modes. The mode belongs to the PC, not to a user account:

| Mode | Data lives in | Who uses it |
|---|---|---|
| **Offline** (default, same as today) | this PC's SQLite | a single PC |
| **LAN server** | this PC's SQLite | the server PC. It keeps working normally and also serves the clients |
| **LAN client** | the server PC | other PCs on the same network |

### How LAN mode starts (owner requirement)

LAN mode is switched on **from inside the app by an administrator on the server PC**: Settings → **Network** →
**Start LAN server**.

- It is remembered. The next time the app opens on that PC, the LAN server starts automatically, before anyone
  logs in, so clients can work even when nobody is signed in on the server PC. The admin can switch "Start
  automatically" off.
- The server only listens while the app is open. Closing the app on the server PC warns that connected clients
  will be disconnected.
- **Stop LAN server** returns the PC to Offline mode.

### How a client connects

On a client PC, the **login screen and the first-run setup screen** have a **Connection** link
("Connected to: This PC (offline)"). It opens a dialog with two choices:

- **Offline (this PC)**
- **Connect to a LAN server**: enter the server IP, the port (default 4500) and the **pairing code** shown on the
  server's Network tab. Then click **Test connection**. The dialog shows the server name, app version and
  **server fingerprint**. The user checks that the fingerprint matches the one on the server screen, then saves.
  The app reloads in client mode.

In client mode:

- The user logs in with an account that exists **on the server**. The client's local database is not used and
  not changed. Switching back to Offline brings it back as it was.
- The top bar shows `LAN · <server name>`.
- If the server is not reachable, a banner says "Cannot reach the server at 192.168.1.10:4500. Check that the
  server PC is on and RockGold Inventory is open." Nothing is saved locally and there is no offline queue or
  sync. Stock submissions are idempotent, so a retry after a network error cannot post twice.

### Architecture

```
Client PC                                         Server PC
renderer --IPC--> main (lanClient) --HTTPS--> main (lanServer) --> router.dispatch --> services --> SQLite
                  local-only actions run here       same router, same roles, same site rules
```

- **Transport:** Node `https` in the Electron **main process**. The renderer stays offline: CSP is unchanged
  and the renderer never opens a network connection.
- **Server** (`backend/net/lanServer.js`):
  - `GET /rg/hello` returns `{ app, appVersion, schemaVersion, serverName, fingerprint }`. No secrets.
  - `POST /rg/call` with header `X-RG-Pairing: <code>` and body `{ action, payload, token }`. It returns the
    normal router response.
  - Every request goes through the **same `router.dispatch`** with `meta.remote = { ip }`, so roles, the
    canteen/warehouse lock, transactions and idempotency are identical to local use.
- **Client** (`backend/net/lanClient.js`): forwards every action that is not local-only to the server, with the
  session token kept in the preload exactly as today. Timeouts: 15 s for normal calls, 120 s for reports and
  imports.
- **Action flags** in the router:
  - `local: true`: the action runs only on the PC where the window is. It covers dialogs, PDF, print, Explorer,
    `connection.*` and `lan.*`. The server refuses local actions over the network with `NOT_AVAILABLE_REMOTELY`.
  - `serverOnly: true`: the action needs the server's disk. It covers backup and restore. In client mode it
    returns `NOT_AVAILABLE_ON_CLIENT` ("Backups are made on the server PC.").
- **Local actions that need data** fetch it from the server through the client, then do the local work:
  - PDF and print render `reports.html`.
  - Excel uses the new action `reports.excel`, which returns base64.
  - Import reads the file locally and sends it to the new action `import.preview` as base64. The limit is 30 MB.
  - Permanent delete (`inventory.delete` / `deleteAll`) runs on the server, and so does its safety backup.

### Security

1. **HTTPS with a self-signed certificate.** It is generated the first time the server starts and stored in
   `userData/lan/`. The client **pins the certificate's SHA-256 fingerprint** it saw when pairing (trust on
   first use, checked by eye against the server screen). If the certificate changes, the client gets
   `SERVER_CERT_CHANGED` and must pair again.
2. **Pairing code.**
   - Random, at least 10 characters with about 50 bits of entropy, shown only to admins on the server.
   - Required on every `/rg/call`, compared in constant time.
   - "New pairing code" rotates it, and all clients must pair again.
   - 10 wrong codes from one IP blocks that IP for 15 minutes, and the block is audited.
3. **LAN only.** The server rejects requests whose source address is not private: 10/8, 172.16/12,
   192.168/16, 169.254/16, IPv6 ULA and link-local, and loopback.
4. **Request limits:** JSON only, 40 MB body limit (Excel import), 120 s timeout, no CORS headers, unknown
   paths return 404.
5. **Unchanged rules:**
   - login, the 5-try lockout, roles and the canteen/warehouse lock are all enforced on the server
   - sessions live on the server
   - the audit log records the client IP for remote actions
6. **Offline mode opens no port.** The server only listens in server mode. The offline test still checks that
   the renderer makes zero network requests. A new test checks that nothing listens in Offline mode.
7. **Windows Firewall:** the installer adds an inbound rule for the app on **Private** networks only. If the
   rule is missing, Windows asks the first time the server starts.

### Settings storage

- The PC's mode lives in `userData/network.json`, outside the database so it works before a database exists:
  `{ mode: "offline" | "server" | "client", server: { port, autoStart }, client: { host, port, fingerprint, pairingCode, serverName } }`.
- The pairing code and certificate live in `userData/lan/`. They are not in backups, because a restored
  backup must not change who can connect.

### New actions

All of these are `local`:

| Action | Access | Purpose |
|---|---|---|
| `connection.get` | public | mode, server or client summary, app version. The pairing code is never in it |
| `connection.test` | public | `{host, port, pairingCode}` returns `{serverName, appVersion, schemaVersion, fingerprint, compatible}` |
| `connection.useServer` | public | `{host, port, pairingCode, fingerprint}`: saves, then reloads into client mode |
| `connection.useOffline` | public | switches back to the local database and reloads |
| `lan.status` | admin | `{running, port, addresses[], fingerprint, pairingCode, autoStart, clients[{ip, user, lastSeen}]}` |
| `lan.start` | admin | `{port?, autoStart?}` starts the server and saves `mode: "server"` |
| `lan.stop` | admin | stops the server and saves `mode: "offline"` |
| `lan.newPairingCode` | admin | rotates the pairing code |

`connection.*` is public because a brand-new client PC has no local account. Pointing a client at a different
server does not touch local data.

Version check: the client and the server must have the same `appVersion` major.minor and the same schema
version. Otherwise the client gets `SERVER_INCOMPATIBLE` "Update RockGold Inventory on this PC and the server
to the same version."

## Consequences

- No database rewrite, and everything built so far works as it did, including delete, reports and roles.
- The server PC must stay on with the app open. Back it up to USB, because backups are made only on the server.
- Clients cannot work while the server is down. This is accepted; offline sync is out of scope.
- The app version goes to **1.3.0**.

## Work breakdown

| # | Owner | Work |
|---|---|---|
| 1 | api-engineer | `backend/net/` (config, TLS certificate and fingerprint, lanServer, lanClient), the router `local`/`serverOnly`/`meta.remote` handling, the main.js wiring, the `connection.*` and `lan.*` actions, autostart at launch, the close warning |
| 2 | backend-dev | desktop-actions working in client mode (PDF, Excel, print, import through server data), the new `reports.excel` and `import.preview` actions, `serverOnly` flags on backup and restore, client IP in the audit log |
| 3 | frontend-dev | Settings → Network tab (server), Connection dialog (login and setup screens), top-bar mode badge, server-unreachable banner, hiding backup and restore on clients |
| 4 | devops | firewall rule in the NSIS installer, packaging any new dependency, version 1.3.0 |
| 5 | cybersecurity | review of the transport, pairing and remote action allowlist |
| 6 | qa | two-instance tests (server and client on one machine with separate `--user-data-dir`), plus the manual checklist |
