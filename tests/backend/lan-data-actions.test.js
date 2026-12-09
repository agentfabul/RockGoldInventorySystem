'use strict';
/*
 * LAN mode, work item 2 (docs/adr/0004-lan-mode.md):
 * - the remotable data actions reports.excel, reports.logExport and import.preview, through the router;
 * - the desktop actions in Offline and LAN client mode. They run here with a fake Electron and a
 *   ctx built the way the router builds it: ctx.call dispatches to the real router (standing in for
 *   the server), and in client mode ctx.db throws if any action touches it.
 */
const { test, describe, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const XLSX = require('xlsx-js-style');
const { createEnv } = require('../helpers');
const router = require('../../backend/api/router');
const connection = require('../../backend/db/connection');
const { AppError, clock } = require('../../backend/services/util');
const report = require('../../backend/services/report');
const auth = require('../../backend/services/auth');
const desktop = require('../../backend/api/desktop-actions');
const { registerDesktopActions } = require('../../backend/api/desktop-actions');

const DEC = { month: 12, year: 2026 };
const MB30 = 30 * 1024 * 1024;

/** A small import workbook: one "Item Masterlist" sheet. */
function importBook(names = ['Imported Flour', 'Imported Sugar']) {
  const wb = XLSX.utils.book_new();
  const rows = [['Item Masterlist'], [], [], ['Item ID', 'Item Name', 'Category', 'Unit', 'Available Quantity', 'Minimum Stock', 'Stock Value']];
  names.forEach((n, i) => rows.push([`ITM-9${i}`, n, 'Rice and Grains', 'kg', 10, 1, 500]));
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), 'Item Masterlist');
  return XLSX.write(wb, { bookType: 'xlsx', type: 'buffer' });
}

/**
 * Fake Electron: records dialogs, windows, PDF/print calls and Explorer calls. session.fromPartition
 * keeps the request filter, so tests can ask it what the hidden report window may load.
 */
function fakeElectron(docsDir) {
  const rec = { save: [], open: [], loaded: [], printed: 0, revealed: [], opened: [], windows: 0, destroyed: 0, partitions: [], tmpAllowed: [] };
  const state = { savePath: null, openPaths: [] };
  /** Asks the report session's filter about a URL: true = allowed. */
  const allows = (url) => {
    let cancel = null;
    rec.filter({ url }, (r) => { cancel = r.cancel; });
    return cancel === false;
  };
  class BrowserWindow {
    constructor(o) {
      rec.windows += 1;
      rec.partitions.push(o && o.webPreferences && o.webPreferences.partition);
      this.webContents = { printToPDF: async () => Buffer.from('%PDF-fake'), print: (opts, cb) => { rec.printed += 1; cb(true); } };
    }
    static fromWebContents() { return null; }
    async loadFile(f) {
      rec.loaded.push(fs.readFileSync(f, 'utf8'));
      rec.tmpFile = f;
      rec.tmpAllowed.push(allows(pathToFileURL(f).href));
    }
    destroy() { rec.destroyed += 1; }
  }
  const session = {
    fromPartition: (name) => ({
      name,
      webRequest: { onBeforeRequest: (fn) => { rec.filter = fn; } },
      setPermissionRequestHandler: () => {},
      setPermissionCheckHandler: () => {}
    })
  };
  const electron = {
    app: { getPath: () => docsDir },
    BrowserWindow,
    session,
    dialog: {
      showSaveDialog: async (w, o) => { rec.save.push(o); return state.savePath ? { canceled: false, filePath: state.savePath } : { canceled: true }; },
      showOpenDialog: async (w, o) => { rec.open.push(o); return { canceled: !state.openPaths.length, filePaths: state.openPaths }; }
    },
    shell: { showItemInFolder: (f) => rec.revealed.push(f), openPath: (d) => rec.opened.push(d) }
  };
  return { electron, rec, state, allows };
}

