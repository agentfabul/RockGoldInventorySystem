'use strict';
const { fail, str, nextId } = require('./util');
const audit = require('./audit');

function list(ctx, p = {}) {
  const rows = ctx.db.prepare(`
    SELECT c.*, (SELECT COUNT(*) FROM items i WHERE i.category_id = c.category_id) AS item_count
    FROM categories c ORDER BY c.category_name COLLATE NOCASE`).all();
  return p.activeOnly ? rows.filter((r) => r.status === 'ACTIVE') : rows;
}

function requireCategory(db, id, { activeOnly = false } = {}) {
  const c = db.prepare('SELECT * FROM categories WHERE category_id = ?').get(String(id || ''));
  if (!c) fail('VALIDATION', 'Please choose a valid category.');
  if (activeOnly && c.status !== 'ACTIVE') fail('VALIDATION', `Category "${c.category_name}" is inactive.`);
  return c;
}

function create(ctx, p = {}) {
  const db = ctx.db;
  const name = str(p.categoryName, 60, { label: 'Category name', required: true });
  const description = str(p.description, 200, { label: 'Description' });
  if (db.prepare('SELECT 1 FROM categories WHERE category_name = ?').get(name)) fail('DUPLICATE', `Category "${name}" already exists.`);
  const id = nextId(db, 'CAT');
  db.prepare('INSERT INTO categories(category_id, category_name, description, status) VALUES (?,?,?,?)').run(id, name, description, 'ACTIVE');
  audit.log(db, ctx.user, 'CREATE_CATEGORY', 'CATEGORIES', id, name);
  return requireCategory(db, id);
}

function update(ctx, p = {}) {
  const db = ctx.db;
  const c = requireCategory(db, p.categoryId);
  const name = str(p.categoryName, 60, { label: 'Category name', required: true });
  const description = str(p.description, 200, { label: 'Description' });
  const status = p.status === 'INACTIVE' ? 'INACTIVE' : 'ACTIVE';
  if (db.prepare('SELECT 1 FROM categories WHERE category_name = ? AND category_id != ?').get(name, c.category_id)) {
    fail('DUPLICATE', `Category "${name}" already exists.`);
  }
  db.prepare('UPDATE categories SET category_name = ?, description = ?, status = ? WHERE category_id = ?')
    .run(name, description, status, c.category_id);
  audit.log(db, ctx.user, 'UPDATE_CATEGORY', 'CATEGORIES', c.category_id,
    `"${c.category_name}" → "${name}"; status ${c.status} → ${status}`);
  return requireCategory(db, c.category_id);
}

module.exports = { list, requireCategory, create, update };
