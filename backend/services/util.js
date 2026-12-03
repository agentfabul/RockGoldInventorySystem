'use strict';
/**
 * Shared helpers: errors, clock, dates, numbers, validation and sequential IDs.
 * Every service uses these so validation rules are identical everywhere.
 */

class AppError extends Error {
  constructor(code, message, details) {
    super(message);
    this.name = 'AppError';
    this.code = code || 'ERROR';
    if (details !== undefined) this.details = details;
  }
}

function fail(code, message, details) {
  throw new AppError(code, message, details);
}

/* ------------------------------------------------------------------ clock */
// Tests may freeze "now" with clock.set(new Date(...)).
let fixedNow = null;
const clock = {
  now() { return fixedNow ? new Date(fixedNow.getTime()) : new Date(); },
  set(d) { fixedNow = d ? new Date(d) : null; },
  reset() { fixedNow = null; }
};

const pad = (n, w = 2) => String(n).padStart(w, '0');

function fmtDate(d) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
function fmtStamp(d) {
  return `${fmtDate(d)} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}
function today() { return fmtDate(clock.now()); }
function nowStamp() { return fmtStamp(clock.now()); }

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
function isValidDate(s) {
  if (typeof s !== 'string') return false;
  const m = DATE_RE.exec(s);
  if (!m) return false;
  const y = +m[1], mo = +m[2], d = +m[3];
  if (y < 2000 || y > 2100 || mo < 1 || mo > 12 || d < 1) return false;
  const dt = new Date(y, mo - 1, d);
  return dt.getFullYear() === y && dt.getMonth() === mo - 1 && dt.getDate() === d;
}

function addDays(dateStr, n) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return fmtDate(new Date(y, m - 1, d + n));
}

function daysBetween(a, b) {
  const [y1, m1, d1] = a.split('-').map(Number);
  const [y2, m2, d2] = b.split('-').map(Number);
  return Math.round((Date.UTC(y2, m2 - 1, d2) - Date.UTC(y1, m1 - 1, d1)) / 86400000);
}

const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August',
  'September', 'October', 'November', 'December'];

function monthRange(month, year) {
  month = Number(month); year = Number(year);
  if (!(month >= 1 && month <= 12) || !(year >= 2000 && year <= 2100)) fail('VALIDATION', 'Invalid month or year.');
  const last = new Date(year, month, 0).getDate();
  return {
    month, year,
    key: `${year}-${pad(month)}`,
    start: `${year}-${pad(month)}-01`,
    end: `${year}-${pad(month)}-${pad(last)}`,
    label: `${MONTH_NAMES[month - 1]} ${year}`,
    index: year * 12 + (month - 1)
  };
}

function monthOf(dateStr) {
  return { year: Number(dateStr.slice(0, 4)), month: Number(dateStr.slice(5, 7)) };
}

function shiftMonth(month, year, delta) {
  const idx = year * 12 + (month - 1) + delta;
  return { year: Math.floor(idx / 12), month: (idx % 12) + 1 };
}

/* ---------------------------------------------------------------- numbers */
function round(n, dp = 3) {
  const f = Math.pow(10, dp);
  const v = Math.round((Number(n) + Number.EPSILON * Math.sign(n || 0)) * f) / f;
  return Object.is(v, -0) ? 0 : v;
}
const r3 = (n) => round(n, 3);
const r2 = (n) => round(n, 2);
const r4 = (n) => round(n, 4);

function decimals(n) {
  const s = String(n);
  if (/e-/i.test(s)) return 99;
  const i = s.indexOf('.');
  return i === -1 ? 0 : s.length - i - 1;
}

/* ------------------------------------------------------------- validation */
// Strips control characters and trims; enforces a maximum length.
function str(v, max, opts = {}) {
  const label = opts.label || 'Value';
  let s = v === null || v === undefined ? '' : String(v);
  s = s.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim();
  if (!opts.multiline) s = s.replace(/\s+/g, ' ');
  if (opts.required && !s) fail('VALIDATION', `${label} is required.`);
  if (s.length > max) fail('VALIDATION', `${label} must be at most ${max} characters.`);
  return s;
}

function qty(v, label = 'Quantity', opts = {}) {
  const n = typeof v === 'string' ? Number(v.trim()) : Number(v);
  if (v === '' || v === null || v === undefined || !Number.isFinite(n)) fail('VALIDATION', `${label} must be a number.`);
  if (opts.allowZero ? n < 0 : n <= 0) fail('VALIDATION', `${label} must be ${opts.allowZero ? 'zero or greater' : 'greater than zero'}.`);
  if (decimals(n) > 3) fail('VALIDATION', `${label} can have at most 3 decimal places.`);
  if (n > 1e9) fail('VALIDATION', `${label} is too large.`);
  return r3(n);
}

function money(v, label = 'Unit price') {
  const n = typeof v === 'string' ? Number(v.trim()) : Number(v);
  if (v === '' || v === null || v === undefined || !Number.isFinite(n)) fail('VALIDATION', `${label} must be a number.`);
  if (n < 0) fail('VALIDATION', `${label} cannot be negative.`);
  if (decimals(n) > 4) fail('VALIDATION', `${label} can have at most 4 decimal places.`);
  if (n > 1e9) fail('VALIDATION', `${label} is too large.`);
  return r4(n);
}

function date(v, label = 'Date', opts = {}) {
  const s = v === null || v === undefined ? '' : String(v).trim();
  if (!s) {
    if (opts.optional) return null;
    fail('VALIDATION', `${label} is required.`);
  }
  if (!isValidDate(s)) fail('VALIDATION', `${label} must be a valid date (YYYY-MM-DD).`);
  if (opts.noFuture && s > today()) fail('VALIDATION', `${label} cannot be in the future.`);
  return s;
}

function intIn(v, min, max, label) {
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) fail('VALIDATION', `${label} must be a whole number between ${min} and ${max}.`);
  return n;
}

function oneOf(v, list, label) {
  if (!list.includes(v)) fail('VALIDATION', `${label} must be one of: ${list.join(', ')}.`);
  return v;
}

function email(v, label = 'Email') {
  const s = str(v, 120, { label });
  if (s && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s)) fail('VALIDATION', `${label} is not a valid email address.`);
  return s;
}

/* ------------------------------------------------------------ item names */
// Key used for case/spacing-insensitive uniqueness.
function nameKey(name) {
  return String(name || '').toLowerCase().replace(/\s+/g, ' ').trim();
}
// Looser key for similarity comparisons (alphanumerics only).
function looseKey(name) {
  return String(name || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
}
function singular(s) {
  if (s.length > 4 && s.endsWith('ies')) return s.slice(0, -3) + 'y';
  if (s.length > 4 && /(ches|shes|sses|xes|zes|oes)$/.test(s)) return s.slice(0, -2);
  if (s.length > 3 && s.endsWith('s') && !s.endsWith('ss')) return s.slice(0, -1);
  return s;
}
function levenshtein(a, b) {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length];
}
/** True when two different names are similar enough to warrant confirmation. */
function similarNames(a, b) {
  const x = looseKey(a), y = looseKey(b);
  if (!x || !y) return false;
  if (x === y) return true;
  // Word-level singular/plural ("Eggs" vs "Egg", "Fresh Tomatoes" vs "Fresh Tomato")
  const sw = (n) => nameKey(n).split(/[^a-z0-9]+/).filter(Boolean).map(singular).join('');
  if (sw(a) === sw(b)) return true;
  if (singular(x) === singular(y)) return true;
  const short = x.length <= y.length ? x : y;
  const long = x.length <= y.length ? y : x;
  if (short.length >= 3 && long.includes(short)) return true;
  const d = levenshtein(x, y);
  if (short.length >= 4 && d <= 1) return true;
  if (short.length >= 8 && d <= 2) return true;
  return false;
}

/* ------------------------------------------------------------------- IDs */
const ID_FORMATS = {
  ITM: 5, BAT: 6, TXN: 7, PUR: 6, PDT: 7, ADJ: 6, SUP: 3, CAT: 3, USR: 3
};
/** Sequential readable ID, generated inside the caller's transaction. */
function nextId(db, prefix) {
  const width = ID_FORMATS[prefix];
  if (!width) fail('INTERNAL', `Unknown ID prefix ${prefix}`);
  db.prepare('INSERT OR IGNORE INTO sequences(name, value) VALUES (?, 0)').run(prefix);
  const row = db.prepare('UPDATE sequences SET value = value + 1 WHERE name = ? RETURNING value').get(prefix);
  return `${prefix}-${pad(row.value, width)}`;
}

module.exports = {
  AppError, fail, clock, pad, fmtDate, fmtStamp, today, nowStamp, isValidDate, addDays, daysBetween,
  MONTH_NAMES, monthRange, monthOf, shiftMonth, round, r2, r3, r4, decimals,
  str, qty, money, date, intIn, oneOf, email, nameKey, looseKey, singular, levenshtein, similarNames, nextId
};