describe('LAN data actions: reports.excel, reports.logExport, import.preview', () => {
  let env;
  before(async () => {
    env = await createEnv();
    await env.initial([{ name: 'Rice', qty: 20, price: 50 }]);
  });
  after(() => env.close());

  test('reports.excel returns the workbook as base64 with the default file name', async () => {
    const out = await env.ok('reports.excel', DEC);
    assert.deepEqual(Object.keys(out).sort(), ['base64', 'fileName']);
    assert.equal(out.fileName, 'Canteen_Inventory_Summary_December_2026.xlsx');
    const wb = XLSX.read(Buffer.from(out.base64, 'base64'), { type: 'buffer' });
    assert.deepEqual(wb.SheetNames, ['Monthly Inventory Summary']);
    const cells = JSON.stringify(XLSX.utils.sheet_to_json(wb.Sheets['Monthly Inventory Summary'], { header: 1 }));
    assert.match(cells, /Rice/);
  });

  test('reports.excel: full contents, custom range, and the staff role can use it', async () => {
    const full = await env.ok('reports.excel', Object.assign({ contents: 'full' }, DEC));
    assert.equal(full.fileName, 'Canteen_Inventory_Full_December_2026.xlsx');
    assert.equal(XLSX.read(Buffer.from(full.base64, 'base64'), { type: 'buffer' }).SheetNames.length, 8);
    const range = await env.ok('reports.excel', { mode: 'range', from: '2026-12-01', to: '2026-12-15' }, env.tokens.staff);
    assert.equal(range.fileName, 'Canteen_Inventory_Summary_2026_12_01_to_2026_12_15.xlsx');
  });

  test('reports.excel names a warehouse report after the warehouse', async () => {
    const out = await env.ok('reports.excel', Object.assign({ site: 'WAREHOUSE' }, DEC));
    assert.equal(out.fileName, 'Warehouse_Inventory_Summary_December_2026.xlsx');
  });

  test('reports.excel validates the report params', async () => {
    assert.equal((await env.err('reports.excel', Object.assign({ contents: 'everything' }, DEC))).code, 'VALIDATION');
    assert.equal((await env.err('reports.excel', { mode: 'range', from: '2026-12-10', to: '2026-12-01' })).code, 'VALIDATION');
    assert.equal((await env.err('reports.excel', DEC, 'no-such-token')).code, 'SESSION_EXPIRED');
  });

  test('reports.html gives the PDF file stem', async () => {
    const rep = await env.ok('reports.html', Object.assign({ contents: 'full' }, DEC));
    assert.equal(rep.fileStem, 'Canteen_Inventory_Full_December_2026');
    assert.equal(rep.siteLabel, 'Canteen');
  });

  const lastAuditOf = (action) => env.db().prepare('SELECT * FROM audit_log WHERE action = ? ORDER BY log_id DESC LIMIT 1').get(action);

  test('reports.logExport writes the export audit entry and validates its input', async () => {
    await env.ok('reports.logExport', Object.assign({ format: 'PDF', file: 'x.pdf' }, DEC), env.tokens.staff);
    const row = lastAuditOf('EXPORT_PDF');
    assert.equal(row.entity, 'REPORTS');
    assert.equal(row.entity_id, 'December 2026');
    assert.equal(row.details, 'file: x.pdf');
    assert.match(row.user, /\(staff\)/);
    assert.equal((await env.err('reports.logExport', Object.assign({ format: 'CSV', file: 'x.csv' }, DEC))).code, 'VALIDATION');
    assert.equal((await env.err('reports.logExport', Object.assign({ format: 'EXCEL' }, DEC))).code, 'VALIDATION');
  });

  test('L5: reports.logExport keeps only the file name, which must match the format', async () => {
    await env.ok('reports.logExport', Object.assign({ format: 'EXCEL', file: 'C:\\Users\\clerk\\Secret Folder\\Dec.xlsx' }, DEC), env.tokens.staff);
    assert.equal(lastAuditOf('EXPORT_EXCEL').details, 'file: Dec.xlsx', 'the client folder is not stored');
    await env.ok('reports.logExport', Object.assign({ format: 'PDF', file: '/home/x/a.PDF' }, DEC), env.tokens.staff);
    assert.equal(lastAuditOf('EXPORT_PDF').details, 'file: a.PDF');
    for (const [format, file] of [['PDF', 'report.xlsx'], ['EXCEL', 'report.pdf'], ['PDF', 'C:\\folder\\'], ['EXCEL', 'evil.xlsx.exe']]) {
      const err = await env.err('reports.logExport', Object.assign({ format, file }, DEC), env.tokens.staff);
      assert.equal(err.code, 'VALIDATION', `${format} ${file}`);
    }
  });

  test('L5: a file name cannot forge a "[LAN ip]" audit entry', async () => {
    await env.ok('reports.logExport', Object.assign({ format: 'PDF', file: '[LAN 10.0.0.99] payroll.pdf' }, DEC), env.tokens.staff);
    const row = lastAuditOf('EXPORT_PDF');
    assert.equal(row.details, 'file: [LAN 10.0.0.99] payroll.pdf');
    assert.ok(!row.details.startsWith('[LAN'));
  });

  test('L5: reports.logExport allows 30 entries per user per minute', async () => {
    report.clearLogExportLimits();
    const p = Object.assign({ format: 'PDF', file: 'r.pdf' }, DEC);
    const before = env.db().prepare(`SELECT COUNT(*) c FROM audit_log WHERE action = 'EXPORT_PDF'`).get().c;
    for (let i = 0; i < 30; i++) await env.ok('reports.logExport', p);
    const err = await env.err('reports.logExport', p);
    assert.equal(err.code, 'RATE_LIMITED');
    await env.ok('reports.logExport', p, env.tokens.staff); // per user: staff is not affected
    assert.equal(env.db().prepare(`SELECT COUNT(*) c FROM audit_log WHERE action = 'EXPORT_PDF'`).get().c, before + 31);
    const now = clock.now();
    clock.set(new Date(now.getTime() + 61 * 1000));
    try {
      await env.ok('reports.logExport', p); // a minute later it works again
    } finally {
      clock.set(now);
      report.clearLogExportLimits();
    }
  });

  test('L5: report data sent to another PC is audited on the server; local use is not', async () => {
    const count = () => env.db().prepare(`SELECT COUNT(*) c FROM audit_log WHERE action = 'REPORT_SENT'`).get().c;
    const before = count();
    await env.ok('reports.html', DEC);
    await env.ok('reports.excel', DEC);
    await env.ok('reports.data', DEC);
    assert.equal(count(), before, 'nothing logged for this PC');
    const remote = (action, p) => router.dispatch(action, p, { token: env.tokens.staff, remote: { ip: '192.168.1.77' } });
    for (const a of ['reports.html', 'reports.excel', 'reports.data']) {
      const res = await remote(a, Object.assign({ contents: 'full' }, DEC));
      assert.ok(res.ok, `${a}: ${JSON.stringify(res.error)}`);
    }
    const rows = env.db().prepare(`SELECT * FROM audit_log WHERE action = 'REPORT_SENT' ORDER BY log_id DESC LIMIT 3`).all().reverse();
    assert.equal(rows.length, 3);
    assert.equal(count(), before + 3);
    assert.deepEqual(rows.map((r) => r.details), [
      '[LAN 192.168.1.77] reports.html (full, CANTEEN)',
      '[LAN 192.168.1.77] reports.excel (full, CANTEEN)',
      '[LAN 192.168.1.77] reports.data (data, CANTEEN)'
    ]);
    assert.ok(rows.every((r) => r.entity_id === 'December 2026' && /\(staff\)/.test(r.user)));
  });

  test('import.preview previews an uploaded workbook; the token commits', async () => {
    const base64 = importBook().toString('base64');
    const prev = await env.ok('import.preview', { fileName: 'C:\\Users\\clerk\\Desktop\\Opening.xlsx', base64 });
    assert.equal(prev.fileName, 'Opening.xlsx', 'only the base name is kept');
    assert.equal(prev.site, 'CANTEEN');
    assert.equal(prev.summary.toImport, 2);
    assert.equal(env.db().prepare(`SELECT COUNT(*) c FROM items WHERE item_name LIKE 'Imported%'`).get().c, 0, 'preview writes nothing');
    const res = await env.ok('import.commit', { requestId: env.rid(), token: prev.token, cutoverDate: '2026-12-01', supplierId: env.supplierId });
    assert.equal(res.itemsAdded, 2);
  });

  test('import.preview is admin-only', async () => {
    const err = await env.err('import.preview', { fileName: 'a.xlsx', base64: importBook().toString('base64') }, env.tokens.staff);
    assert.equal(err.code, 'FORBIDDEN');
  });

  test('import.preview refuses bad base64, empty files and the wrong file type', async () => {
    const good = importBook(['Other']).toString('base64');
    for (const base64 of ['abc', 'ab$d', 'YWJj\nZA==', 'A===', `${good.slice(0, -4)}@@@@`]) {
      const err = await env.err('import.preview', { fileName: 'a.xlsx', base64 });
      assert.equal(err.code, 'VALIDATION', `accepted ${JSON.stringify(base64.slice(-8))}`);
      assert.match(err.message, /not valid base64/);
    }
    for (const base64 of ['', undefined, 123, null]) {
      const err = await env.err('import.preview', { fileName: 'a.xlsx', base64 });
      assert.equal(err.code, 'VALIDATION');
      assert.match(err.message, /empty/);
    }
    assert.match((await env.err('import.preview', { fileName: 'a.csv', base64: good })).message, /\.xlsx/);
    assert.equal((await env.err('import.preview', { base64: good })).code, 'VALIDATION');
    assert.equal((await env.err('import.preview', { fileName: 'a.xlsx', base64: Buffer.from('not excel').toString('base64') })).code, 'IMPORT_INVALID');
  });

  test('import.preview enforces the 30 MB limit on the decoded size', async () => {
    const tooBig = Buffer.alloc(MB30 + 1).toString('base64');
    const err = await env.err('import.preview', { fileName: 'big.xlsx', base64: tooBig });
    assert.equal(err.code, 'VALIDATION');
    assert.match(err.message, /too large \(maximum 30 MB\)/);
    // Exactly 30 MB is within the limit: it gets past the size check and fails only as "not a workbook".
    const atLimit = await env.err('import.preview', { fileName: 'big.xlsx', base64: Buffer.alloc(MB30).toString('base64') });
    assert.equal(atLimit.code, 'IMPORT_INVALID');
  });

  test('the new data actions are remotable', () => {
    for (const name of ['reports.excel', 'reports.logExport', 'reports.html', 'import.preview']) {
      const def = router.actions[name];
      assert.ok(def, `${name} is registered`);
      assert.ok(!def.local && !def.serverOnly, `${name} must run on the server for LAN clients`);
      assert.ok(router.REMOTE_ACTIONS.includes(name), `${name} is on the LAN allowlist`);
    }
    assert.equal(router.actions['import.preview'].access, router.ADMIN);
    assert.equal(router.actions['reports.excel'].access, router.USER);
  });
});

