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

const FULL_SECTIONS = ['sec-summary', 'sec-initial', 'sec-additional', 'sec-stockout', 'sec-purchases', 'sec-lowstock', 'sec-expiry'];
const DEC = { month: 12, year: 2026 };
const WH = { site: 'WAREHOUSE' };

/** Section ids in document order. */
const sectionIds = (html) => [...html.matchAll(/<section id="([^"]+)">/g)].map((m) => m[1]);
/** The <h2> headings in document order. */
const headings = (html) => [...html.matchAll(/<h2>([^<]*)<\/h2>/g)].map((m) => m[1]);
/** Splits the report into its <table> elements. */
const tables = (html) => [...html.matchAll(/<table[^>]*>([\s\S]*?)<\/table>/g)].map((m) => m[1]);

/** Renders the HTML to a PDF through Electron printToPDF; returns null when Electron is not installed. */
function electronPdf(env, html, name) {
  let electronPath = null;
  try { electronPath = require('electron'); } catch (e) { /* not installed */ }
  if (typeof electronPath !== 'string' || !fs.existsSync(electronPath)) return null;
  const htmlFile = path.join(env.dir, `${name}.html`);
  const pdfFile = path.join(env.dir, `${name}.pdf`);
  fs.writeFileSync(htmlFile, html);
  const childEnv = Object.assign({}, process.env);
  delete childEnv.ELECTRON_RUN_AS_NODE;
  const res = spawnSync(electronPath, [path.join(__dirname, '..', 'e2e', 'pdf-smoke.js'), htmlFile, pdfFile], { env: childEnv, timeout: 60000, encoding: 'utf8' });
  assert.equal(res.status, 0, `electron pdf failed: ${res.stderr || res.stdout}`);
  return fs.readFileSync(pdfFile);
}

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
    await env.ok('settings.save', { PREPARED_BY: 'Ada Admin', CHECKED_BY: 'Chris Checker', APPROVED_BY: 'Pat Approver' });
    data = await env.ok('reports.data', DEC);
  });
  after(() => env.close());

  test('13a. Report defaults to the monthly summary only (header, KPIs, summary, signatures)', async () => {
    const res = await env.ok('reports.html', DEC);
    const { html } = res;
    assert.equal(res.contents, 'summary');
    assert.deepEqual(sectionIds(html), ['sec-summary']);
    assert.deepEqual(headings(html), ['Monthly Summary'], 'one unnumbered heading');
    assert.match(html, /<header>/);
    assert.equal((html.match(/class="kpi"/g) || []).length, 5, 'five KPI cards');
    assert.equal((html.match(/<div class="sig">/g) || []).length, 3, 'three signature lines');
    assert.ok(html.indexOf('class="sigs"') > html.indexOf('id="sec-summary"'), 'signatures come after the summary');
    for (const text of ['Test Canteen', 'December 2026', 'Generated', 'Rice', 'Margarine', 'Fresh Milk',
      'Prepared By', 'Checked By', 'Approved By', 'Ada Admin', 'Chris Checker', 'Pat Approver']) {
      assert.ok(html.includes(text), `missing text ${text}`);
    }
    // Detail sections are left out.
    assert.ok(!html.includes('Lunch service'), 'stock-out detail is not in the summary');
    assert.ok(!html.includes('Purchase Expenses'));
    assert.ok(!/https?:\/\//.test(html), 'report must not reference remote resources');
    // An explicit 'summary' gives the same report.
    assert.deepEqual(sectionIds((await env.ok('reports.html', Object.assign({ contents: 'summary' }, DEC))).html), ['sec-summary']);
  });

  test('13b. Full report has every section, numbered, and no adjustments section', async () => {
    const res = await env.ok('reports.html', Object.assign({ contents: 'full' }, DEC));
    const { html } = res;
    assert.equal(res.contents, 'full');
    assert.deepEqual(sectionIds(html), FULL_SECTIONS);
    assert.deepEqual(headings(html), ['1. Monthly Summary', '2. Initial Stock &amp; New Item Registration', '3. Additional Stock',
      '4. Stock Out (Consumption)', '5. Purchase Expenses', '6. Low Stock Summary (current)',
      '7. Expiration Summary (expired and expiring within the notice period)']);
    assert.ok(!html.includes('sec-adjustments'));
    assert.ok(!/Inventory Adjustments/.test(html), 'adjustments section removed');
    for (const text of ['Test Canteen', 'December 2026', 'Generated', 'Prepared By', 'Checked By', 'Approved By', 'Ada Admin', 'Chris Checker', 'Pat Approver',
      'Margarine', 'Fresh Milk', 'Lunch service']) {
      assert.ok(html.includes(text), `missing text ${text}`);
    }
    assert.ok(!/https?:\/\//.test(html), 'report must not reference remote resources');
    // Escaping
    assert.equal(report.esc('<b>"x"</b>'), '&lt;b&gt;&quot;x&quot;&lt;/b&gt;');

    // Real printToPDF through Electron (skipped when the Electron binary is not installed)
    const pdf = electronPdf(env, html, 'report-full');
    if (!pdf) return;
    assert.equal(pdf.subarray(0, 5).toString(), '%PDF-');
    assert.ok(pdf.length > 5000);
  });

  test('Report contents must be summary or full', async () => {
    const e = await env.err('reports.html', Object.assign({ contents: 'everything' }, DEC));
    assert.equal(e.code, 'VALIDATION');
    assert.match(e.message, /Report contents must be one of: summary, full/);
    assert.equal(report.contentsOf({}), 'summary');
    assert.equal(report.contentsOf({ contents: '' }), 'summary');
    assert.equal(report.contentsOf({ contents: 'full' }), 'full');
  });

  test('Tables: fixed layout, a width per column, numeric headers and totals right-aligned under their column', async () => {
    const { html } = await env.ok('reports.html', Object.assign({ contents: 'full' }, DEC));
    assert.match(html, /table-layout: fixed/);
    assert.match(html, /th\.num, td\.num \{ text-align: right;/);
    const all = tables(html);
    assert.ok(all.length >= 6);
    for (const t of all) {
      const widths = [...t.matchAll(/<col style="width:([\d.]+)%">/g)].map((m) => Number(m[1]));
      const ths = [...t.matchAll(/<th class="([^"]*)">([^<]*)<\/th>/g)].map((m) => ({ cls: m[1], h: m[2] }));
      assert.equal(widths.length, ths.length, 'one <col> per column');
      assert.ok(Math.abs(widths.reduce((a, b) => a + b, 0) - 100) < 0.1, 'column widths add up to 100%');
      // Every body cell has the same class as its header, so numbers and their headings align the same way.
      const rows = [...t.matchAll(/<tr>([\s\S]*?)<\/tr>/g)].slice(1).map((m) => [...m[1].matchAll(/<td(?: class="([^"]*)")?>/g)].map((c) => c[1] || ''));
      for (const cells of rows) assert.equal(cells.length, ths.length, 'same number of cells as columns');
      const body = t.includes('<tfoot>') ? rows.slice(0, -1) : rows;
      for (const cells of body) cells.forEach((cls, i) => assert.equal(cls, ths[i].cls, `column ${ths[i].h}`));
      if (t.includes('<tfoot>')) {
        const foot = rows[rows.length - 1];
        foot.forEach((cls, i) => { if (cls === 'num') assert.equal(ths[i].cls, 'num', `total under numeric column ${ths[i].h}`); });
        assert.ok(foot.includes('num'), 'the total sits in a numeric column');
      }
    }
    // Spot checks on the summary table.
    const summary = all[0];
    for (const h of ['Beginning', 'Ending', 'Purchase Cost', 'Consumption Cost']) assert.match(summary, new RegExp(`<th class="num">${h}</th>`));
    for (const h of ['Item ID', 'Unit']) assert.match(summary, new RegExp(`<th class="nw">${h}</th>`));
    assert.match(summary, /<th class="txt">Item<\/th>/);
    assert.match(summary, /<tfoot><tr><td class="nw">TOTAL<\/td>(<td><\/td>){7}<td class="num">₱3,995\.00<\/td><td class="num">₱384\.00<\/td><\/tr><\/tfoot>/);
  });

  test('Adj In / Adj Out columns appear only when the period has old adjustment figures', () => {
    const cols = (html) => [...tables(html)[0].matchAll(/<th class="[^"]*">([^<]*)<\/th>/g)].map((m) => m[1]);
    const widths = (html) => [...tables(html)[0].matchAll(/<col style="width:([\d.]+)%">/g)].map((m) => Number(m[1]));
    const base = ['Item ID', 'Item', 'Unit', 'Beginning', 'Initial', 'Additional', 'Stock Out', 'Ending', 'Purchase Cost', 'Consumption Cost'];
    for (const contents of ['summary', 'full']) {
      const plain = report.renderHtml(data, { contents });
      assert.deepEqual(cols(plain), base, `${contents}: no adjustment columns without adjustment figures`);
      assert.ok(Math.abs(widths(plain).reduce((a, b) => a + b, 0) - 100) < 0.1);
      // Old data with a non-zero adjustment in the period.
      const old = Object.assign({}, data, { summary: data.summary.map((r) => (r.item_name === 'Rice' ? Object.assign({}, r, { adj_out: 2, ending: r.ending - 2 }) : r)) });
      const html = report.renderHtml(old, { contents });
      assert.deepEqual(cols(html), [...base.slice(0, 7), 'Adj In', 'Adj Out', ...base.slice(7)], `${contents}: adjustment columns shown`);
      const w = widths(html);
      assert.equal(w.length, 12);
      assert.ok(Math.abs(w.reduce((a, b) => a + b, 0) - 100) < 0.1, 'widths still add up to 100%');
      assert.match(tables(html)[0], /<tfoot><tr><td class="nw">TOTAL<\/td>(<td><\/td>){9}<td class="num">₱3,995\.00<\/td><td class="num">₱384\.00<\/td><\/tr><\/tfoot>/);
    }
  });

  test('Canteen report uses the Rock Gold crimson theme and the company logo', async () => {
    const { html } = await env.ok('reports.html', DEC);
    assert.match(html, /<body class="site-canteen contents-summary">/);
    assert.match(html, /--rg-primary: #91232C;/);
    assert.ok(!html.includes('#2E2A2A'), 'no warehouse charcoal in the canteen report');
    assert.match(html, /<header>\s*<div class="brand"><img class="logo" src="data:image\/jpeg;base64,[A-Za-z0-9+/=]{100,}"/, 'company logo embedded as a data: URI');
    // Themed elements read the variables.
    for (const rule of [/header \{ border-bottom: 3px solid var\(--rg-primary\)/, /h1 \{[^}]*color: var\(--rg-primary\)/, /h2 \{[^}]*color: var\(--rg-primary\)/,
      /th \{ background: var\(--rg-primary\)/, /tfoot td \{[^}]*background: var\(--rg-tint\)/, /\.badge \{[^}]*background: var\(--rg-badge-bg\)/,
      /\.kpi \{ background: var\(--rg-cream\); border-left: 3px solid var\(--rg-accent\)/]) {
      assert.match(html, rule);
    }
  });

  test('Warehouse report uses the warehouse charcoal and gold theme', async () => {
    for (const contents of ['summary', 'full']) {
      const { html } = await env.ok('reports.html', Object.assign({ contents }, DEC, WH));
      assert.match(html, new RegExp(`<body class="site-warehouse contents-${contents}">`));
      assert.match(html, /Warehouse Inventory Report/);
      for (const token of ['--rg-primary: #2E2A2A;', '--rg-dark: #171515;', '--rg-light: #4A4444;', '--rg-accent: #B8862B;',
        '--rg-tint: #EFECE8;', '--rg-cream: #F8EFD9;']) {
        assert.ok(html.includes(token), `missing ${token}`);
      }
      assert.ok(!/#91232C|#F7E9E8|#741923/i.test(html), 'no canteen crimson in the warehouse report');
      if (contents === 'full') {
        assert.match(html, /4\. Stock Out \(Issued\)/);
        const pdf = electronPdf(env, html, 'report-warehouse');
        if (pdf) assert.equal(pdf.subarray(0, 5).toString(), '%PDF-');
      }
    }
  });

  test('14a. Excel export defaults to the summary sheet only', () => {
    for (const opts of [undefined, {}, { contents: 'summary' }]) {
      const wb = XLSX.read(excel.toBuffer(data, opts), { type: 'buffer' });
      assert.deepEqual(wb.SheetNames, ['Monthly Inventory Summary']);
    }
    const buf = excel.toBuffer(data);
    const zip = XLSX.CFB.read(buf, { type: 'buffer' });
    assert.match(Buffer.from(XLSX.CFB.find(zip, '/xl/worksheets/sheet1.xml').content).toString(), /state="frozen"/);
  });

  test('14b. Full Excel export: 8 worksheets (no adjustments) with real records and correct totals', () => {
    const buf = excel.toBuffer(data, { contents: 'full' });
    const wb = XLSX.read(buf, { type: 'buffer', cellDates: true });
    assert.deepEqual(wb.SheetNames, ['Monthly Inventory Summary', 'Item Masterlist', 'Initial Stock Records', 'Additional Stock Records',
      'Stock Out Records', 'Transaction History', 'Supplier Directory', 'Monthly Analytics']);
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
    const ledger = body('Transaction History');
    const ids = ledger.map((r) => r[0]);
    assert.equal(new Set(ids).size, ids.length, 'no duplicated transactions');
    assert.equal(ledger.length, 6);
    const summary = body('Monthly Inventory Summary');
    const riceRow = summary.find((r) => r[1] === 'Rice');
    assert.deepEqual(riceRow.slice(4, 11), [0, 50, 10, 8, 0, 0, 52]);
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
    const sheetXml = (i) => Buffer.from(XLSX.CFB.find(zip, `/xl/worksheets/sheet${i}.xml`).content).toString();
    for (let i = 1; i <= 7; i++) assert.match(sheetXml(i), /state="frozen"/, `sheet ${i} has a frozen header`);
    assert.doesNotMatch(sheetXml(8), /state="frozen"/, 'analytics sheet is not frozen');
  });

  test('Custom date range report', async () => {
    const d = await env.ok('reports.data', { mode: 'range', from: '2026-12-10', to: '2026-12-13' });
    assert.equal(d.period.isMonth, false);
    assert.equal(d.addRows.length, 1);
    assert.equal(d.initRows.length, 0);
    assert.equal(d.stockOut.length, 1);
    const rice = d.summary.find((r) => r.item_name === 'Rice');
    assert.equal(rice.beginning, 50);
    assert.equal(rice.ending, 55, '50 + 10 additional - 5 used');
    assert.equal((await env.err('reports.data', { mode: 'range', from: '2026-12-13', to: '2026-12-10' })).code, 'VALIDATION');
  });
});
