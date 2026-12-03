'use strict';
/* Item availability search: instant search + status filter chips + cards. */
(function () {
  const { h } = UI;
  const FILTERS = [['ALL', 'All'], ['AVAILABLE', 'Available'], ['LOW', 'Low Stock'], ['OUT', 'Out of Stock'], ['EXPIRING', 'Expiring Soon'], ['EXPIRED', 'Expired']];
  const FLAG = { AVAILABLE: 'IN STOCK', LOW: 'LOW STOCK', OUT: 'OUT OF STOCK', EXPIRING: 'EXPIRING SOON', EXPIRED: 'EXPIRED' };

  let state = null;

  function card(r) {
    const pct = r.minimum_stock > 0 ? Math.min(100, Math.round((r.available / (r.minimum_stock * 3)) * 100)) : (r.available > 0 ? 100 : 0);
    const color = r.flags.includes('OUT OF STOCK') ? 'var(--c-out)' : r.flags.includes('LOW STOCK') ? 'var(--c-additional)' : 'var(--forest)';
    return `<div class="col-xxl-3 col-xl-4 col-md-6"><div class="avail-card" data-item="${h(r.item_id)}" tabindex="0">
      <div class="d-flex justify-content-between align-items-start gap-2"><div class="min-w-0"><div class="fw-bold text-truncate">${h(r.item_name)}</div><div class="small-muted">${h(r.item_id)} · ${h(r.category_name)}</div></div><div class="text-end">${UI.flags(r.flags)}</div></div>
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

  window.Availability = {
    setSearch(q) { if (state && App.current === 'availability') { state.q = q; state.el.querySelector('#av-q').value = q; draw(); } }
  };

  App.register('availability', {
    title: 'Item Availability',
    async render(el, params) {
      const data = await API.call('inventory.availability', {});
      state = { el, items: data.items, q: params.q || '', filter: FILTERS.some(([k]) => k === params.f) ? params.f : 'ALL' };
      el.innerHTML = `
        <div class="panel mb-3"><div class="panel-b">
          <div class="d-flex gap-3 align-items-center flex-wrap">
            <div class="global-search flex-grow-1" style="max-width:520px"><i class="bi bi-search"></i><input type="search" class="form-control" id="av-q" placeholder="Search by item name, item ID or ${App.t('category')}" value="${h(state.q)}" style="width:100%"></div>
            <div class="chip-group" id="av-chips"></div>
          </div></div></div>
        <div class="row g-3" id="av-grid"></div>`;
      const qIn = el.querySelector('#av-q');
      qIn.addEventListener('input', () => { state.q = qIn.value.trim(); draw(); document.getElementById('g-search').value = state.q; });
      el.querySelector('#av-chips').addEventListener('click', (e) => { const c = e.target.closest('[data-f]'); if (c) { state.filter = c.dataset.f; draw(); } });
      el.querySelector('#av-grid').addEventListener('click', (e) => { const c = e.target.closest('[data-item]'); if (c) Shared.itemDetails(c.dataset.item); });
      el.querySelector('#av-grid').addEventListener('keydown', (e) => { const c = e.target.closest('[data-item]'); if (c && e.key === 'Enter') Shared.itemDetails(c.dataset.item); });
      draw();
      if (!params.q) setTimeout(() => qIn.focus(), 30);
      return () => { state = null; };
    }
  });
})();
