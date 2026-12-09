'use strict';
/*
 * LAN review fix M1, in real Electron: report HTML from a LAN server is rendered for PDF / print
 * with the report CSP first and in its own session, so it cannot load local or UNC files,
 * and the real report still renders exactly as before.
 */
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { createEnv } = require('../helpers');

describe('Report rendering is locked down (M1)', () => {
  let env;
  before(async () => {
    env = await createEnv();
    await env.initial([{ name: 'Rice', qty: 20, price: 50, min: 30 }, { name: 'Cooking Oil', qty: 5, price: 120, expiry: '2026-12-20' }]);
  });
  after(() => env.close());

  test('same PDF as before; local and UNC images are not loaded; other files are refused', { timeout: 120000 }, async (t) => {
    let electronPath = null;
    try { electronPath = require('electron'); } catch (e) { /* not installed */ }
    if (typeof electronPath !== 'string' || !fs.existsSync(electronPath)) { t.skip('Electron binary not installed'); return; }
    const html = (await env.ok('reports.html', { month: 12, year: 2026, contents: 'full' })).html;
    const htmlFile = path.join(env.dir, 'report.html');
    fs.writeFileSync(htmlFile, html);
    const childEnv = Object.assign({}, process.env);
    delete childEnv.ELECTRON_RUN_AS_NODE;
    const res = spawnSync(electronPath, [path.join(__dirname, '..', 'e2e', 'report-render.js'), htmlFile, env.dir], { env: childEnv, encoding: 'utf8', timeout: 110000 });
    const line = String(res.stdout).split('\n').find((l) => l.startsWith('RESULT '));
    assert.ok(line, `no result from Electron: ${res.stderr || res.stdout}`);
    const r = JSON.parse(line.slice(7));
    assert.deepEqual(r.errors, []);
    assert.equal(r.identical, true, `PDF differs: ${r.plainSize} vs ${r.protectedSize} bytes`);
    assert.equal(r.tempFileLoads, true);
    // The random 400x400 image is ~600 KB; with it blocked the PDF stays small.
    assert.ok(r.evilPlainSize > 300000, `control render should embed the image (${r.evilPlainSize} bytes)`);
    assert.ok(r.evilProtectedSize < 100000, `protected render must not embed it (${r.evilProtectedSize} bytes)`);
    assert.equal(r.otherFileBlocked, true);
  });
});
