'use strict';
/**
 * M3 (deny by default): the exact set of actions a LAN client can reach on the server. If this test fails
 * because an action was added or removed, update the snapshot AND get a security review: every name here
 * is callable from every paired PC on the network.
 */
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const path = require('path');
const router = require('../../backend/api/router');
const { registerNetActions } = require('../../backend/api/net-actions');
const { registerDesktopActions } = require('../../backend/api/desktop-actions');

const SNAPSHOT = [
  'additionalStock.lineInfo', 'additionalStock.submit', 'audit.list',
  'auth.changePassword', 'auth.lock', 'auth.login', 'auth.logout', 'auth.me', 'auth.ping',
  'categories.create', 'categories.list', 'categories.update',
  'dashboard.get', 'diagnostics.integrity', 'import.commit', 'import.preview', 'initialStock.submit',
  'inventory.availability', 'inventory.checkName', 'inventory.delete', 'inventory.deleteAll', 'inventory.details',
  'inventory.list', 'inventory.notifications', 'inventory.picker', 'inventory.update',
  'meta.constants', 'monthly.close', 'monthly.get', 'monthly.history', 'monthly.reopen',
  'newItem.submit', 'purchases.recent', 'reports.data', 'reports.excel', 'reports.html', 'reports.logExport',
  'settings.get', 'settings.save', 'setup.status',
  'stockOut.recent', 'stockOut.submit',
  'suppliers.create', 'suppliers.details', 'suppliers.list', 'suppliers.update', 'transactions.list',
  'users.create', 'users.delete', 'users.list', 'users.resetPassword', 'users.unlock', 'users.update'
];

function fullRouter() {
  const r = router.createRouter();
  const stubElectron = { app: { getPath: () => os.tmpdir() }, BrowserWindow: function BrowserWindow() {}, dialog: {}, shell: {} };
  const dir = path.join(os.tmpdir(), 'rginventory-allowlist');
  registerDesktopActions(r, {
    paths: { userData: dir, dbPath: path.join(dir, 'data', 'canteen.db'), backupsDir: path.join(dir, 'backups') },
    appVersion: '1.3.0', getMainWindow: () => null, relaunchAfterRestore: () => {}, electron: stubElectron
  });
  registerNetActions(r, {});
  return r;
}

describe('Remote action allowlist', () => {
  test('exactly these actions are reachable over the LAN', () => {
    assert.deepEqual(fullRouter().remoteReachable(), SNAPSHOT);
  });

  test('every allowlisted name is a real action, and none is local or serverOnly', () => {
    const r = fullRouter();
    for (const name of router.REMOTE_ACTIONS) {
      const def = r.lookup(name);
      assert.ok(def, `allowlisted action does not exist: ${name}`);
      assert.ok(!def.local && !def.serverOnly, `${name} is local/serverOnly but allowlisted`);
    }
  });

  test('not reachable: setup.complete, connection.*, lan.* (also the ADR 0005 pairing and device actions), dialogs, backups, app.info', () => {
    const reachable = new Set(fullRouter().remoteReachable());
    for (const name of ['setup.complete', 'connection.get', 'connection.test', 'connection.useServer', 'connection.useOffline',
      'lan.status', 'lan.pairingCode', 'lan.start', 'lan.stop', 'lan.newPairingCode', 'app.info', 'files.reveal',
      'lan.discover', 'lan.pairStart', 'lan.pairStatus', 'lan.pairCancel', 'lan.pairRequests', 'lan.pairApprove', 'lan.pairDeny',
      'lan.devices', 'lan.removeDevice',
      'reports.exportPdf', 'reports.exportExcel', 'reports.print', 'import.chooseFile',
      'backup.info', 'backup.now', 'backup.chooseRestore', 'backup.inspect', 'backup.restore', 'backup.openFolder']) {
      assert.ok(!reachable.has(name), `${name} must not be reachable remotely`);
    }
  });

  test('remote calls outside the list are refused before lookup (also unknown names)', async () => {
    const r = fullRouter();
    for (const name of ['setup.complete', 'lan.pairingCode', 'no.such.action', 'backup.restore']) {
      const res = await r.dispatch(name, {}, { remote: { ip: '192.168.1.20' } });
      assert.deepEqual(res.error.code, 'NOT_AVAILABLE_REMOTELY', name);
    }
  });
});
