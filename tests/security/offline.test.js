'use strict';
/* Spec test 20: the app works with no network access and makes no external requests. */
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const root = path.join(__dirname, '..', '..');
const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => (d.isDirectory() ? walk(path.join(dir, d.name)) : [path.join(dir, d.name)]));

describe('Offline operation and security hardening', () => {
  test('renderer loads only bundled assets (no CDN, no remote fonts)', () => {
    const html = fs.readFileSync(path.join(root, 'frontend', 'index.html'), 'utf8');
    for (const m of html.matchAll(/(?:src|href)="([^"]+)"/g)) {
      assert.ok(!/^(https?:)?\/\//i.test(m[1]), `remote asset referenced: ${m[1]}`);
      assert.ok(fs.existsSync(path.join(root, 'frontend', m[1])), `missing bundled asset: ${m[1]}`);
    }
    const own = walk(path.join(root, 'frontend')).filter((f) => !f.includes(`${path.sep}vendor${path.sep}`) && /\.(html|js|css)$/.test(f));
    for (const f of own) assert.ok(!/https?:\/\//i.test(fs.readFileSync(f, 'utf8')), `URL found in ${path.relative(root, f)}`);
    const vendorCss = walk(path.join(root, 'frontend', 'vendor')).filter((f) => f.endsWith('.css'));
    for (const f of vendorCss) assert.ok(!/url\(\s*["']?(https?:)?\/\//i.test(fs.readFileSync(f, 'utf8')), `remote url() in ${f}`);
  });

  test('Content-Security-Policy blocks remote content', () => {
    const html = fs.readFileSync(path.join(root, 'frontend', 'index.html'), 'utf8');
    const csp = /Content-Security-Policy"\s+content="([^"]+)"/.exec(html)[1];
    assert.match(csp, /default-src 'self'/);
    assert.match(csp, /script-src 'self'(;|$)/);
    assert.match(csp, /connect-src 'none'/);
    assert.match(csp, /object-src 'none'/);
    assert.ok(!/unsafe-eval/.test(csp));
  });

  test('main process: isolation, sandbox, request blocking, no network modules', () => {
    const main = fs.readFileSync(path.join(root, 'electron', 'main.js'), 'utf8');
    assert.match(main, /contextIsolation: true/);
    assert.match(main, /nodeIntegration: false/);
    assert.match(main, /sandbox: true/);
    assert.match(main, /onBeforeRequest/);
    assert.match(main, /setWindowOpenHandler\(\(\) => \(\{ action: 'deny' \}\)\)/);
    assert.match(main, /will-navigate/);
    assert.match(main, /requestSingleInstanceLock/);
    const preload = fs.readFileSync(path.join(root, 'electron', 'preload.js'), 'utf8');
    assert.match(preload, /exposeInMainWorld\('api', Object\.freeze\(\{ call \}\)\)/);
    // LAN mode (ADR 0004): only backend/net/ may use network modules; the LAN server listens only in server mode
    // (tests/net/offline-no-listen.test.js). Nothing anywhere may use fetch() or dns. dgram (UDP) only in
    // backend/net/discovery.js (ADR 0005 discovery on UDP 4501, answered only while the LAN server runs).
    const netDir = path.join(root, 'backend', 'net') + path.sep;
    const discoveryFile = path.join(root, 'backend', 'net', 'discovery.js');
    for (const f of [...walk(path.join(root, 'backend')), ...walk(path.join(root, 'electron'))].filter((x) => x.endsWith('.js'))) {
      const src = fs.readFileSync(f, 'utf8');
      if (!f.startsWith(netDir)) assert.ok(!/require\(['"](node:)?(https?|net|dns|tls|dgram)['"]\)/.test(src), `network module required in ${f}`);
      else if (path.resolve(f) === path.resolve(discoveryFile)) assert.ok(!/require\(['"](node:)?dns['"]\)/.test(src), `unexpected network module in ${f}`);
      else assert.ok(!/require\(['"](node:)?(dns|dgram)['"]\)/.test(src), `unexpected network module in ${f}`);
      assert.ok(!/\bfetch\(/.test(src), `fetch() used in ${f}`);
    }
  });

  test('SQL is parameterized (no string-built queries with user input)', () => {
    for (const f of walk(path.join(root, 'backend', 'services'))) {
      const src = fs.readFileSync(f, 'utf8');
      // Interpolations inside SQL are limited to constants/whitelisted fragments; user values use ? or @named.
      for (const m of src.matchAll(/prepare\(`([^`]*)`\)/g)) {
        const interps = [...m[1].matchAll(/\$\{([^}]+)\}/g)].map((x) => x[1].trim());
        for (const i of interps) {
          assert.match(i, /^(SIGNED|ledger\.SIGNED|w|where\.length.*|TXN\.\w+|IN_TYPES\.join.*|OUT_TYPES\.join.*|sort|dir|itemId \? .*|opts\.itemId \? .*|FIFO_ORDER.*|onlyExpired.*)$/,
            `unexpected SQL interpolation "${i}" in ${path.basename(f)}`);
        }
      }
    }
  });

  test('legacy checkout UI smoke test (v1.2 source, opt-in)', {
    timeout: 300000,
    skip: !process.env.RUN_LEGACY_SOURCE_UI_SMOKE,
  }, (t) => {
    let electronPath = null;
    try { electronPath = require('electron'); } catch (e) { /* not installed */ }
    if (typeof electronPath !== 'string' || !fs.existsSync(electronPath)) { t.skip('Electron binary not installed'); return; }
    const shots = fs.mkdtempSync(path.join(require('os').tmpdir(), 'rginventory-shots-'));
    const env = Object.assign({}, process.env);
    delete env.ELECTRON_RUN_AS_NODE;
    const res = spawnSync(electronPath, [path.join(__dirname, '..', 'e2e', 'ui-smoke.js'), shots], { env, encoding: 'utf8', timeout: 280000 });
    const out = `${res.stdout}\n${res.stderr}`;
    assert.equal(res.status, 0, out.split('\n').filter((l) => /✖|problem|  - /.test(l)).join('\n') || out.slice(-2000));
    assert.match(out, /no network requests/);
    fs.rmSync(shots, { recursive: true, force: true });
  });
});
