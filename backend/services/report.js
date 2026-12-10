'use strict';
/**
 * Report data (monthly or custom date range) and the printable HTML report
 * used for in-app preview, PDF export (printToPDF) and printing.
 */
const { TXN } = require('./constants');
const { fail, oneOf, str, clock, r2, r3, today, nowStamp, monthRange, isValidDate, addDays, daysBetween } = require('./util');
const settings = require('./settings');
const audit = require('./audit');
const inventory = require('./inventory');
const monthly = require('./monthly');
const supplier = require('./supplier');
const siteSvc = require('./site');
const { SITES } = require('./constants');
const fs = require('fs');
const path = require('path');

/*
 * Company logo for the report header, embedded as a data: URI because the report CSP only
 * allows data: images (it is rendered in a locked-down session, see desktop-actions.js).
 * Read once; if the file is missing the report is printed without a logo.
 */
const LOGO_FILE = path.join(__dirname, '..', '..', 'frontend', 'img', 'rockgold-wordmark.jpg');
let logoUri;
function logoDataUri() {
  if (logoUri === undefined) {
    try { logoUri = `data:image/jpeg;base64,${fs.readFileSync(LOGO_FILE).toString('base64')}`; } catch (e) { logoUri = ''; }
  }
  return logoUri;
}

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

/** Report contents: 'summary' (header, KPIs, Monthly Summary, signatures) or 'full' (every section). */
const CONTENTS = ['summary', 'full'];

/** Validates the `contents` param of reports.html / exportPdf / print / exportExcel. Missing means 'summary'. */
function contentsOf(p = {}) {
  const v = p ? p.contents : undefined;
  if (v === undefined || v === null || v === '') return 'summary';
  return oneOf(v, CONTENTS, 'Report contents');
}

/**
 * Site colour themes, emitted as CSS variables in the report <style>.
 * CANTEEN = the app's :root tokens, WAREHOUSE = body.site-warehouse in frontend/css/app.css.
 */
const THEMES = {
  CANTEEN: {
    primary: '#91232C', dark: '#741923', light: '#A3373F', tint: '#F7E9E8', cream: '#FAF4EE', accent: '#91232C',
    'badge-bg': '#F7E9E8', 'badge-fg': '#91232C', zebra: '#F9F7F5', rule: '#E8E2DE'
  },
  WAREHOUSE: {
    primary: '#2E2A2A', dark: '#171515', light: '#4A4444', tint: '#EFECE8', cream: '#F8EFD9', accent: '#B8862B',
    'badge-bg': '#F8EFD9', 'badge-fg': '#7A5600', zebra: '#F7F6F4', rule: '#E5E1DC'
  }
};

function fmtQty(n) {
  if (n === null || n === undefined || n === '') return '';
  return Number(n).toLocaleString('en-US', { maximumFractionDigits: 3 });
}

/*
 * Table columns: { h: header, v: key | (row) => value, t: type, w: width weight }.
 * Types: 'id', 'date', 'unit' (no wrapping), 'text' (wraps), 'qty', 'money', 'num' (right-aligned, no wrapping).
 * Width weights are roughly millimetres on an A4 landscape page and become <col> percentages,
 * so tables with the same columns line up and the TOTAL row sits under its column.
 */
const NUM_TYPES = ['qty', 'money', 'num'];
const NOWRAP_TYPES = ['id', 'date', 'unit'];
const cellClass = (c) => (NUM_TYPES.includes(c.t) ? 'num' : NOWRAP_TYPES.includes(c.t) ? 'nw' : 'txt');