describe('Desktop actions in Offline and LAN client mode', () => {
  let env;
  let defs;
  let fake;
  let calls;
  const appPaths = {};

  /** ctx.call as the contract describes it: dispatch, return data, throw AppError on failure. */
  const serverCall = (token) => async (action, payload) => {
    calls.push(action);
    const r = await router.dispatch(action, payload, { token });
    if (!r.ok) throw new AppError(r.error.code, r.error.message, r.error.details);
    return r.data;
  };
  const clientCtx = (token = env.tokens.admin, extra = {}) => Object.assign({
    isClient: true, user: null, site: null, token, requestId: null, extra: {}, call: serverCall(token),
    get db() { throw new Error('ctx.db was used in LAN client mode'); }
  }, extra);
  const offlineCtx = (token = env.tokens.admin) => {
    const db = connection.get();
    const user = db.prepare(`SELECT * FROM users WHERE username = 'admin'`).get();
    return { isClient: false, db, user, site: 'CANTEEN', token, requestId: null, extra: {}, call: serverCall(token) };
  };
  const run = (name, ctx, p = {}) => defs[name].fn(ctx, p);
  const rejectsWith = (promiseOrFn, code) => assert.rejects(async () => (typeof promiseOrFn === 'function' ? promiseOrFn() : promiseOrFn), (e) => e.code === code);
  const auditCount = (action) => env.db().prepare('SELECT COUNT(*) c FROM audit_log WHERE action = ?').get(action).c;

  before(async () => {
    env = await createEnv();
    await env.initial([{ name: 'Rice', qty: 20, price: 50 }]);
    Object.assign(appPaths, { userData: env.dir, dbPath: env.dbPath, backupsDir: path.join(env.dir, 'backups') });
    defs = {};
    const fakeRouter = { register: (name, def) => { defs[name] = def; } };
    fake = fakeElectron(env.dir);
    registerDesktopActions(fakeRouter, {
      paths: appPaths, appVersion: '9.9.9-test', getMainWindow: () => null, relaunchAfterRestore: () => {}, electron: fake.electron
    });
  });
  after(() => env.close());
  beforeEach(() => {
    calls = [];
    fake.state.savePath = null;
    fake.state.openPaths = [];
  });

  test('action flags: dialogs are local, backups are server-only, delete stays remotable', () => {
    for (const n of ['app.info', 'reports.exportPdf', 'reports.exportExcel', 'reports.print', 'files.reveal', 'import.chooseFile']) {
      assert.equal(defs[n].local, true, `${n} local`);
      assert.ok(!defs[n].serverOnly, `${n} not serverOnly`);
    }
    for (const n of Object.keys(defs).filter((k) => k.startsWith('backup.'))) {
      assert.equal(defs[n].serverOnly, true, `${n} serverOnly`);
      assert.equal(defs[n].clientMessage, 'Backups are made on the server PC.');
    }
    for (const n of ['inventory.delete', 'inventory.deleteAll']) {
      assert.ok(!defs[n].local && !defs[n].serverOnly, `${n} remotable`);
      assert.ok(router.REMOTE_ACTIONS.includes(n), `${n} on the LAN allowlist`);
    }
  });

  test('client: PDF export gets the HTML from the server, renders and saves locally, audits on the server', async () => {
    const out = path.join(env.dir, 'client-report.pdf');
    fake.state.savePath = out;
    const before = auditCount('EXPORT_PDF');
    const res = await run('reports.exportPdf', clientCtx(), Object.assign({ contents: 'full' }, DEC));
    assert.deepEqual(res, { file: out });
    assert.deepEqual(calls, ['reports.html', 'reports.logExport']);
    assert.equal(path.basename(fake.rec.save.at(-1).defaultPath), 'Canteen_Inventory_Full_December_2026.pdf');
    assert.match(fake.rec.loaded.at(-1), /Inventory Report/);
    assert.equal(fs.readFileSync(out, 'utf8'), '%PDF-fake');
    assert.ok(!fs.existsSync(fake.rec.tmpFile), 'temporary HTML removed');
    assert.equal(fake.rec.windows, fake.rec.destroyed, 'hidden window destroyed');
    assert.equal(auditCount('EXPORT_PDF'), before + 1);
  });

  /** A client ctx whose "server" answers `action` with `answer` (a malicious or broken server). */
  const serverSays = (action, answer) => Object.assign(clientCtx(), {
    call: async (a, pl) => { calls.push(a); return a === action ? answer : serverCall(env.tokens.admin)(a, pl); }
  });
  const goodWorkbook = () => importBook();

  test('M1: the hidden report window has its own session that allows only its temporary file', async () => {
    fake.state.savePath = path.join(env.dir, 'm1.pdf');
    await run('reports.exportPdf', clientCtx(), DEC);
    assert.equal(fake.rec.partitions.at(-1), desktop.REPORT_PARTITION);
    assert.equal(fake.rec.tmpAllowed.at(-1), true, 'the report file itself loads');
    const tmpUrl = pathToFileURL(fake.rec.tmpFile).href;
    assert.equal(fake.allows(tmpUrl), false, 'not allowed any more once the render is done');
    for (const url of [
      'file://attacker-pc/share/logo.png', 'file://192.168.1.66/c$/x.css', 'file:////attacker/share/x.png',
      'file://localhost/C:/Windows/win.ini', pathToFileURL(env.dbPath).href, 'file:///C:/Windows/win.ini',
      'https://example.invalid/x.png', 'http://192.168.1.10:4500/rg/hello', 'blob:file:///abc', 'chrome://gpu'
    ]) assert.equal(fake.allows(url), false, url);
    assert.equal(fake.allows('data:image/png;base64,iVBORw0KGgo='), true);
  });

  test('M1: report HTML from the server is rendered with the report CSP first', async () => {
    const evil = '<html><head><title>x</title></head><body><img src="file://attacker/share/a.png"><link rel="stylesheet" href="file:///C:/Windows/win.ini"></body></html>';
    fake.state.savePath = path.join(env.dir, 'm1-evil.pdf');
    await run('reports.exportPdf', serverSays('reports.html', { html: evil, fileStem: 'x' }), DEC);
    assert.ok(fake.rec.loaded.at(-1).startsWith(report.REPORT_CSP), 'CSP is the very first thing');
    assert.ok(fake.rec.loaded.at(-1).endsWith(evil));
    await run('reports.print', serverSays('reports.html', { html: `<!DOCTYPE html>${evil}` }), DEC);
    assert.ok(fake.rec.loaded.at(-1).startsWith(`<!DOCTYPE html>${report.REPORT_CSP}<html>`), 'after the doctype, so no quirks mode');
    // The real report: identical apart from the inserted tag.
    const real = (await env.ok('reports.html', DEC)).html;
    fake.state.savePath = path.join(env.dir, 'm1-real.pdf');
    await run('reports.exportPdf', clientCtx(), DEC);
    assert.ok(fake.rec.loaded.at(-1).startsWith(`<!DOCTYPE html>${report.REPORT_CSP}`));
    assert.equal(fake.rec.loaded.at(-1).replace(report.REPORT_CSP, ''), real, 'only the CSP tag was added');
    for (const bad of [null, {}, { html: 42 }, { html: '' }]) {
      await rejectsWith(run('reports.exportPdf', serverSays('reports.html', bad), DEC), 'INVALID_RESPONSE');
    }
  });

  test('M1: withReportCsp puts the policy before anything that can load', () => {
    const csp = report.REPORT_CSP;
    assert.equal(report.withReportCsp('<p>x</p>'), `${csp}<p>x</p>`);
    assert.equal(report.withReportCsp('<!doctype html><html>'), `<!doctype html>${csp}<html>`);
    assert.equal(report.withReportCsp('\uFEFF  <!DOCTYPE html >\n<html>'), `\uFEFF  <!DOCTYPE html >${csp}\n<html>`);
    assert.equal(report.withReportCsp('<img src=x><!DOCTYPE html>'), `${csp}<img src=x><!DOCTYPE html>`);
    assert.equal(report.withReportCsp(undefined), csp);
    assert.match(csp, /default-src 'none'; style-src 'unsafe-inline'; img-src data:;/);
  });

  test('M2: the Excel file name from the server is sanitized and forced to .xlsx', async () => {
    const base64 = goodWorkbook().toString('base64');
    const cases = [
      ['..\\..\\Windows\\System32\\evil.bat', 'evil.bat.xlsx'],
      ['C:/Users/Public/Startup/run.xlsx', 'run.xlsx'],
      ['a<b>:c"d|e?f*g.xlsx', 'a_b__c_d_e_f_g.xlsx'],
      ['CON', '_CON.xlsx'], ['nul.xlsx', '_nul.xlsx'], ['report. . .', 'report.xlsx'],
      ['', 'Inventory_Report.xlsx'], [null, 'Inventory_Report.xlsx'], ['x\u0000y\u001F.xlsx', 'x_y_.xlsx'],
      ['A'.repeat(400), `${'A'.repeat(150)}.xlsx`]
    ];
    for (const [fileName, expected] of cases) {
      await run('reports.exportExcel', serverSays('reports.excel', { fileName, base64 }), DEC);
      const def = fake.rec.save.at(-1).defaultPath;
      assert.equal(path.basename(def), expected, JSON.stringify(fileName));
      assert.equal(path.dirname(def), env.dir, 'stays in the export folder');
    }
  });

  test('M2: the workbook bytes must be a sane .xlsx (ZIP) or nothing is saved', async () => {
    const out = path.join(env.dir, 'm2-bad.xlsx');
    fake.state.savePath = out;
    const dialogs = fake.rec.save.length;
    const html = Buffer.from('<html><script>alert(1)</script></html>').toString('base64');
    for (const base64 of [html, '', undefined, 42, Buffer.from('PK\u0001\u0002 not a local header').toString('base64'), 'UEsDBA==']) {
      await rejectsWith(run('reports.exportExcel', serverSays('reports.excel', { fileName: 'r.xlsx', base64 }), DEC), 'INVALID_RESPONSE');
    }
    await rejectsWith(run('reports.exportExcel', serverSays('reports.excel', null), DEC), 'INVALID_RESPONSE');
    assert.equal(fake.rec.save.length, dialogs, 'checked before the save dialog');
    assert.ok(!fs.existsSync(out));
    assert.throws(() => desktop.decodeWorkbook('A'.repeat(Math.ceil((80 * 1024 * 1024) / 3) * 4 + 4)), (e) => e.code === 'INVALID_RESPONSE');
    assert.equal(desktop.decodeWorkbook(goodWorkbook().toString('base64')).subarray(0, 4).toString('hex'), '504b0304');
  });

  test('M2: a save path without the extension gets .xlsx / .pdf', async () => {
    fake.state.savePath = path.join(env.dir, 'no-ext-workbook');
    const x = await run('reports.exportExcel', clientCtx(), DEC);
    assert.equal(x.file, path.join(env.dir, 'no-ext-workbook.xlsx'));
    assert.ok(fs.existsSync(x.file));
    fake.state.savePath = path.join(env.dir, 'no-ext-report.txt');
    const p = await run('reports.exportPdf', clientCtx(), DEC);
    assert.equal(p.file, path.join(env.dir, 'no-ext-report.txt.pdf'));
    fake.state.savePath = path.join(env.dir, 'UPPER.PDF');
    assert.equal((await run('reports.exportPdf', clientCtx(), DEC)).file, path.join(env.dir, 'UPPER.PDF'));
    assert.equal(desktop.withExt('a.XLSX', '.xlsx'), 'a.XLSX');
  });

  test('M2: the PDF file stem from the server is sanitized too', async () => {
    const html = (await env.ok('reports.html', DEC)).html;
    await run('reports.exportPdf', serverSays('reports.html', { html, fileStem: '..\\..\\evil:stream' }), DEC);
    assert.equal(path.basename(fake.rec.save.at(-1).defaultPath), 'evil_stream.pdf');
    await run('reports.exportPdf', serverSays('reports.html', { html, fileStem: 'LPT1' }), DEC);
    assert.equal(path.basename(fake.rec.save.at(-1).defaultPath), '_LPT1.pdf');
    assert.equal(desktop.clientFileName('x.pdf', '.pdf'), 'x.pdf');
  });

  test('client: a cancelled PDF export writes and audits nothing', async () => {
    const before = auditCount('EXPORT_PDF');
    assert.deepEqual(await run('reports.exportPdf', clientCtx(), DEC), { canceled: true });
    assert.deepEqual(calls, ['reports.html']);
    assert.equal(auditCount('EXPORT_PDF'), before);
  });

  test('client: Excel export saves the server-built workbook under the server-built name', async () => {
    const out = path.join(env.dir, 'client-report.xlsx');
    fake.state.savePath = out;
    const before = auditCount('EXPORT_EXCEL');
    const res = await run('reports.exportExcel', clientCtx(), DEC);
    assert.deepEqual(res, { file: out });
    assert.deepEqual(calls, ['reports.excel', 'reports.logExport']);
    assert.equal(path.basename(fake.rec.save.at(-1).defaultPath), 'Canteen_Inventory_Summary_December_2026.xlsx');
    assert.deepEqual(XLSX.read(fs.readFileSync(out), { type: 'buffer' }).SheetNames, ['Monthly Inventory Summary']);
    assert.equal(auditCount('EXPORT_EXCEL'), before + 1);
  });

  test('client: a bad period is reported before the save dialog opens', async () => {
    const dialogs = fake.rec.save.length;
    await rejectsWith(run('reports.exportExcel', clientCtx(), { mode: 'range', from: '2026-12-10', to: '2026-12-01' }), 'VALIDATION');
    await rejectsWith(run('reports.exportPdf', clientCtx(), { contents: 'nope' }), 'VALIDATION');
    assert.equal(fake.rec.save.length, dialogs);
  });

  test('client: the export still succeeds when the audit call fails', async () => {
    const out = path.join(env.dir, 'no-audit.pdf');
    fake.state.savePath = out;
    const ctx = clientCtx();
    const real = ctx.call;
    ctx.call = (action, payload) => (action === 'reports.logExport' ? Promise.reject(new AppError('SERVER_UNREACHABLE', 'gone')) : real(action, payload));
    const warn = console.warn;
    console.warn = () => {};
    try {
      assert.deepEqual(await run('reports.exportPdf', ctx, DEC), { file: out });
    } finally {
      console.warn = warn;
    }
    assert.ok(fs.existsSync(out));
  });

  test('client: print renders the server HTML locally', async () => {
    const printed = fake.rec.printed;
    assert.deepEqual(await run('reports.print', clientCtx(), DEC), { printed: true });
    assert.deepEqual(calls, ['reports.html']);
    assert.equal(fake.rec.printed, printed + 1);
    assert.match(fake.rec.loaded.at(-1), /Monthly Summary/);
  });

  test('client: the last export folder is remembered for the session without a local database', async () => {
    const dir = fs.mkdtempSync(path.join(env.dir, 'exports-'));
    fake.state.savePath = path.join(dir, 'a.pdf');
    await run('reports.exportPdf', clientCtx(), DEC);
    fake.state.savePath = null;
    await run('reports.exportPdf', clientCtx(), DEC);
    assert.equal(path.dirname(fake.rec.save.at(-1).defaultPath), dir);
  });

  test('offline: the export folder is saved in the local database', async () => {
    const dir = fs.mkdtempSync(path.join(env.dir, 'offline-'));
    fake.state.savePath = path.join(dir, 'b.xlsx');
    await run('reports.exportExcel', offlineCtx(), DEC);
    const saved = env.db().prepare(`SELECT setting_value v FROM settings WHERE setting_id = '_LAST_EXPORT_DIR'`).get();
    assert.equal(saved.v, dir);
  });

  test('client: import.chooseFile reads the file locally and previews it on the server', async () => {
    const file = path.join(env.dir, 'Client Opening.xlsx');
    fs.writeFileSync(file, importBook(['Client Item']));
    fake.state.openPaths = [file];
    const prev = await run('import.chooseFile', clientCtx());
    assert.deepEqual(calls, ['import.preview']);
    assert.equal(prev.fileName, 'Client Opening.xlsx');
    assert.equal(prev.summary.toImport, 1);
  });

  test('client: import.chooseFile refuses a file over 30 MB without sending it', async () => {
    const file = path.join(env.dir, 'huge.xlsx');
    fs.writeFileSync(file, '');
    fs.truncateSync(file, MB30 + 1);
    fake.state.openPaths = [file];
    await rejectsWith(run('import.chooseFile', clientCtx()), 'VALIDATION');
    assert.deepEqual(calls, []);
    fs.unlinkSync(file);
  });

  test('client: a cancelled file choice sends nothing', async () => {
    assert.deepEqual(await run('import.chooseFile', clientCtx()), { canceled: true });
    assert.deepEqual(calls, []);
  });

  test('client: the server enforces the admin role on the import preview', async () => {
    const file = path.join(env.dir, 'staff.xlsx');
    fs.writeFileSync(file, importBook(['Staff Item']));
    fake.state.openPaths = [file];
    await rejectsWith(run('import.chooseFile', clientCtx(env.tokens.staff)), 'FORBIDDEN');
  });

  test('app.info reports the mode; a client shows no local database paths', async () => {
    const c = await run('app.info', clientCtx());
    assert.equal(c.mode, 'client');
    assert.equal(c.version, '9.9.9-test');
    assert.equal(c.dbPath, null);
    assert.equal(c.backupsDir, null);
    assert.equal(c.schemaVersion, null);
    const o = await run('app.info', offlineCtx());
    assert.equal(o.mode, 'offline');
    assert.equal(o.dbPath, env.dbPath);
    assert.ok(Number.isInteger(o.schemaVersion) && o.schemaVersion >= 3);
  });

  test('client: backup actions run by mistake on a client refuse without touching a database', async () => {
    const dialogs = fake.rec.save.length + fake.rec.open.length;
    const backups = Object.keys(defs).filter((k) => k.startsWith('backup.'));
    assert.equal(backups.length, 6);
    for (const n of backups) {
      await rejectsWith(() => run(n, clientCtx(), { file: 'x.csbak', confirm: 'RESTORE' }), 'NOT_AVAILABLE_ON_CLIENT');
    }
    assert.equal(fake.rec.save.length + fake.rec.open.length, dialogs, 'no dialog opened');
    assert.deepEqual(fake.rec.opened, [], 'no folder opened');
  });

  test('offline: backups still work for the admin on this PC', async () => {
    const info = await run('backup.info', offlineCtx());
    assert.equal(info.appVersion, '9.9.9-test');
    const res = await run('backup.now', offlineCtx(), { toBackupsFolder: true });
    assert.ok(fs.existsSync(res.file));
    assert.equal(path.dirname(res.file), appPaths.backupsDir);
  });

  test('client: a misrouted delete fails clearly instead of touching a database', async () => {
    await rejectsWith(() => run('inventory.delete', clientCtx(), { itemId: 'ITM-00001' }), 'NOT_AVAILABLE_ON_CLIENT');
    await rejectsWith(() => run('inventory.deleteAll', clientCtx(), { site: 'CANTEEN' }), 'NOT_AVAILABLE_ON_CLIENT');
  });

  test('files.reveal is local and only shows exported files', async () => {
    const f = path.join(env.dir, 'client-report.pdf');
    fs.writeFileSync(f, 'x');
    assert.deepEqual(await run('files.reveal', clientCtx(), { file: f }), { ok: true });
    assert.equal(fake.rec.revealed.at(-1), f);
    await rejectsWith(() => run('files.reveal', clientCtx(), { file: env.dbPath }), 'FORBIDDEN');
  });
});

