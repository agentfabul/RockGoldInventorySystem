# Manual UI Test Checklist

Run this on a clean Windows 10/11 PC, with the network cable unplugged and Wi-Fi off.
Tick each box. Use a fresh install, or delete `%APPDATA%\RockGold Inventory` first (and `%APPDATA%\Canteen Stock`, or its data is copied in on first start).

## A. Install and first run
- [ ] The installer runs. SmartScreen "More info → Run anyway" works. Desktop and Start Menu shortcuts are created.
- [ ] The setup wizard appears. A blank canteen name is refused. Mismatched passwords are refused. A weak password (`abc`) is refused.
- [ ] After setup the dashboard opens with every card at 0 and empty charts.
- [ ] Close the app and reopen it. The login screen appears and the window keeps its previous size and position.
- [ ] Open the app a second time. The existing window comes to the front and no second copy starts.

## B. Authentication
- [ ] A wrong password shows an error and the number of attempts left.
- [ ] After 5 wrong passwords the account is locked. The right password is refused for 15 minutes.
- [ ] An admin can **Unlock** the account under Settings → Users.
- [ ] Set auto-lock to 1 minute and leave the app idle. It returns to the login screen with an inactivity message.
- [ ] User menu → Lock / Sign out return to the login screen.
- [ ] Change password: a wrong current password is refused. After a successful change, the new password works and the old one doesn't.
- [ ] Staff account: the Settings tabs show only General (read-only) and About. Item Availability has no trash buttons and no **Delete all items** button.

## C. Stock entry
- [ ] **Initial Stock:** enter 3 lines (Rice 50 kg @48, Cooking Oil 12 L @120 min 10, Fresh Milk 6 L with expiry in 4 days). Totals update live. The confirmation dialog lists the lines. The success summary shows the new balances.
- [ ] Initial Stock: typing "rice" shows "Already exists — use Additional Stock". Saving it is rejected and offers Additional Stock.
- [ ] Typing "Rices" shows a similar-name warning. Saving asks for confirmation.
- [ ] **Additional Stock:** search "Ric" with arrow keys and Enter. The current quantity and last price are prefilled. The preview shows "50 + 10 = 60 kg". After saving, the balance is 60 and Item Details shows 2 batches.
- [ ] **New Item:** Margarine 5 packs gets a new `ITM-` ID.
- [ ] Quick-add supplier (+ button) from a purchase form. The new supplier is selected.
- [ ] **Stock Out:** the item picker shows the available quantity. Entering more than available turns the field red with "Only X available". Saving with 5 kg reduces Rice to 55.
- [ ] Stock Out on an item with only expired stock is refused with a message saying the stock is expired and cannot be used (no mention of adjustments).
- [ ] Press **Enter** in a form: the confirmation dialog appears. **Esc** closes dialogs.

## D. Adjustments removed (old data still counts)
- [ ] No **Adjustments** entry in the sidebar for any role. The Inventory row menu and Item Details have no **Adjust** button.
- [ ] Fresh database: Inventory has no "Adj." column, Monthly Monitoring has no Adj In / Adj Out columns, the Ending formula line doesn't mention adjustments, and the Dashboard has no "Recent adjustments" list.
- [ ] Database from v1.2.0 or older that has adjustments (restore a backup made before the upgrade): the app opens, Settings → Diagnostics is all green and balances are unchanged.
- [ ] On that database, for a month with adjustments: Inventory shows the "Adj." column, Monthly Monitoring shows Adj In / Adj Out with "(past adjustments)" in the formula line, and Ending = Beginning + Initial + Additional − Out + Adj In − Adj Out.
- [ ] Transactions: filtering by ADJUSTMENT IN / ADJUSTMENT OUT lists the old rows (purple pills). Item Details shows a **Past adjustments** tab and the rows in Transaction history.
- [ ] The report for that month shows Adj In / Adj Out columns in the Monthly Summary; months without adjustments don't.

