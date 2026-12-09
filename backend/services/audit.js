'use strict';
const { AsyncLocalStorage } = require('async_hooks');
const { nowStamp, str, intIn } = require('./util');

// Set by the router while it runs a request that arrived over the LAN (ADR 0004), so every
// entry written for that request records the client PC's IP address.
const remoteScope = new AsyncLocalStorage();

/** Runs fn with the LAN client IP attached to every audit entry it writes. */
function withRemote(ip, fn) {
  return remoteScope.run({ ip: String(ip || '').slice(0, 64) }, fn);
}

/** Appends an audit entry. `user` may be a user object or a plain name. */
function log(db, user, action, entity, entityId, details) {
  const who = !user ? 'SYSTEM' : typeof user === 'string' ? user : `${user.full_name} (${user.username})`;
  let text = typeof details === 'string' ? details : details ? JSON.stringify(details) : '';
  const remote = remoteScope.getStore();
  if (remote && remote.ip) text = `[LAN ${remote.ip}]${text ? ` ${text}` : ''}`;
  db.prepare(`INSERT INTO audit_log(timestamp, user, action, entity, entity_id, details)
              VALUES (?,?,?,?,?,?)`).run(nowStamp(), who, action, entity || '', entityId || '', text.slice(0, 4000));
}

/** Admin: paged, filterable audit log. */
function list(ctx, p = {}) {
  const where = [];
  const args = [];
  const q = str(p.search, 100);
  if (q) {
    where.push('(user LIKE ? OR action LIKE ? OR entity LIKE ? OR entity_id LIKE ? OR details LIKE ?)');
    const like = `%${q}%`;
    args.push(like, like, like, like, like);
  }
  if (p.from) { where.push('timestamp >= ?'); args.push(`${p.from} 00:00:00`); }
  if (p.to) { where.push('timestamp <= ?'); args.push(`${p.to} 23:59:59`); }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const page = p.page ? intIn(p.page, 1, 1e6, 'Page') : 1;
  const size = p.pageSize ? intIn(p.pageSize, 1, 500, 'Page size') : 50;
  const total = ctx.db.prepare(`SELECT COUNT(*) c FROM audit_log ${w}`).get(...args).c;
  const rows = ctx.db.prepare(`SELECT * FROM audit_log ${w} ORDER BY log_id DESC LIMIT ? OFFSET ?`)
    .all(...args, size, (page - 1) * size);
  return { rows, total, page, pageSize: size };
}

module.exports = { log, list, withRemote };