function renderHtml(d, opts = {}) {
  const contents = contentsOf(opts);
  const full = contents === 'full';
  const theme = THEMES[d.isWarehouse ? 'WAREHOUSE' : 'CANTEEN'];
  const cur = esc(d.currency || '₱');
  const money = (n) => `${cur}${Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const fmt = (c, v) => (c.t === 'money' ? money(v) : c.t === 'qty' ? fmtQty(v) : esc(v));
  const table = (cols, rows, o = {}) => {
    if (!rows.length) return `<p class="empty">${esc(o.empty || 'No records for this period.')}</p>`;
    const totalW = cols.reduce((s, c) => s + (c.w || 20), 0);
    const colgroup = cols.map((c) => `<col style="width:${(((c.w || 20) / totalW) * 100).toFixed(2)}%">`).join('');
    const head = cols.map((c) => `<th class="${cellClass(c)}">${esc(c.h)}</th>`).join('');
    const body = rows.map((r) => `<tr>${cols.map((c) => {
      const v = typeof c.v === 'function' ? c.v(r) : r[c.v];
      return `<td class="${cellClass(c)}">${fmt(c, v)}</td>`;
    }).join('')}</tr>`).join('');
    const foot = o.total ? `<tfoot><tr>${cols.map((c, i) => {
      if (i === 0) return '<td class="nw">TOTAL</td>';
      return o.total[c.v] !== undefined ? `<td class="num">${money(o.total[c.v])}</td>` : '<td></td>';
    }).join('')}</tr></tfoot>` : '';
    return `<table${o.narrow ? ' class="narrow"' : ''}><colgroup>${colgroup}</colgroup><thead><tr>${head}</tr></thead><tbody>${body}</tbody>${foot}</table>`;
  };
  const sumOf = (rows, k) => rows.reduce((a, r) => a + (Number(r[k]) || 0), 0);
  const t = d.totals;
  const inCols = [
    { h: 'Date', v: 'purchase_date', t: 'date', w: 19 }, { h: 'Txn ID', v: 'transaction_id', t: 'id', w: 21 },
    { h: 'Item', v: 'item_name', t: 'text', w: 34 }, { h: 'Category', v: 'category_name', t: 'text', w: 24 },
    { h: 'Qty', v: 'quantity_added', t: 'qty', w: 15 }, { h: 'Unit', v: 'unit', t: 'unit', w: 12 },
    { h: 'Unit Price', v: 'unit_price', t: 'money', w: 20 }, { h: 'Total Cost', v: 'total_cost', t: 'money', w: 25 },
    { h: 'Supplier', v: 'supplier_name', t: 'text', w: 27 }, { h: 'Batch', v: 'batch_id', t: 'id', w: 19 },
    { h: 'Expiry', v: 'expiration_date', t: 'date', w: 19 }, { h: 'Ref #', v: 'reference_number', t: 'text', w: 18 },
    { h: 'Recorded By', v: 'recorded_by', t: 'text', w: 22 }
  ];
  const sig = (label, name) => `<div class="sig"><div class="line">${esc(name || '')}</div><div class="lbl">${esc(label)}</div></div>`;
  // Adjustments were removed from the app; Adj In / Adj Out only appear when old data has non-zero figures
  // in the period, so Beginning + In - Out = Ending still reads correctly. <col> widths are re-normalised to 100%.
  const hasAdj = d.summary.some((r) => Number(r.adj_in) || Number(r.adj_out));
  const adjCols = hasAdj ? [{ h: 'Adj In', v: 'adj_in', t: 'qty', w: 15 }, { h: 'Adj Out', v: 'adj_out', t: 'qty', w: 15 }] : [];

  const sections = [{
    id: 'sec-summary', title: 'Monthly Summary',
    body: `<div class="kpis">
  <div class="kpi"><div class="k">Purchase expenses</div><div class="v">${money(t.purchaseExpense)}</div></div>
  <div class="kpi"><div class="k">Initial / new item stock</div><div class="v">${money(t.initialCost)}</div></div>
  <div class="kpi"><div class="k">Additional stock</div><div class="v">${money(t.additionalCost)}</div></div>
  <div class="kpi"><div class="k">${d.isWarehouse ? 'Issued' : 'Consumption'} (FIFO cost)</div><div class="v">${money(t.consumptionCost)}</div></div>
  <div class="kpi"><div class="k">Current stock value</div><div class="v">${money(t.stockValue)}</div></div>
</div>
${table([
    { h: 'Item ID', v: 'item_id', t: 'id', w: 18 }, { h: 'Item', v: 'item_name', t: 'text', w: 44 }, { h: 'Unit', v: 'unit', t: 'unit', w: 13 },
    { h: 'Beginning', v: 'beginning', t: 'qty', w: 19 }, { h: 'Initial', v: 'initial', t: 'qty', w: 17 }, { h: 'Additional', v: 'additional', t: 'qty', w: 19 },
    { h: 'Stock Out', v: 'stock_out', t: 'qty', w: 18 }, ...adjCols,
    { h: 'Ending', v: 'ending', t: 'qty', w: 18 }, { h: 'Purchase Cost', v: 'purchase_cost', t: 'money', w: 27 },
    { h: d.isWarehouse ? 'Issued Cost' : 'Consumption Cost', v: 'consumption_cost', t: 'money', w: 30 }
  ], d.summary, { total: { purchase_cost: sumOf(d.summary, 'purchase_cost'), consumption_cost: sumOf(d.summary, 'consumption_cost') }, empty: 'No inventory movement or balances for this period.' })}`
  }];

  if (full) {
    sections.push({
      id: 'sec-initial', title: 'Initial Stock &amp; New Item Registration',
      body: table(inCols, d.initRows, { total: { total_cost: sumOf(d.initRows, 'total_cost') } })
    }, {
      id: 'sec-additional', title: 'Additional Stock',
      body: table(inCols, d.addRows, { total: { total_cost: sumOf(d.addRows, 'total_cost') } })
    }, {
      id: 'sec-stockout', title: `Stock Out (${d.isWarehouse ? 'Issued' : 'Consumption'})`,
      body: table([
        { h: 'Date', v: 'consumption_date', t: 'date', w: 19 }, { h: 'Txn ID', v: 'transaction_id', t: 'id', w: 21 },
        { h: 'Item', v: 'item_name', t: 'text', w: 36 }, { h: 'Batch', v: 'batch_id', t: 'id', w: 19 },
        { h: 'Qty Used', v: 'quantity_used', t: 'qty', w: 16 }, { h: 'Unit', v: 'unit', t: 'unit', w: 12 },
        { h: 'Unit Cost', v: 'unit_cost', t: 'money', w: 20 }, { h: 'Total Cost', v: 'total_cost', t: 'money', w: 25 },
        ...(d.isWarehouse ? [{ h: 'Issued To', v: 'issued_to', t: 'text', w: 24 }] : []),
        { h: 'Purpose', v: 'purpose', t: 'text', w: 30 }, { h: 'Recorded By', v: 'recorded_by', t: 'text', w: 22 },
        { h: 'Remarks', v: 'remarks', t: 'text', w: 32 }
      ], d.stockOut, { total: { total_cost: sumOf(d.stockOut, 'total_cost') } })
    }, {
      id: 'sec-purchases', title: 'Purchase Expenses',
      body: table([
        { h: 'Date', v: 'purchase_date', t: 'date', w: 19 }, { h: 'Purchase ID', v: 'purchase_id', t: 'id', w: 21 },
        { h: 'Supplier', v: 'supplier_name', t: 'text', w: 50 }, { h: 'Reference #', v: 'reference_number', t: 'text', w: 28 },
        { h: 'Type', v: 'entry_type', t: 'text', w: 24 }, { h: 'Lines', v: 'line_count', t: 'num', w: 12 },
        { h: 'Amount', v: 'total_amount', t: 'money', w: 27 }, { h: 'Recorded By', v: 'recorded_by', t: 'text', w: 30 }
      ], d.purchases, { total: { total_amount: sumOf(d.purchases, 'total_amount') } })
        + (d.analytics.bySupplier.length ? `<h3 class="sub-h">Purchases by supplier</h3>${table([
          { h: 'Supplier', v: 'supplier', t: 'text', w: 60 }, { h: 'Purchases', v: 'purchases', t: 'num', w: 18 },
          { h: 'Amount', v: 'amount', t: 'money', w: 27 }
        ], d.analytics.bySupplier, { narrow: true })}` : '')
    }, {
      id: 'sec-lowstock', title: 'Low Stock Summary (current)',
      body: table([
        { h: 'Item ID', v: 'item_id', t: 'id', w: 18 }, { h: 'Item', v: 'item_name', t: 'text', w: 50 },
        { h: 'Category', v: 'category_name', t: 'text', w: 34 }, { h: 'Available', v: 'available', t: 'qty', w: 20 },
        { h: 'Minimum', v: 'minimum_stock', t: 'qty', w: 20 }, { h: 'Unit', v: 'unit', t: 'unit', w: 14 },
        { h: 'Status', v: (r) => r.flags.join(', '), t: 'text', w: 34 }
      ], d.lowStock, { empty: 'No items are low or out of stock.' })
    }, {
      id: 'sec-expiry', title: 'Expiration Summary (expired and expiring within the notice period)',
      body: table([
        { h: 'Expiry', v: 'expiration_date', t: 'date', w: 19 },
        { h: 'State', v: (r) => (r.state === 'EXPIRED' ? `EXPIRED (${-r.days} d ago)` : `in ${r.days} d`), t: 'text', w: 30 },
        { h: 'Item', v: 'item_name', t: 'text', w: 50 }, { h: 'Batch', v: 'batch_id', t: 'id', w: 19 },
        { h: 'Remaining', v: 'remaining_quantity', t: 'qty', w: 20 }, { h: 'Unit', v: 'unit', t: 'unit', w: 14 },
        { h: 'Purchased', v: 'purchase_date', t: 'date', w: 19 },
        { h: 'Value', v: (r) => r.remaining_quantity * r.unit_price, t: 'money', w: 25 }
      ], d.expiry, { empty: 'No batches are expired or expiring within the notice period.' })
    });
  }

  const vars = Object.entries(theme).map(([k, v]) => `--rg-${k}: ${v};`).join(' ');
  const sectionHtml = sections.map((s, i) => `<section id="${s.id}">
<h2>${full ? `${i + 1}. ` : ''}${s.title}</h2>
${s.body}
</section>`).join('\n\n');

  return `<!DOCTYPE html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:;">
<title>${esc(d.canteenName)} – Inventory ${full ? 'Report' : 'Summary'} – ${esc(d.period.label)}</title>
<style>
  @page { size: A4 landscape; margin: 12mm 10mm; }
  :root { ${vars} }
  * { box-sizing: border-box; }
  html { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  body { font-family: 'Segoe UI', Arial, sans-serif; color: #252B28; font-size: 9.5pt; margin: 0; }
  @media screen { body { padding: 14px 18px; min-width: 960px; } }
  header { border-bottom: 3px solid var(--rg-primary); padding-bottom: 8px; margin-bottom: 10px; display: flex; justify-content: space-between; align-items: flex-end; gap: 16px; }
  .brand { display: flex; align-items: flex-end; gap: 14px; }
  .logo { display: block; height: 42px; width: auto; }
  h1 { font-size: 17pt; margin: 0; color: var(--rg-primary); }
  h2 { font-size: 11.5pt; color: var(--rg-primary); margin: 16px 0 6px; border-left: 4px solid var(--rg-accent); padding-left: 7px; page-break-after: avoid; }
  .sub-h { font-size: 9pt; font-weight: 600; color: var(--rg-light); margin: 10px 0 4px; page-break-after: avoid; }
  .sub { color: #555; font-size: 9pt; }
  .meta { text-align: right; font-size: 8.5pt; color: #555; white-space: nowrap; }
  .badge { display: inline-block; padding: 1px 7px; border-radius: 9px; background: var(--rg-badge-bg); color: var(--rg-badge-fg); font-weight: 600; font-size: 8pt; }
  .kpis { display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); gap: 6px; margin: 6px 0 8px; page-break-inside: avoid; }
  .kpi { background: var(--rg-cream); border-left: 3px solid var(--rg-accent); border-radius: 6px; padding: 6px 9px; display: flex; flex-direction: column; justify-content: space-between; }
  .kpi .k { font-size: 7.5pt; line-height: 1.25; color: #555; text-transform: uppercase; letter-spacing: .02em; }
  .kpi .v { font-size: 12pt; font-weight: 700; margin-top: 3px; white-space: nowrap; font-variant-numeric: tabular-nums; }
  table { width: 100%; table-layout: fixed; border-collapse: collapse; margin-bottom: 4px; page-break-inside: auto; }
  table.narrow { width: 60%; }
  thead { display: table-header-group; }
  tfoot { display: table-row-group; }
  tr { page-break-inside: avoid; }
  th, td { padding: 3px 5px; font-size: 8pt; text-align: left; overflow-wrap: break-word; }
  th { background: var(--rg-primary); color: #fff; font-weight: 600; padding: 4px 5px; line-height: 1.2; vertical-align: bottom; border-bottom: 1px solid var(--rg-dark); }
  td { border-bottom: 1px solid var(--rg-rule); vertical-align: top; }
  tbody tr:nth-child(even) td { background: var(--rg-zebra); }
  tfoot td { font-weight: 700; background: var(--rg-tint); border-top: 2px solid var(--rg-primary); border-bottom: 0; }
  th.num, td.num { text-align: right; font-variant-numeric: tabular-nums; }
  td.num, td.nw { white-space: nowrap; }
  td.nw { font-variant-numeric: tabular-nums; }
  .empty { color: #777; font-style: italic; margin: 2px 0 6px; }
  .sigs { display: flex; gap: 40px; margin-top: 34px; page-break-inside: avoid; }
  .sig { flex: 1; text-align: center; }
  .sig .line { border-bottom: 1px solid #252B28; min-height: 22px; font-weight: 600; padding-bottom: 2px; }
  .sig .lbl { font-size: 8.5pt; color: #555; margin-top: 3px; }
  footer { margin-top: 14px; font-size: 7.5pt; color: #888; text-align: center; }
</style></head><body class="site-${d.isWarehouse ? 'warehouse' : 'canteen'} contents-${contents}">
<header>
  <div class="brand">${logoDataUri() ? `<img class="logo" src="${logoDataUri()}" alt="Rock Gold Trading &amp; Equipment Rentals">` : ''}
  <div><h1>${esc(d.canteenName)}</h1><div class="sub">${esc(d.siteLabel)} Inventory Report · <strong>${esc(d.period.label)}</strong> (${esc(d.period.start)} to ${esc(d.period.end)})
  ${d.period.isMonth ? ` · <span class="badge">${esc(d.periodStatus)}</span>` : ''}</div></div></div>
  <div class="meta">Generated ${esc(d.generated)}${d.generatedBy ? `<br>by ${esc(d.generatedBy)}` : ''}</div>
</header>

${sectionHtml}

<div class="sigs">${sig('Prepared By', d.signatories.prepared)}${sig('Checked By', d.signatories.checked)}${sig('Approved By', d.signatories.approved)}</div>
<footer>RockGold Inventory · ${esc(d.siteLabel)} · ${esc(d.canteenName)} · ${esc(d.period.label)} · All figures computed from the transaction ledger and batches.</footer>
</body></html>`;
}

/** Turns a label into a file-name-safe fragment: "December 2026" -> "December_2026". */
function safeName(s) {
  return String(s).replace(/[^A-Za-z0-9]+/g, '_').replace(/^_|_$/g, '');
}

/** Default export file name without extension: <Site>_Inventory_<Summary|Full>_<period>. */
function fileStem(d, contents) {
  return `${d.siteLabel}_Inventory_${contents === 'full' ? 'Full' : 'Summary'}_${safeName(d.period.label)}`;
}

/**
 * Server-side record of report data handed to another PC. Requests from this PC are not logged
 * (the preview refreshes often); the export itself is logged by reports.logExport.
 */
function auditRemoteRead(ctx, action, period, contents) {
  if (!ctx.remote) return;
  audit.log(ctx.db, ctx.user, 'REPORT_SENT', 'REPORTS', period.label, `${action} (${contents || 'data'}, ${ctx.site})`);
}

/** reports.data */
function data(ctx, p = {}) {
  const d = getData(ctx, p);
  auditRemoteRead(ctx, 'reports.data', d.period);
  return d;
}

/** reports.html. `fileStem` lets the desktop PDF export name its file without a second data call. */
function html(ctx, p = {}) {
  const contents = contentsOf(p);
  const d = getData(ctx, p);
  auditRemoteRead(ctx, 'reports.html', d.period, contents);
  return {
    html: renderHtml(d, { contents }), period: d.period, contents, title: `${d.canteenName} – ${d.period.label}`,
    siteLabel: d.siteLabel, fileStem: fileStem(d, contents)
  };
}

/**
 * Policy for report HTML shown or rendered on this PC: no scripts, no network, no file:// loads
 * (a UNC path would leak the Windows login hash). Same policy as renderHtml's own tag.
 */
const REPORT_CSP = '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; img-src data:;">';

/**
 * Puts REPORT_CSP first in report HTML that came from elsewhere (a LAN server), so nothing in it can
 * load before the policy applies. It goes right after a leading <!DOCTYPE> (before it would switch
 * the page to quirks mode and change the layout); a CSP <meta> there still belongs to <head>.
 */
function withReportCsp(htmlText) {
  const s = String(htmlText === null || htmlText === undefined ? '' : htmlText);
  const m = /^﻿?\s*<!doctype[^>]*>/i.exec(s);
  return m ? `${m[0]}${REPORT_CSP}${s.slice(m[0].length)}` : `${REPORT_CSP}${s}`;
}

const EXPORT_AUDIT = { PDF: { action: 'EXPORT_PDF', ext: '.pdf' }, EXCEL: { action: 'EXPORT_EXCEL', ext: '.xlsx' } };
const LOG_EXPORT_LIMIT = { max: 30, windowMs: 60 * 1000 };
const logExportHits = new Map(); // user_id -> timestamps (ms) within the window
function clearLogExportLimits() { logExportHits.clear(); }

/**
 * reports.logExport: records a finished PDF / Excel export in the audit log. The desktop export
 * actions call it through ctx.call after the file is written, so in LAN client mode the entry
 * lands in the server's audit log. p: { ...report params, format: 'PDF' | 'EXCEL', file }.
 * Only the file name is kept (a client's folders are not the server's business), it must match
 * the format, and the entry always starts with "file:" so it cannot pose as a "[LAN ip]" entry.
 * At most 30 entries per user per minute.
 */
function logExport(ctx, p = {}) {
  siteSvc.must(ctx.site);
  const fmt = EXPORT_AUDIT[oneOf(p.format, Object.keys(EXPORT_AUDIT), 'Export format')];
  const full = str(p.file, 1000, { label: 'File', required: true });
  const name = full.split(/[\\/]/).pop();
  if (!name || !name.toLowerCase().endsWith(fmt.ext)) fail('VALIDATION', `The exported file must be a ${fmt.ext} file.`);
  const period = resolvePeriod(p);
  const now = clock.now().getTime();
  const key = ctx.user ? ctx.user.user_id : '';
  const hits = (logExportHits.get(key) || []).filter((t) => now - t < LOG_EXPORT_LIMIT.windowMs);
  if (hits.length >= LOG_EXPORT_LIMIT.max) fail('RATE_LIMITED', 'Too many exports in a short time. Please wait a minute and try again.');
  hits.push(now);
  logExportHits.set(key, hits);
  audit.log(ctx.db, ctx.user, fmt.action, 'REPORTS', period.label, `file: ${name.slice(0, 255)}`);
  return { logged: true };
}

module.exports = {
  getData, data, renderHtml, html, resolvePeriod, contentsOf, CONTENTS, esc, safeName, fileStem, logExport,
  auditRemoteRead, withReportCsp, REPORT_CSP, clearLogExportLimits
};
