'use strict';
/* Inventory adjustments (admin): modal form + adjustments page. */
(function () {
  const { h } = UI;

  const Adjustments = {
    async open(itemId, onDone) {
      if (!App.isAdmin()) { UI.toast('Adjustments require an administrator account.', 'warning'); return; }
      const items = await API.call('inventory.picker', { includeInactive: true });
      const types = App.constants.adjustmentTypes || [];
      const decOnly = App.constants.decreaseOnly || [];
      const maxDate = App.settings.ALLOW_FUTURE_DATES === 'TRUE' ? '' : UI.today();
      let requestId = UI.rid();
      let current = null;
      let batches = [];
      const m = UI.modal({
        size: 'lg', headerClass: 'op-adjust text-white rounded-top',
        title: '<i class="bi bi-sliders me-2"></i>Inventory adjustment',
        body: `<form id="adj-form" novalidate>
          <div class="row g-3">
            <div class="col-md-8"><label class="form-label req">Item</label><div><input class="form-control" id="adj-item" placeholder="Search item…"></div></div>
            <div class="col-md-4"><label class="form-label">Current quantity</label><div class="form-control bg-light fw-600" id="adj-cur">—</div></div>
            <div class="col-md-6"><label class="form-label req">Adjustment type</label><select class="form-select" name="adjustmentType" required><option value="">Choose…</option>${types.map((t) => `<option>${h(t)}</option>`).join('')}</select></div>
            <div class="col-md-6" id="adj-dir-wrap"><label class="form-label req">Direction</label><div class="btn-group w-100" role="group">
              <input type="radio" class="btn-check" name="direction" id="adj-dec" value="DECREASE" checked><label class="btn btn-outline-danger" for="adj-dec"><i class="bi bi-dash-circle me-1"></i>Decrease</label>
              <input type="radio" class="btn-check" name="direction" id="adj-inc" value="INCREASE"><label class="btn btn-outline-success" for="adj-inc"><i class="bi bi-plus-circle me-1"></i>Increase</label></div></div>
            <div class="col-md-4" id="adj-qty-wrap"><label class="form-label req">Quantity</label><input type="number" class="form-control" name="quantity" min="0.001" step="0.001"></div>
            <div class="col-md-4 d-none" id="adj-count-wrap"><label class="form-label req">Counted quantity</label><input type="number" class="form-control" name="countedQuantity" min="0" step="0.001"></div>
            <div class="col-md-4"><label class="form-label req">Date</label><input type="date" class="form-control" name="date" value="${UI.today()}" max="${maxDate}" required></div>
            <div class="col-md-4" id="adj-batch-wrap"><label class="form-label">Batch (optional)</label><select class="form-select" name="batchId"><option value="">Automatic (FIFO)</option></select></div>
            <div class="col-12"><div class="alert alert-light border small mb-0" id="adj-preview">Choose an item and type.</div></div>
            <div class="col-12"><label class="form-label req">Reason</label><textarea class="form-control" name="reason" rows="2" maxlength="300" required placeholder="Describe what happened (required for every adjustment)"></textarea></div>
            <div class="col-md-8"><label class="form-label">Remarks</label><input class="form-control" name="remarks" maxlength="250"></div>
            <div class="col-md-4"><label class="form-label">Recorded by</label><input class="form-control" value="${h(App.user.full_name)}" readonly></div>
          </div><button type="submit" class="d-none"></button></form>`,
        footer: '<button class="btn btn-light" data-bs-dismiss="modal">Cancel</button><button class="btn btn-op-adjust" id="adj-save"><i class="bi bi-check2-circle me-1"></i>Save adjustment</button>'
      });
      const form = m.el.querySelector('#adj-form');
      const f = (n) => form.querySelector(`[name=${n}]`);
      const typeSel = f('adjustmentType');
      const update = () => {
        const type = typeSel.value;
        const isCount = type === 'Physical Count Correction';
        const forcedDec = decOnly.includes(type);
        m.el.querySelector('#adj-dir-wrap').classList.toggle('d-none', isCount);
        m.el.querySelector('#adj-qty-wrap').classList.toggle('d-none', isCount);
        m.el.querySelector('#adj-count-wrap').classList.toggle('d-none', !isCount);
        m.el.querySelector('#adj-inc').disabled = forcedDec;
        if (forcedDec) m.el.querySelector('#adj-dec').checked = true;
        const dir = isCount ? null : form.querySelector('[name=direction]:checked').value;
        m.el.querySelector('#adj-batch-wrap').classList.toggle('d-none', isCount || dir === 'INCREASE');
        const dateV = f('date').value || UI.today();
        const bs = batches.filter((b) => b.remaining_quantity > 0 && b.purchase_date <= dateV && (type !== 'Expired' || (b.expiration_date && b.expiration_date < dateV)));
        const sel = f('batchId');
        const prev = sel.value;
        sel.innerHTML = `<option value="">${type === 'Expired' ? 'All expired batches (FIFO)' : 'Automatic (FIFO)'}</option>${bs.map((b) => `<option value="${h(b.batch_id)}" ${b.batch_id === prev ? 'selected' : ''}>${h(b.batch_id)} · ${UI.qty(b.remaining_quantity)} left · ${b.purchase_date}${b.expiration_date ? ` · exp ${b.expiration_date}` : ''}</option>`).join('')}`;
        const pv = m.el.querySelector('#adj-preview');
        if (!current) { pv.innerHTML = 'Choose an item.'; return; }
        if (!type) { pv.innerHTML = `Current balance: <strong>${UI.qty(current.available)} ${h(current.unit)}</strong>. Choose a type.`; return; }
        let diff;
        if (isCount) {
          const c = f('countedQuantity').value;
          if (c === '') { pv.innerHTML = `System balance <strong>${UI.qty(current.available)} ${h(current.unit)}</strong>. Enter the physically counted quantity; the difference is calculated automatically.`; return; }
          diff = UI.round3(Number(c) - current.available);
        } else {
          const q = Number(f('quantity').value) || 0;
          diff = dir === 'INCREASE' ? q : -q;
        }
        const next = UI.round3(current.available + diff);
        const expiredNote = type === 'Expired' ? ` <span class="text-muted">(expired stock available: ${UI.qty(bs.reduce((a, b) => a + b.remaining_quantity, 0))})</span>` : '';
        pv.innerHTML = diff === 0 ? '<span class="text-muted">No difference — nothing to adjust.</span>'
          : `${UI.qty(current.available)} ${diff > 0 ? '+' : '−'} <strong>${UI.qty(Math.abs(diff))}</strong> = <strong class="${next < 0 ? 'text-danger' : ''}">${UI.qty(next)} ${h(current.unit)}</strong>
            ${diff > 0 ? `<div class="small text-muted mt-1">An ADJUSTMENT batch will be created at the last known price (${UI.money(current.last_unit_price)}).</div>` : ''}${expiredNote}
            ${next < 0 ? '<div class="text-danger small">Inventory cannot go negative.</div>' : ''}`;
      };
      const pickItem = async (it) => {
        current = it;
        m.el.querySelector('#adj-cur').textContent = `${UI.qty(it.available)} ${it.unit}`;
        m.el.querySelector('#adj-item').value = it.item_name;
        const d = await API.call('inventory.details', { itemId: it.item_id }).catch(() => null);
        batches = d ? d.batches : [];
        update();
      };
      UI.picker(m.el.querySelector('#adj-item'), () => items, {
        sub: (i) => `${h(i.item_id)} · ${h(i.category_name)}`, right: (i) => `${UI.qty(i.available)} ${h(i.unit)}`,
        onSelect: (i) => { pickItem(i); typeSel.focus(); }, onInput: () => { current = null; m.el.querySelector('#adj-cur').textContent = '—'; update(); }
      });
      form.addEventListener('input', update);
      form.addEventListener('change', update);
      if (itemId) { const it = items.find((x) => x.item_id === itemId); if (it) await pickItem(it); }
      const save = () => UI.busy(m.el.querySelector('#adj-save'), async () => {
        if (!current) { m.el.querySelector('#adj-item').classList.add('is-invalid'); return; }
        if (!UI.requireFields(form)) return;
        const data = UI.formData(form);
        const isCount = data.adjustmentType === 'Physical Count Correction';
        if (isCount && f('countedQuantity').value === '') { f('countedQuantity').classList.add('is-invalid'); return; }
        if (!isCount && !(Number(data.quantity) > 0)) { f('quantity').classList.add('is-invalid'); return; }
        const okGo = await UI.confirm({
          title: 'Save adjustment?', okText: 'Save adjustment', okClass: 'btn-op-adjust',
          body: `<p><strong>${h(current.item_name)}</strong> · ${h(data.adjustmentType)}</p>${m.el.querySelector('#adj-preview').innerHTML}<p class="mt-2 mb-0 small"><strong>Reason:</strong> ${h(data.reason)}</p>`
        });
        if (!okGo) return;
        try {
          const payload = { requestId, itemId: current.item_id, adjustmentType: data.adjustmentType, date: data.date, reason: data.reason, remarks: data.remarks };
          if (isCount) payload.countedQuantity = data.countedQuantity;
          else { payload.direction = data.direction; payload.quantity = data.quantity; if (data.batchId) payload.batchId = data.batchId; }
          const res = await API.call('adjustments.submit', payload);
          requestId = UI.rid();
          m.close();
          App.changed();
          UI.toast(`${res.adjustmentId}: ${res.itemName} ${res.direction === 'INCREASE' ? '+' : '−'}${UI.qty(res.quantity)} ${res.unit}. New balance ${UI.qty(res.newBalance)} ${res.unit}.`);
          if (onDone) onDone(res);
        } catch (e) { UI.error(e); }
      });
      m.el.querySelector('#adj-save').onclick = save;
      form.addEventListener('submit', (e) => { e.preventDefault(); save(); });
    }
  };
  window.Adjustments = Adjustments;

  App.register('adjustments', {
    title: 'Inventory Adjustments', admin: true, usesPeriod: true,
    async render(el, params) {
      const { month, year } = App.period;
      const last = new Date(year, month, 0).getDate();
      const from = `${year}-${String(month).padStart(2, '0')}-01`;
      const to = `${year}-${String(month).padStart(2, '0')}-${last}`;
      const rows = await API.call('adjustments.list', { from, to });
      el.innerHTML = `
        <div class="op-header op-adjust"><i class="bi bi-sliders big"></i><div class="flex-grow-1"><h2>Inventory Adjustments</h2>
          <p>Spoiled, expired, damaged or lost stock and physical count corrections. Every adjustment needs a documented reason and creates a ledger transaction.</p></div>
          <button class="btn btn-light" id="adj-new"><i class="bi bi-plus-lg me-1"></i>New adjustment</button></div>
        <div class="panel"><div class="panel-h"><h3>Adjustments · ${UI.MONTHS[month - 1]} ${year}</h3><span class="small-muted">${rows.length} record(s)</span></div><div class="panel-b p0" id="adj-table"></div></div>`;
      UI.dataTable(el.querySelector('#adj-table'), [
        { key: 'date', label: 'Date', render: (r) => UI.date(r.date) },
        { key: 'adjustment_id', label: 'ID', render: (r) => `<span class="mono">${h(r.adjustment_id)}</span>` },
        { key: 'item_name', label: 'Item', render: (r) => `<a href="#" data-item="${h(r.item_id)}">${h(r.item_name)}</a>` },
        { key: 'adjustment_type', label: 'Type' },
        { key: 'direction', label: 'Direction', render: (r) => (r.direction === 'INCREASE' ? '<span class="text-success"><i class="bi bi-arrow-up"></i> Increase</span>' : '<span class="text-danger"><i class="bi bi-arrow-down"></i> Decrease</span>') },
        { key: 'quantity', label: 'Qty', num: true, render: (r) => UI.qtyUnit(r.quantity, r.unit) },
        { key: 'amount', label: 'Value', num: true, render: (r) => UI.money(r.amount) },
        { key: 'reason', label: 'Reason', render: (r) => `<span class="small">${h(r.reason)}</span>` },
        { key: 'batch_ids', label: 'Batches', render: (r) => `<span class="mono small">${h(r.batch_ids)}</span>` },
        { key: 'recorded_by', label: 'By' },
        { key: 'transaction_id', label: 'Txn', render: (r) => `<span class="mono small">${h(r.transaction_id)}</span>` }
      ], { rows, initialSort: 'date', initialDir: 'desc', empty: UI.emptyState('sliders', 'No adjustments this month') });
      el.querySelector('#adj-new').onclick = () => Adjustments.open(null, () => App.refresh());
      el.addEventListener('click', (e) => { const a = e.target.closest('[data-item]'); if (a) { e.preventDefault(); Shared.itemDetails(a.dataset.item); } });
      if (params.item) Adjustments.open(params.item, () => App.refresh());
    }
  });
})();
