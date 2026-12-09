'use strict';
/**
 * Monthly monitoring, closing and rollover.
 * ENDING = BEGINNING + INITIAL + ADDITIONAL − STOCK OUT + ADJ IN − ADJ OUT.
 * ADJ IN / ADJ OUT only come from ADJUSTMENT ledger rows in older data (the Adjustment feature was
 * removed); they stay in the formula, rows and snapshots so old months keep their figures.
 * Closed months show a frozen snapshot; open months show live ledger figures.
 * Each site (canteen / warehouse) has its own months, closings and snapshots.
 */
const { TXN } = require('./constants');
const { fail, str, r2, r3, today, nowStamp, monthRange, shiftMonth, monthOf } = require('./util');
const ledger = require('./ledger');
const audit = require('./audit');
const siteSvc = require('./site');

function itemsMeta(db, site) {
  const m = {};
  for (const r of db.prepare(`SELECT i.item_id, i.item_name, i.unit, i.status, i.category_id, c.category_name
                              FROM items i LEFT JOIN categories c ON c.category_id = i.category_id
                              WHERE i.site = ?`).all(siteSvc.must(site))) m[r.item_id] = r;
  return m;
}

function closedPeriod(db, month, year, site) {
  return db.prepare(`SELECT * FROM monthly_periods WHERE month = ? AND year = ? AND site = ? AND status = 'CLOSED'`)
    .get(month, year, siteSvc.must(site)) || null;
}

function snapshotRows(db, periodId) {
  return db.prepare(`SELECT * FROM inventory_monthly WHERE period_id = ? AND closing_status = 'CLOSED'`).all(periodId);
}

function toRow(meta, itemId, f) {
  const m = meta[itemId] || {};
  return {
    item_id: itemId, item_name: m.item_name || itemId, unit: m.unit || '', category_name: m.category_name || '',
    beginning: f.beginning, initial: f.initial, additional: f.additional, stock_out: f.stockOut,
    adj_in: f.adjIn, adj_out: f.adjOut, ending: f.ending, purchase_cost: f.purchaseCost, consumption_cost: f.consumptionCost
  };
}

function totalsOf(rows) {
  return {
    items: rows.length,
    purchase_cost: r2(rows.reduce((a, r) => a + r.purchase_cost, 0)),
    consumption_cost: r2(rows.reduce((a, r) => a + r.consumption_cost, 0)),
    entries: rows.filter((r) => r.initial || r.additional || r.stock_out || r.adj_in || r.adj_out).length
  };
}

/** Live (ledger) figures for a month, only items with a balance or movement. */
function liveRows(db, range, site) {
  const meta = itemsMeta(db, site);
  const figs = ledger.computePeriod(db, range.start, range.end, site);
  return Object.keys(figs).map((id) => toRow(meta, id, figs[id]))
    .sort((a, b) => a.item_name.localeCompare(b.item_name));
}

/** Monthly monitoring table: snapshot when closed, live otherwise. */
function getMonth(ctx, p = {}) {
  const db = ctx.db;
  const t = today();
  const range = monthRange(p.month || Number(t.slice(5, 7)), p.year || Number(t.slice(0, 4)));
  const cp = closedPeriod(db, range.month, range.year, ctx.site);
  let rows;
  if (cp) {
    const meta = itemsMeta(db, ctx.site);
    rows = snapshotRows(db, cp.period_id).map((s) => toRow(meta, s.item_id, {
      beginning: s.beginning_stock, initial: s.initial_stock, additional: s.additional_stock, stockOut: s.total_stock_out,
      adjIn: s.adjustment_in, adjOut: s.adjustment_out, ending: s.ending_stock, purchaseCost: s.purchase_cost, consumptionCost: s.consumption_cost
    })).sort((a, b) => a.item_name.localeCompare(b.item_name));
  } else {
    rows = liveRows(db, range, ctx.site);
  }
  const lc = ledger.latestClosed(db, ctx.site);
  return {
    month: range.month, year: range.year, label: range.label, start: range.start, end: range.end,
    status: cp ? 'CLOSED' : 'OPEN', source: cp ? 'SNAPSHOT' : 'LIVE',
    closedAt: cp ? cp.closed_at : null, closedBy: cp ? cp.closed_by : null,
    canClose: !cp && range.start <= t, canReopen: !!(cp && lc && lc.period_id === cp.period_id),
    monthEnded: range.end < t, rows, totals: totalsOf(rows)
  };
}

