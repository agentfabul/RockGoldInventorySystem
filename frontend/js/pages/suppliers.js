'use strict';
/* Suppliers: staff can register; admins can edit/deactivate; purchase history per supplier. */
(function () {
  const { h } = UI;

  function edit(s, onSaved) {
    const v = (k) => h(s ? s[k] : '');
    const m = UI.modal({
      title: s ? `<i class="bi bi-pencil me-2"></i>Edit supplier <span class="text-muted fs-6">${h(s.supplier_id)}</span>` : '<i class="bi bi-truck me-2"></i>Register supplier',
      body: `<form id="sup-form" novalidate><div class="row g-2">
        <div class="col-12"><label class="form-label req">Supplier name</label><input class="form-control" name="supplierName" maxlength="100" required value="${v('supplier_name')}"></div>
        <div class="col-md-6"><label class="form-label">Contact person</label><input class="form-control" name="contactPerson" maxlength="100" value="${v('contact_person')}"></div>
        <div class="col-md-6"><label class="form-label">Contact number</label><input class="form-control" name="contactNumber" maxlength="40" value="${v('contact_number')}"></div>
        <div class="col-md-6"><label class="form-label">Email</label><input type="email" class="form-control" name="email" maxlength="120" value="${v('email')}"></div>
        <div class="col-md-6">${s ? `<label class="form-label">Status</label><select class="form-select" name="status"><option value="ACTIVE" ${s.status === 'ACTIVE' ? 'selected' : ''}>Active</option><option value="INACTIVE" ${s.status === 'INACTIVE' ? 'selected' : ''}>Inactive</option></select>` : ''}</div>
        <div class="col-12"><label class="form-label">Address</label><input class="form-control" name="address" maxlength="250" value="${v('address')}"></div>
        <div class="col-12"><label class="form-label">Remarks</label><textarea class="form-control" name="remarks" rows="2" maxlength="250">${v('remarks')}</textarea></div>
        </div><button type="submit" class="d-none"></button></form>`,
      footer: '<button class="btn btn-light" data-bs-dismiss="modal">Cancel</button><button class="btn btn-primary" id="sup-save">Save</button>'
    });
    const form = m.el.querySelector('#sup-form');
    const save = () => UI.busy(m.el.querySelector('#sup-save'), async () => {
      if (!UI.requireFields(form)) return;
      try {
        const data = UI.formData(form);
        if (s) await API.call('suppliers.update', Object.assign({ supplierId: s.supplier_id }, data));
        else await API.call('suppliers.create', data);
        Shared.invalidate();
        m.close();
        UI.toast(s ? 'Supplier updated.' : 'Supplier registered.');
        onSaved();
      } catch (e) { UI.error(e); }
    });
    m.el.querySelector('#sup-save').onclick = save;
    form.addEventListener('submit', (e) => { e.preventDefault(); save(); });
  }

  async function details(id) {
    const d = await API.call('suppliers.details', { supplierId: id });
    const s = d.supplier;
    UI.modal({
      size: 'xl', title: `<i class="bi bi-truck me-2"></i>${h(s.supplier_name)} <span class="text-muted fs-6">${h(s.supplier_id)}</span>`,
      body: `<div class="row g-3 mb-3">
          <div class="col-md-6"><dl class="kv"><dt>Contact person</dt><dd>${h(s.contact_person) || '—'}</dd><dt>Contact number</dt><dd>${h(s.contact_number) || '—'}</dd>
          <dt>Email</dt><dd>${h(s.email) || '—'}</dd><dt>Address</dt><dd>${h(s.address) || '—'}</dd><dt>Remarks</dt><dd>${h(s.remarks) || '—'}</dd><dt>Status</dt><dd>${UI.badge(s.status)}</dd></dl></div>
          <div class="col-md-3"><div class="stat-card"><div class="ic ic-green"><i class="bi bi-receipt"></i></div><div><div class="lbl">Purchases</div><div class="val">${d.totals.count}</div></div></div></div>
          <div class="col-md-3"><div class="stat-card"><div class="ic ic-cream"><i class="bi bi-cash-coin"></i></div><div><div class="lbl">Total purchased</div><div class="val">${UI.money(d.totals.amount)}</div></div></div></div></div>
        <h6 class="fw-bold">Purchase history</h6><div id="sd-p"></div><h6 class="fw-bold mt-3">Items purchased</h6><div id="sd-l"></div>`
    });
    UI.dataTable(document.getElementById('sd-p'), [
      { key: 'purchase_date', label: 'Date', render: (r) => UI.date(r.purchase_date) }, { key: 'purchase_id', label: 'Purchase', render: (r) => `<span class="mono">${h(r.purchase_id)}</span>` },
      { key: 'entry_type', label: 'Type' }, { key: 'reference_number', label: 'Ref #' }, { key: 'line_count', label: 'Lines', num: true },
      { key: 'total_amount', label: 'Amount', num: true, render: (r) => UI.money(r.total_amount) }, { key: 'recorded_by', label: 'By' }
    ], { rows: d.purchases, pageSize: 10, initialSort: 'purchase_date', initialDir: 'desc', empty: UI.emptyState('receipt', 'No purchases yet') });
    UI.dataTable(document.getElementById('sd-l'), [
      { key: 'purchase_date', label: 'Date', render: (r) => UI.date(r.purchase_date) }, { key: 'item_name', label: 'Item' }, { key: 'stock_type', label: 'Type' },
      { key: 'quantity', label: 'Qty', num: true, render: (r) => UI.qtyUnit(r.quantity, r.unit) }, { key: 'unit_price', label: 'Unit price', num: true, render: (r) => UI.money(r.unit_price) },
      { key: 'total_cost', label: 'Total', num: true, render: (r) => UI.money(r.total_cost) }
    ], { rows: d.lines, pageSize: 10, initialSort: 'purchase_date', initialDir: 'desc', empty: UI.emptyState('box', 'No items purchased') });
  }

  App.register('suppliers', {
    title: 'Suppliers',
    async render(el) {
      const sups = await Shared.suppliers(true);
      const admin = App.isAdmin();
      el.innerHTML = `<div class="panel"><div class="panel-h"><div><h2>Supplier directory</h2><div class="small-muted">${sups.length} supplier(s) · purchases and totals are all-time</div></div>
        <div class="d-flex gap-2"><input type="search" class="form-control form-control-sm" id="sup-q" placeholder="Search suppliers" style="width:220px">
        <button class="btn btn-primary btn-sm" id="sup-add"><i class="bi bi-plus-lg me-1"></i>Register supplier</button></div></div><div class="panel-b p0" id="sup-table"></div></div>`;
      const t = UI.dataTable(el.querySelector('#sup-table'), [
        { key: 'supplier_id', label: 'ID', render: (r) => `<span class="mono">${h(r.supplier_id)}</span>` },
        { key: 'supplier_name', label: 'Name', render: (r) => `<span class="fw-600">${h(r.supplier_name)}</span>` },
        { key: 'contact_person', label: 'Contact person' }, { key: 'contact_number', label: 'Contact number' },
        { key: 'email', label: 'Email' },
        { key: 'purchase_count', label: 'Purchases', num: true },
        { key: 'total_purchases', label: 'Total purchased', num: true, render: (r) => UI.money(r.total_purchases) },
        { key: 'last_purchase', label: 'Last purchase', render: (r) => UI.date(r.last_purchase) },
        { key: 'status', label: 'Status', render: (r) => UI.badge(r.status) },
        { key: 'a', label: '', sortable: false, cls: 'text-end', render: (r) => `<button class="btn btn-sm btn-light" data-view="${h(r.supplier_id)}" title="Purchase history"><i class="bi bi-clock-history"></i></button>${admin ? ` <button class="btn btn-sm btn-light" data-edit="${h(r.supplier_id)}" title="Edit"><i class="bi bi-pencil"></i></button>` : ''}` }
      ], { rows: sups, initialSort: 'supplier_name', onRowClick: (r) => details(r.supplier_id).catch(UI.error) });
      el.querySelector('#sup-q').addEventListener('input', (e) => {
        const q = e.target.value.trim().toLowerCase();
        t.setRows(sups.filter((s) => `${s.supplier_name} ${s.supplier_id} ${s.contact_person} ${s.contact_number} ${s.email}`.toLowerCase().includes(q)));
      });
      el.querySelector('#sup-add').onclick = () => edit(null, () => App.refresh());
      el.addEventListener('click', (e) => {
        const v = e.target.closest('[data-view]');
        if (v) details(v.dataset.view).catch(UI.error);
        const ed = e.target.closest('[data-edit]');
        if (ed) edit(sups.find((s) => s.supplier_id === ed.dataset.edit), () => App.refresh());
      });
    }
  });
})();
