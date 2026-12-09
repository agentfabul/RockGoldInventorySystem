'use strict';
/**
 * Site scoping (CANTEEN / WAREHOUSE). The single place that decides which site
 * a request may touch.
 *
 * - Staff roles are locked to their site (STAFF → CANTEEN, WAREHOUSE_STAFF → WAREHOUSE).
 *   Asking for the other site is refused and audited, never silently "fixed".
 * - Administrators pick the site per request (payload.site); default CANTEEN.
 *
 * Every item belongs to one site (items.site). Batches, ledger rows, stock-in/out and
 * (older) adjustment records belong to the site of their item, so services filter through the item.
 */
const { SITES, SITE_LIST, ROLES, ROLE_SITE } = require('./constants');
const { AppError } = require('./util');

/** Resolves the site for an authenticated user and the requested site (may be empty). */
function forUser(user, requested) {
  const want = requested === undefined || requested === null || requested === '' ? null : String(requested).toUpperCase();
  if (want !== null && !SITE_LIST.includes(want)) throw new AppError('VALIDATION', 'Unknown site.');
  if (user.role === ROLES.ADMIN) return want || SITES.CANTEEN;
  const own = ROLE_SITE[user.role];
  if (!own) throw new AppError('FORBIDDEN', 'Your account has no inventory site.');
  if (want !== null && want !== own) {
    const e = new AppError('FORBIDDEN', `Your account can only access the ${label(own)}.`);
    e.crossSite = want;
    throw e;
  }
  return own;
}

/** Programming guard: services must always receive a resolved site. */
function must(site) {
  if (!SITE_LIST.includes(site)) throw new Error(`Internal error: inventory site not resolved (${site}).`);
  return site;
}

function label(site) {
  return site === SITES.WAREHOUSE ? 'warehouse' : 'canteen';
}

/** Site display name from settings (CANTEEN_NAME / WAREHOUSE_NAME). */
function displayName(settingsAll, site) {
  return site === SITES.WAREHOUSE ? (settingsAll.WAREHOUSE_NAME || 'Warehouse') : (settingsAll.CANTEEN_NAME || 'Canteen');
}

module.exports = { forUser, must, label, displayName, SITES, SITE_LIST };
