'use strict';
/* Stock Out (daily consumption): multi-line, FIFO, never below zero. */
(function () {
  const { h } = UI;

  App.register('stockout', {
    title: 'Stock Out',
    async render(el, params) {
      let requestId = UI.rid();
      const maxDate = App.settings.ALLOW_FUTURE_DATES === 'TRUE' ? '' : UI.today();
      let items = await API.call('inventory.picker', { date: UI.today() });
      const blockExpired = App.settings.BLOCK_EXPIRED_CONSUMPTION === 'TRUE';
      el.innerHTML = `
        <div class="op-header op-out"><i class="bi bi-box-arrow-up big"></i><div><h2>Stock Out · Daily Consumption</h2>
          <p>Record ingredients and supplies used. Stock is drawn from the oldest batch first (FIFO) and can never go below zero.${blockExpired ? ' Expired batches are excluded — discard them with an "Expired" adjustment.' : ''}</p></div></div>
        <form class="panel" id="so-form" novalidate>
          <div class="panel-b hdr"><div class="row g-3">
            <div class="col-md-3"><label class="form-label req">Consumption date</label><input type="date" class="form-control" name="consumptionDate" value="${UI.today()}" max="${maxDate}" required></div>
            <div class="col-md-5"><label class="form-label">Default purpose / usage</label><input class="form-control" name="purpose" maxlength="200" placeholder="e.g. Lunch service, Breakfast, Staff meal" list="so-purposes">
              <datalist id="so-purposes"><option>Breakfast service</option><option>Lunch service</option><option>Dinner service</option><option>Snacks / merienda</option><option>Staff meal</option><option>Catering order</option><option>Cleaning</option></datalist></div>
            <div class="col-md-4"><label class="form-label">Recorded by</label><input class="form-control" value="${h(App.user.full_name)}" readonly></div>
          </div></div>
          <div class="panel-b pt-0">
            <div class="table-wrap" style="overflow:visible"><table class="table lines-table align-top"><thead><tr>
              <th style="min-width:250px">Item *</th><th class="num" style="width:120px">Available</th><th style="width:130px">Qty consumed *</th><th style="width:70px">Unit</th>
              <th style="min-width:180px">Purpose / usage *</th><th style="min-width:150px">Remarks</th><th></th></tr></thead>
              <tbody id="so-lines"></tbody></table></div>
            <button type="button" class="btn btn-sm btn-outline-primary" id="so-add"><i class="bi bi-plus-lg me-1"></i>Add line</button>
          </div>
          <div class="form-foot"><div class="small-muted"><span id="so-count">0</span> line(s)</div>
            <div class="d-flex gap-2"><button type="button" class="btn btn-light" id="so-clear">Clear</button>
            <button type="submit" class="btn btn-op-out px-4"><i class="bi bi-check2-circle me-1"></i>Save Stock Out</button></div></div>
        </form>`;
      const form = el.querySelector('#so-form');
      const tbody = el.querySelector('#so-lines');
      const dateIn = form.querySelector('[name=consumptionDate]');

      const usedElsewhere = (itemId, exceptTr) => [...tbody.querySelectorAll('tr')].filter((tr) => tr !== exceptTr && tr.dataset.item === itemId)
        .reduce((a, tr) => a + (Number(tr.querySelector('[data-f=quantity]').value) || 0), 0);
      const recalc = () => {
        tbody.querySelectorAll('tr').forEach((tr) => {
          const it = items.find((x) => x.item_id === tr.dataset.item);
          const pv = tr.querySelector('[data-preview]');
          const qIn = tr.querySelector('[data-f=quantity]');
          if (!it) { pv.innerHTML = ''; return; }
          const avail = UI.round3(it.usable - usedElsewhere(it.item_id, tr));
          tr.querySelector('[data-cur]').innerHTML = `${UI.qty(Math.max(avail, 0))}${it.usable < it.available ? `<div class="small text-danger" title="Expired or not yet purchased on this date">${UI.qty(it.available - it.usable)} unusable</div>` : ''}`;
          const q = Number(qIn.value) || 0;
          const rem = UI.round3(avail - q);
          const bad = q > 0 && rem < 0;
          qIn.classList.toggle('is-invalid', bad);
          pv.innerHTML = bad ? `<span class="text-danger"><i class="bi bi-x-circle"></i> Only ${UI.qty(avail)} ${h(it.unit)} available</span>`
            : `${UI.qty(avail)} − <strong>${UI.qty(q)}</strong> = <strong class="${rem <= it.minimum_stock ? 'text-warning-emphasis' : 'text-forest'}">${UI.qty(rem)}</strong> ${h(it.unit)} remaining${q > 0 && rem <= it.minimum_stock && it.minimum_stock > 0 ? ' (low)' : ''}`;
        });
        el.querySelector('#so-count').textContent = [...tbody.querySelectorAll('tr')].filter((tr) => tr.dataset.item).length;
      };
      const setItem = (tr, it) => {
        tr.dataset.item = it.item_id;
        tr.querySelector('[data-pick]').value = it.item_name;
        tr.querySelector('[data-pick]').classList.remove('is-invalid');
        tr.querySelector('[data-unit]').textContent = it.unit;
        recalc();
      };
      const addLine = (preset) => {
        const tr = document.createElement('tr');
        tr.innerHTML = `<td><div><input class="form-control" data-pick placeholder="Search item…"></div><div class="line-preview" data-preview></div></td>
          <td class="num pt-2" data-cur>—</td>
          <td><input type="number" class="form-control" data-f="quantity" min="0.001" step="0.001" required></td>
          <td class="pt-2" data-unit>—</td>
          <td><input class="form-control" data-f="purpose" maxlength="200" list="so-purposes" placeholder="Uses default if blank"></td>
          <td><input class="form-control" data-f="remarks" maxlength="250"></td>
          <td><button type="button" class="btn btn-sm btn-light text-danger" data-del title="Remove line"><i class="bi bi-trash"></i></button></td>`;
        tbody.appendChild(tr);
        UI.picker(tr.querySelector('[data-pick]'), () => items.filter((i) => i.item_status === 'ACTIVE'), {
          sub: (i) => `${h(i.item_id)} · ${h(i.category_name)}`,
          right: (i) => `<span class="${i.usable > 0 ? '' : 'text-danger'}">${UI.qty(i.usable)} ${h(i.unit)}</span>${i.usable < i.available ? `<div class="pi-sub text-danger">${UI.qty(i.available - i.usable)} expired</div>` : ''}`,
          onSelect: (i) => { setItem(tr, i); tr.querySelector('[data-f=quantity]').focus(); },
          onInput: () => { delete tr.dataset.item; tr.querySelector('[data-cur]').textContent = '—'; tr.querySelector('[data-unit]').textContent = '—'; recalc(); }
        });
        if (preset) setItem(tr, preset);
        recalc();
        return tr;
      };
      tbody.addEventListener('input', (e) => { if (!e.target.matches('[data-pick]')) recalc(); });
      tbody.addEventListener('click', (e) => { if (e.target.closest('[data-del]') && tbody.children.length > 1) { e.target.closest('tr').remove(); recalc(); } });
      el.querySelector('#so-add').onclick = () => addLine().querySelector('[data-pick]').focus();
      dateIn.addEventListener('change', async () => {
        if (!dateIn.value) return;
        items = await API.call('inventory.picker', { date: dateIn.value }).catch(() => items);
        recalc();
      });
      const reset = async (reload) => {
        if (reload) items = await API.call('inventory.picker', { date: dateIn.value || UI.today() });
        tbody.innerHTML = '';
        const preset = params.item && !reload ? items.find((i) => i.item_id === params.item) : null;
        if (preset) addLine(preset); else { addLine(); addLine(); }
        requestId = UI.rid();
        setTimeout(() => (preset ? tbody.querySelector('[data-f=quantity]') : tbody.querySelector('[data-pick]')).focus(), 50);
      };
      el.querySelector('#so-clear').onclick = async () => { if (await UI.confirm({ title: 'Clear the form?', body: 'All lines will be removed.', okText: 'Clear', okClass: 'btn-danger' })) reset(); };
      await reset();

      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        if (!UI.requireFields(form.querySelector('.hdr'))) return;
        const defPurpose = form.querySelector('[name=purpose]').value.trim();
        const rows = [...tbody.querySelectorAll('tr')].filter((tr) => tr.dataset.item || tr.querySelector('[data-pick]').value.trim() || tr.querySelector('[data-f=quantity]').value);
        if (!rows.length) { UI.toast('Choose at least one item.', 'warning'); return; }
        let ok = true;
        rows.forEach((tr) => {
          if (!tr.dataset.item) { tr.querySelector('[data-pick]').classList.add('is-invalid'); ok = false; }
          if (!UI.requireFields(tr)) ok = false;
          const pIn = tr.querySelector('[data-f=purpose]');
          const noPurpose = !pIn.value.trim() && !defPurpose;
          pIn.classList.toggle('is-invalid', noPurpose);
          if (noPurpose) ok = false;
          if (tr.querySelector('[data-f=quantity]').classList.contains('is-invalid')) ok = false;
        });
        recalc();
        if (rows.some((tr) => tr.querySelector('[data-f=quantity]').classList.contains('is-invalid'))) ok = false;
        if (!ok) { UI.toast('Please fix the highlighted lines (item, quantity within available stock and purpose).', 'warning'); return; }
        const lines = rows.map((tr) => ({
          itemId: tr.dataset.item, quantity: tr.querySelector('[data-f=quantity]').value,
          purpose: tr.querySelector('[data-f=purpose]').value.trim() || defPurpose, remarks: tr.querySelector('[data-f=remarks]').value
        }));
        const run = {};
        const okGo = await UI.confirm({
          title: 'Confirm Stock Out', okText: 'Save Stock Out', okClass: 'btn-op-out', size: 'lg',
          body: `<p class="mb-2">Consumption date <strong>${UI.date(dateIn.value)}</strong></p>
            <table class="table table-sm"><thead><tr><th>Item</th><th class="num">Available</th><th class="num">Consumed</th><th class="num">Remaining</th><th>Purpose</th></tr></thead>
            <tbody>${lines.map((l) => {
              const it = items.find((x) => x.item_id === l.itemId);
              const avail = run[l.itemId] !== undefined ? run[l.itemId] : it.usable;
              const rem = UI.round3(avail - Number(l.quantity));
              run[l.itemId] = rem;
              return `<tr><td>${h(it.item_name)}</td><td class="num">${UI.qty(avail)}</td><td class="num text-danger">−${UI.qty(l.quantity)}</td><td class="num fw-600">${UI.qty(rem)} ${h(it.unit)}</td><td class="small">${h(l.purpose)}</td></tr>`;
            }).join('')}</tbody></table>`
        });
        if (!okGo) return;
        await UI.busy(form.querySelector('[type=submit]'), async () => {
          try {
            const data = await API.call('stockOut.submit', { requestId, consumptionDate: dateIn.value, purpose: defPurpose, lines });
            App.changed();
            const m = UI.modal({
              title: 'Saved',
              body: Shared.resultSummary('Stock Out recorded', data.lines, `<div class="small-muted">FIFO consumption cost: <strong class="text-dark">${UI.money(data.totalCost)}</strong></div>
                <details class="mt-2 small"><summary>Batches drawn (FIFO)</summary><ul class="mt-1">${data.lines.map((l) => `<li>${h(l.itemName)}: ${l.batches.map((b) => `${h(b.batchId)} ${UI.qty(b.quantity)} @ ${UI.money(b.unitCost)}`).join(', ')}</li>`).join('')}</ul></details>`),
              footer: '<button class="btn btn-primary" data-bs-dismiss="modal" autofocus>Record more</button>'
            });
            m.el.addEventListener('hidden.bs.modal', () => reset(true));
          } catch (ex) { UI.error(ex); }
        });
      });
    }
  });
})();
