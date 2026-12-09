'use strict';
/**
 * Excel (.xlsx) export with styled headers, ₱ currency format, real date cells,
 * column widths, frozen header rows, filters and totals.
 *   contents 'summary' (default): the Monthly Inventory Summary sheet only.
 *   contents 'full': 8 worksheets (7 tabular sheets + Monthly Analytics).
 * The full layout matches the Canteen Stock (Google Sheets) export so files can
 * be re-imported (the importer reads "Item Masterlist" and "Supplier Directory").
 */
const XLSX = require('xlsx-js-style');
const report = require('./report');

const HEADER_ROW = 3; // zero-based: rows 0-1 title/subtitle, row 2 blank, row 3 headers

function toDate(s) {
  if (!s) return '';
  const p = String(s).slice(0, 10).split('-');
  return p.length === 3 ? new Date(Date.UTC(Number(p[0]), Number(p[1]) - 1, Number(p[2]))) : String(s);
}

/** opts.contents: 'summary' (default) or 'full'. Validate user input with report.contentsOf first. */
function buildWorkbook(d, opts = {}) {
  const full = opts.contents === 'full';
  const sym = (d.currency || '₱').replace(/"/g, '');
  const PESO = `"${sym}"#,##0.00`;
  const QTY = '#,##0.###';
  const DATE = 'yyyy-mm-dd';
  const hdrStyle = {
    font: { bold: true, color: { rgb: 'FFFFFF' } }, fill: { fgColor: { rgb: '245C45' } },
    alignment: { vertical: 'center', wrapText: true }, border: { bottom: { style: 'thin', color: { rgb: '1B4734' } } }
  };
  const titleStyle = { font: { bold: true, sz: 14, color: { rgb: '245C45' } } };
  const subStyle = { font: { italic: true, color: { rgb: '555555' } } };
  const totalStyle = { font: { bold: true }, fill: { fgColor: { rgb: 'E8F0EA' } }, border: { top: { style: 'thin', color: { rgb: '245C45' } } } };
  const wb = XLSX.utils.book_new();
  const subtitle = `${d.canteenName} · ${d.period.label} (${d.period.start} to ${d.period.end}) · Generated ${d.generated}`;

  /** cols: [header, key|fn, type ('t' text, 'q' quantity, 'm' money, 'd' date, 'n' number), width] */
  function sheet(name, title, rows, cols, totalsRow) {
    const aoa = [[title], [subtitle], [], cols.map((c) => c[0])];
    for (const r of rows) {
      aoa.push(cols.map((c) => {
        const v = typeof c[1] === 'function' ? c[1](r) : r[c[1]];
        if (c[2] === 'd') return toDate(v);
        if (c[2] === 'q' || c[2] === 'm' || c[2] === 'n') return v === '' || v === null || v === undefined ? '' : Number(v);
        return v === null || v === undefined ? '' : String(v);
      }));
    }
    if (totalsRow) aoa.push(totalsRow);
    const ws = XLSX.utils.aoa_to_sheet(aoa, { cellDates: true });
    ws.A1.s = titleStyle;
    ws.A2.s = subStyle;
    cols.forEach((c, ci) => {
      const hc = XLSX.utils.encode_cell({ r: HEADER_ROW, c: ci });
      ws[hc].s = hdrStyle;
      for (let ri = HEADER_ROW + 1; ri < aoa.length; ri++) {
        const addr = XLSX.utils.encode_cell({ r: ri, c: ci });
        const cell = ws[addr];
        if (!cell) continue;
        if (c[2] === 'm') cell.z = PESO;
        else if (c[2] === 'q') cell.z = QTY;
        else if (c[2] === 'd' && cell.t === 'd') cell.z = DATE;
        if (totalsRow && ri === aoa.length - 1) cell.s = totalStyle;
      }
    });
    ws['!cols'] = cols.map((c) => ({ wch: c[3] || 14 }));
    ws['!autofilter'] = { ref: XLSX.utils.encode_range({ s: { r: HEADER_ROW, c: 0 }, e: { r: Math.max(HEADER_ROW, aoa.length - 1 - (totalsRow ? 1 : 0)), c: cols.length - 1 } }) };
    XLSX.utils.book_append_sheet(wb, ws, name.slice(0, 31));
  }
  const sumOf = (rows, k) => Math.round(rows.reduce((s, r) => s + (Number(typeof k === 'function' ? k(r) : r[k]) || 0), 0) * 100) / 100;

  sheet('Monthly Inventory Summary', `Monthly Inventory Summary${d.period.isMonth ? ` (${d.periodStatus})` : ' (custom range)'}`, d.summary, [
    ['Item ID', 'item_id', 't', 11], ['Item Name', 'item_name', 't', 26], ['Category', 'category_name', 't', 20], ['Unit', 'unit', 't', 8],
    ['Beginning Stock', 'beginning', 'q', 13], ['Initial Stock', 'initial', 'q', 12], ['Additional Stock', 'additional', 'q', 13],
    ['Stock Out', 'stock_out', 'q', 11], ['Adjustment In', 'adj_in', 'q', 12], ['Adjustment Out', 'adj_out', 'q', 13], ['Ending Stock', 'ending', 'q', 12],
    ['Purchase Cost', 'purchase_cost', 'm', 14], ['Consumption Cost (FIFO)', 'consumption_cost', 'm', 18]
  ], ['TOTAL', '', '', '', '', '', '', '', '', '', '', sumOf(d.summary, 'purchase_cost'), sumOf(d.summary, 'consumption_cost')]);
  if (!full) return wb;

  sheet('Item Masterlist', 'Item Masterlist (current balances)', d.masterlist, [
    ['Item ID', 'item_id', 't', 11], ['Item Name', 'item_name', 't', 26], ['Category', 'category_name', 't', 20], ['Unit', 'unit', 't', 8],
    ['Available Quantity', 'available', 'q', 15], ['Minimum Stock', 'minimum_stock', 'q', 13], ['Stock Value', 'stock_value', 'm', 14],
    ['Nearest Expiry', 'nearest_expiry', 'd', 13], ['Status', (r) => r.flags.join(', '), 't', 24], ['Last Purchase', 'last_purchase', 'd', 13],
    ['Last Consumption', 'last_consumption', 'd', 15], ['Item Status', 'item_status', 't', 11], ['Date Created', 'date_created', 'd', 13]
  ], ['TOTAL', '', '', '', '', '', sumOf(d.masterlist, 'stock_value'), '', '', '', '', '', '']);

  const inCols = [['Transaction ID', 'transaction_id', 't', 14], ['Purchase ID', 'purchase_id', 't', 12], ['Purchase Date', 'purchase_date', 'd', 13],
    ['Item ID', 'item_id', 't', 11], ['Item Name', 'item_name', 't', 24], ['Category', 'category_name', 't', 18], ['Stock Type', 'stock_type', 't', 12],
    ['Quantity', 'quantity_added', 'q', 10], ['Unit', 'unit', 't', 8], ['Unit Price', 'unit_price', 'm', 12], ['Total Cost', 'total_cost', 'm', 13],
    ['Supplier', 'supplier_name', 't', 22], ['Batch ID', 'batch_id', 't', 12], ['Expiration Date', 'expiration_date', 'd', 14],
    ['Reference #', 'reference_number', 't', 13], ['Recorded By', 'recorded_by', 't', 16], ['Remarks', 'remarks', 't', 24]];
  const inTotal = (rows) => { const t = inCols.map(() => ''); t[0] = 'TOTAL'; t[10] = sumOf(rows, 'total_cost'); return t; };
  sheet('Initial Stock Records', 'Initial Stock & New Item Records', d.initRows, inCols, inTotal(d.initRows));
  sheet('Additional Stock Records', 'Additional Stock Records', d.addRows, inCols, inTotal(d.addRows));

  sheet('Stock Out Records', `Stock Out (${d.isWarehouse ? 'Issued' : 'Consumption'}) Records – one row per batch drawn (FIFO)`, d.stockOut, [
    ['Transaction ID', 'transaction_id', 't', 14], ['Consumption Date', 'consumption_date', 'd', 15], ['Item ID', 'item_id', 't', 11],
    ['Item Name', 'item_name', 't', 24], ['Category', 'category_name', 't', 18], ['Batch ID', 'batch_id', 't', 12], ['Quantity Used', 'quantity_used', 'q', 13],
    ['Unit', 'unit', 't', 8], ['Unit Cost', 'unit_cost', 'm', 12], ['Total Cost', 'total_cost', 'm', 13],
    ...(d.isWarehouse ? [['Issued To', 'issued_to', 't', 22]] : []), ['Purpose', 'purpose', 't', 24],
    ['Recorded By', 'recorded_by', 't', 16], ['Remarks', 'remarks', 't', 22]
  ], ['TOTAL', '', '', '', '', '', '', '', '', sumOf(d.stockOut, 'total_cost'), '', '', '', ...(d.isWarehouse ? [''] : [])]);

  sheet('Transaction History', 'Transaction History (ledger)', d.ledger, [
    ['Transaction ID', 'transaction_id', 't', 14], ['Date', 'date', 'd', 12], ['Item ID', 'item_id', 't', 11], ['Item Name', 'item_name', 't', 24],
    ['Transaction Type', 'transaction_type', 't', 22], ['Quantity', 'quantity', 'q', 10], ['Unit', 'unit', 't', 8], ['Value', 'amount', 'm', 12],
    ['Previous Balance', 'previous_balance', 'q', 15], ['New Balance', 'new_balance', 'q', 12], ['Batch ID', 'batch_ids', 't', 18],
    ['Reference #', 'reference_number', 't', 14], ['Recorded By', 'recorded_by', 't', 16], ['Remarks', 'remarks', 't', 30], ['Timestamp', 'timestamp', 't', 19]
  ]);

  sheet('Supplier Directory', 'Supplier Directory', d.suppliers, [
    ['Supplier ID', 'supplier_id', 't', 11], ['Supplier Name', 'supplier_name', 't', 26], ['Contact Person', 'contact_person', 't', 18],
    ['Contact Number', 'contact_number', 't', 16], ['Email', 'email', 't', 24], ['Address', 'address', 't', 30],
    ['Purchases (all time)', 'purchase_count', 'n', 16], ['Total Purchased (all time)', 'total_purchases', 'm', 20],
    ['Last Purchase', 'last_purchase', 'd', 13], ['Status', 'status', 't', 10], ['Remarks', 'remarks', 't', 24]
  ]);

  // Monthly Analytics: stacked blocks on one sheet
  const t = d.totals;
  const a = d.analytics;
  const aoa = [['Monthly Analytics'], [subtitle], [],
    ['Key figures', 'Value'], ['Purchase expenses', t.purchaseExpense], ['Initial / new item purchases', t.initialCost],
    ['Additional stock purchases', t.additionalCost], ['Consumption cost (FIFO)', t.consumptionCost], ['Adjustment value in', t.adjustmentInValue],
    ['Adjustment value out', t.adjustmentOutValue], ['Current stock value', t.stockValue], ['Purchase transactions', t.purchases],
    ['Stock-in lines', t.stockInLines], ['Stock-out lines', t.stockOutLines], ['Adjustments', t.adjustments],
    ['Low / out-of-stock items (current)', d.lowStock.length], ['Batches expired or expiring within notice period', d.expiry.length], [],
    ['By category', 'Purchases', 'Consumption']];
  const moneyRows = [4, 5, 6, 7, 8, 9, 10];
  const catHdr = aoa.length - 1;
  const catStart = aoa.length;
  a.byCategory.forEach((r) => aoa.push([r.category, r.purchases, r.consumption]));
  aoa.push([]);
  const supHdr = aoa.length;
  aoa.push(['By supplier', 'Purchases', 'Amount']);
  const supStart = aoa.length;
  a.bySupplier.forEach((r) => aoa.push([r.supplier, r.purchases, r.amount]));
  aoa.push([]);
  const topHdr = aoa.length;
  aoa.push(['Top consumed items', 'Quantity', 'Unit', 'Value']);
  const topStart = aoa.length;
  a.topConsumed.forEach((r) => aoa.push([r.item, r.quantity, r.unit, r.value]));
  const ws = XLSX.utils.aoa_to_sheet(aoa);
  ws.A1.s = titleStyle;
  ws.A2.s = subStyle;
  for (const r of [3, catHdr, supHdr, topHdr]) {
    for (let c = 0; c < 4; c++) { const cell = ws[XLSX.utils.encode_cell({ r, c })]; if (cell) cell.s = hdrStyle; }
  }
  for (const r of moneyRows) ws[XLSX.utils.encode_cell({ r, c: 1 })].z = PESO;
  for (let r = catStart; r < catStart + a.byCategory.length; r++) { ws[XLSX.utils.encode_cell({ r, c: 1 })].z = PESO; ws[XLSX.utils.encode_cell({ r, c: 2 })].z = PESO; }
  for (let r = supStart; r < supStart + a.bySupplier.length; r++) ws[XLSX.utils.encode_cell({ r, c: 2 })].z = PESO;
  for (let r = topStart; r < topStart + a.topConsumed.length; r++) { ws[XLSX.utils.encode_cell({ r, c: 1 })].z = QTY; ws[XLSX.utils.encode_cell({ r, c: 3 })].z = PESO; }
  ws['!cols'] = [{ wch: 44 }, { wch: 16 }, { wch: 16 }, { wch: 16 }];
  XLSX.utils.book_append_sheet(wb, ws, 'Monthly Analytics');
  return wb;
}

/** Adds frozen header panes (the community writer does not emit them). */
function freezeHeaders(buf, sheetCount, ySplit) {
  const CFB = XLSX.CFB;
  const zip = CFB.read(buf, { type: 'buffer' });
  const pane = `<sheetView workbookViewId="0"><pane ySplit="${ySplit}" topLeftCell="A${ySplit + 1}" activePane="bottomLeft" state="frozen"/><selection pane="bottomLeft"/></sheetView>`;
  for (let i = 1; i <= sheetCount; i++) {
    const entry = CFB.find(zip, `/xl/worksheets/sheet${i}.xml`);
    if (!entry) continue;
    const xml = Buffer.from(entry.content).toString('utf8');
    const next = xml.replace(/<sheetView workbookViewId="0"\s*\/>/, pane);
    if (next !== xml) entry.content = Buffer.from(next, 'utf8');
  }
  return Buffer.from(CFB.write(zip, { fileType: 'zip', type: 'buffer', compression: true }));
}

/** Returns the .xlsx file as a Buffer. opts.contents: 'summary' (default) or 'full'. */
function toBuffer(d, opts = {}) {
  const wb = buildWorkbook(d, opts);
  const raw = XLSX.write(wb, { bookType: 'xlsx', type: 'buffer', compression: true });
  // Freeze the header row on the tabular sheets (Monthly Analytics, always last, is a stacked layout).
  const tabular = wb.SheetNames.filter((n) => n !== 'Monthly Analytics').length;
  return freezeHeaders(raw, tabular, HEADER_ROW + 1);
}

/**
 * reports.excel: builds the workbook for the report params and returns it as base64 with its
 * default file name, so a LAN client can save it locally. p: { ...report params, contents }.
 */
function exportFile(ctx, p = {}) {
  const contents = report.contentsOf(p);
  const d = report.getData(ctx, p);
  report.auditRemoteRead(ctx, 'reports.excel', d.period, contents);
  return { fileName: `${report.fileStem(d, contents)}.xlsx`, base64: toBuffer(d, { contents }).toString('base64') };
}

module.exports = { buildWorkbook, toBuffer, toDate, exportFile };