## D2. Permanent item delete (admin, Item Availability)
- [ ] Each card has a trash button. Clicking it opens only the delete dialog (Item Details does not open). Enter on the focused trash button does the same.
- [ ] **Delete item** stays disabled until the item ID is typed exactly; a wrong or lower-case ID keeps it disabled.
- [ ] After deleting: a toast names the backup file, the card disappears, and Settings → Backup & Restore lists a `…-pre-delete.csbak` file. The audit log has a DELETE_ITEM entry naming the backup.
- [ ] Delete an item that was part of a **closed** month, then open that month in Monthly Monitoring and in Reports: the month is still CLOSED, opens without errors and no longer lists the item; the totals add up to the remaining rows.
- [ ] **Delete all items** shows how many items (including inactive) will be deleted and the site name. The button stays disabled until **DELETE ALL CANTEEN** (or **DELETE ALL WAREHOUSE** in the warehouse) is typed exactly and your password is entered.
- [ ] A wrong password is refused and nothing is deleted. Cancel deletes nothing.
- [ ] Delete all in the canteen leaves every warehouse item untouched (switch site and check), and the other way round.
- [ ] Delete all on a site with no items says there is nothing to delete and takes no backup.
- [ ] Restoring the pre-delete backup brings the deleted items and their history back.

## E. Inventory, availability, search
- [ ] Inventory: sort by every column, search, filter by category and status, change page size.
- [ ] Badges show correctly: LOW STOCK (≤ minimum), OUT OF STOCK, EXPIRING SOON (≤ 7 days), EXPIRED. Several can appear at once.
- [ ] Row menu → Initial Stock on an existing item explains it exists and offers Additional Stock.
- [ ] Edit Details (admin): Unit is locked for items with transactions. Renaming to an existing name is refused.
- [ ] Item Availability: the filter chip counts are correct. Cards show last purchase, last consumption and expiry.
- [ ] Top search (Ctrl+K) opens Item Availability filtered.
- [ ] Notification bell lists low, out-of-stock, expiring and expired items. Clicking one opens Item Details.

## F. Monthly monitoring
- [ ] Figures match the ledger: Ending = Beginning + Initial + Additional − Out (+ Adj In − Adj Out for months with past adjustments).
- [ ] Close the month (admin). Its status becomes CLOSED and Period history updates.
- [ ] Try to record a Stock Out dated in the closed month. It is refused with "month is closed".
- [ ] The next month's Beginning equals the closed month's Ending, and Initial is not counted twice.
- [ ] Reopen without a reason is refused. Reopen with a reason works. Close it again.

## G. Dashboard
- [ ] Changing the month/year in the top bar changes every card and chart.
- [ ] The top-10 consumed tooltip shows quantity and unit. Cross-item charts use peso values or counts only.
- [ ] Clicking cards opens the related filtered pages.

## H. Reports
- [ ] The preview renders inside the app for a month and for a custom range.
- [ ] **Contents** defaults to **Monthly summary only**: the preview shows the header, the 5 KPI cards, the Monthly Summary table and the signature lines, nothing else. Switching to **Full report** re-renders the preview with sections 1–7 numbered.
- [ ] No report (summary or full) has an "Inventory Adjustments" section.
- [ ] In every table, numbers are right-aligned under their headers and the TOTAL amounts sit exactly under their column. Long item names wrap inside their column without pushing other columns.
- [ ] Warehouse report (admin switched to Warehouse, or warehouse staff): charcoal header and table headers, gold section markers and KPI accents, matching the warehouse pages; no crimson. The canteen report is crimson. Both show the Rock Gold logo in the header.
- [ ] Export PDF: the Save dialog opens in the last-used folder and the file name contains `_Summary_` or `_Full_` to match Contents. The PDF has the selected sections and the signature names from Settings.
- [ ] Export Excel: Summary gives one sheet (Monthly Inventory Summary). Full gives 8 sheets (no adjustments sheet), ₱ format, real dates, frozen header rows, filters and totals.
- [ ] Print opens the Windows print dialog and prints the selected contents.

