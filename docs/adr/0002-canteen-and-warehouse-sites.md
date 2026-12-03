# 0002. One app, two inventory sites: Canteen and Warehouse

**Status:** Accepted, 2026-12-03

## Context
The warehouse keeps cleaning and service supplies (aprons, mops, bleach, car shampoo,
vacuum cleaners…) using the same process as the canteen: opening stock, additional stock,
new items, stock out, adjustments and monthly closing. The paper sheets have only
*Description, Unit, Quantity*, grouped into **Office/Canteen** and **Truck/Service**. There are no prices.

Requirements:
- A new role, **Warehouse Staff**, that only sees and changes warehouse stock.
- A separate look for the warehouse so staff can tell at a glance which inventory they are in.
- Administrators control both inventories.

## Decision
- **Site column, one database.** `items`, `categories`, `purchases` and `monthly_periods`
  get a `site` column (`CANTEEN` | `WAREHOUSE`). Batches, ledger transactions, stock in/out
  and adjustments belong to a site through their item. Item and category names are unique
  **per site**, so both sites can have "Bleach".
- **The site is decided in the backend.** `backend/api/router.js` sets `ctx.site` through
  `backend/services/site.js`:
  - Canteen Staff (`STAFF`) → always `CANTEEN`; Warehouse Staff (`WAREHOUSE_STAFF`) → always `WAREHOUSE`.
  - Administrator → the `site` sent by the UI (default `CANTEEN`).
  - A staff request for the other site is refused (`FORBIDDEN`) and written to the audit log.
  Every service filters by `ctx.site` and checks that a requested item belongs to it
  (`inventory.requireItem(db, id, site)`), so IDs from the other site behave as "not found".
- **Database triggers as a safety net.** An item's or category's site can never change, and an
  item can only use a category of its own site.
- **Warehouse differences are small and explicit:** categories are shown as *Sections*
  (seeded: Office/Canteen, Truck/Service); the unit price is optional (blank = 0);
  Stock Out requires **Issued to** (stored in `stock_out.issued_to` and shown in reports and Excel).
  Monthly closing is independent per site.
- **Frontend:** `App.site` is added to every API call by `frontend/js/api.js`. `body.site-warehouse`
  switches the CSS tokens to the steel-blue and amber theme. `App.t()` swaps wording
  (Category → Section, Consumption → Issued). Administrators get a Canteen/Warehouse switch in the sidebar.
- **Migration 002** rebuilds `users`, `categories` and `items` (SQLite cannot alter CHECK or UNIQUE
  constraints) with foreign keys off, runs `foreign_key_check` before commit, and marks all
  existing data `CANTEEN`.

### Alternatives rejected
- **A second database file per site.** Simpler isolation, but admins would need two logins or
  live switching of connections, plus duplicated backups, suppliers and users.
- **A separate warehouse app.** Two installs to maintain for an identical process.

## Consequences
- Positive: one install, one backup and one user list; suppliers are shared; reports, exports
  and monthly closing work for both sites with the same code.
- Positive: isolation is enforced in the backend and the database, and covered by
  `tests/backend/sites.test.js`, `tests/backend/migration.test.js` and the UI smoke test.
- Negative: every new query must filter by site. Reviewers should check that new services call
  `site.must(ctx.site)` and join through `items.site`.
- Negative: the migration rebuilds three tables. It runs once, inside a transaction (any
  failure rolls everything back), but there is no automatic pre-upgrade backup: make a manual
  backup before installing this version (README section 9).
