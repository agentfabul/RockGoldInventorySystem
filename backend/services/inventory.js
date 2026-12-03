'use strict';
/**
 * Item masterlist, balances and statuses, duplicate/similar name detection,
 * item details/editing, availability search, notifications, ledger queries
 * and the ledger-vs-batch integrity check.
 */
const { TXN, TXN_TYPES } = require('./constants');
const { fail, str, qty, r2, r3, today, addDays, daysBetween, nowStamp, nameKey, similarNames, monthRange, intIn, isValidDate } = require('./util');
const ledger = require('./ledger');
const batchSvc = require('./batch');
const settings = require('./settings');
const audit = require('./audit');
const category = require('./category');
const siteSvc = require('./site');

/**
 * An item of the given site. Items of the other site are reported as "not found", so
 * staff can neither read nor change the other site's stock by sending its item IDs.
 */
function requireItem(db, itemId, site) {
  const it = db.prepare('SELECT * FROM items WHERE item_id = ? AND site = ?').get(String(itemId || ''), siteSvc.must(site));
  if (!it) fail('NOT_FOUND', `Item not found: ${itemId}`);
  return it;
}

function findByName(db, name, site) {
  return db.prepare('SELECT * FROM items WHERE name_key = ? AND site = ?').get(nameKey(name), siteSvc.must(site));
}

/** Items whose names are similar (but not identical) to `name`. */
function findSimilar(db, name, site, excludeId) {
  const key = nameKey(name);
  return db.prepare('SELECT item_id, item_name, unit, status FROM items WHERE site = ?').all(siteSvc.must(site))
    .filter((i) => i.item_id !== excludeId && nameKey(i.item_name) !== key && similarNames(i.item_name, name));
}

/** Live name check used by forms while typing. */
function checkName(ctx, p = {}) {
  const name = str(p.itemName, 100);
  if (!name) return { exact: null, similar: [] };
  const exact = findByName(ctx.db, name, ctx.site);
  return {
    exact: exact && exact.item_id !== p.excludeId ? { item_id: exact.item_id, item_name: exact.item_name, unit: exact.unit } : null,
    similar: findSimilar(ctx.db, name, ctx.site, p.excludeId).slice(0, 10)
  };
}

/** Status flags for an item: IN STOCK, LOW STOCK, OUT OF STOCK, EXPIRING SOON, EXPIRED (several may apply). */
function statusOf(item, bal, batches, todayStr, warnDays) {
  const flags = [];
  let nearest = null;
  let expiredQty = 0;
  let expiringQty = 0;
  for (const b of batches) {
    if (b.remaining_quantity <= 0 || !b.expiration_date) continue;
    if (!nearest || b.expiration_date < nearest) nearest = b.expiration_date;
    if (b.expiration_date < todayStr) expiredQty += b.remaining_quantity;
    else if (daysBetween(todayStr, b.expiration_date) <= warnDays) expiringQty += b.remaining_quantity;
  }
  const min = item.minimum_stock || 0;
  if (bal <= 0) flags.push('OUT OF STOCK');
  else {
    flags.push('IN STOCK');
    if (bal <= min) flags.push('LOW STOCK');
  }
  if (expiredQty > 0) flags.push('EXPIRED');
  if (expiringQty > 0) flags.push('EXPIRING SOON');
  const order = ['OUT OF STOCK', 'EXPIRED', 'LOW STOCK', 'EXPIRING SOON', 'IN STOCK'];
  const primary = order.find((s) => flags.includes(s));
  return {
    status: primary, flags, nearestExpiry: nearest,
    daysToExpiry: nearest ? daysBetween(todayStr, nearest) : null,
    expiredQty: r3(expiredQty), expiringQty: r3(expiringQty)
  };
}

