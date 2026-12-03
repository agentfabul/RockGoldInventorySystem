'use strict';
/**
 * Report data (monthly or custom date range) and the printable HTML report
 * used for in-app preview, PDF export (printToPDF) and printing.
 */
const { TXN } = require('./constants');
const { fail, r2, r3, today, nowStamp, monthRange, isValidDate, addDays, daysBetween } = require('./util');
const settings = require('./settings');
const inventory = require('./inventory');
const monthly = require('./monthly');
const supplier = require('./supplier');
const siteSvc = require('./site');
const { SITES } = require('./constants');

function resolvePeriod(p) {
  if (p.mode === 'range' || (p.from && p.to && !p.month)) {
    if (!isValidDate(p.from) || !isValidDate(p.to)) fail('VALIDATION', 'Choose a valid start and end date.');
    if (p.from > p.to) fail('VALIDATION', 'The start date must be on or before the end date.');
    if (daysBetween(p.from, p.to) > 3660) fail('VALIDATION', 'The date range is too long (maximum 10 years).');
    return { isMonth: false, start: p.from, end: p.to, label: `${p.from} to ${p.to}` };
  }
  const t = today();
  const r = monthRange(p.month || Number(t.slice(5, 7)), p.year || Number(t.slice(0, 4)));
  return { isMonth: true, month: r.month, year: r.year, start: r.start, end: r.end, label: r.label };
}

