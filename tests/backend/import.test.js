'use strict';
/* Spec test 21: import from the Canteen Stock (Google Sheets) Excel export. */
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const XLSX = require('xlsx-js-style');
const { createEnv } = require('../helpers');
const connection = require('../../backend/db/connection');
const auth = require('../../backend/services/auth');
const importSvc = require('../../backend/services/import');

/** Builds a workbook laid out exactly like the Google Sheets version's export. */
function sampleExport() {
  const wb = XLSX.utils.book_new();
  const head = (title) => [[title], ['RockGold Canteen · November 2026 (2026-11-01 to 2026-11-30) · Generated 2026-11-30 17:00:00'], []];
  const master = head('Item Masterlist (current balances)').concat([
    ['Item ID', 'Item Name', 'Category', 'Unit', 'Available Quantity', 'Minimum Stock', 'Stock Value', 'Nearest Expiry', 'Status', 'Last Purchase', 'Last Consumption', 'Item Status', 'Date Created'],
    ['ITM-00001', 'Rice', 'Rice and Grains', 'kg', 53, 10, 2544, '', 'IN STOCK', new Date(Date.UTC(2026, 10, 10)), new Date(Date.UTC(2026, 10, 28)), 'ACTIVE', new Date(Date.UTC(2026, 10, 1))],
    ['ITM-00002', 'Cooking Oil', 'Cooking Ingredients', 'L', 8.5, 10, 1020, '', 'IN STOCK, LOW STOCK', '', '', 'ACTIVE', ''],
    ['ITM-00003', 'Fresh Milk', 'Dairy and Eggs', 'L', 6, 2, 540, new Date(Date.UTC(2027, 0, 20)), 'IN STOCK', '', '', 'ACTIVE', ''],
    ['ITM-00004', 'Dishwashing Liquid', 'Cleaning Supplies', 'bottles', 0, 2, 0, '', 'OUT OF STOCK', '', '', 'ACTIVE', ''],
    ['ITM-00005', 'Calamansi', 'Citrus Fruits', 'kg', 2, 0, 160, '', 'IN STOCK', '', '', 'ACTIVE', ''],
    ['ITM-00006', 'Broken Row', 'Vegetables', '', 5, 0, 50, '', '', '', '', 'ACTIVE', ''],
    ['TOTAL', '', '', '', '', '', 4314, '', '', '', '', '', '']
  ]);
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(head('Monthly Inventory Summary').concat([['Item ID', 'Item Name']]), { cellDates: true }), 'Monthly Inventory Summary');
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(master, { cellDates: true }), 'Item Masterlist');
  const sup = head('Supplier Directory').concat([
    ['Supplier ID', 'Supplier Name', 'Contact Person', 'Contact Number', 'Email', 'Address', 'Purchases (all time)', 'Total Purchased (all time)', 'Last Purchase', 'Status', 'Remarks'],
    ['SUP-001', 'General Market (Walk-in)', '', '', '', '', 4, 3000, '', 'ACTIVE', ''],
    ['SUP-002', 'Metro Rice Trading', 'Mang Jose', '0917 555 1234', 'orders@metrorice.example', 'Quezon City', 2, 2500, '', 'ACTIVE', 'Delivers Tuesdays']
  ]);
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(sup, { cellDates: true }), 'Supplier Directory');
  return XLSX.write(wb, { bookType: 'xlsx', type: 'buffer' });
}

describe('Excel import (Google Sheets version)', () => {
  let env;
  before(async () => { env = await createEnv(); });
  after(() => env.close());

  test('21. sample export imports with correct opening balances', async () => {
    const file = path.join(env.dir, 'Canteen_Inventory_November_2026.xlsx');
    fs.writeFileSync(file, sampleExport());
    const db = connection.get();
    const admin = db.prepare(`SELECT * FROM users WHERE username = 'admin'`).get();
    const ctx = { db, user: admin, site: 'CANTEEN' }; // services are normally called through the router, which sets site
    const prev = importSvc.preview(ctx, { buffer: fs.readFileSync(file), fileName: file });
    assert.equal(prev.itemSheet, 'Item Masterlist');
    assert.equal(prev.summary.rows, 6, 'TOTAL row ignored');
    assert.equal(prev.summary.toImport, 5);
    assert.equal(prev.summary.errors, 1, 'row without unit is reported');
    assert.equal(prev.summary.withBalance, 4);
    assert.deepEqual(prev.summary.newCategories, ['Citrus Fruits']);
    assert.equal(prev.summary.suppliersToImport, 1);
    assert.equal(prev.summary.suppliersSkipped, 1);
    const rice = prev.items.find((r) => r.item_name === 'Rice');
    assert.equal(rice.unit_price, 48);
    assert.equal(db.prepare('SELECT COUNT(*) c FROM items').get().c, 0, 'preview writes nothing');

    // Commit through the router (admin only, idempotent)
    const res = await env.ok('import.commit', { requestId: env.rid(), token: prev.token, cutoverDate: '2026-11-30', supplierId: env.supplierId });
    assert.equal(res.itemsAdded, 5);
    assert.equal(res.openingBalances, 4);
    assert.equal(res.suppliersAdded, 1);

    const inv = await env.ok('inventory.list', { month: 12, year: 2026 });
    const get = (n) => inv.items.find((i) => i.item_name === n);
    assert.equal(get('Rice').available, 53);
    assert.equal(get('Rice').beginning, 53, 'opening balance is December beginning stock');
    assert.equal(get('Rice').initial, 0);
    assert.equal(get('Rice').stock_value, 2544);
    assert.equal(get('Cooking Oil').available, 8.5);
    assert.ok(get('Cooking Oil').flags.includes('LOW STOCK'));
    assert.equal(get('Fresh Milk').nearest_expiry, '2027-01-20');
    assert.equal(get('Dishwashing Liquid').available, 0);
    assert.equal(get('Calamansi').category_name, 'Citrus Fruits');
    const txns = db.prepare(`SELECT * FROM transactions WHERE transaction_type = 'INITIAL STOCK'`).all();
    assert.equal(txns.length, 4);
    assert.ok(txns.every((t) => t.date === '2026-11-30'));
    const nov = await env.ok('monthly.get', { month: 11, year: 2026 });
    assert.equal(nov.rows.find((r) => r.item_name === 'Rice').initial, 53);
    const sup = (await env.ok('suppliers.list')).find((s) => s.supplier_name === 'Metro Rice Trading');
    assert.equal(sup.contact_person, 'Mang Jose');
    assert.equal((await env.ok('diagnostics.integrity')).ok, true);

    // Re-importing the same file skips existing items
    const again = importSvc.preview(ctx, { buffer: fs.readFileSync(file), fileName: file });
    assert.equal(again.summary.toImport, 0);
    assert.equal(again.summary.skipped, 5);
  });

  test('import commit is admin-only and rejects stale tokens', async () => {
    assert.equal((await env.err('import.commit', { requestId: env.rid(), token: 'x', cutoverDate: '2026-11-30' }, env.tokens.staff)).code, 'FORBIDDEN');
    assert.equal((await env.err('import.commit', { requestId: env.rid(), token: 'nope', cutoverDate: '2026-11-30' })).code, 'IMPORT_EXPIRED');
    assert.ok(auth);
  });

  test('non-workbook files are rejected', () => {
    const ctx = { db: connection.get(), user: { full_name: 'A', username: 'a' }, site: 'CANTEEN' };
    assert.throws(() => importSvc.preview(ctx, { buffer: Buffer.from('not excel'), fileName: 'x.xlsx' }), (e) => e.code === 'IMPORT_INVALID');
  });
});
