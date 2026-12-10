# RockGold Inventory (Offline)

*Formerly "Canteen Stock". Renamed in version 1.2.0; see [Updating](#9-updating-to-a-new-version-without-losing-data).*

An offline Windows desktop application for **canteen and warehouse** inventory management.
It works without internet, Google accounts or cloud services. All data is stored on
the computer in a local SQLite database, and you can back it up to a USB drive.

- **Platform:** Windows 10/11, 64-bit, single PC
- **Stack:** Electron 45, Node.js main process, SQLite (better-sqlite3, WAL, foreign keys on),
  Bootstrap 5, Bootstrap Icons and Chart.js. All of them are bundled, with no CDN.
- **Exports:** PDF (Electron `printToPDF`) and Excel `.xlsx` with 9 worksheets (xlsx-js-style)

---

## Contents
1. [Install](#1-install)
2. [First-run setup](#2-first-run-setup)
3. [Daily use](#3-daily-use)
4. [Monthly closing](#4-monthly-closing)
5. [Reports](#5-reports)
6. [Backup and restore](#6-backup-and-restore)
7. [Moving to a new PC](#7-moving-to-a-new-pc)
8. [Importing from the Google Sheets version](#8-importing-from-the-google-sheets-version)
9. [Updating to a new version without losing data](#9-updating-to-a-new-version-without-losing-data)
10. [Troubleshooting](#10-troubleshooting)
11. [For developers](#11-for-developers)

---

## 1. Install

You get two files from `dist/`:

| File | Use |
|---|---|
| `RockGoldInventory-Setup-x.y.z.exe` | **Installer (recommended).** Adds Start Menu and Desktop shortcuts. Installs for the current Windows user, so admin rights aren't needed. |
| `RockGoldInventory-Portable-x.y.z.exe` | Runs without installing, for example from a USB drive. It uses the same data folder as the installed version. |

1. Double-click `RockGoldInventory-Setup-x.y.z.exe`.
2. If Windows SmartScreen shows **"Windows protected your PC"**, click **More info → Run anyway**.
   This message appears because the build is not code-signed. See [Troubleshooting](#10-troubleshooting).
3. Choose the install folder, or keep the default, and finish. Open **RockGold Inventory** from the Desktop or the Start Menu.

## 2. First-run setup

On first launch a setup wizard appears:

1. **Canteen name.** It is shown on reports and in the title bar.
2. **First administrator.** Enter a full name, a username or email, and a password.
   The password needs at least 8 characters, including a letter and a number.
   **There are no default passwords.**

After setup:
- Go to **Settings → Users & Roles** and add accounts for the staff.
- In **Settings → General**, set the report signatories (Prepared / Checked / Approved By),
  the expiry warning days and the auto-lock time.
- If you used the Google Sheets version before, import your data as described in [section 8](#8-importing-from-the-google-sheets-version).

### Roles
| Action | Administrator | Canteen Staff | Warehouse Staff |
|---|:-:|:-:|:-:|
| Which inventory | Both (switch in the sidebar) | Canteen only | Warehouse only |
| Initial Stock, Additional Stock, New Item, Stock Out | ✓ | ✓ | ✓ |
| Dashboard, inventory, availability, monthly view, transactions, reports and exports | ✓ | ✓ | ✓ |
| Register suppliers | ✓ | ✓ | ✓ |
| Edit suppliers and items; manage categories / sections | ✓ | – | – |
| Inventory adjustments; monthly closing and reopening | ✓ | – | – |
| Users, settings, backup/restore, Excel import, diagnostics, audit log | ✓ | – | – |

Permissions and the inventory a user may see are enforced in the main process, not only
hidden in the screens. A staff request for the other inventory is refused and recorded in the audit log.

### Canteen and Warehouse
The app keeps two separate inventories with the same process (stock in, FIFO stock out,
adjustments, monthly closing, reports):

| | Canteen | Warehouse |
|---|---|---|
| Look | Forest green | Steel blue and amber, with a *Warehouse* badge on every page |
| Grouping | Categories | **Sections** (Office/Canteen, Truck/Service by default) |
| Unit price | Required | Optional (blank is recorded as 0) |
| Stock Out | Purpose | **Issued to** (required) and purpose |
| Monthly closing | Own periods | Own periods |

Items, sections, purchases, balances and reports never mix between the two. Suppliers and users are shared.
Administrators switch with the **Canteen / Warehouse** buttons at the top of the sidebar. Every
screen, report and import then works on the selected inventory. The warehouse name shown on
reports is set in **Settings → General**.

### Sign-in security
- Passwords are stored as salted **scrypt** hashes.
- After **5 wrong passwords** the account locks for **15 minutes**. An administrator can unlock it under Settings → Users.
- The app **auto-locks** after 15 idle minutes (configurable) and returns to the login screen.
- Changing your password signs out your other sessions. An administrator can reset any user's password.

## 3. Daily use

The colours always mean the same thing:
🟩 Initial Stock · 🟧 Additional Stock · 🟦 New Item · 🟥 Stock Out · 🟪 Adjustment

| Task | Where | Notes |
|---|---|---|
| Opening purchase of items not yet in the list | **Initial Stock** (multi-line) | An existing name is rejected and you are sent to Additional Stock. A similar name (plural, typo, or one name inside another) asks you to confirm. |
| Buying more of an existing item | **Additional Stock** (multi-line) | The unit price is prefilled from the last purchase. A live preview shows *Previous + Additional = New balance*. Each line becomes its own batch. |
| An item bought for the first time | **New Item** | Same duplicate checks as Initial Stock. |
| Ingredients used today / supplies issued (warehouse) | **Stock Out** (multi-line) | Shows the available quantity and the remaining quantity live. Quantities above stock are refused. Stock is taken oldest batch first (FIFO). |
| Spoiled / expired / damaged / lost / count correction | **Adjustments** (admin), or **Inventory → ⋮ → Adjust** | A reason is required. Spoiled, Expired, Damaged and Lost can only decrease stock. |
| "Do we have…?" | **Item Availability**, or the search box at the top (Ctrl+K) | Filter chips: Available, Low, Out, Expiring, Expired. |
| Alerts | 🔔 bell in the top bar | Low stock, out of stock, expiring and expired items. |

Every form asks you to confirm before saving. If any line fails, nothing is saved.
Submitting the same form twice by accident is applied only once.

**How balances are calculated.** The available quantity is the sum of the remaining
quantities of an item's batches. Every movement also writes a ledger transaction, and
the two always agree; **Settings → Diagnostics** checks this. History is never edited
or deleted. Mistakes are corrected with an adjustment.

**Expired stock.** Expired batches are excluded from Stock Out (configurable).
Discard them with an **Expired** adjustment. With no batch selected, it deducts only
from expired batches.

## 4. Monthly closing

Open **Monthly Monitoring** and pick the month in the top bar.

`Ending = Beginning + Initial + Additional − Stock Out + Adjustment In − Adjustment Out`

- Beginning is the previous month's ending.
- "Initial" counts Initial Stock and New Item Registration once.
- **Close month** (admin) freezes a snapshot. After that, no entry can be dated in or before that month.
- Close months in order: earlier months with activity must be closed first.
- When closing, the app checks that every beginning balance equals the previous closing balance. If any don't match, it refuses to close.
- **Reopen** (admin) works only on the latest closed month and needs a written reason.
  The old snapshot is kept, marked as superseded.

## 5. Reports

Open **Reports** and choose a month or a custom date range.
- **Preview** shows the report inside the app.
- **Export PDF** includes the summary, Initial/New Item stock, Additional stock, Stock Out, adjustments, purchase expenses, low stock, expirations and signature lines.
- **Export Excel** creates a workbook with 9 sheets: Monthly Inventory Summary, Item Masterlist, Initial Stock Records,
  Additional Stock Records, Stock Out Records, Inventory Adjustments, Transaction History, Supplier Directory and Monthly Analytics.
  It has ₱ currency cells, real dates, frozen headers, filters and totals.
- **Print** opens the Windows print dialog.

The save dialog remembers the last folder you used.

## 6. Backup and restore

**Automatic backups** are made when the app closes and once a day. They are saved in the
backups folder, and the newest 30 are kept. **Settings → Backup & Restore** shows the folder
location and the time of the last backup.

**Manual backup to a USB drive:** go to Settings → Backup & Restore → **Backup now…**, then choose the USB drive.
This creates a `.csbak` file containing the whole database plus a manifest (app version, date and SHA-256 checksum).

**Restore** (admin): Settings → Backup & Restore → **Restore from backup…**
1. The file and its checksum are verified. Damaged or foreign files are refused.
2. A safety backup of the current data is saved automatically (`…-pre-restore.csbak`).
3. Type `RESTORE` to confirm. The data is replaced and the app restarts.

> Recommended routine: plug in a USB drive at the end of each week (and after closing a month) and run **Backup now…**.

**Data locations** (for the Windows user who runs the app):

| What | Path |
|---|---|
| Database | `%APPDATA%\RockGold Inventory\data\canteen.db` |
| Automatic backups | `%APPDATA%\RockGold Inventory\backups\` |

## 7. Moving to a new PC

1. On the old PC: Settings → Backup & Restore → **Backup now…** → save the file to a USB drive.
2. On the new PC: install RockGold Inventory. Complete the setup wizard with a temporary admin account; the restore replaces it.
3. Settings → Backup & Restore → **Restore from backup…** → choose the file on the USB drive → type `RESTORE`.
4. The app restarts with all items, history, users and settings. Sign in with your usual account from the old PC.

## 8. Importing from the Google Sheets version

1. In the Google Sheets web app, open **Reports**, select the last month you used it and click **Export Excel**.
2. Copy the `.xlsx` file to this PC.
3. In RockGold Inventory, go to **Settings → Import from Excel → Choose Excel file…**
4. Review the preview:
   - **IMPORT:** the row will be added.
   - **SKIP:** the item already exists.
   - **ERROR:** for example, the unit is missing.

   The preview also lists new categories, suppliers to add, and the total opening value.
5. Choose the **cut-over date** (usually the last day of the last month kept in Google Sheets) and the supplier for opening balances, then click **Import**.

What gets imported:
- **Item Masterlist** sheet: items (name, category, unit, minimum stock, status), with the *Available Quantity* as the **opening balance**.
  Each balance is recorded as an **INITIAL STOCK** transaction dated on the cut-over date.
  The unit price comes from *Stock Value ÷ Quantity*, and the nearest expiry becomes the batch expiry.
- **Supplier Directory** sheet: suppliers that do not exist yet.

The opening balances then become the beginning stock of the next month.
Other workbooks also work if a sheet has an *Item Name* column and a *Unit* column.
The quantity column can be named *Quantity*, *Opening Balance*, *Available* and so on.

**Warehouse opening stock.** Switch to **Warehouse** first: the import always goes into the
inventory selected in the sidebar (shown at the top of the import tab). A simple sheet works:
*Item Name*, *Unit*, *Quantity* and optionally *Section* (or *Category*) and *Unit Cost*.
Rows without a section go to "Unassigned"; rows without a cost are valued at 0.

## 9. Updating to a new version without losing data

1. Make a backup to a USB drive first (Settings → Backup & Restore → Backup now…).
2. Close the app and run the new `RockGoldInventory-Setup-x.y.z.exe`. It installs over the old version.
3. Your data in `%APPDATA%\RockGold Inventory` is **not touched** by installing, updating or uninstalling.
   On first start the database is upgraded automatically through versioned migrations.
4. If a backup was made by a newer version, an older version refuses to open it rather than damage it.

**Upgrading from "Canteen Stock" (1.1.0 or older) to RockGold Inventory 1.2.0+**
- The installer replaces Canteen Stock: one app, one shortcut, now called *RockGold Inventory*.
- On first start your data is **copied** from `%APPDATA%\Canteen Stock` to `%APPDATA%\RockGold Inventory`
  (database, backups and window size). Users, passwords and history are unchanged.
- The old folder is left as it was, with a note `MOVED-TO-RockGold-Inventory.txt`. Delete it once you have
  checked that everything is there.
- Old `.csbak` backups still restore normally.
- If the copy fails, the app shows a message and stops without creating anything, so the next start tries again.

## 10. Troubleshooting

| Problem | Solution |
|---|---|
| **"Windows protected your PC" (SmartScreen)** | The build is not code-signed. Click **More info → Run anyway**. You only need to do this once per version. Antivirus software may also ask you to allow it. |
| Forgot password | Another administrator can reset it under Settings → Users → ⋮ → Reset password. If no administrator can sign in, restore a backup from a time when you knew the password. |
| "Account is locked" | Wait 15 minutes, or ask an administrator to **Unlock** it. |
| "Month is closed" when saving | The entry date is in a closed month. Use a date in an open month, or ask an admin to reopen the latest closed month (a reason is required). |
| "Not enough stock" on Stock Out | The quantity is more than the usable stock on that date. Expired batches and batches bought after that date don't count. Discard expired stock with an Expired adjustment. |
| Numbers look wrong | Open **Settings → Diagnostics → Run check**. It compares the ledger with the batches for every item. |
| The app does not start / shows "Database error" | Restart Windows, then try again. If the database is damaged, reinstall and restore the newest `.csbak` from `%APPDATA%\RockGold Inventory\backups`. |
| Opening the app twice | Only one copy runs. Opening it again brings the existing window to the front. |
| Restore refused: "checksum mismatch" | The backup file is damaged (for example, the USB drive was removed while it was copying). Use another backup. |

## 11. For developers

The code is split by layer. **To track down a bug, start with [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)**,
which maps each screen to its frontend file, API actions and backend service. Log bugs in [docs/BUGS.md](docs/BUGS.md).

```
frontend/             UI: index.html, css/, js/ (api.js client, app.js shell, ui-kit.js, pages/*.js), vendor/
electron/             desktop shell
  main.js             window, security, IPC bridge, automatic backups
  preload.js          exposes only window.api.call(action, payload)
backend/
  api/
    actions.js        API catalogue: every action name → service function + access level
    desktop-actions.js  actions that need Electron: save dialogs, PDF, print, backup/restore, import picker
    router.js         login and role check, transaction + request-ID idempotency, error mapping
  services/           business logic (inventory, initialStock, additionalStock, newItem, purchase, stockOut,
                      batch (FIFO), ledger, adjustment, monthly, dashboard, report, excel, supplier,
                      category, auth, backup, import, audit, settings, util)
  db/                 connection.js, migrations/, seed.js
tests/
  backend/            logic tests through the real API router (node:test)
  security/           offline and hardening checks; also launches the e2e UI smoke test
  e2e/                Electron UI smoke test and PDF smoke test
  helpers.js          temporary database + API test client
build/                icons and electron-builder config
scripts/              vendor copy, icon generator
docs/                 ARCHITECTURE.md (bug map), BUGS.md (bug log), adr/, manual UI test checklist
```

```powershell
npm install          # also copies Bootstrap / icons / Chart.js into frontend/vendor
npm start            # run the app
npm test             # backend/security tests and the Electron PDF smoke test
npm run test:all      # backend/security suite plus the Playwright TypeScript app flow
npm run test:e2e      # only the Playwright desktop app automation
npm run typecheck:e2e # type-check the Playwright TypeScript files
npm run test:ui      # Playwright UI test against the packaged v1.4.0 app
npm run test:ui:source # opt-in legacy smoke test for the source checkout
npm run dist         # build dist/RockGoldInventory-Setup-x.y.z.exe and RockGoldInventory-Portable-x.y.z.exe
npm run icon         # regenerate build/icon.ico and icon.png
```

The Playwright run launches the packaged v1.4.0 executable from `dist/1.4.0/win-unpacked/` with a temporary user-data folder,
creates sample stock through the UI, opens each primary screen and Settings tab, checks for renderer errors and narrow-window overflow,
and verifies login rejection. It automates Electron's bundled Chromium. Failure traces, screenshots and the HTML report are written under
`test-results/` and `playwright-report/`.

**Security model:** `contextIsolation: true`, `nodeIntegration: false` and `sandbox: true`.
Strict Content-Security-Policy. Every non-`file:` request is cancelled, and navigation or new windows are blocked.
All validation, permissions and SQL run in the backend (Electron main process), never in the frontend. SQL is parameterized only.
The ledger, stock-in, stock-out, adjustment and audit tables are protected by database triggers that refuse UPDATE and DELETE.

**Data integrity:** every write runs in one SQLite transaction (all-or-nothing). Form submissions carry a client
request ID, stored in the `requests` table, so a repeated ID returns the original result.
Readable sequential IDs (`ITM-00001`, `BAT-000001`, `TXN-0000001`, …) are generated inside the transaction.

The automated tests cover the 21 specification scenarios. The manual checklist is in [docs/MANUAL-TEST-CHECKLIST.md](docs/MANUAL-TEST-CHECKLIST.md).