function getData(ctx, p = {}) {
  const db = ctx.db;
  const site = siteSvc.must(ctx.site);
  const period = resolvePeriod(p);
  const set = settings.getAll(db);
  const { start, end } = period;

  let summary;
  let periodStatus = 'LIVE';
  if (period.isMonth) {
    const m = monthly.getMonth(ctx, { month: period.month, year: period.year });
    summary = m.rows;
    periodStatus = m.status;
  } else {
    summary = monthly.liveRows(db, { start, end }, site);
  }

  const masterlist = inventory.buildRows(db, { site });
  const stockIn = db.prepare(`
    SELECT s.*, i.item_name, i.unit, c.category_name, sp.supplier_name
    FROM stock_in s JOIN items i ON i.item_id = s.item_id LEFT JOIN categories c ON c.category_id = i.category_id
    LEFT JOIN suppliers sp ON sp.supplier_id = s.supplier_id
    WHERE s.purchase_date BETWEEN ? AND ? AND i.site = ? ORDER BY s.purchase_date, s.transaction_id`).all(start, end, site);
  const stockOut = db.prepare(`
    SELECT o.*, i.item_name, i.unit, c.category_name, ROUND(o.quantity_used * o.unit_cost, 2) AS total_cost
    FROM stock_out o JOIN items i ON i.item_id = o.item_id LEFT JOIN categories c ON c.category_id = i.category_id
    WHERE o.consumption_date BETWEEN ? AND ? AND i.site = ? ORDER BY o.consumption_date, o.transaction_id, o.id`).all(start, end, site);
  const adjustments = db.prepare(`
    SELECT a.*, i.item_name, i.unit FROM adjustments a JOIN items i ON i.item_id = a.item_id
    WHERE a.date BETWEEN ? AND ? AND i.site = ? ORDER BY a.date, a.adjustment_id`).all(start, end, site);
  const ledgerRows = db.prepare(`
    SELECT t.*, i.unit FROM transactions t JOIN items i ON i.item_id = t.item_id
    WHERE t.date BETWEEN ? AND ? AND i.site = ? ORDER BY t.date, t.transaction_id`).all(start, end, site);
  const purchases = db.prepare(`
    SELECT p.*, s.supplier_name, (SELECT COUNT(*) FROM purchase_details d WHERE d.purchase_id = p.purchase_id) AS line_count
    FROM purchases p JOIN suppliers s ON s.supplier_id = p.supplier_id
    WHERE p.purchase_date BETWEEN ? AND ? AND p.site = ? ORDER BY p.purchase_date, p.purchase_id`).all(start, end, site);
  const suppliers = supplier.list(ctx);

  const sum = (rows, k) => r2(rows.reduce((a, r) => a + (Number(r[k]) || 0), 0));
  const initRows = stockIn.filter((s) => s.stock_type !== 'ADDITIONAL');
  const addRows = stockIn.filter((s) => s.stock_type === 'ADDITIONAL');
  const consumptionTxns = ledgerRows.filter((t) => t.transaction_type === TXN.STOCK_OUT);
  const totals = {
    purchaseExpense: sum(purchases, 'total_amount'),
    initialCost: sum(initRows, 'total_cost'),
    additionalCost: sum(addRows, 'total_cost'),
    consumptionCost: sum(consumptionTxns, 'amount'),
    purchases: purchases.length,
    stockInLines: stockIn.length,
    stockOutLines: consumptionTxns.length,
    adjustments: adjustments.length,
    adjustmentInValue: sum(adjustments.filter((a) => a.direction === 'INCREASE'), 'amount'),
    adjustmentOutValue: sum(adjustments.filter((a) => a.direction === 'DECREASE'), 'amount'),
    stockValue: sum(masterlist, 'stock_value')
  };

  const catAgg = {};
  for (const s of stockIn) {
    const c = s.category_name || 'Uncategorized';
    catAgg[c] = catAgg[c] || { category: c, purchases: 0, consumption: 0 };
    catAgg[c].purchases += s.total_cost;
  }
  for (const o of stockOut) {
    const c = o.category_name || 'Uncategorized';
    catAgg[c] = catAgg[c] || { category: c, purchases: 0, consumption: 0 };
    catAgg[c].consumption += o.total_cost;
  }
  const supAgg = {};
  for (const pu of purchases) {
    supAgg[pu.supplier_name] = supAgg[pu.supplier_name] || { supplier: pu.supplier_name, purchases: 0, amount: 0 };
    supAgg[pu.supplier_name].purchases += 1;
    supAgg[pu.supplier_name].amount += pu.total_amount;
  }
  const topAgg = {};
  for (const t of consumptionTxns) {
    topAgg[t.item_id] = topAgg[t.item_id] || { item: t.item_name, quantity: 0, unit: t.unit, value: 0 };
    topAgg[t.item_id].quantity += t.quantity;
    topAgg[t.item_id].value += t.amount;
  }
  const analytics = {
    byCategory: Object.values(catAgg).map((r) => ({ category: r.category, purchases: r2(r.purchases), consumption: r2(r.consumption) }))
      .sort((a, b) => b.purchases + b.consumption - a.purchases - a.consumption),
    bySupplier: Object.values(supAgg).map((r) => ({ supplier: r.supplier, purchases: r.purchases, amount: r2(r.amount) })).sort((a, b) => b.amount - a.amount),
    topConsumed: Object.values(topAgg).map((r) => ({ item: r.item, quantity: r3(r.quantity), unit: r.unit, value: r2(r.value) }))
      .sort((a, b) => b.value - a.value || b.quantity - a.quantity).slice(0, 10)
  };

  const t = today();
  const noticeEnd = addDays(t, settings.getNum(db, 'EXPIRY_NOTICE_DAYS'));
  const expiry = db.prepare(`
    SELECT b.*, i.item_name, i.unit FROM batches b JOIN items i ON i.item_id = b.item_id
    WHERE b.remaining_quantity > 0 AND b.expiration_date IS NOT NULL AND b.expiration_date <= ? AND i.site = ?
    ORDER BY b.expiration_date, b.batch_id`).all(noticeEnd, site)
    .map((b) => Object.assign(b, { state: b.expiration_date < t ? 'EXPIRED' : 'EXPIRING', days: daysBetween(t, b.expiration_date) }));
  const lowStock = masterlist.filter((r) => r.item_status === 'ACTIVE' && (r.flags.includes('LOW STOCK') || r.flags.includes('OUT OF STOCK')));

  return {
    // canteenName = display name of the report's site (kept under this key for the PDF/Excel renderers).
    site, siteLabel: site === SITES.WAREHOUSE ? 'Warehouse' : 'Canteen', isWarehouse: site === SITES.WAREHOUSE,
    canteenName: siteSvc.displayName(set, site), currency: set.CURRENCY_SYMBOL, generated: nowStamp(), generatedBy: ctx.user ? ctx.user.full_name : '',
    period, periodStatus, summary, masterlist, stockIn, initRows, addRows, stockOut, adjustments, ledger: ledgerRows,
    purchases, suppliers, totals, analytics, lowStock, expiry,
    signatories: { prepared: set.PREPARED_BY, checked: set.CHECKED_BY, approved: set.APPROVED_BY }
  };
}

