'use strict';
/* Transaction ledger browser (server-side paging, append-only). */
(function () {
  const { h } = UI;

  App.register('transactions', {
    title: 'Transactions', usesPeriod: true,
    async render(el, params) {
      const types = (App.constants.txnTypes || []);
      const st = {
        mode: params.item ? 'all' : 'month', type: params.type || '', itemId: params.item || '', search: '', page: 1, pageSize: 25,
        sort: 'date', dir: 'desc', from: '', to: '', includeClosing: false
      };
      let itemName = '';
      if (st.itemId) {
        const d = await API.call('inventory.details', { itemId: st.itemId }).catch(() => null);
        itemName = d ? d.item.item_name : st.itemId;
      }
      el.innerHTML = `
        <div class="panel">
          <div class="panel-h">
            <div><h2>Transaction history</h2><div class="small-muted">Append-only ledger. Corrections are made through adjustments, never by editing history.</div></div>
          </div>
          <div class="panel-b border-bottom d-flex flex-wrap gap-2 align-items-end">
            <div><label class="form-label">Period</label><select class="form-select form-select-sm" id="tx-mode">
              <option value="month">${UI.MONTHS[App.period.month - 1]} ${App.period.year}</option><option value="range">Custom range</option><option value="all">All dates</option></select></div>
            <div class="d-none" id="tx-range"><label class="form-label">From – to</label><div class="d-flex gap-1"><input type="date" class="form-control form-control-sm" id="tx-from"><input type="date" class="form-control form-control-sm" id="tx-to"></div></div>
            <div><label class="form-label">Type</label><select class="form-select form-select-sm" id="tx-type"><option value="">All types</option>${types.map((t) => `<option ${t === st.type ? 'selected' : ''}>${h(t)}</option>`).join('')}</select></div>
            <div><label class="form-label">Search</label><input type="search" class="form-control form-control-sm" id="tx-q" placeholder="ID, item, ref, user, batch…" style="width:220px"></div>
            ${st.itemId ? `<div><label class="form-label">Item</label><div><span class="badge text-bg-light border p-2">${h(itemName)} <button class="btn-close ms-1" style="font-size:9px" id="tx-clear-item" aria-label="Clear item filter"></button></span></div></div>` : ''}
            <div class="form-check ms-2 mb-1"><input class="form-check-input" type="checkbox" id="tx-closing"><label class="form-check-label small" for="tx-closing">Show monthly closing rows</label></div>
          </div>
          <div class="panel-b p0" id="tx-table">${UI.loading()}</div>
        </div>`;
      const modeSel = el.querySelector('#tx-mode');
      modeSel.value = st.mode;
      const tableEl = el.querySelector('#tx-table');
      const cols = [
        ['date', 'Date'], ['transaction_id', 'Txn ID'], ['item_name', 'Item'], ['transaction_type', 'Type'], ['quantity', 'Qty'], ['amount', 'Value'],
        ['previous_balance', 'Prev.'], ['new_balance', 'New'], ['batch_ids', 'Batches'], ['reference_number', 'Ref #'], ['recorded_by', 'By'], ['remarks', 'Remarks']
      ];
      const sortable = ['date', 'transaction_id', 'item_name', 'transaction_type', 'quantity', 'amount'];
      async function load() {
        const p = { type: st.type, itemId: st.itemId, search: st.search, page: st.page, pageSize: st.pageSize, sort: st.sort, dir: st.dir, includeClosing: st.includeClosing };
        if (st.mode === 'month') { p.month = App.period.month; p.year = App.period.year; }
        if (st.mode === 'range') { p.from = st.from; p.to = st.to; }
        let res;
        try { res = await API.call('transactions.list', p); } catch (e) { tableEl.innerHTML = `<div class="alert alert-danger m-3">${h(e.message)}</div>`; return; }
        const pages = Math.max(1, Math.ceil(res.total / res.pageSize));
        tableEl.innerHTML = `<div class="table-wrap"><table class="table table-sm align-middle"><thead><tr>${cols.map(([k, l]) => `<th class="${sortable.includes(k) ? 'sortable' : ''} ${st.sort === k ? 'sorted' : ''} ${['quantity', 'amount', 'previous_balance', 'new_balance'].includes(k) ? 'num' : ''}" data-k="${k}">${l}${sortable.includes(k) ? `<i class="bi bi-arrow-${st.sort === k && st.dir === 'asc' ? 'up' : 'down'} si"></i>` : ''}</th>`).join('')}</tr></thead>
          <tbody>${res.rows.length ? res.rows.map((r) => `<tr>
            <td class="text-nowrap">${UI.date(r.date)}</td><td class="mono">${h(r.transaction_id)}</td>
            <td><a href="#" data-item="${h(r.item_id)}">${h(r.item_name)}</a></td><td>${UI.txnPill(r.transaction_type)}</td>
            <td class="num">${UI.qtyUnit(r.quantity, r.unit)}</td><td class="num">${r.amount ? UI.money(r.amount) : ''}</td>
            <td class="num">${UI.qty(r.previous_balance)}</td><td class="num fw-600">${UI.qty(r.new_balance)}</td>
            <td class="mono small">${h(r.batch_ids)}</td><td class="small">${h(r.reference_number)}</td><td class="small">${h(r.recorded_by)}</td>
            <td class="small" style="max-width:260px">${h(r.remarks)}<div class="text-muted" style="font-size:11px">${h(r.timestamp)}</div></td></tr>`).join('')
            : `<tr><td colspan="${cols.length}">${UI.emptyState('journal', 'No transactions match these filters')}</td></tr>`}</tbody></table></div>
          <div class="dt-foot"><div>${res.total ? `Showing ${(res.page - 1) * res.pageSize + 1}–${Math.min(res.page * res.pageSize, res.total)} of ${res.total}` : '0 records'}
            <select class="form-select form-select-sm d-inline-block w-auto ms-2" id="tx-size">${[25, 50, 100, 250].map((s) => `<option ${s === st.pageSize ? 'selected' : ''}>${s}</option>`).join('')}</select> per page</div>
            <div class="d-flex gap-1 align-items-center"><button class="btn btn-sm btn-light" data-pg="-1" ${res.page <= 1 ? 'disabled' : ''}>‹ Prev</button>
            <span class="px-2">Page ${res.page} of ${pages}</span><button class="btn btn-sm btn-light" data-pg="1" ${res.page >= pages ? 'disabled' : ''}>Next ›</button></div></div>`;
      }
      tableEl.addEventListener('click', (e) => {
        const th = e.target.closest('th.sortable');
        if (th) { if (st.sort === th.dataset.k) st.dir = st.dir === 'asc' ? 'desc' : 'asc'; else { st.sort = th.dataset.k; st.dir = 'desc'; } load(); return; }
        const pg = e.target.closest('[data-pg]');
        if (pg) { st.page += Number(pg.dataset.pg); load(); return; }
        const a = e.target.closest('[data-item]');
        if (a) { e.preventDefault(); Shared.itemDetails(a.dataset.item); }
      });
      tableEl.addEventListener('change', (e) => { if (e.target.id === 'tx-size') { st.pageSize = Number(e.target.value); st.page = 1; load(); } });
      modeSel.addEventListener('change', () => { st.mode = modeSel.value; el.querySelector('#tx-range').classList.toggle('d-none', st.mode !== 'range'); st.page = 1; load(); });
      el.querySelector('#tx-from').addEventListener('change', (e) => { st.from = e.target.value; st.page = 1; load(); });
      el.querySelector('#tx-to').addEventListener('change', (e) => { st.to = e.target.value; st.page = 1; load(); });
      el.querySelector('#tx-type').addEventListener('change', (e) => { st.type = e.target.value; st.page = 1; load(); });
      el.querySelector('#tx-closing').addEventListener('change', (e) => { st.includeClosing = e.target.checked; st.page = 1; load(); });
      let tm = null;
      el.querySelector('#tx-q').addEventListener('input', (e) => { clearTimeout(tm); tm = setTimeout(() => { st.search = e.target.value.trim(); st.page = 1; load(); }, 300); });
      const ci = el.querySelector('#tx-clear-item');
      if (ci) ci.onclick = () => App.go('transactions', st.type ? { type: st.type } : {});
      await load();
    }
  });
})();
