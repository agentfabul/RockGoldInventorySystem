'use strict';
/**
 * Shared stock-in engine used by Initial Stock, Additional Stock and New Item
 * Registration. Each line gets its own batch, purchase detail, stock-in record
 * and ledger transaction. Validation happens before any write; the router runs
 * the whole call in one SQLite transaction, so any error rolls everything back.
 */
const { TXN, STOCK_TYPE, SITES } = require('./constants');
const { fail, str, qty, money, date, r2, r3, nextId, nowStamp, today, nameKey, similarNames } = require('./util');
const ledger = require('./ledger');
const batchSvc = require('./batch');
const audit = require('./audit');
const category = require('./category');
const supplier = require('./supplier');
const inventory = require('./inventory');
const siteSvc = require('./site');

const KINDS = {
  INITIAL: { txn: TXN.INITIAL, stockType: STOCK_TYPE.INITIAL, newItems: true, label: 'Initial Stock' },
  NEW_ITEM: { txn: TXN.NEW_ITEM, stockType: STOCK_TYPE.NEW_ITEM, newItems: true, label: 'New Item Registration' },
  ADDITIONAL: { txn: TXN.ADDITIONAL, stockType: STOCK_TYPE.ADDITIONAL, newItems: false, label: 'Additional Stock' }
};

/** Unit price. Required for the canteen; optional for the warehouse (blank = 0, quantity-only stock). */
function unitPrice(v, label, site) {
  if (site === SITES.WAREHOUSE && (v === '' || v === null || v === undefined)) return 0;
  return money(v, label);
}

function validateHeader(db, p, site) {
  return {
    purchaseDate: ledger.txnDate(db, p.purchaseDate, 'Purchase date', site),
    supplier: supplier.requireSupplier(db, p.supplierId, { activeOnly: true }),
    reference: str(p.referenceNumber, 60, { label: 'Invoice / reference no.' }),
    remarks: str(p.remarks, 250, { label: 'Remarks' })
  };
}

function validateExpiry(v, purchaseDate, label) {
  const exp = date(v, label, { optional: true });
  if (exp && exp < purchaseDate) fail('VALIDATION', `${label} cannot be before the purchase date (${purchaseDate}).`);
  return exp;
}

/** Validates new-item lines including duplicate and similar-name rules. */
function validateNewItemLines(db, site, lines, header, confirmSimilar) {
  const out = [];
  const seen = new Map();
  const duplicates = [];
  lines.forEach((l, i) => {
    const n = i + 1;
    const pre = lines.length > 1 ? `Line ${n}: ` : '';
    const name = str(l.itemName, 100, { label: `${pre}Item name`, required: true });
    const cat = category.requireCategory(db, l.categoryId, site, { activeOnly: true });
    const unit = str(l.unit, 20, { label: `${pre}Unit`, required: true });
    const quantity = qty(l.quantity, `${pre}Quantity`);
    const price = unitPrice(l.unitPrice, `${pre}Unit price`, site);
    const minimum = qty(l.minimumStock === '' || l.minimumStock === undefined || l.minimumStock === null ? 0 : l.minimumStock, `${pre}Minimum stock`, { allowZero: true });
    const expiry = validateExpiry(l.expirationDate, header.purchaseDate, `${pre}Expiration date`);
    const key = nameKey(name);
    const existing = inventory.findByName(db, name, site);
    if (existing) duplicates.push({ line: n, itemName: name, existingId: existing.item_id, existingName: existing.item_name });
    if (seen.has(key)) fail('DUPLICATE_ITEM', `Line ${n}: "${name}" is entered more than once in this form (also on line ${seen.get(key)}). Combine them into one line.`);
    seen.set(key, n);
    out.push({
      line: n, itemName: name, categoryId: cat.category_id, unit, quantity, unitPrice: price, minimum, expiry,
      description: str(l.description, 250, { label: `${pre}Description` }),
      remarks: str(l.remarks, 250, { label: `${pre}Remarks` })
    });
  });
  if (duplicates.length) {
    const d = duplicates[0];
    fail('DUPLICATE_ITEM',
      `"${d.existingName}" already exists in the masterlist (${d.existingId}). Use Additional Stock to add quantity to an existing item.`
      + (duplicates.length > 1 ? ` (${duplicates.length} lines are affected.)` : ''), duplicates);
  }
  if (!confirmSimilar) {
    const warnings = [];
    out.forEach((l) => {
      const similar = inventory.findSimilar(db, l.itemName, site);
      for (const o of out) if (o !== l && similarNames(o.itemName, l.itemName)) similar.push({ item_id: `line ${o.line}`, item_name: o.itemName });
      if (similar.length) warnings.push({ line: l.line, itemName: l.itemName, similar: similar.slice(0, 8) });
    });
    if (warnings.length) {
      fail('SIMILAR_NAMES', 'Some item names are similar to existing items. Please confirm they are really new items.', warnings);
    }
  }
  return out;
}

function validateAdditionalLines(db, site, lines, header) {
  return lines.map((l, i) => {
    const n = i + 1;
    const pre = lines.length > 1 ? `Line ${n}: ` : '';
    const item = inventory.requireItem(db, l.itemId, site);
    if (item.status !== 'ACTIVE') fail('VALIDATION', `${pre}"${item.item_name}" is inactive. An administrator must reactivate it before stock can be added.`);
    return {
      line: n, item,
      quantity: qty(l.quantity, `${pre}Additional quantity`),
      unitPrice: unitPrice(l.unitPrice, `${pre}Unit price`, site),
      expiry: validateExpiry(l.expirationDate, header.purchaseDate, `${pre}Expiration date`),
      remarks: str(l.remarks, 250, { label: `${pre}Remarks` })
    };
  });
}