/* ------------------------------------------------------------- HTML render */
const esc = (v) => String(v === null || v === undefined ? '' : v)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

function fmtQty(n) {
  if (n === null || n === undefined || n === '') return '';
  return Number(n).toLocaleString('en-US', { maximumFractionDigits: 3 });
}

function renderHtml(d) {
  const cur = esc(d.currency || '₱');
  const money = (n) => `${cur}${Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const table = (cols, rows, opts = {}) => {
    if (!rows.length) return `<p class="empty">${esc(opts.empty || 'No records for this period.')}</p>`;
    const head = cols.map((c) => `<th class="${c.num ? 'num' : ''}">${esc(c.h)}</th>`).join('');
    const body = rows.map((r) => `<tr>${cols.map((c) => {
      const v = typeof c.v === 'function' ? c.v(r) : r[c.v];
      const out = c.money ? money(v) : c.qty ? fmtQty(v) : esc(v);
      return `<td class="${c.num || c.money || c.qty ? 'num' : ''}">${out}</td>`;
    }).join('')}</tr>`).join('');
    const foot = opts.total ? `<tfoot><tr>${cols.map((c, i) => `<td class="${c.money ? 'num' : ''}">${i === 0 ? 'TOTAL' : opts.total[c.v] !== undefined ? money(opts.total[c.v]) : ''}</td>`).join('')}</tr></tfoot>` : '';
    return `<table><thead><tr>${head}</tr></thead><tbody>${body}</tbody>${foot}</table>`;
  };
  const sumOf = (rows, k) => rows.reduce((a, r) => a + (Number(r[k]) || 0), 0);
  const t = d.totals;
  const inCols = [
    { h: 'Date', v: 'purchase_date' }, { h: 'Txn ID', v: 'transaction_id' }, { h: 'Item', v: 'item_name' }, { h: 'Category', v: 'category_name' },
    { h: 'Qty', v: 'quantity_added', qty: true }, { h: 'Unit', v: 'unit' }, { h: 'Unit Price', v: 'unit_price', money: true },
    { h: 'Total Cost', v: 'total_cost', money: true }, { h: 'Supplier', v: 'supplier_name' }, { h: 'Batch', v: 'batch_id' },
    { h: 'Expiry', v: 'expiration_date' }, { h: 'Ref #', v: 'reference_number' }, { h: 'Recorded By', v: 'recorded_by' }
  ];
  const sig = (label, name) => `<div class="sig"><div class="line">${esc(name || '')}</div><div class="lbl">${esc(label)}</div></div>`;
  return `<!DOCTYPE html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:;">
<title>${esc(d.canteenName)} – Inventory Report – ${esc(d.period.label)}</title>
<style>
  @page { size: A4 landscape; margin: 12mm 10mm; }
  * { box-sizing: border-box; }
  body { font-family: 'Segoe UI', Arial, sans-serif; color: #252B28; font-size: 9.5pt; margin: 0; }
  header { border-bottom: 3px solid #245C45; padding-bottom: 8px; margin-bottom: 10px; display: flex; justify-content: space-between; align-items: flex-end; }
  h1 { font-size: 17pt; margin: 0; color: #245C45; }
  h2 { font-size: 11.5pt; color: #245C45; margin: 16px 0 6px; border-left: 4px solid #245C45; padding-left: 7px; page-break-after: avoid; }
  .sub { color: #555; font-size: 9pt; }
  .meta { text-align: right; font-size: 8.5pt; color: #555; }
  .badge { display: inline-block; padding: 1px 7px; border-radius: 9px; background: #E8F0EA; color: #245C45; font-weight: 600; font-size: 8pt; }
  .kpis { display: grid; grid-template-columns: repeat(5, 1fr); gap: 6px; margin: 6px 0 4px; }
  .kpi { background: #F5F0E6; border-radius: 6px; padding: 6px 8px; }
  .kpi .k { font-size: 7.5pt; color: #555; text-transform: uppercase; letter-spacing: .02em; }
  .kpi .v { font-size: 12pt; font-weight: 700; }
  table { width: 100%; border-collapse: collapse; margin-bottom: 4px; page-break-inside: auto; }
  tr { page-break-inside: avoid; }
  th { background: #245C45; color: #fff; text-align: left; font-weight: 600; padding: 4px 5px; font-size: 8pt; }
  td { padding: 3px 5px; border-bottom: 1px solid #E3E7E4; font-size: 8pt; vertical-align: top; }
  tbody tr:nth-child(even) td { background: #F7F8F7; }
  tfoot td { font-weight: 700; background: #E8F0EA; border-top: 2px solid #245C45; }
  .num { text-align: right; white-space: nowrap; }
  .empty { color: #777; font-style: italic; margin: 2px 0 6px; }
  .sigs { display: flex; gap: 40px; margin-top: 34px; page-break-inside: avoid; }
  .sig { flex: 1; text-align: center; }
  .sig .line { border-bottom: 1px solid #252B28; min-height: 22px; font-weight: 600; padding-bottom: 2px; }
  .sig .lbl { font-size: 8.5pt; color: #555; margin-top: 3px; }
  footer { margin-top: 14px; font-size: 7.5pt; color: #888; text-align: center; }
</style></head><body>
<header>
  <div><h1>${esc(d.canteenName)}</h1><div class="sub">${esc(d.siteLabel)} Inventory Report · <strong>${esc(d.period.label)}</strong> (${esc(d.period.start)} to ${esc(d.period.end)})
  ${d.period.isMonth ? ` · <span class="badge">${esc(d.periodStatus)}</span>` : ''}</div></div>
  <div class="meta">Generated ${esc(d.generated)}${d.generatedBy ? `<br>by ${esc(d.generatedBy)}` : ''}</div>
</header>

<section id="sec-summary">
<h2>1. Monthly Summary</h2>
<div class="kpis">
  <div class="kpi"><div class="k">Purchase expenses</div><div class="v">${money(t.purchaseExpense)}</div></div>
  <div class="kpi"><div class="k">Initial / new item stock</div><div class="v">${money(t.initialCost)}</div></div>
  <div class="kpi"><div class="k">Additional stock</div><div class="v">${money(t.additionalCost)}</div></div>
  <div class="kpi"><div class="k">Consumption (FIFO cost)</div><div class="v">${money(t.consumptionCost)}</div></div>
  <div class="kpi"><div class="k">Current stock value</div><div class="v">${money(t.stockValue)}</div></div>
</div>
${table([
    { h: 'Item ID', v: 'item_id' }, { h: 'Item', v: 'item_name' }, { h: 'Unit', v: 'unit' }, { h: 'Beginning', v: 'beginning', qty: true },
    { h: 'Initial', v: 'initial', qty: true }, { h: 'Additional', v: 'additional', qty: true }, { h: 'Stock Out', v: 'stock_out', qty: true },
    { h: 'Adj In', v: 'adj_in', qty: true }, { h: 'Adj Out', v: 'adj_out', qty: true }, { h: 'Ending', v: 'ending', qty: true },
    { h: 'Purchase Cost', v: 'purchase_cost', money: true }, { h: 'Consumption Cost', v: 'consumption_cost', money: true }
  ], d.summary, { total: { purchase_cost: sumOf(d.summary, 'purchase_cost'), consumption_cost: sumOf(d.summary, 'consumption_cost') }, empty: 'No inventory movement or balances for this period.' })}
</section>

<section id="sec-initial">
<h2>2. Initial Stock &amp; New Item Registration</h2>
${table(inCols, d.initRows, { total: { total_cost: sumOf(d.initRows, 'total_cost') } })}
</section>

<section id="sec-additional">
<h2>3. Additional Stock</h2>
${table(inCols, d.addRows, { total: { total_cost: sumOf(d.addRows, 'total_cost') } })}
</section>

<section id="sec-stockout">
<h2>4. Stock Out (${d.isWarehouse ? 'Issued' : 'Consumption'})</h2>
${table([
    { h: 'Date', v: 'consumption_date' }, { h: 'Txn ID', v: 'transaction_id' }, { h: 'Item', v: 'item_name' }, { h: 'Batch', v: 'batch_id' },
    { h: 'Qty Used', v: 'quantity_used', qty: true }, { h: 'Unit', v: 'unit' }, { h: 'Unit Cost', v: 'unit_cost', money: true },
    { h: 'Total Cost', v: 'total_cost', money: true }, ...(d.isWarehouse ? [{ h: 'Issued To', v: 'issued_to' }] : []),
    { h: 'Purpose', v: 'purpose' }, { h: 'Recorded By', v: 'recorded_by' }, { h: 'Remarks', v: 'remarks' }
  ], d.stockOut, { total: { total_cost: sumOf(d.stockOut, 'total_cost') } })}
</section>

<section id="sec-adjustments">
<h2>5. Inventory Adjustments</h2>
${table([
    { h: 'Date', v: 'date' }, { h: 'Adj ID', v: 'adjustment_id' }, { h: 'Item', v: 'item_name' }, { h: 'Type', v: 'adjustment_type' },
    { h: 'Direction', v: 'direction' }, { h: 'Qty', v: 'quantity', qty: true }, { h: 'Unit', v: 'unit' }, { h: 'Value', v: 'amount', money: true },
    { h: 'Reason', v: 'reason' }, { h: 'Batches', v: 'batch_ids' }, { h: 'Recorded By', v: 'recorded_by' }
  ], d.adjustments)}
</section>

<section id="sec-purchases">
<h2>6. Purchase Expenses</h2>
${table([
    { h: 'Date', v: 'purchase_date' }, { h: 'Purchase ID', v: 'purchase_id' }, { h: 'Supplier', v: 'supplier_name' }, { h: 'Reference #', v: 'reference_number' },
    { h: 'Type', v: 'entry_type' }, { h: 'Lines', v: 'line_count', num: true }, { h: 'Amount', v: 'total_amount', money: true }, { h: 'Recorded By', v: 'recorded_by' }
  ], d.purchases, { total: { total_amount: sumOf(d.purchases, 'total_amount') } })}
${d.analytics.bySupplier.length ? table([{ h: 'Supplier', v: 'supplier' }, { h: 'Purchases', v: 'purchases', num: true }, { h: 'Amount', v: 'amount', money: true }], d.analytics.bySupplier) : ''}
</section>

<section id="sec-lowstock">
<h2>7. Low Stock Summary (current)</h2>
${table([
    { h: 'Item ID', v: 'item_id' }, { h: 'Item', v: 'item_name' }, { h: 'Category', v: 'category_name' }, { h: 'Available', v: 'available', qty: true },
    { h: 'Minimum', v: 'minimum_stock', qty: true }, { h: 'Unit', v: 'unit' }, { h: 'Status', v: (r) => r.flags.join(', ') }
  ], d.lowStock, { empty: 'No items are low or out of stock.' })}
</section>

<section id="sec-expiry">
<h2>8. Expiration Summary (expired and expiring within the notice period)</h2>
${table([
    { h: 'Expiry', v: 'expiration_date' }, { h: 'State', v: (r) => (r.state === 'EXPIRED' ? `EXPIRED (${-r.days} d ago)` : `in ${r.days} d`) },
    { h: 'Item', v: 'item_name' }, { h: 'Batch', v: 'batch_id' }, { h: 'Remaining', v: 'remaining_quantity', qty: true }, { h: 'Unit', v: 'unit' },
    { h: 'Purchased', v: 'purchase_date' }, { h: 'Value', v: (r) => r.remaining_quantity * r.unit_price, money: true }
  ], d.expiry, { empty: 'No batches are expired or expiring within the notice period.' })}
</section>

<div class="sigs">${sig('Prepared By', d.signatories.prepared)}${sig('Checked By', d.signatories.checked)}${sig('Approved By', d.signatories.approved)}</div>
<footer>${esc(d.siteLabel)} Stock · ${esc(d.canteenName)} · ${esc(d.period.label)} · All figures computed from the transaction ledger and batches.</footer>
</body></html>`;
}

function html(ctx, p = {}) {
  const d = getData(ctx, p);
  return { html: renderHtml(d), period: d.period, title: `${d.canteenName} – ${d.period.label}` };
}

module.exports = { getData, renderHtml, html, resolvePeriod, esc };
