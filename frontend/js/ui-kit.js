'use strict';
/* UI kit: formatting, toasts, modals, confirmations, data tables, item picker, badges. */
(function () {
  const h = (v) => String(v === null || v === undefined ? '' : v)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

  const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

  function cur() { return (window.App && App.settings && App.settings.CURRENCY_SYMBOL) || '₱'; }
  function money(n) {
    const v = Number(n || 0);
    return `${cur()}${v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  }
  function qty(n) {
    if (n === null || n === undefined || n === '') return '';
    return Number(n).toLocaleString('en-US', { maximumFractionDigits: 3 });
  }
  function qtyUnit(n, unit) { return `${qty(n)} <span class="text-muted">${h(unit || '')}</span>`; }
  function date(s) {
    if (!s) return '<span class="text-muted">—</span>';
    const p = String(s).slice(0, 10).split('-');
    if (p.length !== 3) return h(s);
    return `${MONTHS[Number(p[1]) - 1].slice(0, 3)} ${Number(p[2])}, ${p[0]}`;
  }
  function today() {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }
  function round3(n) { return Math.round((Number(n) + Number.EPSILON) * 1000) / 1000; }
  function round2(n) { return Math.round((Number(n) + Number.EPSILON) * 100) / 100; }
  function rid() {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID().replace(/-/g, '');
    return `r${Date.now()}${Math.random().toString(36).slice(2)}`;
  }
  function el(html) {
    const t = document.createElement('template');
    t.innerHTML = html.trim();
    return t.content.firstElementChild;
  }

  /* ---------------- toasts ---------------- */
  function toast(message, type = 'success', delay) {
    const icon = { success: 'check-circle-fill', error: 'exclamation-octagon-fill', warning: 'exclamation-triangle-fill', info: 'info-circle-fill' }[type] || 'info-circle-fill';
    const node = el(`<div class="toast t-${type}" role="alert" aria-live="assertive" aria-atomic="true">
      <div class="d-flex align-items-start p-3 gap-2"><i class="bi bi-${icon} mt-1"></i><div class="flex-grow-1">${h(message)}</div>
      <button type="button" class="btn-close ${type === 'warning' ? '' : 'btn-close-white'} ms-2" data-bs-dismiss="toast" aria-label="Close"></button></div></div>`);
    document.getElementById('toast-root').appendChild(node);
    const t = new bootstrap.Toast(node, { delay: delay || (type === 'error' ? 8000 : 4000) });
    node.addEventListener('hidden.bs.toast', () => node.remove());
    t.show();
  }
  function error(e) {
    console.error(e);
    toast(e && e.message ? e.message : String(e), 'error');
  }

  /* ---------------- modals ---------------- */
  function modal({ title, body, footer, size = '', onShow, static: isStatic = false, headerClass = '' }) {
    const titleId = `mt-${rid().slice(0, 12)}`; // the dialog is named by its title for screen readers
    const node = el(`<div class="modal fade" tabindex="-1" aria-hidden="true" aria-labelledby="${titleId}">
      <div class="modal-dialog modal-dialog-centered modal-dialog-scrollable ${size ? `modal-${size}` : ''}">
        <div class="modal-content">
          <div class="modal-header ${headerClass}"><h5 class="modal-title" id="${titleId}">${title}</h5><button type="button" class="btn-close" data-bs-dismiss="modal" aria-label="Close"></button></div>
          <div class="modal-body"></div>
          ${footer === false ? '' : `<div class="modal-footer">${footer || '<button class="btn btn-light" data-bs-dismiss="modal">Close</button>'}</div>`}
        </div></div></div>`);
    const bodyEl = node.querySelector('.modal-body');
    if (typeof body === 'string') bodyEl.innerHTML = body; else if (body) bodyEl.appendChild(body);
    document.getElementById('modal-root').appendChild(node);
    const m = new bootstrap.Modal(node, { backdrop: isStatic ? 'static' : true, keyboard: true });
    // Bootstrap ignores hide() while the show transition runs; remember the request instead.
    let shown = false;
    let pendingClose = false;
    node.addEventListener('hidden.bs.modal', () => { m.dispose(); node.remove(); });
    node.addEventListener('shown.bs.modal', () => {
      shown = true;
      if (pendingClose) { m.hide(); return; }
      const f = node.querySelector('[autofocus], .modal-body input:not([type=hidden]):not([readonly]):not([disabled]), .modal-body select, .modal-body textarea');
      if (f) f.focus();
      if (onShow) onShow(node);
    });
    m.show();
    const close = () => { if (shown) m.hide(); else pendingClose = true; };
    return { el: node, body: bodyEl, close, bs: m };
  }

  function confirm({ title = 'Please confirm', body = '', okText = 'Confirm', okClass = 'btn-primary', cancelText = 'Cancel', size = '' } = {}) {
    return new Promise((resolve) => {
      let result = false;
      const mm = modal({
        title: h(title), body, size,
        footer: `<button class="btn btn-light" data-bs-dismiss="modal">${h(cancelText)}</button><button class="btn ${okClass}" data-ok>${h(okText)}</button>`
      });
      const ok = mm.el.querySelector('[data-ok]');
      ok.addEventListener('click', () => { result = true; mm.close(); });
      mm.el.addEventListener('shown.bs.modal', () => ok.focus());
      mm.el.addEventListener('hidden.bs.modal', () => resolve(result));
    });
  }

  /** Asks for a text value (e.g. a documented reason). Resolves null when cancelled. */
  function prompt({ title, label, okText = 'OK', okClass = 'btn-primary', minLength = 0, multiline = true, intro = '' }) {
    return new Promise((resolve) => {
      let value = null;
      const field = multiline ? '<textarea class="form-control" rows="3" maxlength="300" data-v></textarea>' : '<input class="form-control" maxlength="300" data-v>';
      const mm = modal({
        title: h(title),
        body: `${intro}<label class="form-label req">${h(label)}</label>${field}<div class="invalid-feedback">Please enter at least ${minLength} characters.</div>`,
        footer: `<button class="btn btn-light" data-bs-dismiss="modal">Cancel</button><button class="btn ${okClass}" data-ok>${h(okText)}</button>`
      });
      const input = mm.el.querySelector('[data-v]');
      const submit = () => {
        const v = input.value.trim();
        if (v.length < Math.max(1, minLength)) { input.classList.add('is-invalid'); input.focus(); return; }
        value = v; mm.close();
      };
      mm.el.querySelector('[data-ok]').addEventListener('click', submit);
      if (!multiline) input.addEventListener('keydown', (e) => { if (e.key === 'Enter') submit(); });
      mm.el.addEventListener('hidden.bs.modal', () => resolve(value));
    });
  }

  /** Disables a button with a spinner while fn() runs. */
  async function busy(btn, fn) {
    if (!btn) return fn();
    if (btn.dataset.busy) return undefined;
    btn.dataset.busy = '1';
    const html = btn.innerHTML;
    btn.disabled = true;
    btn.innerHTML = `<span class="spinner-border spinner-border-sm me-1"></span>${btn.dataset.busyText || 'Working…'}`;
    try { return await fn(); } finally {
      btn.disabled = false; btn.innerHTML = html; delete btn.dataset.busy;
    }
  }

  /* ---------------- badges ---------------- */
  const STATUS_CLASS = {
    'IN STOCK': 's-instock', 'LOW STOCK': 's-low', 'OUT OF STOCK': 's-out', 'EXPIRING SOON': 's-expiring', EXPIRED: 's-expired',
    INACTIVE: 's-inactive', ACTIVE: 's-instock', OPEN: 's-open', CLOSED: 's-closed', DEPLETED: 's-inactive', OK: 's-instock',
    ADMIN: 's-closed', STAFF: 's-open', LOCKED: 's-out'
  };
  function badge(s) { return `<span class="sbadge ${STATUS_CLASS[s] || 's-inactive'}">${h(s)}</span>`; }
  function flags(list) { return (list || []).filter((f) => !(f === 'IN STOCK' && list.length > 1 && list.includes('LOW STOCK'))).map(badge).join(''); }

  const TXN_STYLE = {
    'INITIAL STOCK': ['t-initial', 'box-arrow-in-down'], 'ADDITIONAL STOCK': ['t-additional', 'plus-circle'],
    'NEW ITEM REGISTRATION': ['t-new', 'stars'], 'STOCK OUT': ['t-out', 'box-arrow-up'],
    'ADJUSTMENT IN': ['t-adjin', 'sliders'], 'ADJUSTMENT OUT': ['t-adjout', 'sliders'], 'MONTHLY CLOSING': ['t-closing', 'lock']
  };
  function txnPill(type) {
    const [c, i] = TXN_STYLE[type] || ['t-closing', 'dot'];
    return `<span class="txn-pill ${c}"><i class="bi bi-${i}"></i>${h(type)}</span>`;
  }

  function emptyState(icon, title, text = '', action = '') {
    return `<div class="empty-state"><i class="bi bi-${icon}"></i><div class="t">${h(title)}</div><div class="small">${text}</div>${action ? `<div class="mt-3">${action}</div>` : ''}</div>`;
  }
  function loading(text = 'Loading…') {
    return `<div class="loading-block"><div class="spinner-border spinner-border-sm text-success me-2"></div>${h(text)}</div>`;
  }

  /* ---------------- data table (client-side sort + pagination) ---------------- */
  /**
   * columns: [{ key, label, sortable=true, render(row) -> html, num, cls, value(row) -> sort value, footer }]
   * opts: { rows, pageSize, empty, initialSort, initialDir, rowClass(row), onRowClick(row), footerRow(rows) -> html }
   */
  function dataTable(container, columns, opts = {}) {
    const state = { rows: opts.rows || [], page: 1, size: opts.pageSize || 25, sort: opts.initialSort || null, dir: opts.initialDir || 'asc' };
    function sorted() {
      if (!state.sort) return state.rows;
      const col = columns.find((c) => c.key === state.sort);
      const getter = col && col.value ? col.value : (r) => r[state.sort];
      const m = state.dir === 'asc' ? 1 : -1;
      return state.rows.slice().sort((a, b) => {
        const x = getter(a); const y = getter(b);
        if (x === y) return 0;
        if (x === null || x === undefined || x === '') return 1;
        if (y === null || y === undefined || y === '') return -1;
        if (typeof x === 'number' && typeof y === 'number') return (x - y) * m;
        return String(x).localeCompare(String(y), undefined, { numeric: true }) * m;
      });
    }
    function render() {
      const all = sorted();
      const pages = Math.max(1, Math.ceil(all.length / state.size));
      if (state.page > pages) state.page = pages;
      const start = (state.page - 1) * state.size;
      const rows = all.slice(start, start + state.size);
      const head = columns.map((c) => {
        const sortable = c.sortable !== false;
        const isSorted = state.sort === c.key;
        const icon = sortable ? `<i class="bi bi-arrow-${isSorted && state.dir === 'desc' ? 'down' : 'up'} si"></i>` : '';
        return `<th class="${sortable ? 'sortable' : ''} ${isSorted ? 'sorted' : ''} ${c.num ? 'num' : ''} ${c.thCls || ''}" data-k="${h(c.key)}" ${sortable ? 'tabindex="0"' : ''}>${h(c.label)}${icon}</th>`;
      }).join('');
      const body = rows.length ? rows.map((r, i) => `<tr data-i="${start + i}" class="${opts.rowClass ? opts.rowClass(r) : ''}" ${opts.onRowClick ? 'style="cursor:pointer"' : ''}>${columns.map((c) => {
        const v = c.render ? c.render(r) : h(r[c.key]);
        return `<td class="${c.num ? 'num' : ''} ${c.cls || ''}">${v}</td>`;
      }).join('')}</tr>`).join('') : `<tr><td colspan="${columns.length}">${opts.empty || emptyState('inbox', 'No records found')}</td></tr>`;
      const foot = opts.footerRow && all.length ? `<tfoot>${opts.footerRow(all)}</tfoot>` : '';
      let pager = '';
      if (pages > 1) {
        const btn = (p, label, dis, act) => `<li class="page-item ${dis ? 'disabled' : ''} ${act ? 'active' : ''}"><button class="page-link" data-p="${p}">${label}</button></li>`;
        const items = [btn(state.page - 1, '‹', state.page === 1)];
        const win = [];
        for (let p = Math.max(1, state.page - 2); p <= Math.min(pages, state.page + 2); p++) win.push(p);
        if (win[0] > 1) { items.push(btn(1, '1')); if (win[0] > 2) items.push('<li class="page-item disabled"><span class="page-link">…</span></li>'); }
        win.forEach((p) => items.push(btn(p, p, false, p === state.page)));
        if (win[win.length - 1] < pages) { if (win[win.length - 1] < pages - 1) items.push('<li class="page-item disabled"><span class="page-link">…</span></li>'); items.push(btn(pages, pages)); }
        items.push(btn(state.page + 1, '›', state.page === pages));
        pager = `<ul class="pagination">${items.join('')}</ul>`;
      }
      container.innerHTML = `<div class="table-wrap"><table class="table table-sm align-middle"><thead><tr>${head}</tr></thead><tbody>${body}</tbody>${foot}</table></div>
        ${all.length ? `<div class="dt-foot"><div>Showing ${start + 1}–${Math.min(start + state.size, all.length)} of ${all.length}
          <select class="form-select form-select-sm d-inline-block w-auto ms-2" data-size>${[10, 25, 50, 100].map((s) => `<option ${s === state.size ? 'selected' : ''}>${s}</option>`).join('')}</select> per page</div>${pager}</div>` : ''}`;
    }
    container.addEventListener('click', (e) => {
      const th = e.target.closest('th.sortable');
      if (th) {
        const k = th.dataset.k;
        if (state.sort === k) state.dir = state.dir === 'asc' ? 'desc' : 'asc'; else { state.sort = k; state.dir = 'asc'; }
        render(); return;
      }
      const pb = e.target.closest('[data-p]');
      if (pb && !pb.parentElement.classList.contains('disabled')) { state.page = Number(pb.dataset.p); render(); return; }
      if (opts.onRowClick && !e.target.closest('button, a, input, select, .dropdown')) {
        const tr = e.target.closest('tbody tr[data-i]');
        if (tr) opts.onRowClick(sorted()[Number(tr.dataset.i)]);
      }
    });
    container.addEventListener('keydown', (e) => {
      const th = e.target.closest('th.sortable');
      if (th && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); th.click(); }
    });
    container.addEventListener('change', (e) => {
      if (e.target.matches('[data-size]')) { state.size = Number(e.target.value); state.page = 1; render(); }
    });
    render();
    return {
      setRows(rows) { state.rows = rows || []; render(); },
      rows: () => state.rows,
      refresh: render,
      resetPage() { state.page = 1; render(); }
    };
  }

  /* ---------------- searchable picker (keyboard: ↑ ↓ Enter Esc) ---------------- */
  /**
   * input: <input>; getItems(): array; opts: { label(item), sub(item) html, right(item) html, match(item, q), onSelect(item), max }
   */
  function picker(input, getItems, opts = {}) {
    const wrap = input.parentElement;
    wrap.classList.add('picker');
    let menu = null;
    let active = 0;
    let list = [];
    const label = opts.label || ((i) => i.item_name);
    const match = opts.match || ((i, q) => `${i.item_name} ${i.item_id} ${i.category_name || ''}`.toLowerCase().includes(q));
    function close() { if (menu) { menu.remove(); menu = null; } }
    function open() {
      const q = input.value.trim().toLowerCase();
      list = getItems().filter((i) => !q || match(i, q)).slice(0, opts.max || 50);
      close();
      menu = document.createElement('div');
      menu.className = 'picker-menu';
      menu.setAttribute('role', 'listbox');
      menu.innerHTML = list.length ? list.map((i, n) => `<div class="picker-item ${n === active ? 'active' : ''}" data-n="${n}" role="option">
          <div><div class="fw-600">${h(label(i))}</div>${opts.sub ? `<div class="pi-sub">${opts.sub(i)}</div>` : ''}</div>
          <div class="text-end small">${opts.right ? opts.right(i) : ''}</div></div>`).join('')
        : `<div class="picker-empty">${opts.emptyText || 'No matching items'}</div>`;
      wrap.appendChild(menu);
      menu.addEventListener('mousedown', (e) => {
        const it = e.target.closest('.picker-item');
        if (it) { e.preventDefault(); choose(Number(it.dataset.n)); }
      });
    }
    function highlight() {
      if (!menu) return;
      menu.querySelectorAll('.picker-item').forEach((n, i) => n.classList.toggle('active', i === active));
      const a = menu.querySelector('.picker-item.active');
      if (a) a.scrollIntoView({ block: 'nearest' });
    }
    function choose(n) {
      const it = list[n];
      if (!it) return;
      input.value = label(it);
      close();
      if (opts.onSelect) opts.onSelect(it);
    }
    input.setAttribute('autocomplete', 'off');
    input.addEventListener('input', () => { active = 0; open(); if (opts.onInput) opts.onInput(); });
    input.addEventListener('focus', () => { active = 0; open(); });
    input.addEventListener('blur', () => setTimeout(close, 120));
    input.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown') { e.preventDefault(); if (!menu) open(); active = Math.min(active + 1, list.length - 1); highlight(); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); active = Math.max(active - 1, 0); highlight(); }
      else if (e.key === 'Enter' && input.value.trim()) {
        if (!menu) open();
        if (list.length) { e.preventDefault(); e.stopPropagation(); choose(active); }
      }
      else if (e.key === 'Escape' && menu) { e.preventDefault(); e.stopPropagation(); close(); }
    });
    return { close, open };
  }

  /**
   * Copies text to the clipboard after a user click. The app denies web permissions, so
   * navigator.clipboard may be refused; fall back to a temporary selection. Resolves true/false.
   */
  async function copyText(text) {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) { await navigator.clipboard.writeText(String(text)); return true; }
    } catch (e) { /* fall back below */ }
    const ta = document.createElement('textarea');
    ta.value = String(text);
    ta.setAttribute('readonly', '');
    ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0';
    const prev = document.activeElement;
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
    ta.remove();
    if (prev && typeof prev.focus === 'function') prev.focus();
    return ok;
  }

  /** Certificate fingerprint in groups of four hex digits, e.g. "AB12 CD34 …". Returns escaped text. */
  function fingerprint(fp) {
    const hex = String(fp || '').replace(/[^0-9a-f]/gi, '').toUpperCase();
    if (!hex) return '<span class="text-muted">—</span>';
    if (hex.length < 16) return h(fp);
    return `<span class="fp">${hex.match(/.{1,4}/g).map((g) => `<span>${g}</span>`).join(' ')}</span>`;
  }

  /** Builds <option>s. */
  function options(list, valueKey, labelFn, selected, placeholder) {
    return (placeholder !== undefined ? `<option value="">${h(placeholder)}</option>` : '')
      + list.map((x) => `<option value="${h(x[valueKey])}" ${String(x[valueKey]) === String(selected) ? 'selected' : ''}>${h(labelFn(x))}</option>`).join('');
  }

  /** Reads named form fields into an object. */
  function formData(form) {
    const o = {};
    form.querySelectorAll('[name]').forEach((f) => {
      if (f.type === 'checkbox') o[f.name] = f.checked;
      else if (f.type === 'radio') { if (f.checked) o[f.name] = f.value; }
      else o[f.name] = f.value;
    });
    return o;
  }

  /** Marks required empty fields invalid. Returns true when valid. */
  function requireFields(root) {
    let ok = true;
    root.querySelectorAll('[required]').forEach((f) => {
      const bad = !String(f.value || '').trim();
      f.classList.toggle('is-invalid', bad);
      if (bad && ok) { f.focus(); ok = false; }
    });
    return ok;
  }

  window.UI = {
    h, MONTHS, money, qty, qtyUnit, date, today, round2, round3, rid, el, toast, error, modal, confirm, prompt, busy,
    badge, flags, txnPill, emptyState, loading, dataTable, picker, options, formData, requireFields, copyText, fingerprint
  };
})();
