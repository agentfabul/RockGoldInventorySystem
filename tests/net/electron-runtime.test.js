'use strict';
/**
 * Runs the LAN tests again under Electron's own Node runtime (ELECTRON_RUN_AS_NODE), because the
 * shipped app uses Electron's BoringSSL, not Node's OpenSSL: certificate generation, the TLS server,
 * pinning and the whole client/server flow must work there too.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

test('LAN tests pass under Electron\'s Node (BoringSSL)', { timeout: 240000 }, (t) => {
  let electronPath = null;
  try { electronPath = require('electron'); } catch (e) { /* not installed */ }
  if (typeof electronPath !== 'string' || !fs.existsSync(electronPath)) { t.skip('Electron binary not installed'); return; }
  const env = Object.assign({}, process.env, { ELECTRON_RUN_AS_NODE: '1' });
  delete env.NODE_TEST_CONTEXT; // run as a normal top-level test run, not as a child of this runner
  const files = ['units.test.js', 'lan.test.js', 'pairing-units.test.js', 'pairing.test.js'].map((f) => path.join(__dirname, f));
  const res = spawnSync(electronPath, ['--test', '--test-concurrency=1', ...files], { env, encoding: 'utf8', timeout: 230000, cwd: path.join(__dirname, '..', '..') });
  const out = `${res.stdout}\n${res.stderr}`;
  const versions = spawnSync(electronPath, ['-p', 'JSON.stringify(process.versions)'], { env, encoding: 'utf8' });
  const v = JSON.parse(versions.stdout);
  assert.ok(v.electron, 'ran inside Electron');
  assert.equal(res.status, 0, out.split('\n').filter((l) => /✖|Error|expected|actual/.test(l)).join('\n') || out.slice(-3000));
  assert.match(out, /ℹ fail 0/);
});
