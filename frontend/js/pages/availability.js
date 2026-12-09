'use strict';
/* Item availability search: instant search + status filter chips + cards. Admins can also permanently delete items. */
(function () {
  const { h } = UI;
  const FILTERS = [['ALL', 'All'], ['AVAILABLE', 'Available'], ['LOW', 'Low Stock'], ['OUT', 'Out of Stock'], ['EXPIRING', 'Expiring Soon'], ['EXPIRED', 'Expired']];
  const FLAG = { AVAILABLE: 'IN STOCK', LOW: 'LOW STOCK', OUT: 'OUT OF STOCK', EXPIRING: 'EXPIRING SOON', EXPIRED: 'EXPIRED' };
  const DELETE_ALL_PHRASE = 'DELETE ALL';

  let state = null;

  function card(r) {
    const pct = r.minimum_stock > 0 ? Math.min(100, Math.round((r.available / (r.minimum_stock * 3)) * 100)) : (r.available > 0 ? 100 : 0);
    const color = r.flags.includes('OUT OF STOCK') ? 'var(--c-out)' : r.flags.includes('LOW STOCK') ? 'var(--c-additional)' : 'var(--forest)';
    const del = state.admin ? `<button type="button" class="btn btn-sm av-del" data-del="${h(r.item_id)}" title="Delete permanently" aria-label="Permanently delete ${h(r.item_name)}"><i class="bi bi-trash"></i></button>` : '';
    return `<div class="col-xxl-3 col-xl-4 col-md-6"><div class="avail-card" data-item="${h(r.item_id)}" tabindex="0">
      <div class="d-flex justify-content-between align-items-start gap-2"><div class="min-w-0"><div class="fw-bold text-truncate">${h(r.item_name)}</div><div class="small-muted">${h(r.item_id)} · ${h(r.category_name)}</div></div>
        <div class="d-flex align-items-start gap-1"><div class="text-end">${UI.flags(r.flags)}</div>${del}</div></div>
      <div class="qty">${UI.qty(r.available)} <small>${h(r.unit)}</small></div>
      <div class="stock-bar" title="Relative to 3× minimum stock"><span style="width:${pct}%;background:${color}"></span></div>
      <dl class="mt-1"><dt>Minimum stock</dt><dd>${UI.qty(r.minimum_stock)} ${h(r.unit)}</dd>
        <dt>Last purchase</dt><dd>${UI.date(r.last_purchase)}</dd><dt>${App.t('Last consumption')}</dt><dd>${UI.date(r.last_consumption)}</dd>
        <dt>Nearest expiry</dt><dd>${r.nearest_expiry ? `${UI.date(r.nearest_expiry)}${r.days_to_expiry !== null ? ` <span class="${r.days_to_expiry < 0 ? 'text-danger' : r.days_to_expiry <= 7 ? 'text-warning-emphasis' : 'text-muted'}">(${r.days_to_expiry < 0 ? `${-r.days_to_expiry} d ago` : `${r.days_to_expiry} d`})</span>` : ''}` : '<span class="text-muted">—</span>'}</dd></dl>
    </div></div>`;
  }

  function draw() {
    const q = state.q.toLowerCase();
    const base = state.items.filter((r) => !q || `${r.item_name} ${r.item_id} ${r.category_name}`.toLowerCase().includes(q));
    const counts = {};
    FILTERS.forEach(([k]) => { counts[k] = k === 'ALL' ? base.length : base.filter((r) => r.flags.includes(FLAG[k])).length; });
    const list = state.filter === 'ALL' ? base : base.filter((r) => r.flags.includes(FLAG[state.filter]));
    state.el.querySelector('#av-chips').innerHTML = FILTERS.map(([k, l]) => `<button class="chip ${state.filter === k ? 'active' : ''}" data-f="${k}">${l}<span class="cnt">${counts[k]}</span></button>`).join('');
    state.el.querySelector('#av-grid').innerHTML = list.length ? list.map(card).join('')
      : `<div class="col-12">${UI.emptyState('search', state.items.length ? 'No matching items' : 'No items registered yet', state.items.length ? 'Try another search or filter.' : 'Register items with Initial Stock or New Item.')}</div>`;
  }

  /** Reloads the cards after a delete, keeping the search and filter. */
  async function reload() {
    if (!state) return;
    const { el } = state;
    try {
      const data = await API.call('inventory.availability', {});
      if (!state || state.el !== el) return; // the user left the page meanwhile
      state.items = data.items;
      draw();
      el.querySelector('#av-q').focus();
    } catch (e) { UI.error(e); }
  }

  const backupName = (file) => (file ? String(file).split(/[\\/]/).pop() : '');

  const INLINE_ERRORS = ['VALIDATION', 'AUTH_FAILED', 'ACCOUNT_LOCKED', 'TOO_MANY_ATTEMPTS'];
  const AUDIT_NOTE =(what) => `<p class="small mb-2">Closed months and past reports will no longer include ${what}; the audit log keeps a record of the deletion.</p>`;

  /**
   * Danger modal that only enables its button once the user types `phrase` exactly
   * (and, with askPassword, also enters their password).
   * run(typed, password) performs the delete and returns { deleted, backup }; done(result) runs after success.
   * The password is read from the field only at submit time and is never stored or logged; the field is
   * cleared after a failed attempt and when the modal closes. The backend checks everything again.
   */
  function typedConfirm({ title, body, phrase, okText, askPassword = false, run, done }) {
    const m = UI.modal({
      title: `<i class="bi bi-exclamation-octagon-fill me-2"></i>${h(title)}`,
      headerClass: 'bg-danger text-white', static: true,
      body: `${body}
        <div class="alert alert-danger small py-2 mb-2 d-none" role="alert" data-err></div>
        <label class="form-label req mt-2" for="del-confirm">Type <span class="mono user-select-all">${h(phrase)}</span> to confirm</label>
        <input class="form-control mono" id="del-confirm" autocomplete="off" spellcheck="false" maxlength="60">
        ${askPassword ? `<label class="form-label req mt-3" for="del-password">Your password</label>
        <input class="form-control" type="password" id="del-password" autocomplete="current-password" maxlength="200">` : ''}`,
      footer: `<button class="btn btn-light" data-bs-dismiss="modal">Cancel</button>
        <button class="btn btn-danger" data-ok disabled data-busy-text="Backing up and deleting…"><i class="bi bi-trash me-1"></i>${h(okText)}</button>`
    });
    m.el.querySelector('.modal-header .btn-close').classList.add('btn-close-white');
    const input = m.el.querySelector('#del-confirm');
    const pw = m.el.querySelector('#del-password');
    const ok = m.el.querySelector('[data-ok]');
    const err = m.el.querySelector('[data-err]');
    const ready = () => input.value.trim() === phrase && (!pw || pw.value.length > 0);
    const update = () => { ok.disabled = !ready(); };
    const showError = (msg) => { err.textContent = msg; err.classList.toggle('d-none', !msg); };
    const submit = () => {
      if (!ready() || ok.dataset.busy) return;
      showError('');
      UI.busy(ok, async () => {
        try {
          const r = await run(input.value.trim(), pw ? pw.value : undefined);
          m.close();
          done(r);
        } catch (e) {
          if (pw) pw.value = '';
          // Wrong password (AUTH_FAILED), locked account, changed item list, wrong phrase (VALIDATION):
          // explain inside the modal and let the user retry or cancel.
          if (INLINE_ERRORS.includes(e.code)) {
            showError(e.message);
            (pw || input).focus();
          } else UI.error(e);
        }
      }).then(update); // busy() re-enables the button; keep it gated on the fields
    };
    [input, pw].filter(Boolean).forEach((f) => {
      f.addEventListener('input', update);
      f.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); submit(); } });
    });
    ok.addEventListener('click', submit);
    m.el.addEventListener('hide.bs.modal', () => { if (pw) pw.value = ''; });
  }

  function deleteItem(itemId) {
    const it = state.items.find((r) => r.item_id === itemId);
    if (!it) return;
    typedConfirm({
      title: 'Delete item permanently',
      phrase: it.item_id,
      okText: 'Delete item',
      body: `<p>Permanently delete <strong>${h(it.item_name)}</strong> (<span class="mono">${h(it.item_id)}</span>)?
        This removes the item and all its stock history from this ${h(App.t('canteen'))}. A backup is taken first.</p>
        ${AUDIT_NOTE('this item')}
        <div class="alert alert-danger small py-2 mb-2"><i class="bi bi-exclamation-triangle-fill me-1"></i>This cannot be undone from this screen. To get the item back you would restore the backup.</div>`,
      run: (typed) => API.call('inventory.delete', { itemId: it.item_id, confirm: typed }),
      done: (r) => {
        const file = backupName(r.backup);
        UI.toast(`Deleted ${it.item_name} (${it.item_id})${r.deleted > 1 ? ` and ${r.deleted - 1} other item(s)` : ''}.${file ? ` Backup: ${file}` : ''}`, 'success', 9000);
        Shared.clearCache();
        App.changed();
        reload();
      }
    });
  }

  async function deleteAll(btn) {
    let all;
    // Count every item of this site, including inactive ones, because all of them are deleted.
    await UI.busy(btn, async () => {
      try { all = (await API.call('inventory.availability', { includeInactive: true })).items; } catch (e) { UI.error(e); }
    });
    if (!all) return;
    const where = App.t('canteen');
    if (!all.length) { UI.toast(`There are no ${where} items to delete.`, 'info'); return; }
    const inactive = all.filter((r) => r.item_status && r.item_status !== 'ACTIVE').length;
    const site = App.site; // fixed for this modal, even if the site switcher is used meanwhile
    const expectedCount = all.length;
    typedConfirm({
      title: `Delete all ${where} items`,
      phrase: `${DELETE_ALL_PHRASE} ${site}`, // DELETE ALL CANTEEN / DELETE ALL WAREHOUSE
      okText: `Delete ${all.length} item${all.length === 1 ? '' : 's'}`,
      askPassword: true,
      body: `<p>Permanently delete <strong>all ${all.length} item${all.length === 1 ? '' : 's'}</strong>${inactive ? ` (including ${inactive} inactive)` : ''} in <strong>${h(App.siteName())}</strong>?
        This removes every item and all stock history from this ${h(where)}. A backup is taken first.</p>
        <p class="small text-muted mb-2">The ${App.isWarehouse() ? 'canteen' : 'warehouse'} inventory is not affected.</p>
        ${AUDIT_NOTE('these items')}
        <div class="alert alert-danger small py-2 mb-2"><i class="bi bi-exclamation-triangle-fill me-1"></i>This cannot be undone from this screen. To get the items back you would restore the backup.</div>`,
      run: (typed, password) => API.call('inventory.deleteAll', { site, confirm: typed, password, expectedCount }),
      done: (r) => {
        const file = backupName(r.backup);
        UI.toast(`Deleted ${r.deleted} ${where} item${r.deleted === 1 ? '' : 's'}.${file ? ` Backup: ${file}` : ''}`, 'success', 9000);
        Shared.clearCache();
        App.changed();
        reload();
      }
    });
  }

  window.Availability = {
    setSearch(q) { if (state && App.current === 'availability') { state.q = q; state.el.querySelector('#av-q').value = q; draw(); } }
  };

  App.register('availability', {
    title: 'Item Availability',
    async render(el, params) {
      const data = await API.call('inventory.availability', {});
      const admin = App.isAdmin();
      state = { el, admin, items: data.items, q: params.q || '', filter: FILTERS.some(([k]) => k === params.f) ? params.f : 'ALL' };
      el.innerHTML = `
        <div class="panel mb-3"><div class="panel-b">
          <div class="d-flex gap-3 align-items-center flex-wrap">
            <div class="global-search flex-grow-1" style="max-width:520px"><i class="bi bi-search"></i><input type="search" class="form-control" id="av-q" placeholder="Search by item name, item ID or ${App.t('category')}" value="${h(state.q)}" style="width:100%"></div>
            <div class="chip-group" id="av-chips"></div>
            ${admin ? '<button type="button" class="btn btn-sm btn-outline-danger ms-auto" id="av-del-all" data-busy-text="Counting items…"><i class="bi bi-trash me-1"></i>Delete all items</button>' : ''}
          </div></div></div>
        <div class="row g-3" id="av-grid"></div>`;
      const qIn = el.querySelector('#av-q');
      qIn.addEventListener('input', () => { state.q = qIn.value.trim(); draw(); document.getElementById('g-search').value = state.q; });
      el.querySelector('#av-chips').addEventListener('click', (e) => { const c = e.target.closest('[data-f]'); if (c) { state.filter = c.dataset.f; draw(); } });
      const grid = el.querySelector('#av-grid');
      grid.addEventListener('click', (e) => {
        const d = e.target.closest('[data-del]');
        if (d) { e.stopPropagation(); if (state.admin) deleteItem(d.dataset.del); return; } // never also open the details
        const c = e.target.closest('[data-item]');
        if (c) Shared.itemDetails(c.dataset.item);
      });
      grid.addEventListener('keydown', (e) => {
        if (e.target.closest('[data-del]')) return; // Enter on the trash button clicks it; don't open the details too
        const c = e.target.closest('[data-item]');
        if (c && e.key === 'Enter') Shared.itemDetails(c.dataset.item);
      });
      if (admin) el.querySelector('#av-del-all').addEventListener('click', (e) => deleteAll(e.currentTarget));
      draw();
      if (!params.q) setTimeout(() => qIn.focus(), 30);
      return () => { state = null; };
    }
  });
})();
