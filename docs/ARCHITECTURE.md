# Architecture & bug map

RockGold Inventory (formerly Canteen Stock) is an offline Electron desktop app. The code is split into four parts:

```
frontend/   UI: what the user sees (HTML, CSS, browser JavaScript). No database access.
electron/   Desktop shell: opens the window, security lockdown, bridge between UI and backend.
backend/    All business rules and data.
  api/        The API: the list of actions the UI can call, and the router that runs them.
  services/   Business logic (stock in/out, FIFO, monthly closing, reports, users, backup...).
  db/         SQLite connection, schema migrations, seed data.
tests/      backend/ (logic tests), security/ (offline & hardening), e2e/ (real-app smoke tests).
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
| Save dialog, PDF, print, backup/restore, Excel import file picker | Desktop API | `backend/api/desktop-actions.js` |
| App won't start, window, auto-backup, "Database error" | Shell / DB | `electron/main.js`, `backend/db/connection.js`, `backend/db/migrations/` |

**Step 2. Screen → files**

| Screen | Frontend | API actions it calls | Backend service(s) |
|---|---|---|---|
| Setup wizard, login, lock, top bar, alerts bell | `js/app.js` | `setup.*`, `auth.*`, `inventory.notifications`, `app.info` | `auth.js`, `inventory.js` |
| Dashboard | `pages/dashboard.js` | `dashboard.get` | `dashboard.js` |
| Inventory list, item details/edit | `pages/inventory.js`, `pages/shared.js` | `inventory.list`, `inventory.details`, `inventory.update` | `inventory.js` |
| Initial Stock / Additional Stock / New Item | `pages/stockin.js` | `initialStock.submit`, `additionalStock.submit`, `newItem.submit`, `inventory.checkName`, `inventory.picker` | `initialStock.js` / `additionalStock.js` / `newItem.js` → `purchase.js` (shared stock-in engine) → `batch.js`, `ledger.js` |
| Stock Out | `pages/stockout.js` | `stockOut.submit`, `inventory.picker` | `stockOut.js` → `batch.js` (FIFO), `ledger.js` |
| Adjustments | `pages/adjustments.js` | `adjustments.submit`, `adjustments.list` | `adjustment.js` |
| Item Availability | `pages/availability.js` | `inventory.availability` | `inventory.js` |
| Categories | `pages/categories.js` | `categories.*` | `category.js` |
| Suppliers | `pages/suppliers.js`, `pages/shared.js` (quick-add) | `suppliers.*` | `supplier.js` |
| Monthly Monitoring / closing | `pages/monthly.js` | `monthly.*` | `monthly.js`, `ledger.js` |
| Transactions | `pages/transactions.js` | `transactions.list` | `inventory.js` |
| Reports (preview, PDF, Excel, print) | `pages/reports.js` | `reports.html`, `reports.exportPdf`, `reports.exportExcel`, `reports.print`, `files.reveal` | `report.js` (data + HTML), `excel.js`; dialogs in `api/desktop-actions.js` |
| Settings → Users, General, Audit log, Diagnostics | `pages/settings.js` | `users.*`, `settings.*`, `audit.list`, `diagnostics.integrity` | `auth.js`, `settings.js`, `audit.js`, `inventory.js` |
| Settings → Backup & Restore | `pages/settings.js` | `backup.*` | `backup.js`; dialogs and restart in `api/desktop-actions.js` |
| Settings → Import from Excel | `pages/settings.js` | `import.chooseFile`, `import.commit` | `import.js`; file picker in `api/desktop-actions.js` |

Shared frontend code: `js/ui-kit.js` (tables, modals, toasts, formatting, item picker), `js/api.js` (API client).
Shared backend code: `services/util.js` (validation, errors, dates, IDs), `services/constants.js`, `services/audit.js`.

**Step 3. Reproduce it in a test.** Backend bugs can almost always be reproduced without the UI.
Copy a test from `tests/backend/` (they call actions through the real router via `tests/helpers.js`),
make it fail, fix the bug, and keep the test. Record the bug in [BUGS.md](BUGS.md).

## Rules that keep the layers clean
- `frontend/` never touches the database or Node. It only calls `API.call(action, payload)`.
- New features add an action to `backend/api/actions.js` and logic to `backend/services/`. Validation and permissions live in the backend, never only in the UI.
- Only `electron/` and `backend/api/desktop-actions.js` import `electron`. Services stay plain Node, so they can be tested with `npm test`.
- History tables are append-only. Fix mistakes with an adjustment, never with UPDATE or DELETE.

## Debugging tips
- `npm start` runs the app from source. Backend errors (`[router] internal error`, `[backup] …`) print in that terminal.
  DevTools are allowed in development builds, but the app removes its menu, so no keyboard shortcut opens them yet.
  For frontend errors, use `npm run test:ui`: it fails on any UI error and prints it.
- `npm test` runs all tests in about 2 minutes. To run one file: `node --test tests/backend/inventory.test.js`.
- `npm run test:ui` runs the real app end to end and saves screenshots in `./test-screenshots`.