## I. Suppliers and categories
- [ ] Staff can register a supplier but not edit one. An admin can edit and deactivate.
- [ ] Supplier details show purchase history and totals.
- [ ] Admin: add, rename and deactivate a category. Inactive categories aren't offered on new-item forms.

## J. Users (admin)
- [ ] Add a staff user, sign in as that user, and check their limited access.
- [ ] Deactivate the user. Their open session ends and login is refused.
- [ ] Delete the user. Their name still appears on past transactions, and the audit log has a DELETE_USER entry.
- [ ] You can't delete or demote yourself. The last active admin can't be removed.

## K. Backup, restore, import
- [ ] Backup now… to a USB drive creates a `.csbak` file. "Last backup" updates.
- [ ] Closing the app creates a `…-close.csbak` in the backups folder.
- [ ] Restore: a corrupted file (edit a byte in a copy) is refused. A valid file requires typing RESTORE, creates a pre-restore safety backup, and restarts the app with the restored balances.
- [ ] Import from Excel: choose the Google Sheets export. The preview shows IMPORT / SKIP / ERROR rows. After import, balances match the sheet and the transactions are dated on the cut-over date.

## L. Diagnostics, audit, offline
- [ ] Settings → Diagnostics: all checks are green.
- [ ] Audit log shows logins, lockouts, purchases, consumption, closings, item deletes (DELETE_ITEM / DELETE_ALL_ITEMS, and refused attempts), backups and restores. Search and date filters work.
- [ ] With no network at all, every page works and no error mentions the network.
- [ ] Resize the window to 1024×700. The sidebar collapses to icons, nothing overlaps, and tables scroll.

## M. LAN mode (one server PC, client PCs) — ADR 0004
Automated on one PC: `node tests/e2e/lan-smoke.js` runs two real instances (server and client, temporary user-data
folders, server bound to 127.0.0.1 so no firewall prompt) and saves `test-screenshots/lan-*.png`. The steps below need
**two real PCs on the same office network** (Wi-Fi or cable, network profile = **Private**), plus the installer.
Unlike sections A–L, the network must be connected here. Write down both PCs' IP addresses (`ipconfig`) before you start.

Server PC
- [ ] Install with the installer. In Windows Defender Firewall → Advanced settings → Inbound Rules, the RockGold Inventory rule is: **Private** profile only (not Public), local port **4500** (TCP), remote address **Local subnet**.
- [ ] Uninstall removes the rule. Reinstalling does not add a second copy.
- [ ] Set up the server PC (wizard, admin). Settings → Network: the explanation is shown, the port is 4500 and "Start automatically" is on.
- [ ] **Start LAN server**. If the installer's rule is missing, Windows Firewall asks once: allow **Private networks** only. The tab shows RUNNING, this PC's IP address(es), the port, the fingerprint (16 groups of 4) and the hidden pairing code.
- [ ] **Show** shows the pairing code. Each **Copy** button (IP, port, pairing code) shows a "Copied…" toast, and Ctrl+V in Notepad pastes exactly that value.
- [ ] The top-bar badge says "LAN server · 0 clients". A staff account does not see the Network tab.
- [ ] With the server PC's network profile set to **Public**, a client cannot connect (the firewall rule is Private only). Set it back to Private.
- [ ] If you choose a port other than 4500, the installer's rule does not cover it: Windows asks once (allow **Private** only), or add a rule. A client on another subnet (another VLAN or VPN) cannot connect (rule = local subnet).