/** Builds full item rows (balances, value, status, last activity, selected-month figures) for one site. */
function buildRows(db, opts = {}) {
  const site = siteSvc.must(opts.site);
  const t = today();
  const warnDays = settings.getNum(db, 'EXPIRY_WARNING_DAYS');
  const items = db.prepare(`SELECT i.*, c.category_name FROM items i LEFT JOIN categories c ON c.category_id = i.category_id
                            WHERE i.site = ? ${opts.itemId ? 'AND i.item_id = ?' : ''} ORDER BY i.item_name COLLATE NOCASE`)
    .all(site, ...(opts.itemId ? [opts.itemId] : []));
  const batches = {};
  for (const b of db.prepare('SELECT * FROM batches WHERE remaining_quantity > 0').all()) (batches[b.item_id] = batches[b.item_id] || []).push(b);
  const lastIn = {};
  for (const r of db.prepare('SELECT item_id, MAX(purchase_date) d FROM stock_in GROUP BY item_id').all()) lastIn[r.item_id] = r.d;
  const lastOut = {};
  for (const r of db.prepare('SELECT item_id, MAX(consumption_date) d FROM stock_out GROUP BY item_id').all()) lastOut[r.item_id] = r.d;
  const lastPrice = {};
  for (const r of db.prepare(`SELECT item_id, unit_price FROM batches b1 WHERE unit_price > 0 AND batch_id = (
        SELECT batch_id FROM batches b2 WHERE b2.item_id = b1.item_id AND b2.unit_price > 0
        ORDER BY (b2.source = 'PURCHASE') DESC, b2.purchase_date DESC, b2.batch_id DESC LIMIT 1)`).all()) lastPrice[r.item_id] = r.unit_price;
  const period = opts.range ? ledger.computePeriod(db, opts.range.start, opts.range.end, site) : {};
  return items.map((it) => {
    const bs = batches[it.item_id] || [];
    const bal = r3(bs.reduce((a, b) => a + b.remaining_quantity, 0));
    const value = r2(bs.reduce((a, b) => a + b.remaining_quantity * b.unit_price, 0));
    const st = statusOf(it, bal, bs, t, warnDays);
    const pf = period[it.item_id] || ledger.emptyFigures();
    return {
      item_id: it.item_id, item_name: it.item_name, category_id: it.category_id, category_name: it.category_name || '',
      unit: it.unit, minimum_stock: it.minimum_stock, description: it.description, item_status: it.status,
      date_created: it.date_created, created_by: it.created_by,
      available: bal, stock_value: value, last_unit_price: lastPrice[it.item_id] || 0,
      status: st.status, flags: st.flags, nearest_expiry: st.nearestExpiry, days_to_expiry: st.daysToExpiry,
      expired_qty: st.expiredQty, expiring_qty: st.expiringQty, active_batches: bs.length,
      last_purchase: lastIn[it.item_id] || null, last_consumption: lastOut[it.item_id] || null,
      beginning: pf.beginning, initial: pf.initial, additional: pf.additional, stock_out: pf.stockOut,
      adj_in: pf.adjIn, adj_out: pf.adjOut, adjustments: r3(pf.adjIn - pf.adjOut), period_ending: pf.ending
    };
  });
}

/** Inventory masterlist with movement figures for the selected month. */
function list(ctx, p = {}) {
  const t = today();
  const range = monthRange(p.month || Number(t.slice(5, 7)), p.year || Number(t.slice(0, 4)));
  let rows = buildRows(ctx.db, { site: ctx.site, range });
  if (p.activeOnly) rows = rows.filter((r) => r.item_status === 'ACTIVE');
  return { month: range.month, year: range.year, label: range.label, today: t, items: rows };
}

/** Compact list for item pickers. */
function picker(ctx, p = {}) {
  const db = ctx.db;
  const onDate = p.date && isValidDate(p.date) ? p.date : today();
  const excludeExpired = settings.getBool(db, 'BLOCK_EXPIRED_CONSUMPTION');
  return buildRows(db, { site: ctx.site }).filter((r) => p.includeInactive || r.item_status === 'ACTIVE').map((r) => {
    const usable = batchSvc.sumRemaining(batchSvc.eligible(db, r.item_id, onDate, { excludeExpired }));
    return {
      item_id: r.item_id, item_name: r.item_name, unit: r.unit, category_name: r.category_name,
      available: r.available, usable, last_unit_price: r.last_unit_price, minimum_stock: r.minimum_stock,
      flags: r.flags, nearest_expiry: r.nearest_expiry, item_status: r.item_status
    };
  });
}