/**
 * Records a stock-in submission.
 * kind: 'INITIAL' | 'NEW_ITEM' | 'ADDITIONAL'
 */
function record(ctx, kind, p) {
  const db = ctx.db;
  const site = siteSvc.must(ctx.site);
  const k = KINDS[kind];
  if (!k) fail('INTERNAL', 'Unknown stock-in kind.');
  const lines = Array.isArray(p.lines) ? p.lines : [];
  if (!lines.length) fail('VALIDATION', 'Add at least one item line.');
  if (lines.length > 200) fail('VALIDATION', 'A single submission can have at most 200 lines.');
  if (kind === 'NEW_ITEM' && lines.length !== 1) fail('VALIDATION', 'New Item Registration records exactly one item.');

  // ---- validate everything first
  const header = validateHeader(db, p, site);
  const valid = k.newItems ? validateNewItemLines(db, site, lines, header, !!p.confirmSimilar) : validateAdditionalLines(db, site, lines, header);

  // ---- write
  const ts = nowStamp();
  const purchaseId = nextId(db, 'PUR');
  const total = r2(valid.reduce((a, l) => a + r2(l.quantity * l.unitPrice), 0));
  db.prepare(`INSERT INTO purchases(purchase_id, site, purchase_date, supplier_id, reference_number, total_amount, entry_type, recorded_by, remarks, timestamp)
              VALUES (?,?,?,?,?,?,?,?,?,?)`).run(purchaseId, site, header.purchaseDate, header.supplier.supplier_id, header.reference, total,
    k.stockType, ctx.user.full_name, header.remarks, ts);

  const results = [];
  for (const l of valid) {
    let item = l.item;
    if (!item) {
      const itemId = nextId(db, 'ITM');
      db.prepare(`INSERT INTO items(item_id, site, item_name, name_key, category_id, unit, minimum_stock, description, date_created, status, created_by, updated_at)
                  VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(itemId, site, l.itemName, nameKey(l.itemName), l.categoryId, l.unit, l.minimum,
        l.description, today(), 'ACTIVE', ctx.user.full_name, ts);
      item = inventory.requireItem(db, itemId, site);
    }
    const previous = ledger.balance(db, item.item_id);
    const lineTotal = r2(l.quantity * l.unitPrice);
    const batchId = batchSvc.create(db, {
      itemId: item.item_id, purchaseId, date: header.purchaseDate, quantity: l.quantity, unitPrice: l.unitPrice,
      expirationDate: l.expiry, supplierId: header.supplier.supplier_id, source: 'PURCHASE'
    });
    db.prepare(`INSERT INTO purchase_details(purchase_detail_id, purchase_id, item_id, batch_id, stock_type, quantity, unit, unit_price, total_cost, expiration_date)
                VALUES (?,?,?,?,?,?,?,?,?,?)`).run(nextId(db, 'PDT'), purchaseId, item.item_id, batchId, k.stockType, l.quantity, item.unit,
      l.unitPrice, lineTotal, l.expiry);
    const next = r3(previous + l.quantity);
    const remarks = [l.remarks, header.remarks].filter(Boolean).join(' | ');
    const txnId = ledger.write(db, ctx, {
      date: header.purchaseDate, item, type: k.txn, quantity: l.quantity, amount: lineTotal, previous, next,
      batchIds: [batchId], reference: header.reference || purchaseId, remarks: l.remarks || header.remarks
    });
    db.prepare(`INSERT INTO stock_in(transaction_id, purchase_id, item_id, batch_id, stock_type, purchase_date, quantity_added, unit_price,
                total_cost, supplier_id, expiration_date, reference_number, remarks, recorded_by)
                VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(txnId, purchaseId, item.item_id, batchId, k.stockType, header.purchaseDate,
      l.quantity, l.unitPrice, lineTotal, header.supplier.supplier_id, l.expiry, header.reference, remarks, ctx.user.full_name);
    if (ledger.balance(db, item.item_id) !== next) fail('INTERNAL', 'Balance verification failed; nothing was saved.');
    results.push({
      itemId: item.item_id, itemName: item.item_name, unit: item.unit, batchId, transactionId: txnId,
      quantity: l.quantity, unitPrice: l.unitPrice, totalCost: lineTotal, previousBalance: previous, newBalance: next
    });
  }
  audit.log(db, ctx.user, `STOCK_IN_${kind}`, 'PURCHASES', purchaseId,
    `${k.label}: ${results.length} line(s), total ${total.toFixed(2)}, supplier ${header.supplier.supplier_name}`
    + (header.reference ? `, ref ${header.reference}` : '') + `; ${results.map((r) => `${r.itemName} +${r.quantity} ${r.unit}`).join(', ')}`);
  return { purchaseId, purchaseDate: header.purchaseDate, totalAmount: total, lines: results };
}

/** Recent purchases (for forms and dashboards). */
function recent(ctx, p = {}) {
  const limit = Math.min(Number(p.limit) || 10, 100);
  return ctx.db.prepare(`SELECT p.*, s.supplier_name, (SELECT COUNT(*) FROM purchase_details d WHERE d.purchase_id = p.purchase_id) AS line_count
                         FROM purchases p JOIN suppliers s ON s.supplier_id = p.supplier_id
                         WHERE p.site = ? ORDER BY p.timestamp DESC, p.purchase_id DESC LIMIT ?`).all(siteSvc.must(ctx.site), limit);
}

module.exports = { KINDS, record, recent, unitPrice };
