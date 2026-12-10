# Architecture & bug map

RockGold Inventory (formerly Canteen Stock) is an offline Electron desktop app. The code is split into four parts:

```
frontend/   UI: what the user sees (HTML, CSS, browser JavaScript). No database access.
electron/   Desktop shell: opens the window, security lockdown, bridge between UI and backend.
backend/    All business rules and data.
  api/        The API: the list of actions the UI can call, and the router that runs them.
  services/   Business logic (stock in/out, FIFO, monthly closing, reports, users, backup...).
  db/         SQLite connection, schema migrations, seed data.
  net/        LAN mode: network.json, TLS certificate, pairing, LAN server and client (ADR 0004).
tests/      backend/ (logic tests), net/ (LAN mode), security/ (offline & hardening), e2e/ (real-app smoke tests).
build/      Icons and installer config.   scripts/  Build helpers.   docs/  Documentation.
```

## How a click becomes a database change

```
frontend/js/pages/stockout.js        API.call('stockOut.submit', {...})
        │
frontend/js/api.js                   returns data, or throws ApiError(code, message)
        │
electron/preload.js                  window.api.call → IPC 'api' (adds the session token)
        │
electron/main.js                     ipcMain.handle('api') → checks caller is the app window
        │
backend/api/router.js                login check → admin check → request-ID check → SQLite transaction
        │
backend/api/actions.js               'stockOut.submit' → stockOut.submit
        │
backend/services/stockOut.js         validation + FIFO (batch.js) + ledger entry (ledger.js)
        │
backend/db/connection.js             canteen.db  (%APPDATA%\RockGold Inventory\data\)
```

Every response has the shape `{ ok: true, data }` or `{ ok: false, error: { code, message } }`.

## LAN mode (one server PC, many client PCs)