describe('LAN client through the router (client router -> this router as the server)', () => {
  const IP = '192.168.1.20';
  const wire = (x) => (x === undefined ? x : JSON.parse(JSON.stringify(x))); // what the HTTPS hop does to payloads
  let env;
  let client;
  let srv;
  let cli;
  let serverPaths;
  let clientPaths;
  const cliCall = (action, payload = {}, token = env.tokens.admin) => client.dispatch(action, payload, { token });
  const remoteCall = (action, payload = {}, token = env.tokens.admin) => router.dispatch(action, payload, { token, remote: { ip: IP } });
  const lastAudit = (action) => env.db().prepare('SELECT * FROM audit_log WHERE action = ? ORDER BY log_id DESC LIMIT 1').get(action);

  before(async () => {
    env = await createEnv();
    await env.initial([{ name: 'Rice', qty: 20, price: 50 }, { name: 'Salt', qty: 5, price: 20 }]);
    serverPaths = { userData: path.join(env.dir, 'server'), dbPath: env.dbPath, backupsDir: path.join(env.dir, 'server-backups') };
    clientPaths = { userData: path.join(env.dir, 'client'), dbPath: path.join(env.dir, 'client', 'canteen.db'), backupsDir: path.join(env.dir, 'client', 'backups') };
    srv = fakeElectron(env.dir);
    cli = fakeElectron(env.dir);
    const common = { appVersion: '9.9.9-test', getMainWindow: () => null, relaunchAfterRestore: () => {} };
    registerDesktopActions(router, Object.assign({ paths: serverPaths, electron: srv.electron }, common));
    client = router.createRouter();
    registerDesktopActions(client, Object.assign({ paths: clientPaths, electron: cli.electron }, common));
    client.setTransport({
      isClient: true,
      forward: async (action, payload, token) => wire(await router.dispatch(action, wire(payload), { token, remote: { ip: IP } }))
    });
  });
  after(() => env.close());
  beforeEach(() => {
    cli.state.savePath = null;
    cli.state.openPaths = [];
  });

  test('PDF export on a client: saved on the client, audited on the server with the client IP', async () => {
    const out = path.join(env.dir, 'lan.pdf');
    cli.state.savePath = out;
    const res = await cliCall('reports.exportPdf', DEC);
    assert.ok(res.ok, JSON.stringify(res.error));
    assert.equal(res.data.file, out);
    assert.equal(fs.readFileSync(out, 'utf8'), '%PDF-fake');
    assert.equal(path.basename(cli.rec.save.at(-1).defaultPath), 'Canteen_Inventory_Summary_December_2026.pdf');
    assert.equal(srv.rec.save.length, 0, 'no dialog on the server PC');
    const a = lastAudit('EXPORT_PDF');
    assert.equal(a.details, `[LAN ${IP}] file: lan.pdf`, 'only the file name reaches the server');
    assert.match(a.user, /\(admin\)/);
  });

  test('Excel export on a client: the base64 workbook survives the JSON hop', async () => {
    const out = path.join(env.dir, 'lan.xlsx');
    cli.state.savePath = out;
    const res = await cliCall('reports.exportExcel', Object.assign({ contents: 'full' }, DEC), env.tokens.staff);
    assert.ok(res.ok, JSON.stringify(res.error));
    const wb = XLSX.read(fs.readFileSync(out), { type: 'buffer' });
    assert.equal(wb.SheetNames.length, 8);
    assert.match(JSON.stringify(XLSX.utils.sheet_to_json(wb.Sheets['Item Masterlist'], { header: 1 })), /Salt/);
    assert.equal(lastAudit('EXPORT_EXCEL').details, `[LAN ${IP}] file: lan.xlsx`);
  });

  test('print on a client renders the server report locally', async () => {
    const res = await cliCall('reports.print', DEC);
    assert.deepEqual(res, { ok: true, data: { printed: true } });
    assert.equal(srv.rec.printed, 0);
  });

  test('import on a client: file read locally, previewed and committed on the server', async () => {
    const file = path.join(env.dir, 'lan-import.xlsx');
    fs.writeFileSync(file, importBook(['LAN Beans']));
    cli.state.openPaths = [file];
    const staff = await cliCall('import.chooseFile', {}, env.tokens.staff);
    assert.equal(staff.error.code, 'FORBIDDEN');
    const prev = await cliCall('import.chooseFile');
    assert.ok(prev.ok, JSON.stringify(prev.error));
    assert.equal(prev.data.fileName, 'lan-import.xlsx');
    const commit = await cliCall('import.commit', { requestId: env.rid(), token: prev.data.token, cutoverDate: '2026-12-01', supplierId: env.supplierId });
    assert.ok(commit.ok, JSON.stringify(commit.error));
    assert.equal(env.db().prepare(`SELECT COUNT(*) c FROM items WHERE item_name = 'LAN Beans'`).get().c, 1, 'the item is in the server database');
  });

  test('backups on a client: NOT_AVAILABLE_ON_CLIENT with the backup message, nothing opened', async () => {
    const dialogs = cli.rec.save.length + cli.rec.open.length;
    for (const n of ['backup.info', 'backup.now', 'backup.chooseRestore', 'backup.inspect', 'backup.restore', 'backup.openFolder']) {
      const res = await cliCall(n, { toBackupsFolder: true, file: 'x.csbak', confirm: 'RESTORE' });
      assert.equal(res.error.code, 'NOT_AVAILABLE_ON_CLIENT', n);
      assert.equal(res.error.message, 'Backups are made on the server PC.');
    }
    assert.equal(cli.rec.save.length + cli.rec.open.length, dialogs, 'no dialog opened on the client');
    assert.deepEqual(cli.rec.opened, [], 'no folder opened on the client');
    assert.ok(!fs.existsSync(clientPaths.backupsDir) && !fs.existsSync(serverPaths.backupsDir), 'no backup written anywhere');
  });

  test('over the network the server refuses backups and every local desktop action', async () => {
    for (const n of ['backup.info', 'backup.now', 'backup.restore', 'backup.openFolder', 'reports.exportPdf', 'reports.exportExcel', 'reports.print',
      'files.reveal', 'import.chooseFile', 'app.info']) {
      const res = await remoteCall(n, { toBackupsFolder: true, file: 'x.csbak', confirm: 'RESTORE' });
      assert.equal(res.error.code, 'NOT_AVAILABLE_REMOTELY', n);
    }
    assert.equal(srv.rec.save.length + srv.rec.open.length, 0, 'no dialog on the server PC');
  });

  test('permanent delete from a client runs on the server; its safety backup is in the server backups folder', async () => {
    const salt = (await env.itemByName('Salt')).item_id;
    const res = await cliCall('inventory.delete', { itemId: salt, confirm: salt });
    assert.ok(res.ok, JSON.stringify(res.error));
    assert.equal(res.data.deleted, 1);
    assert.equal(path.dirname(res.data.backup), serverPaths.backupsDir);
    assert.ok(fs.existsSync(res.data.backup));
    assert.ok(!fs.existsSync(clientPaths.backupsDir));
    assert.equal(env.db().prepare('SELECT COUNT(*) c FROM items WHERE item_id = ?').get(salt).c, 0);
  });

  test('app.info: client mode on the client, the saved mode on the server PC', async () => {
    const c = await cliCall('app.info');
    assert.equal(c.data.mode, 'client');
    assert.equal(c.data.dbPath, null);
    assert.equal(c.data.userData, clientPaths.userData);
    const offline = await router.dispatch('app.info', {}, { token: env.tokens.admin });
    assert.equal(offline.data.mode, 'offline');
    require('../../backend/net/config').save(serverPaths.userData, { mode: 'server' });
    const server = await router.dispatch('app.info', {}, { token: env.tokens.admin });
    assert.equal(server.data.mode, 'server');
    assert.equal(server.data.dbPath, env.dbPath);
  });
});

