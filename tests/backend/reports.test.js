'use strict';
/* Spec tests 13 and 14: PDF report content and Excel workbook. */
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const XLSX = require('xlsx-js-style');
const { createEnv } = require('../helpers');
const report = require('../../backend/services/report');
const excel = require('../../backend/services/excel');

describe('Reports and exports', () => {
  let env;
  let data;
  before(async () => {
    env = await createEnv({ now: new Date(2026, 11, 28, 9, 0, 0) });
    const r = await env.initial([
      { name: 'Rice', qty: 50, price: 48, min: 60 },
      { name: 'Fresh Milk', qty: 10, unit: 'L', price: 90, cat: 'Dairy and Eggs', expiry: '2026-12-30' }
    ], { date: '2026-12-01' });
    const rice = r.lines[0].itemId;
    await env.additional(rice, 10, { date: '2026-12-10', price: 52 });
    await env.ok('newItem.submit', { requestId: env.rid(), purchaseDate: '2026-12-05', supplierId: env.supplierId, itemName: 'Margarine', categoryId: env.cat('Dairy and Eggs'), unit: 'packs', quantity: 5, unitPrice: 35 });
    assert.ok((await env.consume(rice, 5, { date: '2026-12-12' })).ok);
    assert.ok((await env.consume(rice, 3, { date: '2026-12-20' })).ok);
    await env.ok('adjustments.submit', { requestId: env.rid(), itemId: rice, adjustmentType: 'Spoiled', direction: 'DECREASE', quantity: 2, reason: 'Wet sack', date: '2026-12-13' });
    await env.ok('settings.save', { PREPARED_BY: 'Ada Admin', CHECKED_BY: 'Chris Checker', APPROVED_BY: 'Pat Approver' });
    data = await env.ok('reports.data', { month: 12, year: 2026 });
  });
  after(() => env.close());

  test('13. PDF report for December 2026 contains all sections', async () => {
    const { html } = await env.ok('reports.html', { month: 12, year: 2026 });
    for (const id of ['sec-summary', 'sec-initial', 'sec-additional', 'sec-stockout', 'sec-adjustments', 'sec-purchases', 'sec-lowstock', 'sec-expiry']) {
      assert.ok(html.includes(`id="${id}"`), `missing section ${id}`);
    }
    for (const text of ['Test Canteen', 'December 2026', 'Generated', 'Prepared By', 'Checked By', 'Approved By', 'Ada Admin', 'Chris Checker', 'Pat Approver',
      'Margarine', 'Fresh Milk', 'Wet sack', 'Lunch service']) {
      assert.ok(html.includes(text), `missing text ${text}`);
    }
    assert.ok(!/https?:\/\//.test(html), 'report must not reference remote resources');
    // Escaping
    assert.equal(report.esc('<b>"x"</b>'), '&lt;b&gt;&quot;x&quot;&lt;/b&gt;');

    // Real printToPDF through Electron (skipped when the Electron binary is not installed)
    let electronPath = null;
    try { electronPath = require('electron'); } catch (e) { /* not installed */ }
    if (typeof electronPath !== 'string' || !fs.existsSync(electronPath)) return;
    const htmlFile = path.join(env.dir, 'report.html');
    const pdfFile = path.join(env.dir, 'report.pdf');
    fs.writeFileSync(htmlFile, html);
    const childEnv = Object.assign({}, process.env);
    delete childEnv.ELECTRON_RUN_AS_NODE;
    const res = spawnSync(electronPath, [path.join(__dirname, '..', 'e2e', 'pdf-smoke.js'), htmlFile, pdfFile], { env: childEnv, timeout: 60000, encoding: 'utf8' });
    assert.equal(res.status, 0, `electron pdf failed: ${res.stderr || res.stdout}`);
    const pdf = fs.readFileSync(pdfFile);
    assert.equal(pdf.subarray(0, 5).toString(), '%PDF-');
    assert.ok(pdf.length > 5000);
  });

  test('14. Excel export: 9 worksheets with real records and correct totals', () => {
    const buf = excel.toBuffer(data);
    const wb = XLSX.read(buf, { type: 'buffer', cellDates: true });
    assert.deepEqual(wb.SheetNames, ['Monthly Inventory Summary', 'Item Masterlist', 'Initial Stock Records', 'Additional Stock Records',
      'Stock Out Records', 'Inventory Adjustments', 'Transaction History', 'Supplier Directory', 'Monthly Analytics']);
    const rows = (name) => XLSX.utils.sheet_to_json(wb.Sheets[name], { header: 1, raw: true, defval: '' }).slice(4);
    const body = (name) => rows(name).filter((r) => r[0] !== 'TOTAL');
    const total = (name) => rows(name).find((r) => r[0] === 'TOTAL');

    const init = body('Initial Stock Records');
    assert.equal(init.length, 3, 'Rice + Fresh Milk + Margarine (new item)');
    assert.equal(total('Initial Stock Records')[10], 50 * 48 + 10 * 90 + 5 * 35);
    assert.ok(init[0][2] instanceof Date, 'purchase date is a real date cell');
    const add = body('Additional Stock Records');
    assert.equal(add.length, 1);
    assert.equal(total('Additional Stock Records')[10], 520);
    const out = body('Stock Out Records');
    assert.equal(out.length, 2);
    assert.equal(total('Stock Out Records')[9], 8 * 48);
    assert.equal(body('Inventory Adjustments').length, 1);
    const ledger = body('Transaction History');
    const ids = ledger.map((r) => r[0]);
    assert.equal(new Set(ids).size, ids.length, 'no duplicated transactions');
    assert.equal(ledger.length, 7);
    const summary = body('Monthly Inventory Summary');
    const riceRow = summary.find((r) => r[1] === 'Rice');
    assert.deepEqual(riceRow.slice(4, 11), [0, 50, 10, 8, 0, 2, 50]);
    assert.equal(total('Monthly Inventory Summary')[11], 50 * 48 + 10 * 90 + 5 * 35 + 520);
    const master = body('Item Masterlist');
    assert.equal(master.length, 3);
    assert.ok(body('Supplier Directory').length >= 1);
    const analytics = XLSX.utils.sheet_to_json(wb.Sheets['Monthly Analytics'], { header: 1, raw: true, defval: '' });
    assert.equal(analytics.find((r) => r[0] === 'Consumption cost (FIFO)')[1], 384);
    // Styling: currency format, header style, frozen panes, autofilter
    const raw = XLSX.read(buf, { type: 'buffer', cellStyles: true, cellNF: true });
    const ws = raw.Sheets['Initial Stock Records'];
    assert.ok(String(ws.K5.z).includes('₱'), 'currency format');
    assert.ok(ws['!autofilter'], 'filter');
    const zip = XLSX.CFB.read(buf, { type: 'buffer' });
    const sheetXml = Buffer.from(XLSX.CFB.find(zip, '/xl/worksheets/sheet3.xml').content).toString();
    assert.match(sheetXml, /state="frozen"/);
  });

  test('Custom date range report', async () => {
    const d = await env.ok('reports.data', { mode: 'range', from: '2026-12-10', to: '2026-12-13' });
    assert.equal(d.period.isMonth, false);
    assert.equal(d.addRows.length, 1);
    assert.equal(d.initRows.length, 0);
    assert.equal(d.stockOut.length, 1);
    const rice = d.summary.find((r) => r.item_name === 'Rice');
    assert.equal(rice.beginning, 50);
    assert.equal(rice.ending, 53);
    assert.equal((await env.err('reports.data', { mode: 'range', from: '2026-12-13', to: '2026-12-10' })).code, 'VALIDATION');
  });
});
