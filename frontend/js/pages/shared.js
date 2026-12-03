'use strict';
/* Shared page helpers: reference data, supplier quick-add, item details & edit modals. */
(function () {
  const { h } = UI;

  const Shared = {
    async categories(force) {
      if (!this._cats || force) this._cats = await API.call('categories.list');
      return this._cats;
    },
    async suppliers(force) {
      if (!this._sups || force) this._sups = await API.call('suppliers.list');
      return this._sups;
    },
    invalidate() { this._cats = null; this._sups = null; },
    /** Categories and supplier figures are per site: called on sign-in and site switch. */
    clearCache() { this.invalidate(); },

    unitOptions(selected) {
      const units = App.constants.units || [];
      const list = selected && !units.includes(selected) ? [selected, ...units] : units;
      return `<option value="">Unit…</option>${list.map((u) => `<option ${u === selected ? 'selected' : ''}>${h(u)}</option>`).join('')}`;
    },

    async categoryOptions(selected, placeholder = `${App.t('Category')}…`) {
      const cats = (await this.categories()).filter((c) => c.status === 'ACTIVE' || c.category_id === selected);
      return UI.options(cats, 'category_id', (c) => c.category_name, selected, placeholder);
    },

    /** Fills a supplier <select> and wires the quick-add button next to it. */
    async bindSupplier(select, addBtn, selected) {
      const fill = async (sel, force) => {
        const sups = (await this.suppliers(force)).filter((s) => s.status === 'ACTIVE');
        select.innerHTML = UI.options(sups, 'supplier_id', (s) => s.supplier_name, sel || (sups[0] && sups[0].supplier_id));
      };
      await fill(selected);
      if (addBtn) addBtn.onclick = () => this.quickAddSupplier(async (s) => { await fill(s.supplier_id, true); });
    },

    quickAddSupplier(onDone) {
      const m = UI.modal({
        title: '<i class="bi bi-truck me-2"></i>Register supplier',
        body: `<form novalidate id="qs-form">
          <label class="form-label req">Supplier name</label><input class="form-control mb-2" name="supplierName" maxlength="100" required>
          <div class="row g-2"><div class="col"><label class="form-label">Contact person</label><input class="form-control" name="contactPerson" maxlength="100"></div>
          <div class="col"><label class="form-label">Contact number</label><input class="form-control" name="contactNumber" maxlength="40"></div></div>
          <label class="form-label mt-2">Address</label><input class="form-control" name="address" maxlength="250">
          <button type="submit" class="d-none"></button></form>`,
        footer: '<button class="btn btn-light" data-bs-dismiss="modal">Cancel</button><button class="btn btn-primary" id="qs-save">Save supplier</button>'
      });
      const form = m.el.querySelector('#qs-form');
      const save = () => UI.busy(m.el.querySelector('#qs-save'), async () => {
        if (!UI.requireFields(form)) return;
        try {
          const s = await API.call('suppliers.create', UI.formData(form));
          this._sups = null;
          m.close();
          UI.toast(`Supplier "${s.supplier_name}" registered.`);
          if (onDone) onDone(s);
        } catch (e) { UI.error(e); }
      });
      m.el.querySelector('#qs-save').onclick = save;
      form.addEventListener('submit', (e) => { e.preventDefault(); save(); });
    },

    /** Shows the similar-name confirmation. Resolves true when the user confirms. */
    confirmSimilar(details) {
      const rows = (details || []).map((d) => `<li class="mb-2"><strong>${h(d.itemName)}</strong> looks similar to:
        ${d.similar.map((s) => `<span class="badge text-bg-light border ms-1">${h(s.item_name)} <span class="text-muted">${h(s.item_id)}</span></span>`).join('')}</li>`).join('');
      return UI.confirm({
        title: 'Similar item names found',
        body: `<div class="alert alert-warning small"><i class="bi bi-exclamation-triangle me-1"></i>To avoid duplicate items, check that these are really <strong>new</strong> items.
          If an item already exists, cancel and use <strong>Additional Stock</strong> instead.</div><ul class="ps-3 mb-0">${rows}</ul>`,
        okText: 'Yes, these are new items', okClass: 'btn-warning'
      });
    },

    /** Handles the duplicate-name error by offering Additional Stock. */
    async duplicateItem(err) {
      const d = (err.details || [])[0];
      const go = await UI.confirm({
        title: 'Item already exists',
        body: `<p>${h(err.message)}</p><p class="mb-0 small text-muted">Initial Stock and New Item Registration are only for items that are not yet in the masterlist.</p>`,
        okText: 'Go to Additional Stock', okClass: 'btn-op-additional'
      });
      if (go) App.go('additional', d ? { item: d.existingId } : {});
    },

    /** Result summary after a successful stock operation. */
    resultSummary(title, lines, extra = '') {
      return `<div class="text-center mb-3"><i class="bi bi-check-circle-fill text-success" style="font-size:40px"></i><h5 class="mt-2 mb-0">${h(title)}</h5></div>
        <table class="table table-sm"><thead><tr><th>Item</th><th class="num">Previous</th><th class="num">Change</th><th class="num">New balance</th><th>Txn</th></tr></thead>
        <tbody>${lines.map((l) => `<tr><td>${h(l.itemName)}</td><td class="num">${UI.qty(l.previousBalance)}</td>
        <td class="num ${l.newBalance >= l.previousBalance ? 'text-success' : 'text-danger'}">${l.newBalance >= l.previousBalance ? '+' : '−'}${UI.qty(Math.abs(l.newBalance - l.previousBalance))}</td>
        <td class="num fw-600">${UI.qty(l.newBalance)} ${h(l.unit)}</td><td class="mono">${h(l.transactionId)}</td></tr>`).join('')}</tbody></table>${extra}`;
    },

    /* ---------------- item details ---------------- */
    async itemDetails(itemId) {
      let d;
      try { d = await API.call('inventory.details', { itemId }); } catch (e) { UI.error(e); return; }
      const it = d.item;
      const s = d.summary;
      const admin = App.isAdmin();
      const tbl = (cols, rows, empty) => (rows.length ? `<div class="table-wrap" style="max-height:340px"><table class="table table-sm"><thead><tr>${cols.map((c) => `<th class="${c.num ? 'num' : ''}">${c.l}</th>`).join('')}</tr></thead>
        <tbody>${rows.map((r) => `<tr>${cols.map((c) => `<td class="${c.num ? 'num' : ''}">${c.v(r)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>` : UI.emptyState('inbox', empty));
      const m = UI.modal({
        size: 'xl',
        title: `<i class="bi bi-box me-2"></i>${h(it.item_name)} <span class="text-muted fs-6 ms-1">${h(it.item_id)}</span>`,
        body: `
          <div class="row g-3 mb-3">
            <div class="col-md-3"><div class="stat-card"><div class="ic ic-green"><i class="bi bi-box-seam"></i></div><div><div class="lbl">Available</div><div class="val">${UI.qty(s.available)} <small class="fs-6 text-muted">${h(it.unit)}</small></div><div class="sub">Minimum ${UI.qty(it.minimum_stock)}</div></div></div></div>
            <div class="col-md-3"><div class="stat-card"><div class="ic ic-cream"><i class="bi bi-cash-stack"></i></div><div><div class="lbl">Stock value (FIFO)</div><div class="val">${UI.money(s.stock_value)}</div><div class="sub">Last price ${UI.money(s.last_unit_price)}</div></div></div></div>
            <div class="col-md-3"><div class="stat-card"><div class="ic ic-amber"><i class="bi bi-hourglass-split"></i></div><div><div class="lbl">Nearest expiry</div><div class="val fs-6 mt-1">${UI.date(s.nearest_expiry)}</div><div class="sub">${s.active_batches} active batch(es)</div></div></div></div>
            <div class="col-md-3"><div class="stat-card"><div class="ic ic-gray"><i class="bi bi-info-circle"></i></div><div><div class="lbl">Status</div><div class="mt-1">${UI.flags(s.flags)}${it.status === 'INACTIVE' ? UI.badge('INACTIVE') : ''}</div><div class="sub">${h(it.category_name)}</div></div></div></div>
          </div>
          <dl class="kv mb-3"><dt>Last purchase</dt><dd>${UI.date(s.last_purchase)}</dd><dt>${App.t('Last consumption')}</dt><dd>${UI.date(s.last_consumption)}</dd>
            <dt>Created</dt><dd>${UI.date(it.date_created)} by ${h(it.created_by)}</dd>${it.description ? `<dt>Description</dt><dd>${h(it.description)}</dd>` : ''}</dl>
          <ul class="nav nav-tabs mb-2" role="tablist">
            <li class="nav-item"><button class="nav-link active" data-bs-toggle="tab" data-bs-target="#dt-batches" type="button">Batches (${d.batches.length})</button></li>
            <li class="nav-item"><button class="nav-link" data-bs-toggle="tab" data-bs-target="#dt-purch" type="button">Purchases (${d.purchases.length})</button></li>
            <li class="nav-item"><button class="nav-link" data-bs-toggle="tab" data-bs-target="#dt-cons" type="button">${App.t('Consumption')} (${d.consumption.length})</button></li>
            <li class="nav-item"><button class="nav-link" data-bs-toggle="tab" data-bs-target="#dt-adj" type="button">Adjustments (${d.adjustments.length})</button></li>
            <li class="nav-item"><button class="nav-link" data-bs-toggle="tab" data-bs-target="#dt-hist" type="button">Transaction history (${d.history.length})</button></li>
          </ul>
          <div class="tab-content">
            <div class="tab-pane fade show active" id="dt-batches">${tbl([
              { l: 'Batch', v: (b) => `<span class="mono">${h(b.batch_id)}</span>` }, { l: 'Purchased', v: (b) => UI.date(b.purchase_date) },
              { l: 'Source', v: (b) => h(b.source) }, { l: 'Supplier', v: (b) => h(b.supplier_name || '—') },
              { l: 'Initial', num: true, v: (b) => UI.qty(b.initial_quantity) }, { l: 'Remaining', num: true, v: (b) => `<strong>${UI.qty(b.remaining_quantity)}</strong>` },
              { l: 'Unit price', num: true, v: (b) => UI.money(b.unit_price) }, { l: 'Expiry', v: (b) => `${UI.date(b.expiration_date)} ${b.remaining_quantity > 0 && b.expiry_state && b.expiry_state !== 'OK' ? UI.badge(b.expiry_state) : ''}` },
              { l: 'Status', v: (b) => UI.badge(b.batch_status) }], d.batches, 'No batches yet')}</div>
            <div class="tab-pane fade" id="dt-purch">${tbl([
              { l: 'Date', v: (r) => UI.date(r.purchase_date) }, { l: 'Txn', v: (r) => `<span class="mono">${h(r.transaction_id)}</span>` }, { l: 'Type', v: (r) => h(r.stock_type) },
              { l: 'Qty', num: true, v: (r) => UI.qty(r.quantity_added) }, { l: 'Unit price', num: true, v: (r) => UI.money(r.unit_price) }, { l: 'Total', num: true, v: (r) => UI.money(r.total_cost) },
              { l: 'Supplier', v: (r) => h(r.supplier_name) }, { l: 'Ref #', v: (r) => h(r.reference_number) }, { l: 'Batch', v: (r) => `<span class="mono">${h(r.batch_id)}</span>` }, { l: 'By', v: (r) => h(r.recorded_by) }], d.purchases, 'No purchases')}</div>
            <div class="tab-pane fade" id="dt-cons">${tbl([
              { l: 'Date', v: (r) => UI.date(r.consumption_date) }, { l: 'Txn', v: (r) => `<span class="mono">${h(r.transaction_id)}</span>` }, { l: 'Batch', v: (r) => `<span class="mono">${h(r.batch_id)}</span>` },
              { l: 'Qty', num: true, v: (r) => UI.qty(r.quantity_used) }, { l: 'Unit cost', num: true, v: (r) => UI.money(r.unit_cost) }, ...(App.isWarehouse() ? [{ l: 'Issued to', v: (r) => h(r.issued_to) }] : []),
              { l: 'Purpose', v: (r) => h(r.purpose) }, { l: 'By', v: (r) => h(r.recorded_by) }], d.consumption, App.isWarehouse() ? 'Nothing issued yet' : 'No consumption recorded')}</div>
            <div class="tab-pane fade" id="dt-adj">${tbl([
              { l: 'Date', v: (r) => UI.date(r.date) }, { l: 'ID', v: (r) => `<span class="mono">${h(r.adjustment_id)}</span>` }, { l: 'Type', v: (r) => h(r.adjustment_type) },
              { l: 'Direction', v: (r) => h(r.direction) }, { l: 'Qty', num: true, v: (r) => UI.qty(r.quantity) }, { l: 'Reason', v: (r) => h(r.reason) }, { l: 'By', v: (r) => h(r.recorded_by) }], d.adjustments, 'No adjustments')}</div>
            <div class="tab-pane fade" id="dt-hist">${tbl([
              { l: 'Date', v: (r) => UI.date(r.date) }, { l: 'Txn', v: (r) => `<span class="mono">${h(r.transaction_id)}</span>` }, { l: 'Type', v: (r) => UI.txnPill(r.transaction_type) },
              { l: 'Qty', num: true, v: (r) => UI.qty(r.quantity) }, { l: 'Previous', num: true, v: (r) => UI.qty(r.previous_balance) }, { l: 'New', num: true, v: (r) => UI.qty(r.new_balance) },
              { l: 'Batches', v: (r) => `<span class="mono small">${h(r.batch_ids)}</span>` }, { l: 'By', v: (r) => h(r.recorded_by) }, { l: 'Remarks', v: (r) => h(r.remarks) }], d.history, 'No transactions')}</div>
          </div>`,
        footer: `<div class="me-auto d-flex gap-2 flex-wrap">
            ${it.status === 'ACTIVE' ? `<button class="btn btn-sm btn-op-additional" data-act="additional"><i class="bi bi-plus-circle me-1"></i>Additional Stock</button>
            <button class="btn btn-sm btn-op-out" data-act="stockout" ${s.available > 0 ? '' : 'disabled'}><i class="bi bi-box-arrow-up me-1"></i>Stock Out</button>` : ''}
            ${admin ? `<button class="btn btn-sm btn-op-adjust" data-act="adjust"><i class="bi bi-sliders me-1"></i>Adjust</button>
            <button class="btn btn-sm btn-outline-secondary" data-act="edit"><i class="bi bi-pencil me-1"></i>Edit details</button>` : ''}
            <button class="btn btn-sm btn-outline-secondary" data-act="history"><i class="bi bi-journal-text me-1"></i>All transactions</button>
          </div><button class="btn btn-light" data-bs-dismiss="modal">Close</button>`
      });
      m.el.querySelector('.modal-footer').addEventListener('click', (e) => {
        const b = e.target.closest('[data-act]');
        if (!b) return;
        m.close();
        const act = b.dataset.act;
        if (act === 'additional') App.go('additional', { item: it.item_id });
        else if (act === 'stockout') App.go('stockout', { item: it.item_id });
        else if (act === 'adjust') Adjustments.open(it.item_id);
        else if (act === 'edit') this.editItem(it.item_id);
        else if (act === 'history') App.go('transactions', { item: it.item_id });
      });
    },

    async editItem(itemId, onSaved) {
      let d;
      try { d = await API.call('inventory.details', { itemId }); } catch (e) { UI.error(e); return; }
      const it = d.item;
      const m = UI.modal({
        title: `<i class="bi bi-pencil me-2"></i>Edit item <span class="text-muted fs-6">${h(it.item_id)}</span>`,
        body: `<form id="ei-form" novalidate>
          <label class="form-label req">Item name</label><input class="form-control mb-2" name="itemName" maxlength="100" required value="${h(it.item_name)}">
          <div class="small text-warning mb-2 d-none" id="ei-sim"></div>
          <div class="row g-2">
            <div class="col-md-6"><label class="form-label req">${App.t('Category')}</label><select class="form-select" name="categoryId" required>${await this.categoryOptions(it.category_id)}</select></div>
            <div class="col-md-3"><label class="form-label req">Unit</label><select class="form-select" name="unit" required ${d.unitLocked ? 'disabled' : ''}>${this.unitOptions(it.unit)}</select></div>
            <div class="col-md-3"><label class="form-label">Minimum stock</label><input class="form-control" name="minimumStock" type="number" min="0" step="0.001" value="${it.minimum_stock}"></div>
          </div>
          ${d.unitLocked ? '<div class="form-text"><i class="bi bi-lock"></i> The unit is locked because transactions exist for this item.</div>' : ''}
          <label class="form-label mt-2">Description</label><textarea class="form-control" name="description" rows="2" maxlength="250">${h(it.description)}</textarea>
          <label class="form-label mt-2">Status</label><select class="form-select" name="status"><option value="ACTIVE" ${it.status === 'ACTIVE' ? 'selected' : ''}>Active</option><option value="INACTIVE" ${it.status === 'INACTIVE' ? 'selected' : ''}>Inactive (hidden from stock entry forms)</option></select>
          <button type="submit" class="d-none"></button></form>`,
        footer: '<button class="btn btn-light" data-bs-dismiss="modal">Cancel</button><button class="btn btn-primary" id="ei-save">Save changes</button>'
      });
      const form = m.el.querySelector('#ei-form');
      const nameIn = form.querySelector('[name=itemName]');
      nameIn.addEventListener('change', async () => {
        const r = await API.call('inventory.checkName', { itemName: nameIn.value, excludeId: it.item_id }).catch(() => null);
        const box = m.el.querySelector('#ei-sim');
        if (r && (r.exact || r.similar.length)) {
          box.innerHTML = r.exact ? `<i class="bi bi-x-circle"></i> "${h(r.exact.item_name)}" already exists (${h(r.exact.item_id)}).`
            : `<i class="bi bi-exclamation-triangle"></i> Similar: ${r.similar.map((x) => h(x.item_name)).join(', ')}`;
          box.classList.remove('d-none');
        } else box.classList.add('d-none');
      });
      const save = () => UI.busy(m.el.querySelector('#ei-save'), async () => {
        if (!UI.requireFields(form)) return;
        const data = UI.formData(form);
        if (d.unitLocked) data.unit = it.unit;
        try {
          await API.call('inventory.update', Object.assign({ itemId: it.item_id }, data));
          m.close();
          UI.toast('Item updated.');
          if (onSaved) onSaved(); else if (App.current === 'inventory' || App.current === 'availability') App.refresh();
        } catch (e) { UI.error(e); }
      });
      m.el.querySelector('#ei-save').onclick = save;
      form.addEventListener('submit', (e) => { e.preventDefault(); save(); });
    }
  };

  window.Shared = Shared;
})();