describe('M1: the app window may only load the app files', () => {
  const { createAppUrlCheck, requestAllowed } = require('../../electron/app-url');
  const frontend = path.join(__dirname, '..', '..', 'frontend');
  const isAppUrl = createAppUrlCheck(frontend);
  const url = (p) => pathToFileURL(p).href;

  test('app files load; UNC, other local files and network URLs do not', () => {
    for (const u of [url(path.join(frontend, 'index.html')), url(path.join(frontend, 'vendor', 'bootstrap', 'x.css')), `${url(path.join(frontend, 'index.html'))}#/reports`]) {
      assert.equal(isAppUrl(u), true, u);
      assert.equal(requestAllowed(isAppUrl, u), true, u);
    }
    const unc = `file://attacker-pc/${url(path.join(frontend, 'index.html')).replace(/^file:\/\/\//, '')}`;
    for (const u of [
      unc, 'file://attacker/share/a.png', 'file:////attacker/share/a.png', 'file://192.168.1.66/c$/x', 'file://localhost/C:/x',
      url(path.join(frontend, '..', 'package.json')), url(`${frontend}-evil${path.sep}index.html`), url(path.join(frontend, '..', 'backend', 'x.js')),
      'file:///C:/Windows/win.ini', 'https://example.invalid/', 'http://127.0.0.1:4500/', 'chrome://gpu', 'not a url'
    ]) {
      assert.equal(isAppUrl(u), false, u);
      assert.equal(requestAllowed(isAppUrl, u), false, u);
    }
    for (const u of ['data:image/png;base64,AA==', 'blob:file:///x', 'devtools://devtools/bundled/x.html']) assert.equal(requestAllowed(isAppUrl, u), true, u);
  });

  test('main.js uses the checked rule for every request and navigation', () => {
    const main = fs.readFileSync(path.join(__dirname, '..', '..', 'electron', 'main.js'), 'utf8');
    assert.match(main, /onBeforeRequest\(\(details, cb\) => \{\s*const ok = requestAllowed\(isAppUrl, details\.url\);/);
    assert.match(main, /const isAppUrl = createAppUrlCheck\(FRONTEND_DIR\);/);
    assert.ok(!/\^\(file\|devtools\|data\|blob\):/.test(main), 'the old "any file: URL" rule is gone');
  });
});

describe('M4: sign-in failures from another PC count per (account, IP)', () => {
  const { ADMIN_PW, STAFF_PW } = require('../helpers');
  const A = '192.168.1.50';
  const B = '192.168.1.51';
  let env;
  const remoteLogin = (username, password, ip) => router.dispatch('auth.login', { username, password }, { remote: { ip } });
  const localLogin = (username, password) => router.dispatch('auth.login', { username, password }, {});
  const userRow = (u) => env.db().prepare('SELECT failed_attempts, locked_until FROM users WHERE username = ?').get(u);

  before(async () => {
    env = await createEnv();
    registerDesktopActions(router, {
      paths: { userData: env.dir, dbPath: env.dbPath, backupsDir: path.join(env.dir, 'backups') }, appVersion: '9.9.9-test',
      getMainWindow: () => null, relaunchAfterRestore: () => {}, electron: fakeElectron(env.dir).electron
    });
  });
  after(() => env.close());
  beforeEach(() => {
    auth.clearRemoteFailures();
    env.db().prepare('UPDATE users SET failed_attempts = 0, locked_until = NULL').run();
  });

  test('remote failures never touch the account and never say how many attempts are left', async () => {
    for (let i = 0; i < 4; i++) {
      const r = await remoteLogin('admin', 'wrong-pass-1', A);
      assert.equal(r.error.code, 'AUTH_FAILED');
      assert.equal(r.error.message, 'Invalid username or password.');
    }
    assert.deepEqual(userRow('admin'), { failed_attempts: 0, locked_until: null });
  });

  test('unknown and real usernames get identical answers, including the block', async () => {
    const real = [];
    const ghost = [];
    for (let i = 0; i < 6; i++) {
      real.push((await remoteLogin('admin', 'wrong-pass-1', A)).error);
      ghost.push((await remoteLogin('nobody-here', 'wrong-pass-1', A)).error);
    }
    assert.deepEqual(ghost, real);
    assert.deepEqual(real.map((e) => e.code), ['AUTH_FAILED', 'AUTH_FAILED', 'AUTH_FAILED', 'AUTH_FAILED', 'TOO_MANY_ATTEMPTS', 'TOO_MANY_ATTEMPTS']);
    assert.match(real[4].message, /^Too many failed attempts from this PC\. Try again in 15 minutes\.$/);
  });

  test('a blocked PC cannot lock anyone out of the server PC or other PCs', async () => {
    for (let i = 0; i < 5; i++) await remoteLogin('admin', 'wrong-pass-1', A);
    assert.equal((await remoteLogin('admin', ADMIN_PW, A)).error.code, 'TOO_MANY_ATTEMPTS', 'even the right password from the blocked PC');
    assert.ok((await localLogin('admin', ADMIN_PW)).ok, 'sign-in at the server PC still works');
    assert.ok((await remoteLogin('admin', ADMIN_PW, B)).ok, 'another PC still works');
    assert.ok((await remoteLogin('staff', STAFF_PW, A)).ok, 'other accounts from the same PC still work');
    assert.deepEqual(userRow('admin'), { failed_attempts: 0, locked_until: null });
    const blocked = env.db().prepare(`SELECT * FROM audit_log WHERE action = 'REMOTE_SIGNIN_BLOCKED' ORDER BY log_id DESC LIMIT 1`).get();
    assert.equal(blocked.details, `[LAN ${A}] 5 wrong passwords from this PC; blocked for 15 minutes`);
  });

  test('the block ends after 15 minutes; a success resets the count', async () => {
    for (let i = 0; i < 5; i++) await remoteLogin('admin', 'wrong-pass-1', A);
    const now = clock.now();
    clock.set(new Date(now.getTime() + 15 * 60 * 1000 + 1000));
    try {
      assert.ok((await remoteLogin('admin', ADMIN_PW, A)).ok);
      for (let i = 0; i < 4; i++) await remoteLogin('admin', 'wrong-pass-1', A);
      assert.ok((await remoteLogin('admin', ADMIN_PW, A)).ok, 'the count restarted after the success');
    } finally {
      clock.set(now);
    }
  });

  test('local sign-in keeps the account lockout and the attempts-left hint', async () => {
    const r = await localLogin('admin', 'wrong-pass-1');
    assert.match(r.error.message, /4 attempt\(s\) left/);
    assert.equal(userRow('admin').failed_attempts, 1);
    for (let i = 0; i < 4; i++) await localLogin('admin', 'wrong-pass-1');
    assert.ok(userRow('admin').locked_until, 'locked by local failures');
    // From another PC a wrong password does not reveal the lock; the right one does.
    const wrong = await remoteLogin('admin', 'wrong-pass-1', B);
    assert.deepEqual([wrong.error.code, wrong.error.message], ['AUTH_FAILED', 'Invalid username or password.']);
    assert.equal((await remoteLogin('admin', ADMIN_PW, B)).error.code, 'ACCOUNT_LOCKED');
  });

  test('deleteAll password check from another PC counts per (account, IP), not on the account', async () => {
    const token = (await remoteLogin('admin', ADMIN_PW, A)).data.token;
    const delAll = (password, remote) => router.dispatch('inventory.deleteAll',
      { site: 'CANTEEN', confirm: 'DELETE ALL CANTEEN', password, expectedCount: 0 }, Object.assign({ token }, remote ? { remote: { ip: A } } : {}));
    const codes = [];
    for (let i = 0; i < 6; i++) {
      const r = await delAll('wrong-pass-1', true);
      codes.push(r.error.code);
      if (r.error.code === 'AUTH_FAILED') assert.equal(r.error.message, 'The password is incorrect.');
    }
    assert.deepEqual(codes, ['AUTH_FAILED', 'AUTH_FAILED', 'AUTH_FAILED', 'AUTH_FAILED', 'TOO_MANY_ATTEMPTS', 'TOO_MANY_ATTEMPTS']);
    assert.deepEqual(userRow('admin'), { failed_attempts: 0, locked_until: null }, 'the account is not locked');
    assert.equal((await remoteLogin('admin', ADMIN_PW, A)).error.code, 'TOO_MANY_ATTEMPTS', 'same bucket as sign-in from that PC');
    assert.ok((await localLogin('admin', ADMIN_PW)).ok);
    // Locally the confirmation keeps its hint and the account counter.
    const local = await delAll('wrong-pass-1', false);
    assert.match(local.error.message, /attempt\(s\) left/);
    assert.equal(userRow('admin').failed_attempts, 1);
  });
});
