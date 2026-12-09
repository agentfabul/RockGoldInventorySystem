'use strict';
/**
 * Import from the Canteen Stock Excel export (Google Sheets version) or a
 * similar workbook: masterlist, opening balances and suppliers.
 * Opening balances are recorded as INITIAL STOCK transactions dated on the
 * chosen cut-over date. Preview first, then commit.
 */
const path = require('path');
const crypto = require('crypto');
const XLSX = require('xlsx-js-style');
const { TXN, STOCK_TYPE } = require('./constants');
const { fail, str, r2, r3, r4, nextId, nowStamp, today, nameKey, isValidDate, fmtDate, decimals } = require('./util');
const ledger = require('./ledger');
const batchSvc = require('./batch');
const audit = require('./audit');
const supplierSvc = require('./supplier');
const inventory = require('./inventory');
const siteSvc = require('./site');
const { SITES } = require('./constants');

const pending = new Map(); // token -> parsed preview

const ITEM_COLS = {
  item_id: ['item id', 'id', 'item code', 'code'],
  item_name: ['item name', 'item', 'name', 'description of item'],
  category: ['category', 'category name', 'section', 'location'],
  unit: ['unit', 'uom', 'unit of measure'],
  quantity: ['available quantity', 'available', 'opening balance', 'opening quantity', 'quantity', 'qty', 'ending stock', 'balance', 'stock on hand', 'current stock'],
  minimum: ['minimum stock', 'minimum', 'min stock', 'minimum stock level', 'reorder level'],
  value: ['stock value', 'total value', 'value', 'inventory value'],
  unit_price: ['unit price', 'price', 'unit cost', 'cost', 'last unit price'],
  expiry: ['nearest expiry', 'expiration date', 'expiry date', 'expiry'],
  status: ['item status'],
  description: ['notes']
};
const SUP_COLS = {
  supplier_name: ['supplier name', 'supplier', 'name'],
  contact_person: ['contact person', 'contact'],
  contact_number: ['contact number', 'phone', 'mobile', 'telephone'],
  email: ['email', 'e-mail'],
  address: ['address'],
  remarks: ['remarks', 'notes'],
  status: ['status']
};