/** Period history from the first month with activity up to the current month. */
function history(ctx) {
  const db = ctx.db;
  const site = siteSvc.must(ctx.site);
  const t = today();
  const first = db.prepare(`SELECT MIN(date) d FROM transactions WHERE transaction_type != ?
                            AND item_id IN (SELECT item_id FROM items WHERE site = ?)`).get(TXN.CLOSING, site).d;
  const cur = monthOf(t);
  const start = first ? monthOf(first) : cur;
  const periods = db.prepare('SELECT * FROM monthly_periods WHERE site = ? ORDER BY year, month, period_id').all(site);
  const counts = {};
  for (const r of db.prepare(`SELECT substr(date, 1, 7) k, COUNT(*) c FROM transactions WHERE transaction_type != ?
                              AND item_id IN (SELECT item_id FROM items WHERE site = ?) GROUP BY k`).all(TXN.CLOSING, site)) counts[r.k] = r.c;
  const out = [];
  let m = start.month, y = start.year;
  let guard = 0;
  while ((y * 12 + m) <= (cur.year * 12 + cur.month) && guard++ < 600) {
    const r = monthRange(m, y);
    const ps = periods.filter((x) => x.month === m && x.year === y);
    const closed = ps.find((x) => x.status === 'CLOSED');
    const reopened = ps.filter((x) => x.status === 'REOPENED');
    out.push({
      month: m, year: y, label: r.label, status: closed ? 'CLOSED' : 'OPEN', transactions: counts[r.key] || 0,
      closedAt: closed ? closed.closed_at : null, closedBy: closed ? closed.closed_by : null,
      reopenCount: reopened.length,
      lastReopen: reopened.length ? { at: reopened[reopened.length - 1].reopened_at, by: reopened[reopened.length - 1].reopened_by, reason: reopened[reopened.length - 1].reopen_reason } : null,
      totals: closed ? JSON.parse(closed.totals_json || '{}') : null
    });
    ({ month: m, year: y } = shiftMonth(m, y, 1));
  }
  return out.reverse();
}

