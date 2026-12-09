'use strict';
/**
 * Offline authentication: salted scrypt password hashes, lockout after repeated
 * failures, in-memory sessions with idle timeout, user administration.
 */
const crypto = require('crypto');
const { ROLES, ROLE_SITE, LOCKOUT } = require('./constants');
const { fail, str, clock, fmtStamp, nowStamp, today, nextId } = require('./util');
const audit = require('./audit');
const settings = require('./settings');

const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 64 };

function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(String(password), salt, SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p });
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString('base64')}$${hash.toString('base64')}`;
}

function verifyPassword(password, stored) {
  try {
    const [alg, N, r, p, saltB64, hashB64] = String(stored).split('$');
    if (alg !== 'scrypt') return false;
    const expected = Buffer.from(hashB64, 'base64');
    const got = crypto.scryptSync(String(password), Buffer.from(saltB64, 'base64'), expected.length,
      { N: Number(N), r: Number(r), p: Number(p) });
    return got.length === expected.length && crypto.timingSafeEqual(got, expected);
  } catch (e) {
    return false;
  }
}

// Used to keep timing similar when the username does not exist.
const DUMMY_HASH = hashPassword('dummy-password-for-timing');

function validatePassword(pw) {
  const s = typeof pw === 'string' ? pw : '';
  if (s.length < 8) fail('VALIDATION', 'Password must be at least 8 characters.');
  if (s.length > 128) fail('VALIDATION', 'Password must be at most 128 characters.');
  if (!/[A-Za-z]/.test(s) || !/[0-9]/.test(s)) fail('VALIDATION', 'Password must contain at least one letter and one number.');
  return s;
}

function validUsername(v) {
  const s = str(v, 80, { label: 'Username', required: true }).toLowerCase();
  if (s.length < 3) fail('VALIDATION', 'Username must be at least 3 characters.');
  if (!/^[a-z0-9._@+-]+$/.test(s)) fail('VALIDATION', 'Username may contain only letters, numbers and . _ @ + - (an email address is fine).');
  return s;
}

function validRole(v) {
  if (!Object.values(ROLES).includes(v)) fail('VALIDATION', 'Role must be Administrator, Canteen Staff or Warehouse Staff.');
  return v;
}

function publicUser(u) {
  if (!u) return null;
  const locked = !!(u.locked_until && u.locked_until > nowStamp());
  return {
    user_id: u.user_id, full_name: u.full_name, username: u.username, role: u.role, status: u.status,
    site: ROLE_SITE[u.role] || null, // null = administrator (both sites)
    last_login: u.last_login, date_created: u.date_created, failed_attempts: u.failed_attempts,
    locked_until: locked ? u.locked_until : null, locked
  };
}

/* --------------------------------------------------------------- sessions */
const sessions = new Map(); // token -> { userId, createdAt, lastActivity }

function createSession(userId) {
  const token = crypto.randomBytes(32).toString('hex');
  const t = clock.now().getTime();
  sessions.set(token, { userId, createdAt: t, lastActivity: t });
  return token;
}

function revokeUserSessions(userId, exceptToken) {
  for (const [tok, s] of sessions) if (s.userId === userId && tok !== exceptToken) sessions.delete(tok);
}

function clearSessions() { sessions.clear(); }

/** Validates a session token and returns the (current) user row. */
function authenticate(db, token) {
  const s = token ? sessions.get(token) : null;
  if (!s) fail('SESSION_EXPIRED', 'Your session has ended. Please sign in again.');
  const idleMin = settings.getNum(db, 'IDLE_LOCK_MINUTES');
  const now = clock.now().getTime();
  if (now - s.lastActivity > idleMin * 60000) {
    sessions.delete(token);
    fail('SESSION_EXPIRED', 'The app was locked after a period of inactivity. Please sign in again.');
  }
  const u = db.prepare('SELECT * FROM users WHERE user_id = ?').get(s.userId);
  if (!u || u.status !== 'ACTIVE') {
    sessions.delete(token);
    fail('SESSION_EXPIRED', 'Your account is no longer active. Please contact an administrator.');
  }
  s.lastActivity = now;
  return u;
}

/* ------------------------------------------------------------------ setup */
function setupStatus(db) {
  const n = db.prepare('SELECT COUNT(*) c FROM users').get().c;
  return { needsSetup: n === 0, canteenName: settings.getAll(db).CANTEEN_NAME };
}

function completeSetup(db, p = {}) {
  return db.transaction(() => {
    if (db.prepare('SELECT COUNT(*) c FROM users').get().c > 0) fail('FORBIDDEN', 'Setup has already been completed.');
    const canteen = str(p.canteenName, 100, { label: 'Canteen name', required: true });
    const fullName = str(p.fullName, 100, { label: 'Full name', required: true });
    const username = validUsername(p.username);
    const pw = validatePassword(p.password);
    if (p.confirmPassword !== undefined && p.confirmPassword !== pw) fail('VALIDATION', 'Passwords do not match.');
    db.prepare(`INSERT INTO settings(setting_id, setting_value) VALUES ('CANTEEN_NAME', ?)
                ON CONFLICT(setting_id) DO UPDATE SET setting_value = excluded.setting_value`).run(canteen);
    const id = nextId(db, 'USR');
    const ts = nowStamp();
    db.prepare(`INSERT INTO users(user_id, full_name, username, role, status, password_hash, date_created, password_changed_at, last_login)
                VALUES (?,?,?,?,?,?,?,?,?)`).run(id, fullName, username, ROLES.ADMIN, 'ACTIVE', hashPassword(pw), ts, ts, ts);
    const user = db.prepare('SELECT * FROM users WHERE user_id = ?').get(id);
    audit.log(db, user, 'SETUP_COMPLETE', 'USERS', id, `Canteen "${canteen}"; first administrator created`);
    return { token: createSession(id), user: publicUser(user) };
  })();
}

/* ------------------------------------------------------------------ login */
function lockedMessage(u) {
  const mins = Math.max(1, Math.ceil((new Date(u.locked_until.replace(' ', 'T')) - clock.now()) / 60000));
  return `This account is locked after too many failed attempts. Try again in ${mins} minute${mins === 1 ? '' : 's'} or ask an administrator to unlock it.`;
}

/**
 * Counts a wrong password toward the lockout (shared by login and re-authentication).
 * Returns the attempt number; at the limit it locks the account and throws ACCOUNT_LOCKED.
 */
function recordFailedAttempt(db, u) {
  const attempts = (u.locked_until ? 0 : u.failed_attempts) + 1;
  if (attempts >= LOCKOUT.MAX_ATTEMPTS) {
    const until = fmtStamp(new Date(clock.now().getTime() + LOCKOUT.MINUTES * 60000));
    db.prepare('UPDATE users SET failed_attempts = ?, locked_until = ? WHERE user_id = ?').run(attempts, until, u.user_id);
    audit.log(db, u, 'ACCOUNT_LOCKED', 'USERS', u.user_id, `${attempts} failed attempts; locked until ${until}`);
    fail('ACCOUNT_LOCKED', `Too many failed attempts. The account is locked for ${LOCKOUT.MINUTES} minutes.`);
  }
  db.prepare('UPDATE users SET failed_attempts = ?, locked_until = NULL WHERE user_id = ?').run(attempts, u.user_id);
  return attempts;
}

/* ---------------------------------------------- remote (LAN) password limits */
// Wrong passwords sent by another PC (opts.remote = { ip }, set by the router for LAN requests) are
// counted in memory per (username, IP) and never on the account. So a LAN client cannot lock anyone
// out of signing in at the server PC, and an unknown username gets exactly the same answers as a
// real one (no "N attempts left"), so the answers do not reveal which accounts exist.
// Local sign-in keeps the account lockout and the attempts-left hint.
const remoteFailures = new Map(); // key -> { count, last (ms), blockedUntil (ms) }
const REMOTE_MAX_ENTRIES = 10000;

function remoteOf(opts) {
  const r = opts && opts.remote;
  return r && typeof r === 'object' ? r : null;
}
function remoteKey(username, remote) {
  return `${String(username).toLowerCase()}\n${String(remote.ip || '')}`;
}
function remoteBlockMessage(mins) {
  return `Too many failed attempts from this PC. Try again in ${mins} minute${mins === 1 ? '' : 's'}.`;
}
/** Throws TOO_MANY_ATTEMPTS while this (username, IP) is blocked. */
function checkRemoteBlock(key) {
  const e = remoteFailures.get(key);
  if (!e || !e.blockedUntil) return;
  const left = e.blockedUntil - clock.now().getTime();
  if (left <= 0) { remoteFailures.delete(key); return; }
  fail('TOO_MANY_ATTEMPTS', remoteBlockMessage(Math.max(1, Math.ceil(left / 60000))));
}
function pruneRemoteFailures(now) {
  for (const [k, e] of remoteFailures) {
    if (remoteFailures.size < REMOTE_MAX_ENTRIES) return;
    if (!(e.blockedUntil > now)) remoteFailures.delete(k);
  }
  // Still full of active blocks: drop the oldest.
  while (remoteFailures.size >= REMOTE_MAX_ENTRIES) remoteFailures.delete(remoteFailures.keys().next().value);
}
/** Counts one wrong password from another PC; at the limit blocks that (username, IP) and throws. */
function recordRemoteFailure(db, key, who) {
  const now = clock.now().getTime();
  let e = remoteFailures.get(key);
  if (!e || now - e.last > LOCKOUT.MINUTES * 60000) e = { count: 0, last: now, blockedUntil: 0 };
  e.count += 1;
  e.last = now;
  if (!remoteFailures.has(key)) pruneRemoteFailures(now);
  remoteFailures.set(key, e);
  if (e.count >= LOCKOUT.MAX_ATTEMPTS) {
    e.blockedUntil = now + LOCKOUT.MINUTES * 60000;
    audit.log(db, who, 'REMOTE_SIGNIN_BLOCKED', 'USERS', '', `${e.count} wrong passwords from this PC; blocked for ${LOCKOUT.MINUTES} minutes`);
    fail('TOO_MANY_ATTEMPTS', remoteBlockMessage(LOCKOUT.MINUTES));
  }
}
function clearRemoteFailures() { remoteFailures.clear(); }

/**
 * Re-authentication for dangerous actions: the signed-in user types their current password.
 * A wrong password counts toward the same lockout as login. A locked account is refused.
 * The current session is not ended; the lock only blocks new sign-ins and further confirmations.
 * Must not run inside a transaction that may roll back, or the failed attempt would be lost.
 * opts.remote: the request came from another PC; failures count per (user, IP) instead.
 */
function confirmPassword(db, user, password, opts = {}) {
  const remote = remoteOf(opts);
  const u = db.prepare('SELECT * FROM users WHERE user_id = ?').get(user.user_id);
  if (!u) fail('SESSION_EXPIRED', 'Your account is no longer active. Please contact an administrator.');
  const key = remote ? remoteKey(u.username, remote) : null;
  if (key) checkRemoteBlock(key);
  if (u.locked_until && u.locked_until > nowStamp()) fail('ACCOUNT_LOCKED', lockedMessage(u));
  if (typeof password !== 'string' || !password) fail('VALIDATION', 'Enter your password to confirm.');
  if (!verifyPassword(password, u.password_hash)) {
    if (key) {
      recordRemoteFailure(db, key, u);
      fail('AUTH_FAILED', 'The password is incorrect.');
    }
    const attempts = recordFailedAttempt(db, u);
    fail('AUTH_FAILED', `The password is incorrect. ${LOCKOUT.MAX_ATTEMPTS - attempts} attempt(s) left before the account is locked.`);
  }
  if (key) remoteFailures.delete(key);
  if (u.failed_attempts || u.locked_until) db.prepare('UPDATE users SET failed_attempts = 0, locked_until = NULL WHERE user_id = ?').run(u.user_id);
  return true;
}

/** Sign-in from another PC (see "remote password limits" above). */
function remoteLogin(db, username, password, remote) {
  const key = remoteKey(username, remote);
  checkRemoteBlock(key);
  const u = db.prepare('SELECT * FROM users WHERE username = ?').get(username);
  // Always one scrypt check, so known and unknown usernames take the same time.
  const passwordOk = verifyPassword(password, u ? u.password_hash : DUMMY_HASH) && !!u;
  if (!passwordOk) {
    const who = u || username.slice(0, 80);
    audit.log(db, who, 'LOGIN_FAILED', 'USERS', u ? u.user_id : '', u ? 'Wrong password (from another PC)' : 'Unknown username (from another PC)');
    recordRemoteFailure(db, key, who);
    fail('AUTH_FAILED', 'Invalid username or password.');
  }
  remoteFailures.delete(key);
  // Only someone who knows the password learns that the account is locked or deactivated.
  if (u.locked_until && u.locked_until > nowStamp()) fail('ACCOUNT_LOCKED', lockedMessage(u));
  return finishLogin(db, u);
}

function finishLogin(db, u) {
  if (u.status !== 'ACTIVE') {
    audit.log(db, u, 'LOGIN_FAILED', 'USERS', u.user_id, 'Account deactivated');
    fail('ACCOUNT_INACTIVE', 'This account has been deactivated. Please contact an administrator.');
  }
  db.prepare('UPDATE users SET failed_attempts = 0, locked_until = NULL, last_login = ? WHERE user_id = ?').run(nowStamp(), u.user_id);
  audit.log(db, u, 'LOGIN', 'USERS', u.user_id, '');
  const fresh = db.prepare('SELECT * FROM users WHERE user_id = ?').get(u.user_id);
  return { token: createSession(u.user_id), user: publicUser(fresh) };
}

/** opts.remote = { ip }: the sign-in came from another PC over the LAN. */
function login(db, p = {}, opts = {}) {
  const username = String(p.username || '').trim().toLowerCase();
  const password = typeof p.password === 'string' ? p.password : '';
  if (!username || !password) fail('VALIDATION', 'Enter your username and password.');
  const remote = remoteOf(opts);
  if (remote) return remoteLogin(db, username, password, remote);
  const u = db.prepare('SELECT * FROM users WHERE username = ?').get(username);
  if (!u) {
    verifyPassword(password, DUMMY_HASH);
    audit.log(db, username.slice(0, 80), 'LOGIN_FAILED', 'USERS', '', 'Unknown username');
    fail('AUTH_FAILED', 'Invalid username or password.');
  }
  const ts = nowStamp();
  if (u.locked_until && u.locked_until > ts) fail('ACCOUNT_LOCKED', lockedMessage(u));
  if (!verifyPassword(password, u.password_hash)) {
    const attempts = recordFailedAttempt(db, u);
    audit.log(db, u, 'LOGIN_FAILED', 'USERS', u.user_id, `Wrong password (attempt ${attempts} of ${LOCKOUT.MAX_ATTEMPTS})`);
    fail('AUTH_FAILED', `Invalid username or password. ${LOCKOUT.MAX_ATTEMPTS - attempts} attempt(s) left before the account is locked.`);
  }
  return finishLogin(db, u);
}

function logout(db, token, reason = 'LOGOUT') {
  const s = sessions.get(token);
  if (s) {
    sessions.delete(token);
    const u = db.prepare('SELECT * FROM users WHERE user_id = ?').get(s.userId);
    if (u) audit.log(db, u, reason, 'USERS', u.user_id, '');
  }
  return { ok: true };
}

function changePassword(ctx, p = {}) {
  const db = ctx.db;
  const u = db.prepare('SELECT * FROM users WHERE user_id = ?').get(ctx.user.user_id);
  if (!verifyPassword(p.currentPassword || '', u.password_hash)) fail('AUTH_FAILED', 'Current password is incorrect.');
  const pw = validatePassword(p.newPassword);
  if (p.confirmPassword !== undefined && p.confirmPassword !== pw) fail('VALIDATION', 'New passwords do not match.');
  if (verifyPassword(pw, u.password_hash)) fail('VALIDATION', 'The new password must be different from the current one.');
  db.prepare('UPDATE users SET password_hash = ?, password_changed_at = ? WHERE user_id = ?').run(hashPassword(pw), nowStamp(), u.user_id);
  revokeUserSessions(u.user_id, ctx.token);
  audit.log(db, u, 'CHANGE_PASSWORD', 'USERS', u.user_id, 'Other sessions ended');
  return { ok: true };
}

/* ------------------------------------------------------- user management */
function activeAdminCount(db, excludeId) {
  return db.prepare(`SELECT COUNT(*) c FROM users WHERE role = 'ADMIN' AND status = 'ACTIVE' AND user_id != ?`).get(excludeId || '').c;
}

function requireUser(db, id) {
  const u = db.prepare('SELECT * FROM users WHERE user_id = ?').get(String(id || ''));
  if (!u) fail('NOT_FOUND', 'User not found.');
  return u;
}

function listUsers(ctx) {
  return ctx.db.prepare('SELECT * FROM users ORDER BY full_name COLLATE NOCASE').all().map(publicUser);
}

function createUser(ctx, p = {}) {
  const db = ctx.db;
  const fullName = str(p.fullName, 100, { label: 'Full name', required: true });
  const username = validUsername(p.username);
  const role = validRole(p.role);
  const pw = validatePassword(p.password);
  if (db.prepare('SELECT 1 FROM users WHERE username = ?').get(username)) fail('DUPLICATE', `The username "${username}" is already in use.`);
  const id = nextId(db, 'USR');
  db.prepare(`INSERT INTO users(user_id, full_name, username, role, status, password_hash, date_created, password_changed_at)
              VALUES (?,?,?,?,?,?,?,?)`).run(id, fullName, username, role, 'ACTIVE', hashPassword(pw), nowStamp(), nowStamp());
  audit.log(db, ctx.user, 'CREATE_USER', 'USERS', id, `${fullName} (${username}) as ${role}`);
  return publicUser(requireUser(db, id));
}

function updateUser(ctx, p = {}) {
  const db = ctx.db;
  const u = requireUser(db, p.userId);
  const fullName = str(p.fullName, 100, { label: 'Full name', required: true });
  const username = validUsername(p.username);
  const role = validRole(p.role);
  const status = p.status === 'INACTIVE' ? 'INACTIVE' : 'ACTIVE';
  const dup = db.prepare('SELECT user_id FROM users WHERE username = ? AND user_id != ?').get(username, u.user_id);
  if (dup) fail('DUPLICATE', `The username "${username}" is already in use.`);
  const self = u.user_id === ctx.user.user_id;
  if (self && role !== ROLES.ADMIN) fail('FORBIDDEN', 'You cannot remove your own administrator role.');
  if (self && status !== 'ACTIVE') fail('FORBIDDEN', 'You cannot deactivate your own account.');
  const losesAdmin = u.role === ROLES.ADMIN && u.status === 'ACTIVE' && (role !== ROLES.ADMIN || status !== 'ACTIVE');
  if (losesAdmin && activeAdminCount(db, u.user_id) === 0) fail('FORBIDDEN', 'At least one active administrator must remain.');
  db.prepare('UPDATE users SET full_name = ?, username = ?, role = ?, status = ? WHERE user_id = ?')
    .run(fullName, username, role, status, u.user_id);
  if (status !== 'ACTIVE' || role !== u.role) revokeUserSessions(u.user_id);
  const changes = [];
  if (u.full_name !== fullName) changes.push(`name "${u.full_name}" → "${fullName}"`);
  if (u.username !== username) changes.push(`username "${u.username}" → "${username}"`);
  if (u.role !== role) changes.push(`role ${u.role} → ${role}`);
  if (u.status !== status) changes.push(`status ${u.status} → ${status}`);
  audit.log(db, ctx.user, 'UPDATE_USER', 'USERS', u.user_id, changes.join('; ') || 'No changes');
  return publicUser(requireUser(db, u.user_id));
}

function resetPassword(ctx, p = {}) {
  const db = ctx.db;
  const u = requireUser(db, p.userId);
  const pw = validatePassword(p.password);
  db.prepare('UPDATE users SET password_hash = ?, password_changed_at = ?, failed_attempts = 0, locked_until = NULL WHERE user_id = ?')
    .run(hashPassword(pw), nowStamp(), u.user_id);
  revokeUserSessions(u.user_id, u.user_id === ctx.user.user_id ? ctx.token : undefined);
  audit.log(db, ctx.user, 'RESET_PASSWORD', 'USERS', u.user_id, `Password reset for ${u.full_name}`);
  return { ok: true };
}

function unlockUser(ctx, p = {}) {
  const db = ctx.db;
  const u = requireUser(db, p.userId);
  db.prepare('UPDATE users SET failed_attempts = 0, locked_until = NULL WHERE user_id = ?').run(u.user_id);
  audit.log(db, ctx.user, 'UNLOCK_USER', 'USERS', u.user_id, `Unlocked ${u.full_name}`);
  return publicUser(requireUser(db, u.user_id));
}

function deleteUser(ctx, p = {}) {
  const db = ctx.db;
  const u = requireUser(db, p.userId);
  if (u.user_id === ctx.user.user_id) fail('FORBIDDEN', 'You cannot delete your own account.');
  if (u.role === ROLES.ADMIN && u.status === 'ACTIVE' && activeAdminCount(db, u.user_id) === 0) {
    fail('FORBIDDEN', 'At least one active administrator must remain.');
  }
  db.prepare('DELETE FROM users WHERE user_id = ?').run(u.user_id);
  revokeUserSessions(u.user_id);
  audit.log(db, ctx.user, 'DELETE_USER', 'USERS', u.user_id,
    `Deleted ${u.full_name} (${u.username}, ${u.role}). Past transactions keep the recorded name.`);
  return { ok: true };
}

module.exports = {
  hashPassword, verifyPassword, validatePassword, publicUser, authenticate, createSession, revokeUserSessions,
  clearSessions, clearRemoteFailures, sessions, setupStatus, completeSetup, login, logout, changePassword, confirmPassword,
  listUsers, createUser, updateUser, resetPassword, unlockUser, deleteUser, today
};