const norm = (h) => String(h || '').toLowerCase().replace(/[_#]+/g, ' ').replace(/\s+/g, ' ').trim();

function findHeader(rows, mustHave) {
  for (let i = 0; i < Math.min(rows.length, 20); i++) {
    const cells = (rows[i] || []).map(norm);
    if (mustHave.some((m) => cells.includes(m))) return i;
  }
  return -1;
}

function mapColumns(headerRow, spec) {
  const cells = headerRow.map(norm);
  const map = {};
  for (const [key, names] of Object.entries(spec)) {
    for (const n of names) {
      const idx = cells.indexOf(n);
      if (idx !== -1 && !Object.values(map).includes(idx)) { map[key] = idx; break; }
    }
  }
  return map;
}

function cellDate(v) {
  if (v === null || v === undefined || v === '') return null;
  if (v instanceof Date && !isNaN(v)) {
    // xlsx dates are stored at UTC midnight
    return `${v.getUTCFullYear()}-${String(v.getUTCMonth() + 1).padStart(2, '0')}-${String(v.getUTCDate()).padStart(2, '0')}`;
  }
  if (typeof v === 'number' && v > 20000 && v < 80000) {
    const d = XLSX.SSF.parse_date_code(v);
    return `${d.y}-${String(d.m).padStart(2, '0')}-${String(d.d).padStart(2, '0')}`;
  }
  const s = String(v).trim().slice(0, 10);
  if (isValidDate(s)) return s;
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(String(v).trim());
  if (m) {
    const iso = `${m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}`;
    if (isValidDate(iso)) return iso;
  }
  return 'INVALID';
}

function cellNum(v) {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'number') return v;
  const n = Number(String(v).replace(/[₱,\s]/g, ''));
  return Number.isFinite(n) ? n : NaN;
}

function sheetRows(wb, preferredName, mustHave) {
  const names = wb.SheetNames;
  const ordered = [...names.filter((n) => n.toLowerCase() === preferredName.toLowerCase()), ...names.filter((n) => n.toLowerCase() !== preferredName.toLowerCase())];
  for (const n of ordered) {
    const rows = XLSX.utils.sheet_to_json(wb.Sheets[n], { header: 1, raw: true, defval: '' });
    const h = findHeader(rows, mustHave);
    if (h !== -1) return { name: n, rows, headerIndex: h };
  }
  return null;
}

/** Parses a workbook buffer and builds the preview / validation report. */
function preview(ctx, { buffer, fileName }) {
  const db = ctx.db;
  const site = siteSvc.must(ctx.site);
  let wb;
  try { wb = XLSX.read(buffer, { type: 'buffer', cellDates: true }); } catch (e) { fail('IMPORT_INVALID', 'The file could not be read as an Excel workbook (.xlsx).'); }
  const itemSheet = sheetRows(wb, 'Item Masterlist', ['item name']);
  if (!itemSheet) fail('IMPORT_INVALID', 'No item list was found. The workbook needs a sheet with an "Item Name" column (for example the "Item Masterlist" sheet of the Canteen Stock export).');
  const cols = mapColumns(itemSheet.rows[itemSheet.headerIndex], ITEM_COLS);
  if (cols.item_name === undefined) fail('IMPORT_INVALID', 'The "Item Name" column was not found.');
  if (cols.unit === undefined) fail('IMPORT_INVALID', 'The "Unit" column was not found.');

  const categories = {};
  for (const c of db.prepare('SELECT * FROM categories WHERE site = ?').all(site)) categories[c.category_name.toLowerCase()] = c;
  const newCategories = new Set();
  const seen = new Map();
  const items = [];
  for (let i = itemSheet.headerIndex + 1; i < itemSheet.rows.length; i++) {
    const r = itemSheet.rows[i];
    const get = (k) => (cols[k] === undefined ? '' : r[cols[k]]);
    const rawName = String(get('item_name') || '').trim();
    if (!rawName || /^total$/i.test(rawName)) continue;
    const row = { row: i + 1, errors: [], warnings: [] };
    row.item_name = rawName.replace(/\s+/g, ' ').slice(0, 200);
    if (row.item_name.length > 100) row.errors.push('Item name is longer than 100 characters.');
    row.source_id = String(get('item_id') || '').trim();
    row.unit = String(get('unit') || '').trim();
    if (!row.unit) row.errors.push('Unit is missing.');
    if (row.unit.length > 20) row.errors.push('Unit is longer than 20 characters.');
    const catName = String(get('category') || '').trim() || (site === SITES.WAREHOUSE ? 'Unassigned' : 'Other Supplies');
    row.category = catName.slice(0, 60);
    if (!categories[row.category.toLowerCase()]) newCategories.add(row.category);
    const q = cellNum(get('quantity'));
    if (q === null) row.quantity = 0;
    else if (Number.isNaN(q) || q < 0) { row.errors.push('Quantity is not a valid non-negative number.'); row.quantity = 0; }
    else { row.quantity = r3(q); if (decimals(q) > 3) row.warnings.push('Quantity rounded to 3 decimals.'); }
    const mn = cellNum(get('minimum'));
    row.minimum = mn === null || Number.isNaN(mn) || mn < 0 ? 0 : r3(mn);
    if (Number.isNaN(mn) || (mn !== null && mn < 0)) row.warnings.push('Minimum stock was invalid and set to 0.');
    const val = cellNum(get('value'));
    const up = cellNum(get('unit_price'));
    if (up !== null && !Number.isNaN(up) && up >= 0) row.unit_price = r4(up);
    else if (val !== null && !Number.isNaN(val) && val >= 0 && row.quantity > 0) row.unit_price = r4(val / row.quantity);
    else row.unit_price = 0;
    if (row.quantity > 0 && row.unit_price === 0 && site !== SITES.WAREHOUSE) row.warnings.push('No price/value found; opening stock will be valued at 0.');
    const exp = cellDate(get('expiry'));
    if (exp === 'INVALID') { row.warnings.push('Expiry date could not be read and was ignored.'); row.expiry = null; } else row.expiry = exp;
    row.inactive = /inactive/i.test(String(get('status') || ''));
    const key = nameKey(row.item_name);
    if (seen.has(key)) row.errors.push(`Duplicate of row ${seen.get(key)} in this file.`);
    else seen.set(key, row.row);
    const existing = inventory.findByName(db, row.item_name, site);
    if (existing) {
      row.action = 'SKIP';
      row.warnings.push(`Already exists as ${existing.item_id}; it will not be imported (use Additional Stock instead).`);
    } else {
      const sim = inventory.findSimilar(db, row.item_name, site);
      if (sim.length) row.warnings.push(`Similar to existing: ${sim.slice(0, 3).map((s) => s.item_name).join(', ')}.`);
      row.action = row.errors.length ? 'ERROR' : 'IMPORT';
    }
    items.push(row);
  }

  const suppliers = [];
  const supSheet = sheetRows(wb, 'Supplier Directory', ['supplier name']);
  if (supSheet && supSheet.name !== itemSheet.name) {
    const sc = mapColumns(supSheet.rows[supSheet.headerIndex], SUP_COLS);
    const supSeen = new Set();
    for (let i = supSheet.headerIndex + 1; i < supSheet.rows.length; i++) {
      const r = supSheet.rows[i];
      const get = (k) => (sc[k] === undefined ? '' : String(r[sc[k]] || '').trim());
      const name = get('supplier_name').replace(/\s+/g, ' ');
      if (!name || /^total$/i.test(name)) continue;
      const s = {
        row: i + 1, supplier_name: name.slice(0, 100), contact_person: get('contact_person').slice(0, 100), contact_number: get('contact_number').slice(0, 40),
        email: /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(get('email')) ? get('email').slice(0, 120) : '', address: get('address').slice(0, 250),
        remarks: get('remarks').slice(0, 250), inactive: /inactive/i.test(get('status'))
      };
      const exists = db.prepare('SELECT supplier_id FROM suppliers WHERE supplier_name = ? COLLATE NOCASE').get(s.supplier_name);
      s.action = exists || supSeen.has(s.supplier_name.toLowerCase()) ? 'SKIP' : 'IMPORT';
      supSeen.add(s.supplier_name.toLowerCase());
      suppliers.push(s);
    }
  }

  const token = crypto.randomBytes(16).toString('hex');
  const summary = {
    rows: items.length,
    toImport: items.filter((r) => r.action === 'IMPORT').length,
    withBalance: items.filter((r) => r.action === 'IMPORT' && r.quantity > 0).length,
    skipped: items.filter((r) => r.action === 'SKIP').length,
    errors: items.filter((r) => r.action === 'ERROR').length,
    warnings: items.filter((r) => r.warnings.length).length,
    openingValue: r2(items.filter((r) => r.action === 'IMPORT').reduce((a, r) => a + r.quantity * r.unit_price, 0)),
    newCategories: [...newCategories].filter((c) => items.some((r) => r.action === 'IMPORT' && r.category === c)),
    suppliersToImport: suppliers.filter((s) => s.action === 'IMPORT').length,
    suppliersSkipped: suppliers.filter((s) => s.action === 'SKIP').length
  };
  const result = { token, site, fileName: fileName ? path.basename(fileName) : 'workbook.xlsx', itemSheet: itemSheet.name, supplierSheet: supSheet ? supSheet.name : null, items, suppliers, summary };
  pending.set(token, result);
  if (pending.size > 5) pending.delete(pending.keys().next().value);
  return result;
}

/** Largest workbook the import accepts (decoded size). */
const MAX_FILE_BYTES = 30 * 1024 * 1024;
const MAX_BASE64_CHARS = Math.ceil(MAX_FILE_BYTES / 3) * 4;
const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;
const TOO_LARGE = 'The file is too large (maximum 30 MB).';

/**
 * import.preview: the same preview as import.chooseFile, for a file the caller read itself
 * (a LAN client reads it from its own disk). p: { fileName, base64 }.
 */
function previewUpload(ctx, p = {}) {
  const name = str(p.fileName, 260, { label: 'File name', required: true });
  const fileName = path.basename(name.replace(/\\/g, '/'));
  if (!/\.xlsx?$/i.test(fileName)) fail('VALIDATION', 'Choose an Excel workbook (.xlsx or .xls).');
  const b64 = p.base64;
  if (typeof b64 !== 'string' || !b64) fail('VALIDATION', 'The file is empty.');
  // Length check first, so an oversized upload is refused before it is scanned or decoded.
  if (b64.length > MAX_BASE64_CHARS) fail('VALIDATION', TOO_LARGE);
  // Buffer.from silently skips invalid characters, so check the encoding strictly.
  if (b64.length % 4 !== 0 || !BASE64_RE.test(b64)) fail('VALIDATION', 'The file data is damaged (not valid base64). Please choose the file again.');
  const buffer = Buffer.from(b64, 'base64');
  if (!buffer.length) fail('VALIDATION', 'The file is empty.');
  if (buffer.length > MAX_FILE_BYTES) fail('VALIDATION', TOO_LARGE);
  return preview(ctx, { buffer, fileName });
}

/** Commits a previewed import. Runs inside the router's transaction (all-or-nothing). */
function commit(ctx, p = {}) {
  const db = ctx.db;
  const data = pending.get(String(p.token || ''));
  if (!data) fail('IMPORT_EXPIRED', 'The import preview has expired. Please choose the file again.');
  const site = siteSvc.must(ctx.site);
  // The preview was made for one site; never commit it into the other one.
  if (data.site !== site) fail('VALIDATION', `This preview was made for the ${siteSvc.label(data.site)}. Switch back to it, or choose the file again.`);
  const cutover = ledger.txnDate(db, p.cutoverDate, 'Cut-over date', site);
  const sup = p.supplierId ? supplierSvc.requireSupplier(db, p.supplierId, { activeOnly: true })
    : db.prepare(`SELECT * FROM suppliers WHERE status = 'ACTIVE' ORDER BY supplier_id LIMIT 1`).get();
  if (!sup) fail('VALIDATION', 'Choose a supplier for the opening balances.');
  const ts = nowStamp();

  // suppliers
  let suppliersAdded = 0;
  for (const s of data.suppliers.filter((x) => x.action === 'IMPORT')) {
    if (db.prepare('SELECT 1 FROM suppliers WHERE supplier_name = ? COLLATE NOCASE').get(s.supplier_name)) continue;
    db.prepare(`INSERT INTO suppliers(supplier_id, supplier_name, contact_person, contact_number, email, address, remarks, status, created_at)
                VALUES (?,?,?,?,?,?,?,?,?)`).run(nextId(db, 'SUP'), s.supplier_name, s.contact_person, s.contact_number, s.email, s.address,
      s.remarks, s.inactive ? 'INACTIVE' : 'ACTIVE', ts);
    suppliersAdded++;
  }

  // items + opening balances
  const rows = data.items.filter((r) => r.action === 'IMPORT');
  const withQty = rows.filter((r) => r.quantity > 0);
  let purchaseId = null;
  if (withQty.length) {
    purchaseId = nextId(db, 'PUR');
    const total = r2(withQty.reduce((a, r) => a + r2(r.quantity * r.unit_price), 0));
    db.prepare(`INSERT INTO purchases(purchase_id, site, purchase_date, supplier_id, reference_number, total_amount, entry_type, recorded_by, remarks, timestamp)
                VALUES (?,?,?,?,?,?,?,?,?,?)`).run(purchaseId, site, cutover, sup.supplier_id, 'OPENING BALANCE', total, STOCK_TYPE.INITIAL,
      ctx.user.full_name, `Opening balances imported from ${data.fileName}`, ts);
  }
  const catId = (name) => {
    const c = db.prepare('SELECT category_id FROM categories WHERE category_name = ? AND site = ?').get(name, site);
    if (c) return c.category_id;
    const id = nextId(db, 'CAT');
    db.prepare('INSERT INTO categories(category_id, site, category_name, description, status) VALUES (?,?,?,?,?)').run(id, site, name, 'Created by Excel import', 'ACTIVE');
    return id;
  };
  let itemsAdded = 0;
  for (const r of rows) {
    if (inventory.findByName(db, r.item_name, site)) fail('DUPLICATE_ITEM', `"${r.item_name}" now exists in the masterlist. Please preview the file again.`);
    const itemId = nextId(db, 'ITM');
    db.prepare(`INSERT INTO items(item_id, site, item_name, name_key, category_id, unit, minimum_stock, description, date_created, status, created_by, updated_at)
                VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(itemId, site, r.item_name, nameKey(r.item_name), catId(r.category), r.unit, r.minimum,
      r.source_id ? `Imported (source ID ${r.source_id})` : 'Imported', today(), r.inactive ? 'INACTIVE' : 'ACTIVE', ctx.user.full_name, ts);
    itemsAdded++;
    if (r.quantity > 0) {
      const item = inventory.requireItem(db, itemId, site);
      const total = r2(r.quantity * r.unit_price);
      const expiry = r.expiry && r.expiry >= cutover ? r.expiry : r.expiry;
      const batchId = batchSvc.create(db, { itemId, purchaseId, date: cutover, quantity: r.quantity, unitPrice: r.unit_price, expirationDate: expiry, supplierId: sup.supplier_id, source: 'IMPORT' });
      db.prepare(`INSERT INTO purchase_details(purchase_detail_id, purchase_id, item_id, batch_id, stock_type, quantity, unit, unit_price, total_cost, expiration_date)
                  VALUES (?,?,?,?,?,?,?,?,?,?)`).run(nextId(db, 'PDT'), purchaseId, itemId, batchId, STOCK_TYPE.INITIAL, r.quantity, r.unit, r.unit_price, total, expiry);
      const txnId = ledger.write(db, ctx, {
        date: cutover, item, type: TXN.INITIAL, quantity: r.quantity, amount: total, previous: 0, next: r.quantity,
        batchIds: [batchId], reference: 'OPENING BALANCE', remarks: `Opening balance imported from ${data.fileName}`
      });
      db.prepare(`INSERT INTO stock_in(transaction_id, purchase_id, item_id, batch_id, stock_type, purchase_date, quantity_added, unit_price,
                  total_cost, supplier_id, expiration_date, reference_number, remarks, recorded_by) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(txnId, purchaseId, itemId, batchId, STOCK_TYPE.INITIAL, cutover, r.quantity, r.unit_price, total, sup.supplier_id, expiry,
          'OPENING BALANCE', 'Imported opening balance', ctx.user.full_name);
    }
  }
  pending.delete(data.token);
  audit.log(db, ctx.user, 'IMPORT_EXCEL', 'ITEMS', purchaseId || '',
    `${siteSvc.label(site)}: ${data.fileName}: ${itemsAdded} item(s), ${withQty.length} opening balance(s) dated ${cutover}, ${suppliersAdded} supplier(s)`);
  return { itemsAdded, openingBalances: withQty.length, suppliersAdded, purchaseId, cutoverDate: cutover };
}

module.exports = { preview, previewUpload, commit, pending, cellDate, fmtDate, MAX_FILE_BYTES };