/** Admin: close a month (freeze snapshot, block new entries dated in it). */
function closeMonth(ctx, p = {}) {
  const db = ctx.db;
  const site = siteSvc.must(ctx.site);
  const range = monthRange(p.month, p.year);
  const t = today();
  if (range.start > t) fail('VALIDATION', `${range.label} has not started yet and cannot be closed.`);
  if (closedPeriod(db, range.month, range.year, site)) fail('VALIDATION', `${range.label} is already closed.`);
  const lc = ledger.latestClosed(db, site);
  if (lc && lc.index > range.index) fail('VALIDATION', `${range.label} is earlier than the latest closed month (${lc.label}).`);

  // Earlier months with activity must be closed first.
  const after = lc ? lc.end : '0000-00-00';
  const pending = db.prepare(`SELECT DISTINCT substr(date, 1, 7) k FROM transactions
                              WHERE transaction_type != ? AND date > ? AND date < ?
                              AND item_id IN (SELECT item_id FROM items WHERE site = ?) ORDER BY k`).all(TXN.CLOSING, after, range.start, site);
  if (pending.length) {
    const labels = pending.map((r) => monthRange(Number(r.k.slice(5, 7)), Number(r.k.slice(0, 4))).label);
    fail('PREVIOUS_OPEN', `Close earlier months with activity first: ${labels.join(', ')}.`, labels);
  }

  const meta = itemsMeta(db, site);
  const figs = ledger.computePeriod(db, range.start, range.end, site);

  // Beginning must equal the previous closed ending.
  if (lc) {
    const prev = {};
    for (const s of snapshotRows(db, lc.period_id)) prev[s.item_id] = s.ending_stock;
    const ids = new Set([...Object.keys(prev), ...Object.keys(figs)]);
    const mismatch = [];
    for (const id of ids) {
      const b = figs[id] ? figs[id].beginning : 0;
      const e = prev[id] || 0;
      if (Math.abs(b - e) > 0.0005) mismatch.push({ item_id: id, item_name: (meta[id] || {}).item_name || id, beginning: b, previous_ending: e });
    }
    if (mismatch.length) {
      fail('BEGINNING_MISMATCH', `Cannot close ${range.label}: the beginning balance of ${mismatch.length} item(s) does not match the ${lc.label} closing balance. Run Settings → Diagnostics.`, mismatch);
    }
  }

  const ts = nowStamp();
  const rows = Object.keys(figs).map((id) => toRow(meta, id, figs[id]));
  const totals = totalsOf(rows);
  const periodId = db.prepare(`INSERT INTO monthly_periods(site, month, year, status, closed_at, closed_by, totals_json) VALUES (?,?,?,?,?,?,?)`)
    .run(site, range.month, range.year, 'CLOSED', ts, ctx.user.full_name, JSON.stringify(totals)).lastInsertRowid;
  const ins = db.prepare(`INSERT INTO inventory_monthly(period_id, item_id, month, year, beginning_stock, initial_stock, additional_stock,
                          total_stock_out, adjustment_in, adjustment_out, ending_stock, purchase_cost, consumption_cost, closing_date, closing_status, closed_by)
                          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  for (const id of Object.keys(figs)) {
    const f = figs[id];
    ins.run(periodId, id, range.month, range.year, f.beginning, f.initial, f.additional, f.stockOut, f.adjIn, f.adjOut, f.ending,
      f.purchaseCost, f.consumptionCost, ts, 'CLOSED', ctx.user.full_name);
    ledger.write(db, ctx, {
      date: range.end, item: meta[id] || { item_id: id, item_name: id }, type: TXN.CLOSING, quantity: 0, amount: 0,
      previous: f.ending, next: f.ending, batchIds: [], reference: `CLOSE-${range.key}`, remarks: `Monthly closing ${range.label}: ending ${f.ending}`
    });
  }
  audit.log(db, ctx.user, 'CLOSE_MONTH', 'INVENTORY_MONTHLY', `${site} ${range.key}`,
    `${siteSvc.label(site)} ${range.label} closed; ${rows.length} item(s); purchases ${totals.purchase_cost.toFixed(2)}; consumption ${totals.consumption_cost.toFixed(2)}`);
  return { month: range.month, year: range.year, label: range.label, periodId, items: rows.length, totals };
}

/** Admin: reopen the latest closed month (documented reason required). */
function reopenMonth(ctx, p = {}) {
  const db = ctx.db;
  const range = monthRange(p.month, p.year);
  const reason = str(p.reason, 300, { label: 'Reason', required: true });
  if (reason.length < 5) fail('VALIDATION', 'Please give a documented reason (at least 5 characters).');
  const cp = closedPeriod(db, range.month, range.year, ctx.site);
  if (!cp) fail('VALIDATION', `${range.label} is not closed.`);
  const lc = ledger.latestClosed(db, ctx.site);
  if (lc.period_id !== cp.period_id) fail('VALIDATION', `Only the latest closed month (${lc.label}) can be reopened.`);
  const ts = nowStamp();
  db.prepare(`UPDATE monthly_periods SET status = 'REOPENED', reopened_at = ?, reopened_by = ?, reopen_reason = ? WHERE period_id = ?`)
    .run(ts, ctx.user.full_name, reason, cp.period_id);
  db.prepare(`UPDATE inventory_monthly SET closing_status = 'SUPERSEDED' WHERE period_id = ?`).run(cp.period_id);
  audit.log(db, ctx.user, 'REOPEN_MONTH', 'INVENTORY_MONTHLY', `${ctx.site} ${range.key}`, `${siteSvc.label(ctx.site)} ${range.label} reopened. Reason: ${reason}`);
  return { month: range.month, year: range.year, label: range.label, status: 'OPEN' };
}

/** Closing snapshot for a specific item / month (used by reports and tests). */
function snapshotFor(db, month, year, site) {
  const cp = closedPeriod(db, month, year, site);
  return cp ? snapshotRows(db, cp.period_id) : null;
}

module.exports = { getMonth, history, closeMonth, reopenMonth, snapshotFor, closedPeriod, liveRows, r3 };
