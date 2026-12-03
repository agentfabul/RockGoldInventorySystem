'use strict';
/* Stock entry: Option A Initial Stock, Option B Additional Stock, Option C New Item Registration. */
(function () {
  const { h } = UI;

  function maxDate() { return App.settings.ALLOW_FUTURE_DATES === 'TRUE' ? '' : UI.today(); }

  function headerHtml(prefix) {
    return `<div class="row g-3">
      <div class="col-md-3"><label class="form-label req">Purchase date</label><input type="date" class="form-control" name="purchaseDate" value="${UI.today()}" max="${maxDate()}" required></div>
      <div class="col-md-4"><label class="form-label req">Supplier</label><div class="input-group"><select class="form-select" name="supplierId" id="${prefix}-sup" required></select>
        <button class="btn btn-outline-secondary" type="button" id="${prefix}-sup-add" title="Register a new supplier"><i class="bi bi-plus-lg"></i></button></div></div>
      <div class="col-md-2"><label class="form-label">Invoice / Ref. No.</label><input class="form-control" name="referenceNumber" maxlength="60"></div>
      <div class="col-md-3"><label class="form-label">Remarks</label><input class="form-control" name="remarks" maxlength="250"></div>
    </div>`;
  }

  function header(form) {
    const f = UI.formData(form.querySelector('.hdr'));
    return { purchaseDate: f.purchaseDate, supplierId: f.supplierId, referenceNumber: f.referenceNumber, remarks: f.remarks };
  }

  function lineTotal(tr) {
    const q = Number(tr.querySelector('[data-f=quantity]').value) || 0;
    const p = Number(tr.querySelector('[data-f=unitPrice]').value) || 0;
    return UI.round2(q * p);
  }

  /** Runs a stock-in submission including the similar-name confirmation round trip. */
  async function submitStockIn(action, payload, onDone) {
    try {
      const data = await API.call(action, payload);
      onDone(data);
    } catch (e) {
      if (e.code === 'SIMILAR_NAMES') {
        if (await Shared.confirmSimilar(e.details)) return submitStockIn(action, Object.assign({}, payload, { confirmSimilar: true }), onDone);
        return undefined;
      }
      if (e.code === 'DUPLICATE_ITEM' && e.details) return Shared.duplicateItem(e);
      UI.error(e);
    }
    return undefined;
  }

  function showResult(title, data, againLabel, onAgain) {
    const m = UI.modal({
      title: 'Saved',
      body: Shared.resultSummary(title, data.lines, `<div class="d-flex justify-content-between small-muted"><span>Purchase <span class="mono">${h(data.purchaseId)}</span> · ${UI.date(data.purchaseDate)}</span><span class="fw-600 text-dark">Total ${UI.money(data.totalAmount)}</span></div>`),
      footer: `<button class="btn btn-light" data-go="inventory">View inventory</button><button class="btn btn-primary" data-bs-dismiss="modal" autofocus>${h(againLabel)}</button>`
    });
    m.el.querySelector('[data-go]').onclick = () => { m.close(); App.go('inventory'); };
    m.el.addEventListener('hidden.bs.modal', () => onAgain && onAgain());
  }

  /* =========================================================== OPTION A: INITIAL STOCK */
  App.register('initial', {
    title: 'Initial Stock',
    async render(el) {
      let requestId = UI.rid();
      const catOpts = await Shared.categoryOptions('');
      el.innerHTML = `
        <div class="op-header op-initial"><i class="bi bi-box-arrow-in-down big"></i><div><h2>Option A · Initial Stock</h2>
          <p>First recorded purchase of items that are not yet in the masterlist (for example the opening purchase list for the month). Each line registers a new item.</p></div></div>
        <form class="panel" id="is-form" novalidate>
          <div class="panel-b hdr">${headerHtml('is')}</div>
          <div class="panel-b pt-0">
            <div class="table-wrap"><table class="table lines-table align-top"><thead><tr>
              <th style="min-width:200px">Item name *</th><th style="min-width:150px">${App.t('Category')} *</th><th style="width:110px">Unit *</th><th style="width:110px">Initial qty *</th>
              <th style="width:120px">Unit price${App.priceRequired() ? ' *' : ''}</th><th class="num" style="width:110px">Total cost</th><th style="width:150px">Expiration</th><th style="width:100px">Min. stock</th><th style="min-width:140px">Remarks</th><th></th></tr></thead>
              <tbody id="is-lines"></tbody></table></div>
            <button type="button" class="btn btn-sm btn-outline-primary" id="is-add"><i class="bi bi-plus-lg me-1"></i>Add line</button>
            <span class="small-muted ms-2">If an item already exists, use <a href="#" id="is-goadd">Additional Stock</a>.</span>
          </div>
          <div class="form-foot"><div class="small-muted"><span id="is-count">0</span> line(s) · Recorded by <strong>${h(App.user.full_name)}</strong></div>
            <div class="d-flex align-items-center gap-3"><div>Total <span class="grand-total" id="is-total">${UI.money(0)}</span></div>
            <button type="button" class="btn btn-light" id="is-clear">Clear</button>
            <button type="submit" class="btn btn-op-initial px-4"><i class="bi bi-check2-circle me-1"></i>Save Initial Stock</button></div></div>
        </form>`;
      const form = el.querySelector('#is-form');
      const tbody = el.querySelector('#is-lines');
      await Shared.bindSupplier(el.querySelector('#is-sup'), el.querySelector('#is-sup-add'));
      el.querySelector('#is-goadd').onclick = (e) => { e.preventDefault(); App.go('additional'); };

      const recalc = () => {
        let total = 0;
        tbody.querySelectorAll('tr').forEach((tr) => { const t = lineTotal(tr); total += t; tr.querySelector('[data-total]').textContent = UI.money(t); });
        el.querySelector('#is-total').textContent = UI.money(total);
        el.querySelector('#is-count').textContent = tbody.children.length;
      };
      const addLine = () => {
        const tr = document.createElement('tr');
        tr.innerHTML = `<td><input class="form-control" data-f="itemName" maxlength="100" required placeholder="e.g. ${App.isWarehouse() ? 'Apron' : 'Rice'}"><div class="line-warn" data-warn></div></td>
          <td><select class="form-select" data-f="categoryId" required>${catOpts}</select></td>
          <td><select class="form-select" data-f="unit" required>${Shared.unitOptions('')}</select></td>
          <td><input type="number" class="form-control" data-f="quantity" min="0.001" step="0.001" required></td>
          <td><input type="number" class="form-control" data-f="unitPrice" min="0" step="0.01" ${App.priceRequired() ? 'required' : 'placeholder="Optional"'}></td>
          <td class="num pt-2" data-total>${UI.money(0)}</td>
          <td><input type="date" class="form-control" data-f="expirationDate"></td>
          <td><input type="number" class="form-control" data-f="minimumStock" min="0" step="0.001" placeholder="0"></td>
          <td><input class="form-control" data-f="remarks" maxlength="250"></td>
          <td><button type="button" class="btn btn-sm btn-light text-danger" data-del title="Remove line"><i class="bi bi-trash"></i></button></td>`;
        tbody.appendChild(tr);
        const nameIn = tr.querySelector('[data-f=itemName]');
        let t = null;
        nameIn.addEventListener('input', () => {
          clearTimeout(t);
          t = setTimeout(async () => {
            const warn = tr.querySelector('[data-warn]');
            const v = nameIn.value.trim();
            if (!v) { warn.innerHTML = ''; return; }
            const r = await API.call('inventory.checkName', { itemName: v }).catch(() => null);
            if (!r) return;
            if (r.exact) warn.innerHTML = `<span class="text-danger"><i class="bi bi-x-circle"></i> Already exists (${h(r.exact.item_id)}) — <a href="#" data-goadd="${h(r.exact.item_id)}">use Additional Stock</a></span>`;
            else if (r.similar.length) warn.innerHTML = `<span class="text-warning-emphasis"><i class="bi bi-exclamation-triangle"></i> Similar: ${r.similar.slice(0, 3).map((s) => h(s.item_name)).join(', ')}</span>`;
            else warn.innerHTML = '<span class="text-success"><i class="bi bi-check-circle"></i> New item</span>';
            nameIn.classList.toggle('is-invalid', !!r.exact);
          }, 350);
        });
        recalc();
        return tr;
      };
      tbody.addEventListener('input', recalc);
      tbody.addEventListener('click', (e) => {
        if (e.target.closest('[data-del]')) { if (tbody.children.length > 1) { e.target.closest('tr').remove(); recalc(); } }
        const ga = e.target.closest('[data-goadd]');
        if (ga) { e.preventDefault(); App.go('additional', { item: ga.dataset.goadd }); }
      });
      el.querySelector('#is-add').onclick = () => addLine().querySelector('input').focus();
      const reset = () => {
        tbody.innerHTML = ''; addLine(); addLine(); addLine();
        form.querySelector('[name=referenceNumber]').value = ''; form.querySelector('[name=remarks]').value = '';
        requestId = UI.rid();
        tbody.querySelector('input').focus();
      };
      el.querySelector('#is-clear').onclick = async () => { if (await UI.confirm({ title: 'Clear the form?', body: 'All lines will be removed.', okText: 'Clear', okClass: 'btn-danger' })) reset(); };
      reset();

      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        // ignore completely empty lines
        const rows = [...tbody.querySelectorAll('tr')].filter((tr) => [...tr.querySelectorAll('[data-f]')].some((f) => f.tagName === 'INPUT' && f.value.trim()));
        tbody.querySelectorAll('tr').forEach((tr) => { if (!rows.includes(tr)) tr.querySelectorAll('.is-invalid').forEach((x) => x.classList.remove('is-invalid')); });
        if (!rows.length) { UI.toast('Enter at least one item line.', 'warning'); return; }
        if (!UI.requireFields(form.querySelector('.hdr'))) return;
        let ok = true;
        rows.forEach((tr) => { if (!UI.requireFields(tr)) ok = false; });
        if (!ok) { UI.toast('Please complete the highlighted fields.', 'warning'); return; }
        const lines = rows.map((tr) => {
          const o = {};
          tr.querySelectorAll('[data-f]').forEach((f) => { o[f.dataset.f] = f.value; });
          return o;
        });
        const total = rows.reduce((a, tr) => a + lineTotal(tr), 0);
        const okGo = await UI.confirm({
          title: 'Save Initial Stock?', okText: 'Save', okClass: 'btn-op-initial', size: 'lg',
          body: `<p>${lines.length} new item(s) will be registered and their opening purchase recorded.</p>
            <table class="table table-sm"><thead><tr><th>Item</th><th class="num">Qty</th><th class="num">Unit price</th><th class="num">Total</th></tr></thead>
            <tbody>${lines.map((l) => `<tr><td>${h(l.itemName)}</td><td class="num">${UI.qty(l.quantity)} ${h(l.unit)}</td><td class="num">${UI.money(l.unitPrice)}</td><td class="num">${UI.money(Number(l.quantity) * Number(l.unitPrice))}</td></tr>`).join('')}</tbody>
            <tfoot><tr><td colspan="3">Total</td><td class="num">${UI.money(total)}</td></tr></tfoot></table>`
        });
        if (!okGo) return;
        await UI.busy(form.querySelector('[type=submit]'), () => submitStockIn('initialStock.submit', Object.assign(header(form), { requestId, lines }), (data) => {
          App.changed();
          showResult('Initial Stock saved', data, 'Enter more', reset);
        }));
      });
    }
  });

  /* =========================================================== OPTION B: ADDITIONAL STOCK */
  App.register('additional', {
    title: 'Additional Stock',
    async render(el, params) {
      let requestId = UI.rid();
      let items = await API.call('inventory.picker', {});
      el.innerHTML = `
        <div class="op-header op-additional"><i class="bi bi-plus-circle big"></i><div><h2>Option B · Additional Stock</h2>
          <p>Add purchased quantity to items that already exist (e.g. ${App.isWarehouse() ? 'Apron 24 pcs + 10 pcs = 34 pcs' : 'Rice 20 kg + 10 kg = 30 kg'}). Each line becomes its own batch with its own date, supplier, price and expiry.</p></div></div>
        <form class="panel" id="as-form" novalidate>
          <div class="panel-b hdr">${headerHtml('as')}</div>
          <div class="panel-b pt-0">
            <div class="table-wrap" style="overflow:visible"><table class="table lines-table align-top"><thead><tr>
              <th style="min-width:240px">Item *</th><th class="num" style="width:120px">Current qty</th><th style="width:120px">Additional qty *</th><th style="width:70px">Unit</th>
              <th style="width:120px">Unit price${App.priceRequired() ? ' *' : ''}</th><th class="num" style="width:110px">Total cost</th><th style="width:150px">Expiration</th><th style="min-width:140px">Remarks</th><th></th></tr></thead>
              <tbody id="as-lines"></tbody></table></div>
            <button type="button" class="btn btn-sm btn-outline-primary" id="as-add"><i class="bi bi-plus-lg me-1"></i>Add line</button>
            <span class="small-muted ms-2">Item not in the list? Register it with <a href="#" id="as-gonew">New Item</a>.</span>
          </div>
          <div class="form-foot"><div class="small-muted"><span id="as-count">0</span> line(s) · Recorded by <strong>${h(App.user.full_name)}</strong></div>
            <div class="d-flex align-items-center gap-3"><div>Total <span class="grand-total" id="as-total">${UI.money(0)}</span></div>
            <button type="button" class="btn btn-light" id="as-clear">Clear</button>
            <button type="submit" class="btn btn-op-additional px-4"><i class="bi bi-check2-circle me-1"></i>Save Additional Stock</button></div></div>
        </form>`;
      const form = el.querySelector('#as-form');
      const tbody = el.querySelector('#as-lines');
      await Shared.bindSupplier(el.querySelector('#as-sup'), el.querySelector('#as-sup-add'));
      el.querySelector('#as-gonew').onclick = (e) => { e.preventDefault(); App.go('newitem'); };

      const recalc = () => {
        let total = 0;
        tbody.querySelectorAll('tr').forEach((tr) => {
          const t = lineTotal(tr); total += t;
          tr.querySelector('[data-total]').textContent = UI.money(t);
          const it = items.find((x) => x.item_id === tr.dataset.item);
          const pv = tr.querySelector('[data-preview]');
          if (it) {
            const prev = it.available;
            const add = Number(tr.querySelector('[data-f=quantity]').value) || 0;
            pv.innerHTML = `${UI.qty(prev)} + <strong>${UI.qty(add)}</strong> = <strong class="text-forest">${UI.qty(UI.round3(prev + add))}</strong> ${h(it.unit)}`;
          } else pv.innerHTML = '';
        });
        el.querySelector('#as-total').textContent = UI.money(total);
        el.querySelector('#as-count').textContent = [...tbody.querySelectorAll('tr')].filter((tr) => tr.dataset.item).length;
      };
      const setItem = (tr, it) => {
        tr.dataset.item = it.item_id;
        tr.querySelector('[data-pick]').value = it.item_name;
        tr.querySelector('[data-pick]').classList.remove('is-invalid');
        tr.querySelector('[data-cur]').innerHTML = `${UI.qty(it.available)}`;
        tr.querySelector('[data-unit]').textContent = it.unit;
        const price = tr.querySelector('[data-f=unitPrice]');
        if (!price.value) price.value = it.last_unit_price || '';
        recalc();
      };
      const addLine = (preset) => {
        const tr = document.createElement('tr');
        tr.innerHTML = `<td><div><input class="form-control" data-pick placeholder="Search item…"></div><div class="line-preview" data-preview></div></td>
          <td class="num pt-2" data-cur>—</td>
          <td><input type="number" class="form-control" data-f="quantity" min="0.001" step="0.001" required></td>
          <td class="pt-2" data-unit>—</td>
          <td><input type="number" class="form-control" data-f="unitPrice" min="0" step="0.01" ${App.priceRequired() ? 'required' : 'placeholder="Optional"'}></td>
          <td class="num pt-2" data-total>${UI.money(0)}</td>
          <td><input type="date" class="form-control" data-f="expirationDate"></td>
          <td><input class="form-control" data-f="remarks" maxlength="250"></td>
          <td><button type="button" class="btn btn-sm btn-light text-danger" data-del title="Remove line"><i class="bi bi-trash"></i></button></td>`;
        tbody.appendChild(tr);
        const pick = tr.querySelector('[data-pick]');
        UI.picker(pick, () => items.filter((i) => i.item_status === 'ACTIVE'), {
          sub: (i) => `${h(i.item_id)} · ${h(i.category_name)}`,
          right: (i) => `${UI.qty(i.available)} ${h(i.unit)}<div class="pi-sub">last ${UI.money(i.last_unit_price)}</div>`,
          onSelect: (i) => { setItem(tr, i); tr.querySelector('[data-f=quantity]').focus(); },
          onInput: () => { delete tr.dataset.item; tr.querySelector('[data-cur]').textContent = '—'; tr.querySelector('[data-unit]').textContent = '—'; recalc(); }
        });
        if (preset) setItem(tr, preset);
        recalc();
        return tr;
      };
      tbody.addEventListener('input', (e) => { if (!e.target.matches('[data-pick]')) recalc(); });
      tbody.addEventListener('click', (e) => { if (e.target.closest('[data-del]') && tbody.children.length > 1) { e.target.closest('tr').remove(); recalc(); } });
      el.querySelector('#as-add').onclick = () => addLine().querySelector('[data-pick]').focus();
      const reset = async (reload) => {
        if (reload) items = await API.call('inventory.picker', {});
        tbody.innerHTML = '';
        const preset = params.item ? items.find((i) => i.item_id === params.item) : null;
        if (preset && !reload) { addLine(preset); setTimeout(() => tbody.querySelector('[data-f=quantity]').focus(), 50); } else { addLine(); addLine(); setTimeout(() => tbody.querySelector('[data-pick]').focus(), 50); }
        form.querySelector('[name=referenceNumber]').value = ''; form.querySelector('[name=remarks]').value = '';
        requestId = UI.rid();
      };
      el.querySelector('#as-clear').onclick = async () => { if (await UI.confirm({ title: 'Clear the form?', body: 'All lines will be removed.', okText: 'Clear', okClass: 'btn-danger' })) reset(); };
      if (!items.length) {
        tbody.closest('.panel-b').insertAdjacentHTML('afterbegin', '<div class="alert alert-info small">No items are registered yet. Use Initial Stock or New Item first.</div>');
      }
      await reset();

      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        if (!UI.requireFields(form.querySelector('.hdr'))) return;
        const rows = [...tbody.querySelectorAll('tr')].filter((tr) => tr.dataset.item || tr.querySelector('[data-pick]').value.trim() || tr.querySelector('[data-f=quantity]').value);
        if (!rows.length) { UI.toast('Choose at least one item.', 'warning'); return; }
        let ok = true;
        rows.forEach((tr) => {
          if (!tr.dataset.item) { tr.querySelector('[data-pick]').classList.add('is-invalid'); ok = false; }
          if (!UI.requireFields(tr)) ok = false;
        });
        if (!ok) { UI.toast('Choose an existing item and complete every highlighted field.', 'warning'); return; }
        const lines = rows.map((tr) => ({
          itemId: tr.dataset.item, quantity: tr.querySelector('[data-f=quantity]').value, unitPrice: tr.querySelector('[data-f=unitPrice]').value,
          expirationDate: tr.querySelector('[data-f=expirationDate]').value, remarks: tr.querySelector('[data-f=remarks]').value
        }));
        const running = {};
        const okGo = await UI.confirm({
          title: 'Save Additional Stock?', okText: 'Save', okClass: 'btn-op-additional', size: 'lg',
          body: `<table class="table table-sm"><thead><tr><th>Item</th><th class="num">Previous</th><th class="num">Additional</th><th class="num">New balance</th><th class="num">Cost</th></tr></thead>
            <tbody>${lines.map((l) => {
              const it = items.find((x) => x.item_id === l.itemId);
              const prev = running[l.itemId] !== undefined ? running[l.itemId] : it.available;
              const next = UI.round3(prev + Number(l.quantity));
              running[l.itemId] = next;
              return `<tr><td>${h(it.item_name)}</td><td class="num">${UI.qty(prev)}</td><td class="num text-success">+${UI.qty(l.quantity)}</td><td class="num fw-600">${UI.qty(next)} ${h(it.unit)}</td><td class="num">${UI.money(Number(l.quantity) * Number(l.unitPrice))}</td></tr>`;
            }).join('')}</tbody></table>`
        });
        if (!okGo) return;
        await UI.busy(form.querySelector('[type=submit]'), () => submitStockIn('additionalStock.submit', Object.assign(header(form), { requestId, lines }), (data) => {
          App.changed();
          showResult('Additional Stock saved', data, 'Enter more', () => reset(true));
        }));
      });
    }
  });

  /* =========================================================== OPTION C: NEW ITEM REGISTRATION */
  App.register('newitem', {
    title: 'New Item Registration',
    async render(el) {
      let requestId = UI.rid();
      el.innerHTML = `
        <div class="op-header op-new"><i class="bi bi-stars big"></i><div><h2>Option C · New Item Registration</h2>
          <p>Register a single item that is being bought for the first time (e.g. ${App.isWarehouse() ? 'Vacuum Cleaner, 1 unit' : 'Margarine, 5 packs'}). Use Additional Stock for items already in the masterlist.</p></div></div>
        <form class="panel" id="ni-form" novalidate style="max-width:980px">
          <div class="panel-b hdr">${headerHtml('ni')}</div>
          <div class="panel-b border-top">
            <div class="row g-3">
              <div class="col-md-6"><label class="form-label req">Item name</label><input class="form-control" name="itemName" maxlength="100" required placeholder="e.g. ${App.isWarehouse() ? 'Vacuum Cleaner' : 'Margarine'}"><div class="line-warn" id="ni-warn"></div></div>
              <div class="col-md-4"><label class="form-label req">${App.t('Category')}</label><select class="form-select" name="categoryId" required>${await Shared.categoryOptions('')}</select></div>
              <div class="col-md-2"><label class="form-label req">Unit</label><select class="form-select" name="unit" required>${Shared.unitOptions('')}</select></div>
              <div class="col-md-2"><label class="form-label req">Quantity</label><input type="number" class="form-control" name="quantity" min="0.001" step="0.001" required></div>
              <div class="col-md-2"><label class="form-label ${App.priceRequired() ? 'req' : ''}">Unit price${App.priceRequired() ? '' : ' <span class="text-muted fw-normal">(optional)</span>'}</label><input type="number" class="form-control" name="unitPrice" min="0" step="0.01" ${App.priceRequired() ? 'required' : 'placeholder="Optional"'}></div>
              <div class="col-md-2"><label class="form-label">Total cost</label><div class="form-control bg-light fw-600" id="ni-total">${UI.money(0)}</div></div>
              <div class="col-md-3"><label class="form-label">Expiration date</label><input type="date" class="form-control" name="expirationDate"></div>
              <div class="col-md-3"><label class="form-label">Minimum stock level</label><input type="number" class="form-control" name="minimumStock" min="0" step="0.001" placeholder="0"></div>
              <div class="col-md-6"><label class="form-label">Description</label><input class="form-control" name="description" maxlength="250"></div>
              <div class="col-md-6"><label class="form-label">Item remarks</label><input class="form-control" name="lineRemarks" maxlength="250"></div>
            </div>
          </div>
          <div class="form-foot"><div class="small-muted">Recorded by <strong>${h(App.user.full_name)}</strong></div>
            <div class="d-flex gap-2"><button type="button" class="btn btn-light" id="ni-clear">Clear</button>
            <button type="submit" class="btn btn-op-new px-4"><i class="bi bi-check2-circle me-1"></i>Register New Item</button></div></div>
        </form>`;
      const form = el.querySelector('#ni-form');
      await Shared.bindSupplier(el.querySelector('#ni-sup'), el.querySelector('#ni-sup-add'));
      const nameIn = form.querySelector('[name=itemName]');
      const warn = el.querySelector('#ni-warn');
      let t = null;
      nameIn.addEventListener('input', () => {
        clearTimeout(t);
        t = setTimeout(async () => {
          const v = nameIn.value.trim();
          if (!v) { warn.innerHTML = ''; return; }
          const r = await API.call('inventory.checkName', { itemName: v }).catch(() => null);
          if (!r) return;
          if (r.exact) warn.innerHTML = `<span class="text-danger"><i class="bi bi-x-circle"></i> "${h(r.exact.item_name)}" already exists (${h(r.exact.item_id)}). <a href="#" data-goadd="${h(r.exact.item_id)}">Use Additional Stock</a></span>`;
          else if (r.similar.length) warn.innerHTML = `<span class="text-warning-emphasis"><i class="bi bi-exclamation-triangle"></i> Similar items: ${r.similar.slice(0, 4).map((s) => h(s.item_name)).join(', ')}</span>`;
          else warn.innerHTML = '<span class="text-success"><i class="bi bi-check-circle"></i> Name is available</span>';
          nameIn.classList.toggle('is-invalid', !!r.exact);
        }, 350);
      });
      warn.addEventListener('click', (e) => { const a = e.target.closest('[data-goadd]'); if (a) { e.preventDefault(); App.go('additional', { item: a.dataset.goadd }); } });
      const recalc = () => {
        const q = Number(form.querySelector('[name=quantity]').value) || 0;
        const p = Number(form.querySelector('[name=unitPrice]').value) || 0;
        el.querySelector('#ni-total').textContent = UI.money(q * p);
      };
      form.addEventListener('input', recalc);
      const reset = () => {
        ['itemName', 'quantity', 'unitPrice', 'expirationDate', 'minimumStock', 'description', 'lineRemarks', 'referenceNumber', 'remarks'].forEach((n) => { form.querySelector(`[name=${n}]`).value = ''; });
        form.querySelector('[name=categoryId]').value = ''; form.querySelector('[name=unit]').value = '';
        warn.innerHTML = ''; requestId = UI.rid(); recalc(); nameIn.focus();
      };
      el.querySelector('#ni-clear').onclick = reset;
      setTimeout(() => nameIn.focus(), 50);
      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        if (!UI.requireFields(form)) return;
        const f = UI.formData(form);
        const okGo = await UI.confirm({
          title: 'Register new item?', okText: 'Register', okClass: 'btn-op-new',
          body: `<dl class="kv"><dt>Item</dt><dd><strong>${h(f.itemName)}</strong></dd><dt>Quantity</dt><dd>${UI.qty(f.quantity)} ${h(f.unit)}</dd>
            <dt>Unit price</dt><dd>${UI.money(f.unitPrice)}</dd><dt>Total cost</dt><dd>${UI.money(Number(f.quantity) * Number(f.unitPrice))}</dd>${f.expirationDate ? `<dt>Expires</dt><dd>${UI.date(f.expirationDate)}</dd>` : ''}</dl>`
        });
        if (!okGo) return;
        await UI.busy(form.querySelector('[type=submit]'), () => submitStockIn('newItem.submit', Object.assign({}, f, { requestId }), (data) => {
          App.changed();
          showResult(`${data.lines[0].itemName} registered as ${data.lines[0].itemId}`, data, 'Register another', reset);
        }));
      });
    }
  });
})();
