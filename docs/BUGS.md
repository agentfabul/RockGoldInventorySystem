# Bug log

One entry per bug, newest at the top. Use [ARCHITECTURE.md](ARCHITECTURE.md) to find the layer and files.

**Status:** `OPEN` · `IN PROGRESS` · `FIXED` · `WON'T FIX`
**Layer:** `frontend` · `api` · `backend` · `db` · `electron` · `build`

| ID | Date found | Title | Layer | Files | Status | Fixed in |
|---|---|---|---|---|---|---|
| BUG-003 | 2026-12-09 | Network tab lists a virtual adapter's IP (WSL/Hyper-V) first, without the adapter name | api | backend/net/mode.js, frontend/js/pages/settings.js | FIXED | addresses() hides virtual adapters (WSL/Hyper-V, VirtualBox, VMware, Docker, VPN) when a real one exists and lists Wi-Fi/Ethernet 192.168.x first |
| BUG-002 | 2026-12-09 | Connection dialog splits fingerprint groups across lines ("9D5" / "1"), so it does not match the server screen | frontend | frontend/css/app.css | FIXED | uncommitted (LAN QA) |
| BUG-001 | 2026-12-09 | `monthly.history` totals still include an item deleted after its month was closed | backend | backend/services/monthly.js, backend/services/itemPurge.js | OPEN | |

### BUG-003: Network tab lists a virtual adapter's IP (WSL/Hyper-V) first, without the adapter name
- **Found:** 2026-12-09 by QA (two-instance LAN run)        **Status:** OPEN (low/medium: a wrong address makes the client say "Cannot reach the server")
- **Layer / files:** api: backend/net/mode.js `addresses()` (every non-internal private IPv4, in `os.networkInterfaces()` order, names dropped); frontend: frontend/js/pages/settings.js (Network tab, "IP addresses of this PC")
- **Screen / action:** Settings → Network → Start LAN server → "IP addresses of this PC" (`lan.status`)
- **Steps to reproduce:**
  1. On a PC with WSL 2, Hyper-V, Docker Desktop or VirtualBox installed (for example: `vEthernet (WSL (Hyper-V firewall))` 172.x.x.1/20 and `Wi-Fi` 192.168.1.10/24).
  2. Start the LAN server and look at the IP addresses.
- **Expected:** The address that other office PCs can reach (the Wi-Fi/Ethernet one) is shown first or marked, or each address is labelled with its adapter name.
- **Actual:** `172.x.x.1` is listed first and `192.168.1.10` second, with no labels (screenshot lan-01-server-network-running.png). The setup text says to "enter these details" on the client, so a user is likely to type the first address, which only the PC itself can reach.
- **Cause:** `addresses()` keeps every private IPv4 and drops the interface name. Virtual switches use private ranges too.
- **Fix:** Not applied (needs a decision; owner api-engineer + frontend-dev). Options: return `{ address, name }` and show the adapter name; sort adapters whose names match `/^vEthernet|VirtualBox|VMware|Docker|WSL/i` last (or hide them behind "Show other addresses"); put the adapter with the default gateway first. CGNAT/VPN addresses such as Tailscale's 100.x are already excluded.
- **Test added:** none (depends on the PC's adapters). Unit-testable once `addresses()` takes the interface list as a parameter.

### BUG-002: Connection dialog splits fingerprint groups across lines, so it does not match the server screen
- **Found:** 2026-12-09 by QA (two-instance LAN run, tests/e2e/lan-smoke.js)        **Status:** FIXED (uncommitted)
- **Layer / files:** frontend: frontend/css/app.css (`.kv dd { word-break: break-all }` is inherited by `.fp`, the fingerprint grid from `UI.fingerprint()` in frontend/js/ui-kit.js)
- **Screen / action:** Sign-in or setup screen → Connection → Connect to a LAN server → Test connection
- **Steps to reproduce:**
  1. Start the LAN server on PC A (Settings → Network). Note the fingerprint, shown as 16 groups such as `9D51 8E37 6DF8 …`.
  2. On PC B, open Connection, enter the IP, port and pairing code, and click Test connection.
- **Expected:** The fingerprint under "Fingerprint" shows the same groups of 4, so the user can compare it group by group with the server screen (the security check in ADR 0004).
- **Actual:** In the 1366-px-wide window the groups wrap inside themselves: `9D5` / `1`, `8E3` / `7`, … (screenshot lan-03-client-test-connection.png before the fix). The text no longer looks like the server's, which makes the by-eye comparison error-prone.
- **Cause:** `.kv dd` sets `word-break: break-all`, so the grid's `auto` columns shrink to one character.
- **Fix:** frontend/css/app.css: `.fp { …; word-break: keep-all; }` keeps every group whole, and `.kv dd .fp { font-size: 13px; gap: 2px 7px; }` keeps the dialog at the same 2 rows of 8 as the server screen. With `keep-all` alone, the 8th column overflowed the dialog with a horizontal scrollbar. Checked in lan-03-client-test-connection.png.
- **Test added:** tests/e2e/lan-smoke.js compares the fingerprint text in the dialog with the server's (screenshot lan-03). No pixel assertion.

### BUG-001: `monthly.history` totals still include an item deleted after its month was closed
- **Found:** 2026-12-09 by QA        **Status:** OPEN (low: not shown in the UI today; needs a product decision)
- **Layer / files:** backend: backend/services/monthly.js `history()` (reads `monthly_periods.totals_json`); backend/services/itemPurge.js (deletes the item's `inventory_monthly` rows but leaves `totals_json`)
- **Screen / action:** Item Availability → `inventory.delete`, then Monthly Monitoring → `monthly.history` / `monthly.get`
- **Steps to reproduce:**
  1. Initial Stock on 2026-11-05: Rice 50 kg @48 and Oil 10 L @90 (one purchase).
  2. Close November 2026 (`monthly.close`).
  3. Delete Rice (`inventory.delete { itemId, confirm: itemId }`).
  4. Call `monthly.get { month: 11, year: 2026 }` and `monthly.history`.
- **Expected:** Both report the same November totals (1 item, purchase cost 900), as the delete dialog says closed months will no longer include the item.
- **Actual:** `monthly.get` totals = `{"items":1,"purchase_cost":900,...}`; `monthly.history` November totals = `{"items":2,"purchase_cost":3300,...}` (the frozen `totals_json`).
- **Cause:** `history()` returns `JSON.parse(closed.totals_json)`, which the purge never updates, while `getMonth()` recomputes totals from the remaining `inventory_monthly` rows.
- **Fix:** Not applied; needs a decision. Either (a) `history()` computes totals from the snapshot rows with `totalsOf()` the way `getMonth()` does, or (b) `purgeItems` rewrites `totals_json` for the periods it touches (needs an UPDATE on `monthly_periods`, which has no trigger). Option (a) is the smaller change. The frontend (pages/monthly.js) does not display `history[].totals` today, so users cannot see the mismatch yet.
- **Test added:** none yet (repro script only). Add to tests/backend/itemDelete-edge.test.js → "the month history and the transaction list no longer show Rice" once the decision is made.

---

## Entry template

Copy this block for each bug that needs more than one line.

```markdown
### BUG-000: <short title>
- **Found:** YYYY-MM-DD by <name>        **Status:** OPEN
- **Layer / files:** backend: backend/services/stockOut.js
- **Screen / action:** Stock Out → `stockOut.submit`
- **Steps to reproduce:**
  1. …
- **Expected:** …
- **Actual:** … (include the error message or code shown in the toast)
- **Cause:** …
- **Fix:** … (commit hash)
- **Test added:** tests/backend/<file>.test.js → "<test name>"
```