/** Full item detail: batches, purchases, consumption, adjustments, ledger. */
function details(ctx, p = {}) {
  const db = ctx.db;
  const it = requireItem(db, p.itemId, ctx.site);
  const row = buildRows(db, { site: ctx.site, itemId: it.item_id })[0];
  const t = today();
  const batches = batchSvc.listForItem(db, it.item_id).map((b) => Object.assign(b, {
    expiry_state: !b.expiration_date ? '' : b.expiration_date < t ? 'EXPIRED'
      : daysBetween(t, b.expiration_date) <= settings.getNum(db, 'EXPIRY_WARNING_DAYS') ? 'EXPIRING SOON' : 'OK'
  }));
  const purchases = db.prepare(`SELECT s.*, sp.supplier_name FROM stock_in s LEFT JOIN suppliers sp ON sp.supplier_id = s.supplier_id
                                WHERE s.item_id = ? ORDER BY s.purchase_date DESC, s.transaction_id DESC`).all(it.item_id);
  const consumption = db.prepare(`SELECT * FROM stock_out WHERE item_id = ? ORDER BY consumption_date DESC, id DESC LIMIT 500`).all(it.item_id);
  const adjustments = db.prepare(`SELECT * FROM adjustments WHERE item_id = ? ORDER BY date DESC, adjustment_id DESC`).all(it.item_id);
  const history = db.prepare(`SELECT * FROM transactions WHERE item_id = ? ORDER BY timestamp DESC, transaction_id DESC LIMIT 1000`).all(it.item_id);
  const hasTxn = !!db.prepare('SELECT 1 FROM transactions WHERE item_id = ? LIMIT 1').get(it.item_id);
  return {
    item: Object.assign({}, it, { category_name: row.category_name }), summary: row,
    batches, purchases, consumption, adjustments, history, unitLocked: hasTxn
  };
}

/** Admin: edit item master data. Unit is locked once transactions exist. */
function update(ctx, p = {}) {
  const db = ctx.db;
  const it = requireItem(db, p.itemId, ctx.site);
  const name = str(p.itemName, 100, { label: 'Item name', required: true });
  const dup = findByName(db, name, ctx.site);
  if (dup && dup.item_id !== it.item_id) fail('DUPLICATE_ITEM', `Another item named "${dup.item_name}" already exists (${dup.item_id}).`);
  category.requireCategory(db, p.categoryId, ctx.site, { activeOnly: p.categoryId !== it.category_id });
  const unit = str(p.unit, 20, { label: 'Unit', required: true });
  if (unit !== it.unit && db.prepare('SELECT 1 FROM transactions WHERE item_id = ? LIMIT 1').get(it.item_id)) {
    fail('UNIT_LOCKED', 'The unit cannot be changed after transactions have been recorded for this item.');
  }
  const min = qty(p.minimumStock === '' || p.minimumStock === undefined ? 0 : p.minimumStock, 'Minimum stock', { allowZero: true });
  const description = str(p.description, 250, { label: 'Description' });
  const status = p.status === 'INACTIVE' ? 'INACTIVE' : 'ACTIVE';
  db.prepare(`UPDATE items SET item_name=?, name_key=?, category_id=?, unit=?, minimum_stock=?, description=?, status=?, updated_at=?
              WHERE item_id = ?`).run(name, nameKey(name), p.categoryId, unit, min, description, status, nowStamp(), it.item_id);
  const changes = [];
  if (it.item_name !== name) changes.push(`name "${it.item_name}" → "${name}"`);
  if (it.category_id !== p.categoryId) changes.push(`category ${it.category_id} → ${p.categoryId}`);
  if (it.unit !== unit) changes.push(`unit ${it.unit} → ${unit}`);
  if (it.minimum_stock !== min) changes.push(`minimum ${it.minimum_stock} → ${min}`);
  if (it.status !== status) changes.push(`status ${it.status} → ${status}`);
  if (it.description !== description) changes.push('description changed');
  audit.log(db, ctx.user, 'UPDATE_ITEM', 'ITEMS', it.item_id, changes.join('; ') || 'No changes');
  return requireItem(db, it.item_id, ctx.site);
}