See [ADR 0004](adr/0004-lan-mode.md). The PC's mode is in `userData/network.json` (`backend/net/config.js`):
**Offline** (default; no port is opened), **LAN server** (this PC's database, also served to clients) or **LAN client**
(the server's data; the local database is neither opened nor migrated).

```
Client PC                                          Server PC
renderer --IPC--> main --> router (client mode) --HTTPS--> lanServer --> router.dispatch(meta.remote) --> services --> SQLite
                           local actions run here, ctx.db = null       same roles, site lock, transactions, idempotency
```

- `backend/net/mode.js`: reads network.json at launch, points the router at the server in client mode, starts the
  LAN server at launch when `mode: "server"` and `autoStart` is on, and backs `connection.*` / `lan.*`
  (`backend/api/net-actions.js`). `electron/main.js` wires it and asks before quitting while clients were active in the last 5 minutes.
- `electron/server-pc.js` (ADR 0005): while the LAN server runs, a tray icon, close = hide to the tray, "Keep this PC awake"
  (powerSaveBlocker) and "Start with Windows" (login item with `--hidden`); options in `server-pc.json`, actions
  `lan.serverOptions` / `lan.setServerOptions` in `backend/api/server-pc-actions.js`. It follows `net.onChange`, and reads
  `net.pairRequests()` every 3 s to notify about pairing requests while the window is hidden or minimized (no match code). A real
  quit (tray → Quit) goes through `before-quit` in `main.js`: tray released, server stopped, close backup, database closed.
- `backend/net/lanServer.js`: HTTPS. `GET /rg/hello` (public facts, no secrets) and `POST /rg/call` (`{action, payload, token}`).
  Before the TLS handshake: private source addresses only (`ipFilter.js`), blocked IPs dropped, at most 8 connections per IP;
  10 s for the handshake and the headers. Pairing proof on every call (10 wrong from one IP = 15-minute block, audited), version
  check, JSON only, `X-RG-Action` must match the body; body limit 1 MiB (41 MiB only for `import.preview`), at most 100 MiB of
  bodies in flight, 120 s timeout, 404 for anything else.
- `backend/net/lanClient.js`: forwards actions; the server's self-signed certificate is pinned by its SHA-256 fingerprint
  (checked on `secureConnect`, before anything is sent). Pinning fails closed: no valid pin, no connection; only "Test connection"
  (`probe`, `allowUnpinned`) connects unpinned, and it sends nothing secret. Timeouts: 15 s, 120 s for `reports.*`, `import.*` and the item deletes.
- `backend/net/identity.js`: certificate (`userData/lan/cert.pem`, `key.pem`) and pairing code (`userData/lan/pairing.json`),
  never in backups. The `X-RG-Pairing` header carries an HMAC of the code bound to the certificate fingerprint, not the code itself.
- Easy pairing ([ADR 0005](adr/0005-easy-lan-pairing.md)):
  - `backend/net/discovery.js`: while the LAN server runs it answers discovery on **UDP 4501** (private sources only, 20 answers
    per IP / 300 in total per 10 s, padded 400-byte queries, answer never longer than the query, no secrets). `lan.discover`
    queries 255.255.255.255 and each interface's directed broadcast and dedups by fingerprint.
  - `backend/net/pairing.js`: approve-on-server pairing over HTTPS (`POST /rg/pair/start|reveal|status|cancel`, wire format in
    `protocol.js`). Commit-then-reveal; both screens show a 6-digit code from SHA-256(fingerprint ‖ clientNonce ‖ serverNonce).
    Limits: 1 pending per IP, 5 in total, 10 starts per IP per 15 min (`PAIR_BUSY`); 3-minute expiry.
  - `backend/net/devices.js`: approved PCs in `userData/lan/devices.json` (SHA-256 of each 32-byte device key only). A client
    authenticates with `X-RG-Device` (falls back to `X-RG-Pairing`, the 1.3.0 code). Sessions made through a device are tied to
    it; removing it ends them, and its next request gets `DEVICE_REMOVED`. The client keeps `deviceId` / `deviceKey` in network.json.
  - Re-discovery (`mode.js`): a client whose server is unreachable looks for the same fingerprint (at most every 30 s), confirms it
    over TLS with the pinned certificate, saves the new address and reports it once as `connection.get` `client.movedFrom`.
  - `net.onChange(listener)` (`mode.js`): fires after start / stop / mode changes and when the connected client count changes.
- Router flags (`backend/api/router.js`): `local: true` runs only on the PC with the window (dialogs, PDF, print, `connection.*`, `lan.*`);
  `serverOnly: true` needs the server's disk (`backup.*`; `clientMessage` is the text a client sees). Remote requests for either get
  `NOT_AVAILABLE_REMOTELY`; a client asking for a `serverOnly` action gets `NOT_AVAILABLE_ON_CLIENT`.
  **Over the network the rule is deny by default:** only the names in `REMOTE_ACTIONS` in `router.js` are reachable (never
  `setup.complete`, never a local or serverOnly action). `tests/net/remote-allowlist.test.js` holds the exact list; a new action
  that clients need must be added to both, with a security review. Audit entries written for a remote request start with `[LAN <client IP>]`.
- Changing a PC's connection (`connection.useServer` / `useOffline`) needs `admin: { username, password }` as given by
  `connection.get` `changeRequires`: `localAdmin` (this PC's database has an active administrator; checked with the normal sign-in
  and lockout against that database, opened only for the check in client mode), `serverAdmin` (client mode, server reachable; checked
  with `auth.login` + `auth.logout` on the server) or `none` (fresh PC, or unreachable server and no local administrator).
  Both are refused on the server PC itself (use Stop LAN server).
- Every handler gets `ctx.isClient` and `ctx.call(action, payload) -> Promise<data>` (throws `AppError`): it runs another action as the
  same user and site, on this PC or, in client mode, on the server. Local actions use it to fetch data (`reports.html`, `reports.excel`,
  `import.preview`). On a client, a local action's token is checked with the server's `auth.me` and `ctx.db` is `null`.
- Error codes: `SERVER_UNREACHABLE`, `SERVER_INCOMPATIBLE` (app major.minor or schema differ), `SERVER_CERT_CHANGED`, `PAIRING_FAILED`,
  `NOT_AVAILABLE_ON_CLIENT`, `NOT_AVAILABLE_REMOTELY`, `PORT_IN_USE` (lan.start); ADR 0005: `PAIR_BUSY`, `PAIR_DENIED`, `PAIR_EXPIRED`,
  `PAIR_MISMATCH`, `DEVICE_REMOVED`, `NOT_SERVER` (a server-PC action on another PC), `NOT_CLIENT` (a client-PC action on the server PC).

| Symptom | Start in |
|---|---|
| "Cannot reach the server at …" | The server PC is off, the app is closed, the port is blocked (Windows Firewall), or the address changed. `lanClient.js` |
| "…not using the security certificate this PC was paired with" | `userData/lan/cert.pem` on the server was recreated; pair again (Connection). `identity.js` |
| "The pairing code is wrong or has been changed" / "Too many wrong pairing codes" | New pairing code on the server, or a 15-minute IP block. `lanServer.js` |
| "Find server" lists nothing | The server is stopped, UDP 4501 is blocked (firewall rule, Private profile) or used by another program (`lan.status` `discovery.error`), or the PCs are on different subnets. Type the address instead. `discovery.js` |
| "…removed from the server's list of approved PCs" (`DEVICE_REMOVED`) | An administrator removed the PC (Settings → Network → approved PCs, audit `LAN_DEVICE_REMOVED`); pair again. `devices.js` |
| "…too many requests waiting" / "already has a request waiting" (`PAIR_BUSY`) | Pairing limits in `pairing.js`; answer or let pending requests expire (3 minutes). |
| A button works on the server PC but says "not available" on a client | The action's `local` / `serverOnly` flag in `desktop-actions.js`, `net-actions.js`, or the action is missing from `REMOTE_ACTIONS` in `router.js` |

## Canteen and Warehouse (sites)

Both inventories live in the same database (see [ADR 0002](adr/0002-canteen-and-warehouse-sites.md)).

- `frontend/js/api.js` adds `site` (from `App.site`) to every call.
- `backend/api/router.js` turns it into `ctx.site` with `backend/services/site.js` `forUser()`:
  staff are locked to their role's site, admins choose. A staff request for the other site → `FORBIDDEN` + audit entry.
- Services call `site.must(ctx.site)` and filter: `items.site`, `categories.site`, `purchases.site`,
  `monthly_periods.site`; everything else joins through `item_id IN (SELECT item_id FROM items WHERE site = ?)`.
- Warehouse-only rules: optional unit price (`purchase.unitPrice`), required *Issued to* (`stockOut.js`, column `stock_out.issued_to`).
- UI: `App.isWarehouse()`, `App.t()` (wording), `App.applySiteTheme()` → `body.site-warehouse` tokens at the end of `app.css`.

| Symptom | Start in |
|---|---|
| Item or figure from the other inventory shows up | The service's query is missing the site filter. `tests/backend/sites.test.js` has isolation tests to copy. |
| "Your account can only access the canteen/warehouse." | `backend/services/site.js` `forUser()`; the user's role |
| Wrong colours or wording in the warehouse | `body.site-warehouse` in `frontend/css/app.css`; `WAREHOUSE_TERMS` in `frontend/js/app.js` |

## Where to look when something breaks

**Step 1. Which layer?**

| Symptom | Layer | Start in |
|---|---|---|
| Button does nothing, layout is wrong, wrong text or format, a page won't open | Frontend | `frontend/js/pages/<page>.js`, `frontend/css/app.css` |
| An error toast with a clear message ("Not enough stock", "Month is closed") | Backend rule | The service behind that action (table below) |
| "An unexpected error occurred. Nothing was saved." | Backend crash | Error code `INTERNAL`. The real error is logged by `backend/api/router.js` (`[router] internal error`). Run `npm start` to see it in the terminal. |
| "Unknown action: …" | API | The name is missing from `backend/api/actions.js` or `backend/api/desktop-actions.js` |
| "This action requires an administrator account." | API | The `access:` value in `backend/api/actions.js` |
| Numbers wrong (balance, monthly totals, report figures) | Backend | `ledger.js`, `batch.js`, `monthly.js`, `report.js`. Settings → Diagnostics runs the ledger vs. batch check. |
| Save dialog, PDF, print, backup/restore, Excel import file picker, item delete | Desktop API | `backend/api/desktop-actions.js` |
| App won't start, window, auto-backup, "Database error" | Shell / DB | `electron/main.js`, `backend/db/connection.js`, `backend/db/migrations/` |
| Server PC: tray icon, window hides instead of quitting, Start with Windows, PC goes to sleep, no notification for a pairing request | Shell | `electron/server-pc.js`, `electron/main.js` (`onWindowClose`, `quitFromTray`, `before-quit`), `backend/api/server-pc-actions.js` |
| Client PC cannot connect, server not listening, "not available on a client/remotely" | LAN | [LAN mode](#lan-mode-one-server-pc-many-client-pcs) above, `backend/net/` |

**Step 2. Screen → files**

| Screen | Frontend | API actions it calls | Backend service(s) |
|---|---|---|---|
| Setup wizard, login, lock, top bar, alerts bell | `js/app.js` | `setup.*`, `auth.*`, `inventory.notifications`, `app.info` (local) | `auth.js`, `inventory.js` |
| Connection dialog (login and setup screens), top-bar mode badge, "no longer approved" banner | `js/app.js` | `connection.get`, `connection.test`, `connection.useServer`, `connection.useOffline` (all public, local) | `api/net-actions.js` → `net/mode.js`, `net/lanClient.js` |
| Find server + waiting for approval (setup "Another PC", Connection dialog), approval popup on the server PC | `js/pairing.js` | client: `lan.discover`, `lan.pairStart`, `lan.pairStatus`, `lan.pairCancel`; server: `lan.pairRequests`, `lan.pairApprove`, `lan.pairDeny` (all public, local; ADR 0005) | `api/net-actions.js` → `net/discovery.js`, `net/pairing.js`, `net/devices.js` |
| Settings → Network (LAN server) | `pages/settings.js` | `lan.status`, `lan.pairingCode` (Show / Copy), `lan.start`, `lan.stop`, `lan.newPairingCode`, `lan.devices`, `lan.removeDevice`, `lan.serverOptions`, `lan.setServerOptions` (all admin, local) | `api/net-actions.js` → `net/mode.js`, `net/lanServer.js`, `net/identity.js`, `net/devices.js`; `api/server-pc-actions.js` |
| Dashboard | `pages/dashboard.js` | `dashboard.get` | `dashboard.js` |
| Inventory list, item details/edit | `pages/inventory.js`, `pages/shared.js` | `inventory.list`, `inventory.details`, `inventory.update` | `inventory.js` |
| Initial Stock / Additional Stock / New Item | `pages/stockin.js` | `initialStock.submit`, `additionalStock.submit`, `newItem.submit`, `inventory.checkName`, `inventory.picker` | `initialStock.js` / `additionalStock.js` / `newItem.js` → `purchase.js` (shared stock-in engine) → `batch.js`, `ledger.js` |
| Stock Out | `pages/stockout.js` | `stockOut.submit`, `inventory.picker` | `stockOut.js` → `batch.js` (FIFO), `ledger.js` |
| Item Availability (search, admin permanent delete) | `pages/availability.js` | `inventory.availability`, `inventory.delete`, `inventory.deleteAll` (the two deletes are in `api/desktop-actions.js`, shared: on a client they run on the server, with the server's safety backup) | `inventory.js` (`deleteWithBackup`: pre-delete backup via `backup.js`, then `itemPurge.js` in one transaction) |
| Categories | `pages/categories.js` | `categories.*` | `category.js` |
| Suppliers | `pages/suppliers.js`, `pages/shared.js` (quick-add) | `suppliers.*` | `supplier.js` |
| Monthly Monitoring / closing | `pages/monthly.js` | `monthly.*` | `monthly.js`, `ledger.js` |
| Transactions | `pages/transactions.js` | `transactions.list` | `inventory.js` |
| Reports (preview, PDF, Excel, print) | `pages/reports.js` | `reports.html`, `reports.excel` (workbook as base64), `reports.logExport` (audit entry for a saved file), `reports.exportPdf`, `reports.exportExcel`, `reports.print`, `files.reveal` (the last four local) | `report.js` (data + HTML), `excel.js`; dialogs in `api/desktop-actions.js`, which fetch data with `ctx.call` |
| Settings → Users, General, Audit log, Diagnostics | `pages/settings.js` | `users.*`, `settings.*`, `audit.list`, `diagnostics.integrity` | `auth.js`, `settings.js`, `audit.js`, `inventory.js` |
| Settings → Backup & Restore | `pages/settings.js` | `backup.*` (serverOnly: hidden and refused on LAN clients) | `backup.js`; dialogs and restart in `api/desktop-actions.js` |
| Settings → Import from Excel | `pages/settings.js` | `import.chooseFile` (local: reads the file, max 30 MB), `import.preview` (file as base64), `import.commit` | `import.js`; file picker in `api/desktop-actions.js` |

Shared frontend code: `js/ui-kit.js` (tables, modals, toasts, formatting, item picker), `js/api.js` (API client).
Shared backend code: `services/util.js` (validation, errors, dates, IDs), `services/constants.js`, `services/audit.js`.

**Step 3. Reproduce it in a test.** Backend bugs can almost always be reproduced without the UI.
Copy a test from `tests/backend/` (they call actions through the real router via `tests/helpers.js`),
make it fail, fix the bug, and keep the test. Record the bug in [BUGS.md](BUGS.md).

## Rules that keep the layers clean
- `frontend/` never touches the database or Node. It only calls `API.call(action, payload)`.
- New features add an action to `backend/api/actions.js` and logic to `backend/services/`. Validation and permissions live in the backend, never only in the UI.
- Only `electron/` and `backend/api/desktop-actions.js` import `electron`. Services stay plain Node, so they can be tested with `npm test`.
- Only `backend/net/` may use network modules (`https`, `tls`, `net`), and it listens only in LAN server mode. The renderer never
  makes a network request (CSP `connect-src 'none'`); `tests/security/offline.test.js` and `tests/net/offline-no-listen.test.js` check both.
- A new action that must not run over the network gets `local: true` (or `serverOnly: true`). An action LAN clients need must be added
  to `REMOTE_ACTIONS` in `backend/api/router.js` and to the snapshot in `tests/net/remote-allowlist.test.js`; nothing else is reachable remotely.
- History tables are append-only: never UPDATE or DELETE history rows. Database triggers enforce it.
  The one controlled exception is the admin permanent item delete (`inventory.delete` / `inventory.deleteAll`):
  `services/itemPurge.js` `purgeItems()` removes an item together with all of its history, and only after a
  `pre-delete` safety backup in the backups folder. Migration 003 lets the triggers allow a delete only for items
  listed in `item_delete_allow`, which `purgeItems` fills and empties inside one transaction. No other code may
  delete history. `audit_log` is never purged.
- The Adjustment feature was removed (no `adjustments.*` actions). `ADJUSTMENT IN` / `ADJUSTMENT OUT` ledger rows and
  `adjustments` records from older data stay in the database and still count in balances, monthly figures and reports.

## Debugging tips
- `npm start` runs the app from source. Backend errors (`[router] internal error`, `[backup] …`) print in that terminal.
  DevTools are allowed in development builds, but the app removes its menu, so no keyboard shortcut opens them yet.
  For frontend errors, use `npm run test:ui`: it fails on any UI error and prints it.
- `npm test` runs all tests in about 2 minutes. To run one file: `node --test tests/backend/inventory.test.js`.
- `npm run test:ui` runs the real app end to end and saves screenshots in `./test-screenshots`.
