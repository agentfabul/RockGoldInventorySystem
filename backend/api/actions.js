'use strict';
/**
 * API catalogue: every action the frontend can call through window.api.call(action, payload).
 *
 * This file is the "list of endpoints". To find the code behind an action, look up its
 * name here and follow `fn` into backend/services/. Desktop-only actions (save dialogs,
 * PDF, print, backup/restore, Excel import file picker) are in ./desktop-actions.js.
 *
 * access: public | user | admin
 * write: run inside a transaction
 * idempotent: requires a client request ID; repeated IDs return the original result
 * Over the LAN only the actions in REMOTE_ACTIONS (router.js) are reachable; see docs/adr/0004-lan-mode.md
 */
const auth = require('../services/auth');
const audit = require('../services/audit');
const settingsSvc = require('../services/settings');
const constants = require('../services/constants');
const category = require('../services/category');
const supplier = require('../services/supplier');
const inventory = require('../services/inventory');
const initialStock = require('../services/initialStock');
const additionalStock = require('../services/additionalStock');
const newItem = require('../services/newItem');
const stockOut = require('../services/stockOut');
const monthly = require('../services/monthly');
const dashboard = require('../services/dashboard');
const report = require('../services/report');
const excel = require('../services/excel');
const purchase = require('../services/purchase');
const importSvc = require('../services/import');

const PUBLIC = 'public';
const USER = 'user';
const ADMIN = 'admin';

const actions = {
  // ---- setup & auth
  'setup.status': { access: PUBLIC, fn: (ctx) => auth.setupStatus(ctx.db) },
  'setup.complete': { access: PUBLIC, fn: (ctx, p) => auth.completeSetup(ctx.db, p) },
  'auth.login': { access: PUBLIC, fn: (ctx, p) => auth.login(ctx.db, p, { remote: ctx.remote }) },
  'auth.logout': { access: USER, fn: (ctx) => auth.logout(ctx.db, ctx.token, 'LOGOUT') },
  'auth.lock': { access: USER, fn: (ctx) => auth.logout(ctx.db, ctx.token, 'LOCK') },
  'auth.ping': { access: USER, fn: () => ({ ok: true }) },
  'auth.me': { access: USER, fn: (ctx) => ({ user: auth.publicUser(ctx.user), settings: settingsSvc.getAll(ctx.db) }) },
  'auth.changePassword': { access: USER, write: true, fn: auth.changePassword },

  // ---- reference data
  'meta.constants': {
    access: USER,
    fn: (ctx) => ({
      txnTypes: constants.TXN_TYPES, units: constants.DEFAULT_UNITS, roles: Object.values(constants.ROLES), roleLabels: constants.ROLE_LABELS,
      sites: constants.SITE_LIST, site: ctx.site
    })
  },
  'settings.get': { access: USER, fn: (ctx) => settingsSvc.getAll(ctx.db) },
  'settings.save': { access: ADMIN, write: true, fn: settingsSvc.save },

  'categories.list': { access: USER, fn: category.list },
  'categories.create': { access: ADMIN, write: true, fn: category.create },
  'categories.update': { access: ADMIN, write: true, fn: category.update },

  'suppliers.list': { access: USER, fn: supplier.list },
  'suppliers.details': { access: USER, fn: supplier.details },
  'suppliers.create': { access: USER, write: true, fn: supplier.create },
  'suppliers.update': { access: ADMIN, write: true, fn: supplier.update },

  // ---- inventory
  'inventory.list': { access: USER, fn: inventory.list },
  'inventory.picker': { access: USER, fn: inventory.picker },
  'inventory.details': { access: USER, fn: inventory.details },
  'inventory.checkName': { access: USER, fn: inventory.checkName },
  'inventory.update': { access: ADMIN, write: true, fn: inventory.update },
  'inventory.availability': { access: USER, fn: inventory.availability },
  'inventory.notifications': { access: USER, fn: inventory.notifications },
  'transactions.list': { access: USER, fn: inventory.transactions },
  'purchases.recent': { access: USER, fn: purchase.recent },

  // ---- stock operations
  'initialStock.submit': { access: USER, write: true, idempotent: true, fn: initialStock.submit },
  'additionalStock.submit': { access: USER, write: true, idempotent: true, fn: additionalStock.submit },
  'additionalStock.lineInfo': { access: USER, fn: additionalStock.lineInfo },
  'newItem.submit': { access: USER, write: true, idempotent: true, fn: newItem.submit },
  'stockOut.submit': { access: USER, write: true, idempotent: true, fn: stockOut.submit },
  'stockOut.recent': { access: USER, fn: stockOut.recent },

  // ---- monthly
  'monthly.get': { access: USER, fn: monthly.getMonth },
  'monthly.history': { access: USER, fn: monthly.history },
  'monthly.close': { access: ADMIN, write: true, idempotent: true, fn: monthly.closeMonth },
  'monthly.reopen': { access: ADMIN, write: true, idempotent: true, fn: monthly.reopenMonth },

  // ---- dashboard & reports
  'dashboard.get': { access: USER, fn: dashboard.get },
  'reports.data': { access: USER, fn: report.data },
  'reports.html': { access: USER, fn: report.html },
  'reports.excel': { access: USER, fn: excel.exportFile },
  'reports.logExport': { access: USER, write: true, fn: report.logExport },

  // ---- administration
  'users.list': { access: ADMIN, fn: auth.listUsers },
  'users.create': { access: ADMIN, write: true, fn: auth.createUser },
  'users.update': { access: ADMIN, write: true, fn: auth.updateUser },
  'users.resetPassword': { access: ADMIN, write: true, fn: auth.resetPassword },
  'users.unlock': { access: ADMIN, write: true, fn: auth.unlockUser },
  'users.delete': { access: ADMIN, write: true, fn: auth.deleteUser },
  'import.preview': { access: ADMIN, fn: importSvc.previewUpload },
  'import.commit': { access: ADMIN, write: true, idempotent: true, fn: importSvc.commit },
  'audit.list': { access: ADMIN, fn: audit.list },
  'diagnostics.integrity': { access: ADMIN, fn: inventory.integrityCheck }
};

module.exports = { actions, PUBLIC, USER, ADMIN };
