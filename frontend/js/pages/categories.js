'use strict';
/* Categories (warehouse: "sections"): list for everyone; add / edit / deactivate for administrators. */
(function () {
  const { h } = UI;

  /** Wording for the current site: canteen "category", warehouse "section". */
  const W = () => ({ one: App.t('category'), One: App.t('Category'), many: App.t('categories') });

  function edit(cat, onSaved) {
    const w = W();
    const m = UI.modal({
      title: cat ? `<i class="bi bi-pencil me-2"></i>Edit ${w.one}` : `<i class="bi bi-tag me-2"></i>Add ${w.one}`,
      body: `<form id="cat-form" novalidate>
        <label class="form-label req" for="cat-name">${w.One} name</label><input class="form-control mb-2" id="cat-name" name="categoryName" maxlength="60" required value="${h(cat ? cat.category_name : '')}">
        <label class="form-label" for="cat-desc">Description</label><input class="form-control mb-2" id="cat-desc" name="description" maxlength="200" value="${h(cat ? cat.description : '')}">
        ${cat ? `<label class="form-label" for="cat-status">Status</label><select class="form-select" id="cat-status" name="status"><option value="ACTIVE" ${cat.status === 'ACTIVE' ? 'selected' : ''}>Active</option><option value="INACTIVE" ${cat.status === 'INACTIVE' ? 'selected' : ''}>Inactive (not offered for new items)</option></select>` : ''}
        <button type="submit" class="d-none"></button></form>`,
      footer: '<button class="btn btn-light" data-bs-dismiss="modal">Cancel</button><button class="btn btn-primary" id="cat-save">Save</button>'
    });
    const form = m.el.querySelector('#cat-form');
    const save = () => UI.busy(m.el.querySelector('#cat-save'), async () => {
      if (!UI.requireFields(form)) return;
      try {
        const data = UI.formData(form);
        if (cat) await API.call('categories.update', Object.assign({ categoryId: cat.category_id }, data));
        else await API.call('categories.create', data);
        Shared.invalidate();
        m.close();
        UI.toast(cat ? `${w.One} updated.` : `${w.One} added.`);
        onSaved();
      } catch (e) { UI.error(e); }
    });
    m.el.querySelector('#cat-save').onclick = save;
    form.addEventListener('submit', (e) => { e.preventDefault(); save(); });
  }

  App.register('categories', {
    title: 'Categories',
    async render(el) {
      const cats = await Shared.categories(true);
      const admin = App.isAdmin();
      const w = W();
      const heading = App.isWarehouse() ? 'Warehouse sections' : 'Item categories';
      el.innerHTML = `<div class="panel" style="max-width:1000px"><div class="panel-h"><div><h2>${heading}</h2><div class="small-muted">${cats.length} ${w.many}${admin ? '' : ` · only administrators can change ${w.many}`}</div></div>
        ${admin ? `<button class="btn btn-primary btn-sm" id="cat-add"><i class="bi bi-plus-lg me-1"></i>Add ${w.one}</button>` : ''}</div><div class="panel-b p0" id="cat-table"></div></div>`;
      UI.dataTable(el.querySelector('#cat-table'), [
        { key: 'category_id', label: 'ID', render: (r) => `<span class="mono">${h(r.category_id)}</span>` },
        { key: 'category_name', label: 'Name', render: (r) => `<span class="fw-600">${h(r.category_name)}</span>` },
        { key: 'description', label: 'Description', render: (r) => `<span class="small">${h(r.description)}</span>` },
        { key: 'item_count', label: 'Items', num: true },
        { key: 'status', label: 'Status', render: (r) => UI.badge(r.status) },
        ...(admin ? [{ key: 'a', label: '', sortable: false, cls: 'text-end', render: (r) => `<button class="btn btn-sm btn-light" data-edit="${h(r.category_id)}"><i class="bi bi-pencil"></i> Edit</button>` }] : [])
      ], { rows: cats, initialSort: 'category_name', pageSize: 50 });
      if (admin) {
        el.querySelector('#cat-add').onclick = () => edit(null, () => App.refresh());
        el.addEventListener('click', (e) => { const b = e.target.closest('[data-edit]'); if (b) edit(cats.find((c) => c.category_id === b.dataset.edit), () => App.refresh()); });
      }
    }
  });
})();
