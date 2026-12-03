'use strict';
/**
 * Copies the front-end libraries from node_modules into frontend/vendor so the
 * app ships every asset locally (no CDN). Source maps are stripped.
 */
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const nm = (...p) => path.join(root, 'node_modules', ...p);
const out = (...p) => path.join(root, 'frontend', 'vendor', ...p);

const files = [
  [nm('bootstrap', 'dist', 'css', 'bootstrap.min.css'), out('bootstrap', 'bootstrap.min.css')],
  [nm('bootstrap', 'dist', 'js', 'bootstrap.bundle.min.js'), out('bootstrap', 'bootstrap.bundle.min.js')],
  [nm('bootstrap-icons', 'font', 'bootstrap-icons.min.css'), out('bootstrap-icons', 'bootstrap-icons.min.css')],
  [nm('bootstrap-icons', 'font', 'fonts', 'bootstrap-icons.woff2'), out('bootstrap-icons', 'fonts', 'bootstrap-icons.woff2')],
  [nm('bootstrap-icons', 'font', 'fonts', 'bootstrap-icons.woff'), out('bootstrap-icons', 'fonts', 'bootstrap-icons.woff')],
  [nm('chart.js', 'dist', 'chart.umd.min.js'), out('chartjs', 'chart.umd.min.js')]
];

for (const [src, dst] of files) {
  if (!fs.existsSync(src)) { console.warn(`[vendor] missing ${src} (run npm install)`); continue; }
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  let buf = fs.readFileSync(src);
  if (/\.(js|css)$/.test(dst)) buf = Buffer.from(buf.toString('utf8').replace(/\/[*/]# sourceMappingURL=.*$/gm, ''), 'utf8');
  fs.writeFileSync(dst, buf);
}
console.log('[vendor] front-end libraries copied to frontend/vendor');
