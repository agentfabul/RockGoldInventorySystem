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
- [ ] Staff account: Adjustments isn't in the sidebar, and the Settings tabs show only General (read-only) and About.

## C. Stock entry
- [ ] **Initial Stock:** enter 3 lines (Rice 50 kg @48, Cooking Oil 12 L @120 min 10, Fresh Milk 6 L with expiry in 4 days). Totals update live. The confirmation dialog lists the lines. The success summary shows the new balances.
- [ ] Initial Stock: typing "rice" shows "Already exists — use Additional Stock". Saving it is rejected and offers Additional Stock.
- [ ] Typing "Rices" shows a similar-name warning. Saving asks for confirmation.
- [ ] **Additional Stock:** search "Ric" with arrow keys and Enter. The current quantity and last price are prefilled. The preview shows "50 + 10 = 60 kg". After saving, the balance is 60 and Item Details shows 2 batches.
- [ ] **New Item:** Margarine 5 packs gets a new `ITM-` ID.
- [ ] Quick-add supplier (+ button) from a purchase form. The new supplier is selected.
- [ ] **Stock Out:** the item picker shows the available quantity. Entering more than available turns the field red with "Only X available". Saving with 5 kg reduces Rice to 55.
- [ ] Stock Out on an item with only expired stock is refused with a message that mentions the Expired adjustment.
- [ ] Press **Enter** in a form: the confirmation dialog appears. **Esc** closes dialogs.

## D. Adjustments (admin)
- [ ] Spoiled: "Increase" is disabled. 2 kg reduces Rice to 53. A reason is required.
- [ ] Physical Count Correction: enter the counted quantity. The direction and difference are worked out and shown in the preview.
- [ ] An increase creates an ADJUSTMENT batch (visible in Item Details → Batches) at the last price.
- [ ] Expired with no batch selected deducts only from expired batches.

## E. Inventory, availability, search
- [ ] Inventory: sort by every column, search, filter by category and status, change page size.
- [ ] Badges show correctly: LOW STOCK (≤ minimum), OUT OF STOCK, EXPIRING SOON (≤ 7 days), EXPIRED. Several can appear at once.
- [ ] Row menu → Initial Stock on an existing item explains it exists and offers Additional Stock.
- [ ] Edit Details (admin): Unit is locked for items with transactions. Renaming to an existing name is refused.
- [ ] Item Availability: the filter chip counts are correct. Cards show last purchase, last consumption and expiry.
- [ ] Top search (Ctrl+K) opens Item Availability filtered.
- [ ] Notification bell lists low, out-of-stock, expiring and expired items. Clicking one opens Item Details.

## F. Monthly monitoring
- [ ] Figures match the ledger: Ending = Beginning + Initial + Additional − Out + Adj In − Adj Out.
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
- [ ] Export PDF: the Save dialog opens in the last-used folder. The PDF has all 8 sections and the signature names from Settings.
- [ ] Export Excel: opens in Excel with 9 sheets, ₱ format, real dates, frozen header rows, filters and totals.
- [ ] Print opens the Windows print dialog.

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
- [ ] Audit log shows logins, lockouts, purchases, consumption, adjustments, closings, backups and restores. Search and date filters work.
- [ ] With no network at all, every page works and no error mentions the network.
- [ ] Resize the window to 1024×700. The sidebar collapses to icons, nothing overlaps, and tables scroll.
