'use strict';
/* Spec test 18: authentication, lockout, roles, deleted/deactivated users, password change. */
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { createEnv, ADMIN_PW, STAFF_PW } = require('../helpers');
const { clock } = require('../../backend/services/util');
const auth = require('../../backend/services/auth');

describe('Authentication and roles', () => {
  let env;
  before(async () => { env = await createEnv(); });
  after(() => env.close());

  test('setup cannot run twice and passwords are hashed with a salt', async () => {
    const again = await env.err('setup.complete', { canteenName: 'X', fullName: 'Y', username: 'other', password: 'Abcdefg1' }, null);
    assert.equal(again.code, 'FORBIDDEN');
    const rows = env.db().prepare('SELECT password_hash FROM users').all();
    for (const r of rows) {
      assert.match(r.password_hash, /^scrypt\$/);
      assert.ok(!r.password_hash.includes(ADMIN_PW) && !r.password_hash.includes(STAFF_PW));
    }
    assert.notEqual(auth.hashPassword('Same-pass-1'), auth.hashPassword('Same-pass-1'));
    assert.equal((await env.call('setup.status', {}, null)).data.needsSetup, false);
  });

  test('wrong password is rejected; unknown actions and anonymous calls are refused', async () => {
    assert.equal((await env.err('auth.login', { username: 'admin', password: 'nope' }, null)).code, 'AUTH_FAILED');
    assert.equal((await env.err('inventory.list', {}, null)).code, 'SESSION_EXPIRED');
    assert.equal((await env.err('inventory.list', {}, 'forged-token')).code, 'SESSION_EXPIRED');
    assert.equal((await env.err('fs.readFile', {}, env.tokens.admin)).code, 'UNKNOWN_ACTION');
    assert.ok((await env.ok('auth.login', { username: 'ADMIN', password: ADMIN_PW }, null)).token, 'username is case-insensitive');
  });

  test('lockout after 5 failed attempts for 15 minutes; admin can unlock', async () => {
    for (let i = 0; i < 4; i++) assert.equal((await env.err('auth.login', { username: 'staff', password: 'bad' }, null)).code, 'AUTH_FAILED');
    assert.equal((await env.err('auth.login', { username: 'staff', password: 'bad' }, null)).code, 'ACCOUNT_LOCKED');
    // Even the right password is refused while locked
    assert.equal((await env.err('auth.login', { username: 'staff', password: STAFF_PW }, null)).code, 'ACCOUNT_LOCKED');
    const users = await env.ok('users.list');
    assert.equal(users.find((u) => u.username === 'staff').locked, true);
    // After 15 minutes the lock expires
    const t0 = clock.now();
    clock.set(new Date(t0.getTime() + 16 * 60000));
    env.tokens.admin = (await env.ok('auth.login', { username: 'admin', password: ADMIN_PW }, null)).token;
    assert.ok((await env.ok('auth.login', { username: 'staff', password: STAFF_PW }, null)).token);
    // Lock again and unlock via admin
    for (let i = 0; i < 5; i++) await env.err('auth.login', { username: 'staff', password: 'bad' }, null);
    const staffId = users.find((u) => u.username === 'staff').user_id;
    await env.ok('users.unlock', { userId: staffId });
    env.tokens.staff = (await env.ok('auth.login', { username: 'staff', password: STAFF_PW }, null)).token;
    const log = env.db().prepare(`SELECT action FROM audit_log WHERE action IN ('ACCOUNT_LOCKED','UNLOCK_USER','LOGIN_FAILED')`).all();
    assert.ok(log.some((l) => l.action === 'ACCOUNT_LOCKED') && log.some((l) => l.action === 'UNLOCK_USER'));
  });

  test('staff is blocked from admin actions (enforced in the main process)', async () => {
    const t = env.tokens.staff;
    for (const [action, payload] of [
      ['users.list', {}], ['users.create', { fullName: 'X', username: 'xx1', role: 'ADMIN', password: 'Abcdefg1' }],
      ['settings.save', { CANTEEN_NAME: 'Hacked' }], ['categories.create', { categoryName: 'Hack' }],
      ['inventory.update', { itemId: 'ITM-00001' }], ['audit.list', {}], ['monthly.close', { requestId: env.rid(), month: 12, year: 2026 }],
      ['adjustments.submit', { requestId: env.rid() }], ['suppliers.update', { supplierId: 'SUP-001' }], ['diagnostics.integrity', {}]
    ]) {
      assert.equal((await env.err(action, payload, t)).code, 'FORBIDDEN', action);
    }
    // Staff CAN do stock operations and register suppliers
    const r = await env.initial([{ name: 'Garlic', qty: 2, cat: 'Vegetables' }], { token: t });
    assert.equal(r.lines.length, 1);
    assert.ok((await env.ok('suppliers.create', { supplierName: 'Aling Nena Store' }, t)).supplier_id);
    assert.equal(env.db().prepare(`SELECT setting_value FROM settings WHERE setting_id = 'CANTEEN_NAME'`).get().setting_value, 'Test Canteen');
  });

  test('deactivated and deleted users cannot log in; sessions end immediately', async () => {
    await env.ok('users.create', { fullName: 'Temp Worker', username: 'temp', role: 'STAFF', password: 'Temp-pass-1' });
    const tempTok = (await env.ok('auth.login', { username: 'temp', password: 'Temp-pass-1' }, null)).token;
    const temp = (await env.ok('users.list')).find((u) => u.username === 'temp');
    // Record a transaction as temp, then delete them: name stays on the transaction
    await env.initial([{ name: 'Onion', qty: 3, cat: 'Vegetables' }], { token: tempTok });
    await env.ok('users.update', { userId: temp.user_id, fullName: temp.full_name, username: 'temp', role: 'STAFF', status: 'INACTIVE' });
    assert.equal((await env.err('inventory.list', {}, tempTok)).code, 'SESSION_EXPIRED');
    assert.equal((await env.err('auth.login', { username: 'temp', password: 'Temp-pass-1' }, null)).code, 'ACCOUNT_INACTIVE');
    await env.ok('users.delete', { userId: temp.user_id });
    assert.equal((await env.err('auth.login', { username: 'temp', password: 'Temp-pass-1' }, null)).code, 'AUTH_FAILED');
    const txn = env.db().prepare(`SELECT recorded_by FROM transactions WHERE item_name = 'Onion'`).get();
    assert.equal(txn.recorded_by, 'Temp Worker');
    assert.ok(env.db().prepare(`SELECT 1 FROM audit_log WHERE action = 'DELETE_USER' AND entity_id = ?`).get(temp.user_id));
  });

  test('admins cannot delete/demote themselves; one active admin must remain', async () => {
    const me = (await env.ok('users.list')).find((u) => u.username === 'admin');
    assert.equal((await env.err('users.delete', { userId: me.user_id })).code, 'FORBIDDEN');
    assert.equal((await env.err('users.update', { userId: me.user_id, fullName: me.full_name, username: 'admin', role: 'STAFF', status: 'ACTIVE' })).code, 'FORBIDDEN');
    assert.equal((await env.err('users.update', { userId: me.user_id, fullName: me.full_name, username: 'admin', role: 'ADMIN', status: 'INACTIVE' })).code, 'FORBIDDEN');
    const second = await env.ok('users.create', { fullName: 'Bea Admin', username: 'bea', role: 'ADMIN', password: 'Bea-pass-123' });
    const beaTok = (await env.ok('auth.login', { username: 'bea', password: 'Bea-pass-123' }, null)).token;
    // Bea demotes Ada → ok (Bea remains). Then Ada (now staff) can't do admin things.
    await env.ok('users.update', { userId: me.user_id, fullName: me.full_name, username: 'admin', role: 'STAFF', status: 'ACTIVE' }, beaTok);
    assert.equal((await env.err('users.list', {}, env.tokens.admin)).code, 'SESSION_EXPIRED', 'role change ends sessions');
    // Bea can't delete herself as the only admin
    assert.equal((await env.err('users.delete', { userId: second.user_id }, beaTok)).code, 'FORBIDDEN');
    await env.ok('users.update', { userId: me.user_id, fullName: me.full_name, username: 'admin', role: 'ADMIN', status: 'ACTIVE' }, beaTok);
    env.tokens.admin = (await env.ok('auth.login', { username: 'admin', password: ADMIN_PW }, null)).token;
  });

  test('password change ends the user\'s other sessions', async () => {
    const s1 = (await env.ok('auth.login', { username: 'staff', password: STAFF_PW }, null)).token;
    const s2 = (await env.ok('auth.login', { username: 'staff', password: STAFF_PW }, null)).token;
    assert.equal((await env.err('auth.changePassword', { currentPassword: 'wrong', newPassword: 'New-pass-456' }, s1)).code, 'AUTH_FAILED');
    assert.equal((await env.err('auth.changePassword', { currentPassword: STAFF_PW, newPassword: 'short' }, s1)).code, 'VALIDATION');
    await env.ok('auth.changePassword', { currentPassword: STAFF_PW, newPassword: 'New-pass-456' }, s1);
    assert.ok((await env.ok('auth.ping', {}, s1)).ok, 'current session continues');
    assert.equal((await env.err('auth.ping', {}, s2)).code, 'SESSION_EXPIRED');
    assert.equal((await env.err('auth.ping', {}, env.tokens.staff)).code, 'SESSION_EXPIRED');
    assert.equal((await env.err('auth.login', { username: 'staff', password: STAFF_PW }, null)).code, 'AUTH_FAILED');
    assert.ok((await env.ok('auth.login', { username: 'staff', password: 'New-pass-456' }, null)).token);
  });

  test('idle sessions expire (auto-lock)', async () => {
    await env.ok('settings.save', { IDLE_LOCK_MINUTES: 15 });
    const tok = (await env.ok('auth.login', { username: 'admin', password: ADMIN_PW }, null)).token;
    clock.set(new Date(clock.now().getTime() + 10 * 60000));
    assert.ok((await env.ok('auth.ping', {}, tok)).ok);
    clock.set(new Date(clock.now().getTime() + 16 * 60000));
    const e = await env.err('auth.ping', {}, tok);
    assert.equal(e.code, 'SESSION_EXPIRED');
    assert.match(e.message, /inactivity/);
  });
});