/** Availability search: name, ID or category + status filter. */
function availability(ctx, p = {}) {
  const q = str(p.search, 100).toLowerCase();
  const filter = p.filter || 'ALL';
  let rows = buildRows(ctx.db, { site: ctx.site }).filter((r) => r.item_status === 'ACTIVE' || p.includeInactive);
  if (q) {
    rows = rows.filter((r) => r.item_name.toLowerCase().includes(q) || r.item_id.toLowerCase().includes(q)
      || r.category_name.toLowerCase().includes(q));
  }
  const map = { AVAILABLE: 'IN STOCK', LOW: 'LOW STOCK', OUT: 'OUT OF STOCK', EXPIRING: 'EXPIRING SOON', EXPIRED: 'EXPIRED' };
  if (filter !== 'ALL') {
    const flag = map[filter];
    if (!flag) fail('VALIDATION', 'Unknown filter.');
    rows = rows.filter((r) => r.flags.includes(flag));
  }
  return { items: rows, today: today() };
}

/** Notification bell: low stock, out of stock, expiring and expired. */
function notifications(ctx) {
  const rows = buildRows(ctx.db, { site: ctx.site }).filter((r) => r.item_status === 'ACTIVE');
  const pick = (flag) => rows.filter((r) => r.flags.includes(flag))
    .map((r) => ({ item_id: r.item_id, item_name: r.item_name, unit: r.unit, available: r.available, minimum_stock: r.minimum_stock,
      nearest_expiry: r.nearest_expiry, days_to_expiry: r.days_to_expiry, expired_qty: r.expired_qty, expiring_qty: r.expiring_qty }));
  const out = { outOfStock: pick('OUT OF STOCK'), lowStock: pick('LOW STOCK'), expiring: pick('EXPIRING SOON'), expired: pick('EXPIRED') };
  out.total = out.outOfStock.length + out.lowStock.length + out.expiring.length + out.expired.length;
  return out;
}

/** Ledger browser with filters and paging. */
function transactions(ctx, p = {}) {
  const db = ctx.db;
  const where = ['t.item_id IN (SELECT item_id FROM items WHERE site = @site)'];
  const args = { site: siteSvc.must(ctx.site) };
  if (p.month && p.year) {
    const r = monthRange(p.month, p.year);
    where.push('t.date BETWEEN @start AND @end'); args.start = r.start; args.end = r.end;
  } else {
    if (p.from) { where.push('t.date >= @from'); args.from = p.from; }
    if (p.to) { where.push('t.date <= @to'); args.to = p.to; }
  }
  if (p.type) {
    if (!TXN_TYPES.includes(p.type)) fail('VALIDATION', 'Unknown transaction type.');
    where.push('t.transaction_type = @type'); args.type = p.type;
  } else if (!p.includeClosing) {
    where.push(`t.transaction_type != '${TXN.CLOSING}'`);
  }
  if (p.itemId) { where.push('t.item_id = @itemId'); args.itemId = p.itemId; }
  const q = str(p.search, 100);
  if (q) {
    where.push('(t.transaction_id LIKE @q OR t.item_name LIKE @q OR t.item_id LIKE @q OR t.reference_number LIKE @q OR t.recorded_by LIKE @q OR t.remarks LIKE @q OR t.batch_ids LIKE @q)');
    args.q = `%${q}%`;
  }
  const w = `WHERE ${where.join(' AND ')}`;
  const sortCols = { date: 't.date', transaction_id: 't.transaction_id', item_name: 't.item_name', transaction_type: 't.transaction_type', quantity: 't.quantity', amount: 't.amount' };
  const sort = sortCols[p.sort] || 't.date';
  const dir = p.dir === 'asc' ? 'ASC' : 'DESC';
  const page = p.page ? intIn(p.page, 1, 1e7, 'Page') : 1;
  const size = p.pageSize ? intIn(p.pageSize, 1, 1000, 'Page size') : 25;
  const total = db.prepare(`SELECT COUNT(*) c FROM transactions t ${w}`).get(args).c;
  const rows = db.prepare(`SELECT t.*, i.unit FROM transactions t JOIN items i ON i.item_id = t.item_id ${w}
                           ORDER BY ${sort} ${dir}, t.transaction_id ${dir} LIMIT @limit OFFSET @offset`)
    .all(Object.assign({}, args, { limit: size, offset: (page - 1) * size }));
  return { rows, total, page, pageSize: size };
}

