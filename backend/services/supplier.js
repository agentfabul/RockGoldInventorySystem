'use strict';
const { fail, str, email, nextId, nowStamp } = require('./util');
const audit = require('./audit');
const siteSvc = require('./site');

/** Shared supplier directory; purchase figures are for the current site only. */
function list(ctx, p = {}) {
  const rows = ctx.db.prepare(`
    SELECT s.*,
      (SELECT COUNT(*) FROM purchases p WHERE p.supplier_id = s.supplier_id AND p.site = @site) AS purchase_count,
      (SELECT COALESCE(SUM(total_amount), 0) FROM purchases p WHERE p.supplier_id = s.supplier_id AND p.site = @site) AS total_purchases,
      (SELECT MAX(purchase_date) FROM purchases p WHERE p.supplier_id = s.supplier_id AND p.site = @site) AS last_purchase
    FROM suppliers s ORDER BY s.supplier_name COLLATE NOCASE`).all({ site: siteSvc.must(ctx.site) });
  return p.activeOnly ? rows.filter((r) => r.status === 'ACTIVE') : rows;
}

function requireSupplier(db, id, { activeOnly = false } = {}) {
  const s = db.prepare('SELECT * FROM suppliers WHERE supplier_id = ?').get(String(id || ''));
  if (!s) fail('VALIDATION', 'Please choose a valid supplier.');
  if (activeOnly && s.status !== 'ACTIVE') fail('VALIDATION', `Supplier "${s.supplier_name}" is inactive.`);
  return s;
}

function fields(p) {
  return {
    supplier_name: str(p.supplierName, 100, { label: 'Supplier name', required: true }),
    contact_person: str(p.contactPerson, 100, { label: 'Contact person' }),
    contact_number: str(p.contactNumber, 40, { label: 'Contact number' }),
    email: email(p.email),
    address: str(p.address, 250, { label: 'Address' }),
    remarks: str(p.remarks, 250, { label: 'Remarks' })
  };
}

/** Staff and admin may register suppliers (including quick-add from purchase forms). */
function create(ctx, p = {}) {
  const db = ctx.db;
  const f = fields(p);
  const dup = db.prepare('SELECT supplier_id FROM suppliers WHERE supplier_name = ? COLLATE NOCASE').get(f.supplier_name);
  if (dup) fail('DUPLICATE', `Supplier "${f.supplier_name}" already exists (${dup.supplier_id}).`);
  const id = nextId(db, 'SUP');
  db.prepare(`INSERT INTO suppliers(supplier_id, supplier_name, contact_person, contact_number, email, address, remarks, status, created_at)
              VALUES (?,?,?,?,?,?,?,?,?)`).run(id, f.supplier_name, f.contact_person, f.contact_number, f.email, f.address, f.remarks, 'ACTIVE', nowStamp());
  audit.log(db, ctx.user, 'CREATE_SUPPLIER', 'SUPPLIERS', id, f.supplier_name);
  return requireSupplier(db, id);
}

/** Admin only. */
function update(ctx, p = {}) {
  const db = ctx.db;
  const s = requireSupplier(db, p.supplierId);
  const f = fields(p);
  const status = p.status === 'INACTIVE' ? 'INACTIVE' : 'ACTIVE';
  const dup = db.prepare('SELECT supplier_id FROM suppliers WHERE supplier_name = ? COLLATE NOCASE AND supplier_id != ?').get(f.supplier_name, s.supplier_id);
  if (dup) fail('DUPLICATE', `Supplier "${f.supplier_name}" already exists (${dup.supplier_id}).`);
  db.prepare(`UPDATE suppliers SET supplier_name=?, contact_person=?, contact_number=?, email=?, address=?, remarks=?, status=?
              WHERE supplier_id = ?`).run(f.supplier_name, f.contact_person, f.contact_number, f.email, f.address, f.remarks, status, s.supplier_id);
  audit.log(db, ctx.user, 'UPDATE_SUPPLIER', 'SUPPLIERS', s.supplier_id, `${s.supplier_name} → ${f.supplier_name}; status ${status}`);
  return requireSupplier(db, s.supplier_id);
}

/** Supplier detail with purchase history. The supplier directory is shared; purchase history is per site. */
function details(ctx, p = {}) {
  const db = ctx.db;
  const site = siteSvc.must(ctx.site);
  const s = requireSupplier(db, p.supplierId);
  const purchases = db.prepare(`
    SELECT p.*, (SELECT COUNT(*) FROM purchase_details d WHERE d.purchase_id = p.purchase_id) AS line_count
    FROM purchases p WHERE p.supplier_id = ? AND p.site = ? ORDER BY p.purchase_date DESC, p.purchase_id DESC`).all(s.supplier_id, site);
  const lines = db.prepare(`
    SELECT d.*, i.item_name, p.purchase_date FROM purchase_details d
    JOIN purchases p ON p.purchase_id = d.purchase_id JOIN items i ON i.item_id = d.item_id
    WHERE p.supplier_id = ? AND p.site = ? ORDER BY p.purchase_date DESC, d.purchase_detail_id DESC LIMIT 500`).all(s.supplier_id, site);
  const total = purchases.reduce((a, r) => a + r.total_amount, 0);
  return { supplier: s, purchases, lines, totals: { count: purchases.length, amount: Math.round(total * 100) / 100 } };
}

module.exports = { list, requireSupplier, create, update, details };