Client PC (fresh install)
- [ ] The setup wizard shows "This PC will use another PC's data (LAN client)". It opens the Connection dialog with "Connect to a LAN server" selected.
- [ ] Enter the server's IP, port 4500 and a **wrong** pairing code. Saving is refused with "The pairing code is wrong or has been changed…" and the PC stays Offline.
- [ ] **Test connection** needs only the IP and port. It shows the server name, version and fingerprint, and sends no pairing code. Enter the right code. The fingerprint matches the server's Network tab group by group (each group of 4 stays on one line).
- [ ] **Save and reload**. The sign-in screen says "Connected to: "<server name>" (<IP>:4500 …)". Sign in with an account that exists **on the server**. A client-only account does not exist.
- [ ] The top bar says `LAN · "<server name>"`, the sidebar footer "v1.3.0 · LAN client". There is no Network tab, and Backup & Restore says "Backups are made on the server PC."
- [ ] Stock In (Initial Stock and Additional Stock) and Stock Out from the client. The server PC shows the same balances (press F5 or open Inventory again), and FIFO took the oldest batch first.
- [ ] Server PC → Settings → Network → **Connected client PCs** lists the client's IP and signed-in user, and the audit log shows the client's actions as `[LAN <client IP>]`.
- [ ] Client: Reports preview, **Export PDF** and **Export Excel** save the files on the **client** PC. The exports are in the server's audit log.
- [ ] Client: delete an item on Item Availability. The safety backup (`…-pre-delete.csbak`) is in the **server PC's** backups folder, not the client's.
- [ ] Client: sign in as Warehouse Staff. Only the warehouse is shown, and the site switcher is hidden.
- [ ] Unplug the server PC's network cable (or turn off its Wi-Fi). The client shows "Cannot reach the server at <IP>:4500…". Saving a form shows the error, and nothing is posted twice after the cable is back and you click **Retry**.
- [ ] Server: **Stop LAN server**. The client shows the banner. **Start LAN server** again, then click Retry on the client. The banner goes away.
- [ ] Server: **New pairing code**. The client's next action fails with "The pairing code is wrong or has been changed…". Sign out → Change → enter the new code → it works again (an admin confirmation is asked for if this PC has its own administrator).
- [ ] Server: close the app while a client was active. A warning says the clients will be disconnected. Reopen it: it listens again **before anyone signs in**. The client gets "Your session has ended" (sessions live in the server's memory) and can sign in again without pairing again.
- [ ] Reinstall or reset the server (or delete `%APPDATA%\RockGold Inventory\lan\cert.pem` and `key.pem` while the app is closed). The client shows "The server's certificate changed". **Open Connection settings** → pair again, and the new fingerprint matches.
- [ ] Client: Connection → **Offline (this PC)** → reload. The client's own data (or the setup wizard on a fresh PC) is back, unchanged. None of the server's items appear.
- [ ] **Administrator confirmation (H1).** A fresh client (no administrator of its own) can pair without one. Once paired, switching to Offline shows "Admin account on the server". A wrong password and a staff account are refused (the password field is cleared). The server's admin works.
- [ ] A client PC that has its own administrator asks for "Admin account on this PC" for both Connect and Offline. A server-only account and a wrong password are refused, and this PC's admin works. With the server PC switched off, going back to Offline still asks for this PC's admin.
- [ ] **Remote sign-in limit.** From a client, enter a wrong password 5 times for one user. The 5th and later attempts say "Too many failed attempts from this PC. Try again in 15 minutes", even with the right password. The same user can still sign in on the server PC and on other client PCs (the account is not locked).
- [ ] **Hostile report content (M1).** Ask the developer for the test build with a server whose report contains `<img src="file://<another PC>/c$/x.png">` and a local-file iframe. On the client, Preview, Export PDF and Print show the report without those pictures. On the other PC, `Get-SmbSession` (or Computer Management → Shared Folders → Sessions) shows no connection from the client. Automated in lan-smoke.js ("client M1" steps).
- [ ] A third PC with a **different app version** (for example 1.2.x) gets "Update RockGold Inventory on this PC and the server to the same version."
- [ ] Two clients post Stock Out for the same item at the same moment. Neither goes negative, and both appear in Transactions.
- [ ] Put the server PC to sleep and wake it. Clients reconnect after **Retry**, with no restart needed.