/** Diagnostics: ledger-derived balance must equal batch balance for every item. */
function integrityCheck(ctx) {
  const db = ctx.db;
  const items = db.prepare('SELECT item_id, item_name, unit FROM items ORDER BY item_id').all();
  const batchBal = {};
  for (const r of db.prepare('SELECT item_id, SUM(remaining_quantity) b FROM batches GROUP BY item_id').all()) batchBal[r.item_id] = r3(r.b);
  const ledBal = {};
  for (const r of db.prepare(`SELECT item_id, SUM(${ledger.SIGNED}) b FROM transactions GROUP BY item_id`).all()) ledBal[r.item_id] = r3(r.b);
  const mismatches = [];
  for (const it of items) {
    const b = batchBal[it.item_id] || 0;
    const l = ledBal[it.item_id] || 0;
    if (Math.abs(b - l) > 0.0005) mismatches.push({ item_id: it.item_id, item_name: it.item_name, unit: it.unit, batch_balance: b, ledger_balance: l, difference: r3(b - l) });
  }
  const orphanStockIn = db.prepare(`SELECT COUNT(*) c FROM stock_in s LEFT JOIN transactions t ON t.transaction_id = s.transaction_id WHERE t.transaction_id IS NULL`).get().c;
  const orphanStockOut = db.prepare(`SELECT COUNT(*) c FROM stock_out s LEFT JOIN transactions t ON t.transaction_id = s.transaction_id WHERE t.transaction_id IS NULL`).get().c;
  const orphanAdj = db.prepare(`SELECT COUNT(*) c FROM adjustments a LEFT JOIN transactions t ON t.transaction_id = a.transaction_id WHERE t.transaction_id IS NULL`).get().c;
  const negative = db.prepare('SELECT COUNT(*) c FROM batches WHERE remaining_quantity < 0').get().c;
  const badStatus = db.prepare(`SELECT COUNT(*) c FROM batches WHERE (remaining_quantity <= 0 AND batch_status != 'DEPLETED') OR (remaining_quantity > 0 AND batch_status != 'ACTIVE')`).get().c;
  const sqliteCheck = db.pragma('quick_check', { simple: true });
  const fk = db.pragma('foreign_key_check');
  const ok = mismatches.length === 0 && !orphanStockIn && !orphanStockOut && !orphanAdj && !negative && !badStatus && sqliteCheck === 'ok' && fk.length === 0;
  const result = {
    ok, checkedAt: nowStamp(), itemsChecked: items.length, mismatches,
    checks: [
      { name: 'Ledger balance equals batch balance for every item', ok: mismatches.length === 0, detail: mismatches.length ? `${mismatches.length} item(s) differ` : `${items.length} item(s) match` },
      { name: 'Every stock-in record has a ledger transaction', ok: orphanStockIn === 0, detail: `${orphanStockIn} orphan(s)` },
      { name: 'Every stock-out record has a ledger transaction', ok: orphanStockOut === 0, detail: `${orphanStockOut} orphan(s)` },
      { name: 'Every adjustment has a ledger transaction', ok: orphanAdj === 0, detail: `${orphanAdj} orphan(s)` },
      { name: 'No batch has a negative remaining quantity', ok: negative === 0, detail: `${negative} batch(es)` },
      { name: 'Batch status matches remaining quantity (DEPLETED / ACTIVE)', ok: badStatus === 0, detail: `${badStatus} batch(es)` },
      { name: 'SQLite database structure (quick_check)', ok: sqliteCheck === 'ok', detail: String(sqliteCheck) },
      { name: 'Foreign key references', ok: fk.length === 0, detail: `${fk.length} problem(s)` }
    ]
  };
  if (ctx.user) audit.log(db, ctx.user, 'INTEGRITY_CHECK', 'DIAGNOSTICS', '', ok ? 'All checks passed' : 'Problems found');
  return result;
}

module.exports = {
  requireItem, findByName, findSimilar, checkName, statusOf, buildRows, list, picker, details, update,
  availability, notifications, transactions, integrityCheck, addDays
};
