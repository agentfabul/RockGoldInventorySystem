'use strict';
/**
 * Dashboard figures — all computed from the database for the selected month.
 * Quantities in different units are never summed; cross-item figures use peso
 * values or counts.
 */
const { TXN, TXN_TYPES } = require('./constants');
const { r2, r3, today, monthRange, shiftMonth, MONTH_NAMES } = require('./util');
const inventory = require('./inventory');
const siteSvc = require('./site');

function get(ctx, p = {}) {
  const db = ctx.db;
  const site = siteSvc.must(ctx.site);
  const t = today();
  const range = monthRange(p.month || Number(t.slice(5, 7)), p.year || Number(t.slice(0, 4)));
  const rows = inventory.buildRows(db, { site }).filter((r) => r.item_status === 'ACTIVE');

  // Every query is limited to the site: the site is always the last parameter.
  const inRange = (sql, ...args) => db.prepare(sql).get(range.start, range.end, ...args, site);
  const initial = inRange(`SELECT COUNT(*) n, COALESCE(SUM(amount),0) v FROM transactions WHERE date BETWEEN ? AND ? AND transaction_type IN (?, ?) AND item_id IN (SELECT item_id FROM items WHERE site = ?)`, TXN.INITIAL, TXN.NEW_ITEM);
  const additional = inRange(`SELECT COUNT(*) n, COALESCE(SUM(amount),0) v FROM transactions WHERE date BETWEEN ? AND ? AND transaction_type = ? AND item_id IN (SELECT item_id FROM items WHERE site = ?)`, TXN.ADDITIONAL);
  const consumption = inRange(`SELECT COUNT(*) n, COALESCE(SUM(amount),0) v FROM transactions WHERE date BETWEEN ? AND ? AND transaction_type = ? AND item_id IN (SELECT item_id FROM items WHERE site = ?)`, TXN.STOCK_OUT);
  const purchases = inRange(`SELECT COUNT(*) n, COALESCE(SUM(total_amount),0) v FROM purchases WHERE purchase_date BETWEEN ? AND ? AND site = ?`);
  const adjustments = inRange(`SELECT COUNT(*) n FROM adjustments WHERE date BETWEEN ? AND ? AND item_id IN (SELECT item_id FROM items WHERE site = ?)`);

  const cards = {
    totalItems: rows.length,
    inactiveItems: db.prepare(`SELECT COUNT(*) c FROM items WHERE status = 'INACTIVE' AND site = ?`).get(site).c,
    itemsInStock: rows.filter((r) => r.available > 0).length,
    stockValue: r2(rows.reduce((a, r) => a + r.stock_value, 0)),
    initialEntries: initial.n, initialCost: r2(initial.v),
    additionalEntries: additional.n, additionalCost: r2(additional.v),
    consumptionEntries: consumption.n, consumptionCost: r2(consumption.v),
    lowStock: rows.filter((r) => r.flags.includes('LOW STOCK')).length,
    outOfStock: rows.filter((r) => r.flags.includes('OUT OF STOCK')).length,
    expiringSoon: rows.filter((r) => r.flags.includes('EXPIRING SOON')).length,
    expired: rows.filter((r) => r.flags.includes('EXPIRED')).length,
    purchaseCount: purchases.n, purchaseExpense: r2(purchases.v),
    adjustments: adjustments.n
  };

  // 12-month series ending at the selected month
  const months = [];
  for (let i = 11; i >= 0; i--) {
    const m = shiftMonth(range.month, range.year, -i);
    months.push(monthRange(m.month, m.year));
  }
  const first = months[0].start;
  const last = months[11].end;
  const byMonthType = {};
  for (const r of db.prepare(`SELECT substr(date,1,7) k, transaction_type ty, COUNT(*) n, SUM(amount) v FROM transactions
                              WHERE date BETWEEN ? AND ? AND item_id IN (SELECT item_id FROM items WHERE site = ?) GROUP BY k, ty`).all(first, last, site)) {
    (byMonthType[r.k] = byMonthType[r.k] || {})[r.ty] = { n: r.n, v: r.v || 0 };
  }
  const purchByMonth = {};
  for (const r of db.prepare(`SELECT substr(purchase_date,1,7) k, SUM(total_amount) v, COUNT(*) n FROM purchases
                              WHERE purchase_date BETWEEN ? AND ? AND site = ? GROUP BY k`).all(first, last, site)) purchByMonth[r.k] = r;
  const g = (k, ty, f = 'v') => ((byMonthType[k] || {})[ty] || { n: 0, v: 0 })[f];
  const labels = months.map((m) => `${MONTH_NAMES[m.month - 1].slice(0, 3)} ${String(m.year).slice(2)}`);
  const charts = {
    labels,
    stockInValue: months.map((m) => r2(g(m.key, TXN.INITIAL) + g(m.key, TXN.NEW_ITEM) + g(m.key, TXN.ADDITIONAL) + g(m.key, TXN.ADJ_IN))),
    stockOutValue: months.map((m) => r2(g(m.key, TXN.STOCK_OUT) + g(m.key, TXN.ADJ_OUT))),
    consumptionValue: months.map((m) => r2(g(m.key, TXN.STOCK_OUT))),
    initialValue: months.map((m) => r2(g(m.key, TXN.INITIAL) + g(m.key, TXN.NEW_ITEM))),
    additionalValue: months.map((m) => r2(g(m.key, TXN.ADDITIONAL))),
    purchaseExpense: months.map((m) => r2((purchByMonth[m.key] || {}).v || 0)),
    movementByType: TXN_TYPES.filter((ty) => ty !== TXN.CLOSING).map((ty) => ({ type: ty, counts: months.map((m) => g(m.key, ty, 'n')) }))
  };
  const byCat = {};
  for (const r of rows) {
    const c = r.category_name || 'Uncategorized';
    byCat[c] = r2((byCat[c] || 0) + r.stock_value);
  }
  charts.valueByCategory = Object.entries(byCat).filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]).map(([category, value]) => ({ category, value }));
  charts.topConsumed = db.prepare(`SELECT t.item_id, t.item_name, i.unit, SUM(t.quantity) qty, SUM(t.amount) value, COUNT(*) entries
                                   FROM transactions t JOIN items i ON i.item_id = t.item_id
                                   WHERE t.transaction_type = ? AND t.date BETWEEN ? AND ? AND i.site = ?
                                   GROUP BY t.item_id ORDER BY value DESC, qty DESC LIMIT 10`).all(TXN.STOCK_OUT, range.start, range.end, site)
    .map((r) => ({ item_id: r.item_id, item_name: r.item_name, unit: r.unit, quantity: r3(r.qty), value: r2(r.value), entries: r.entries }));

  const lists = {
    recentPurchases: db.prepare(`SELECT p.*, s.supplier_name, (SELECT COUNT(*) FROM purchase_details d WHERE d.purchase_id = p.purchase_id) line_count
                                 FROM purchases p JOIN suppliers s ON s.supplier_id = p.supplier_id
                                 WHERE p.purchase_date BETWEEN ? AND ? AND p.site = ? ORDER BY p.purchase_date DESC, p.purchase_id DESC LIMIT 8`).all(range.start, range.end, site),
    recentConsumption: db.prepare(`SELECT t.*, i.unit FROM transactions t JOIN items i ON i.item_id = t.item_id
                                   WHERE t.transaction_type = ? AND t.date BETWEEN ? AND ? AND i.site = ? ORDER BY t.date DESC, t.transaction_id DESC LIMIT 8`).all(TXN.STOCK_OUT, range.start, range.end, site),
    recentAdjustments: db.prepare(`SELECT a.*, i.item_name, i.unit FROM adjustments a JOIN items i ON i.item_id = a.item_id
                                   WHERE a.date BETWEEN ? AND ? AND i.site = ? ORDER BY a.date DESC, a.adjustment_id DESC LIMIT 8`).all(range.start, range.end, site),
    recentTransactions: db.prepare(`SELECT t.*, i.unit FROM transactions t JOIN items i ON i.item_id = t.item_id
                                    WHERE t.transaction_type != ? AND t.date BETWEEN ? AND ? AND i.site = ? ORDER BY t.timestamp DESC, t.transaction_id DESC LIMIT 10`).all(TXN.CLOSING, range.start, range.end, site),
    lowStock: rows.filter((r) => r.flags.includes('LOW STOCK') || r.flags.includes('OUT OF STOCK'))
      .sort((a, b) => a.available - b.available).slice(0, 12)
      .map((r) => ({ item_id: r.item_id, item_name: r.item_name, unit: r.unit, available: r.available, minimum_stock: r.minimum_stock, status: r.status })),
    expiring: db.prepare(`SELECT b.batch_id, b.item_id, i.item_name, i.unit, b.remaining_quantity, b.expiration_date FROM batches b
                          JOIN items i ON i.item_id = b.item_id WHERE b.remaining_quantity > 0 AND b.expiration_date IS NOT NULL
                          AND b.expiration_date <= date(?, '+' || ? || ' days') AND i.site = ? ORDER BY b.expiration_date LIMIT 12`)
      .all(t, String(require('./settings').getNum(db, 'EXPIRY_WARNING_DAYS')), site)
      .map((b) => Object.assign(b, { expired: b.expiration_date < t }))
  };
  return { month: range.month, year: range.year, label: range.label, today: t, cards, charts, lists };
}

module.exports = { get };
