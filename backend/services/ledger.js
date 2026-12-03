'use strict';
/**
 * Append-only transaction ledger: writer, balances, period figures and the
 * transaction-date policy (no future dates, no closed periods).
 */
const { TXN, IN_TYPES, OUT_TYPES } = require('./constants');
const { fail, r2, r3, nextId, nowStamp, date, monthRange } = require('./util');
const settings = require('./settings');
const siteSvc = require('./site');

const SIGNED = `(CASE WHEN transaction_type IN ('${IN_TYPES.join("','")}') THEN quantity
                      WHEN transaction_type IN ('${OUT_TYPES.join("','")}') THEN -quantity ELSE 0 END)`;

/** Current available balance = SUM(batches.remaining_quantity). */
function balance(db, itemId) {
  return r3(db.prepare('SELECT COALESCE(SUM(remaining_quantity), 0) AS b FROM batches WHERE item_id = ?').get(itemId).b);
}

/** Ledger-derived balance (sum of signed movements). Must always equal balance(). */
function ledgerBalance(db, itemId) {
  return r3(db.prepare(`SELECT COALESCE(SUM(${SIGNED}), 0) AS b FROM transactions WHERE item_id = ?`).get(itemId).b);
}

/** Writes one ledger row and returns its transaction ID. */
function write(db, ctx, t) {
  const id = nextId(db, 'TXN');
  db.prepare(`INSERT INTO transactions(transaction_id, date, item_id, item_name, transaction_type, quantity, amount,
              previous_balance, new_balance, batch_ids, reference_number, recorded_by, remarks, request_id, timestamp)
              VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    id, t.date, t.item.item_id, t.item.item_name, t.type, r3(t.quantity), r2(t.amount || 0),
    r3(t.previous), r3(t.next), (t.batchIds || []).join(', '), t.reference || '',
    ctx.user ? ctx.user.full_name : 'SYSTEM', t.remarks || '', ctx.requestId || null, nowStamp());
  return id;
}

/** Latest CLOSED period (or null). */
function latestClosed(db, site) {
  const p = db.prepare(`SELECT * FROM monthly_periods WHERE status = 'CLOSED' AND site = ?
                        ORDER BY year DESC, month DESC LIMIT 1`).get(siteSvc.must(site));
  if (!p) return null;
  return Object.assign(p, monthRange(p.month, p.year));
}

/** Throws if the date falls in (or before) the site's latest closed month. Each site closes independently. */
function assertOpenDate(db, d, site) {
  const lc = latestClosed(db, site);
  if (lc && d <= lc.end) {
    fail('PERIOD_CLOSED', `${lc.label} is closed. Transactions dated on or before ${lc.end} cannot be recorded. An administrator can reopen the month if a correction is required.`);
  }
}

/** Validates a transaction date: valid, not in the future (configurable) and in an open period. */
function txnDate(db, v, label, site) {
  const allowFuture = settings.getBool(db, 'ALLOW_FUTURE_DATES');
  const d = date(v, label || 'Date', { noFuture: !allowFuture });
  assertOpenDate(db, d, site);
  return d;
}

function emptyFigures() {
  return { beginning: 0, initial: 0, additional: 0, stockOut: 0, adjIn: 0, adjOut: 0, ending: 0, purchaseCost: 0, consumptionCost: 0 };
}

/**
 * Per-item movement figures for [start, end] computed from the ledger.
 * Beginning = net of all movements dated before start.
 * Initial = INITIAL STOCK + NEW ITEM REGISTRATION (a classification, counted once).
 * Only items of `site` are included.
 */
function computePeriod(db, start, end, site, itemId) {
  const rows = db.prepare(`
    SELECT item_id,
      SUM(CASE WHEN date < @start THEN ${SIGNED} ELSE 0 END) AS beginning,
      SUM(CASE WHEN date >= @start AND transaction_type IN ('${TXN.INITIAL}','${TXN.NEW_ITEM}') THEN quantity ELSE 0 END) AS initial,
      SUM(CASE WHEN date >= @start AND transaction_type = '${TXN.ADDITIONAL}' THEN quantity ELSE 0 END) AS additional,
      SUM(CASE WHEN date >= @start AND transaction_type = '${TXN.STOCK_OUT}' THEN quantity ELSE 0 END) AS stockOut,
      SUM(CASE WHEN date >= @start AND transaction_type = '${TXN.ADJ_IN}' THEN quantity ELSE 0 END) AS adjIn,
      SUM(CASE WHEN date >= @start AND transaction_type = '${TXN.ADJ_OUT}' THEN quantity ELSE 0 END) AS adjOut,
      SUM(CASE WHEN date >= @start AND transaction_type IN ('${TXN.INITIAL}','${TXN.NEW_ITEM}','${TXN.ADDITIONAL}') THEN amount ELSE 0 END) AS purchaseCost,
      SUM(CASE WHEN date >= @start AND transaction_type = '${TXN.STOCK_OUT}' THEN amount ELSE 0 END) AS consumptionCost
    FROM transactions
    WHERE date <= @end AND item_id IN (SELECT item_id FROM items WHERE site = @site) ${itemId ? 'AND item_id = @itemId' : ''}
    GROUP BY item_id`).all({ start, end, itemId, site: siteSvc.must(site) });
  const map = {};
  for (const r of rows) {
    const f = {
      beginning: r3(r.beginning), initial: r3(r.initial), additional: r3(r.additional), stockOut: r3(r.stockOut),
      adjIn: r3(r.adjIn), adjOut: r3(r.adjOut), purchaseCost: r2(r.purchaseCost), consumptionCost: r2(r.consumptionCost)
    };
    f.ending = r3(f.beginning + f.initial + f.additional - f.stockOut + f.adjIn - f.adjOut);
    map[r.item_id] = f;
  }
  return map;
}

module.exports = { SIGNED, balance, ledgerBalance, write, latestClosed, assertOpenDate, txnDate, emptyFigures, computePeriod };
