'use strict';
/* Inventory masterlist: searchable, sortable, paginated, with per-item actions. */
(function () {
  const { h } = UI;

  App.register('inventory', {
    title: 'Inventory', usesPeriod: true,
    async render(el) {
      const { month, year } = App.period;
      const [data, cats] = await Promise.all([API.call('inventory.list', { month, year }), Shared.categories()]);
      const admin = App.isAdmin();
      el.innerHTML = `
        <div class="panel">
          <div class="panel-h">
            <div><h2>Inventory masterlist</h2><div class="small-muted">Movement columns show <strong>${h(data.label)}</strong>; Available is the current balance from batches.</div></div>
            <div class="d-flex gap-2 flex-wrap align-items-center">
              <input type="search" class="form-control form-control-sm" style="width:220px" id="inv-q" placeholder="Search name, ID or ${App.t('category')}">
              <select class="form-select form-select-sm w-auto" id="inv-cat"><option value="">All ${App.t('categories')}</option>${cats.map((c) => `<option value="${h(c.category_id)}">${h(c.category_name)}</option>`).join('')}</select>
              <select class="form-select form-select-sm w-auto" id="inv-status">
                <option value="">All statuses</option><option>IN STOCK</option><option>LOW STOCK</option><option>OUT OF STOCK</option><option>EXPIRING SOON</option><option>EXPIRED</option><option value="INACTIVE">Inactive items</option>
              </select>
              <button class="btn btn-sm btn-op-initial" id="inv-initial"><i class="bi bi-box-arrow-in-down me-1"></i>Initial Stock</button>
              <button class="btn btn-sm btn-op-new" id="inv-new"><i class="bi bi-stars me-1"></i>New Item</button>
            </div>
          </div>
          <div class="panel-b p0" id="inv-table"></div>
        </div>`;

      const cols = [
        { key: 'item_id', label: 'Item ID', render: (r) => `<span class="mono">${h(r.item_id)}</span>` },
        { key: 'item_name', label: 'Name', render: (r) => `<div class="fw-600">${h(r.item_name)}</div>${r.item_status === 'INACTIVE' ? UI.badge('INACTIVE') : ''}` },
        { key: 'category_name', label: App.t('Category'), render: (r) => `<span class="small">${h(r.category_name)}</span>` },
        { key: 'unit', label: 'Unit' },
        { key: 'beginning', label: 'Beginning', num: true, render: (r) => UI.qty(r.beginning) },
        { key: 'initial', label: 'Initial', num: true, render: (r) => (r.initial ? `<span class="text-forest">${UI.qty(r.initial)}</span>` : '0') },
        { key: 'additional', label: 'Additional', num: true, render: (r) => (r.additional ? `<span style="color:var(--c-additional)">${UI.qty(r.additional)}</span>` : '0') },
        { key: 'stock_out', label: 'Stock Out', num: true, render: (r) => (r.stock_out ? `<span class="text-danger">${UI.qty(r.stock_out)}</span>` : '0') },
        { key: 'adjustments', label: 'Adj.', num: true, render: (r) => (r.adjustments ? `<span style="color:var(--c-adjust)">${r.adjustments > 0 ? '+' : ''}${UI.qty(r.adjustments)}</span>` : '0') },
        { key: 'available', label: 'Available', num: true, render: (r) => `<strong>${UI.qty(r.available)}</strong>` },
        { key: 'minimum_stock', label: 'Min', num: true, render: (r) => UI.qty(r.minimum_stock) },
        { key: 'nearest_expiry', label: 'Nearest expiry', render: (r) => (r.nearest_expiry ? `<span class="small">${UI.date(r.nearest_expiry)}</span>` : '<span class="text-muted">—</span>') },
        { key: 'status', label: 'Status', value: (r) => ['OUT OF STOCK', 'EXPIRED', 'LOW STOCK', 'EXPIRING SOON', 'IN STOCK'].indexOf(r.status), render: (r) => UI.flags(r.flags) },
        {
          key: 'actions', label: '', sortable: false, cls: 'text-end',
          render: (r) => `<div class="dropdown row-actions"><button class="btn btn-sm btn-light" data-bs-toggle="dropdown" aria-label="Actions"><i class="bi bi-three-dots-vertical"></i></button>
            <ul class="dropdown-menu dropdown-menu-end">
              <li><button class="dropdown-item" data-a="view" data-id="${h(r.item_id)}"><i class="bi bi-eye me-2"></i>View details</button></li>
              ${admin ? `<li><button class="dropdown-item" data-a="edit" data-id="${h(r.item_id)}"><i class="bi bi-pencil me-2"></i>Edit details</button></li>` : ''}
              <li><hr class="dropdown-divider"></li>
              <li><button class="dropdown-item" data-a="initial" data-id="${h(r.item_id)}"><i class="bi bi-box-arrow-in-down me-2" style="color:var(--c-initial)"></i>Initial Stock</button></li>
              <li><button class="dropdown-item ${r.item_status !== 'ACTIVE' ? 'disabled' : ''}" data-a="additional" data-id="${h(r.item_id)}"><i class="bi bi-plus-circle me-2" style="color:var(--c-additional)"></i>Additional Stock</button></li>
              <li><button class="dropdown-item ${r.available > 0 && r.item_status === 'ACTIVE' ? '' : 'disabled'}" data-a="stockout" data-id="${h(r.item_id)}"><i class="bi bi-box-arrow-up me-2" style="color:var(--c-out)"></i>Stock Out</button></li>
              ${admin ? `<li><button class="dropdown-item" data-a="adjust" data-id="${h(r.item_id)}"><i class="bi bi-sliders me-2" style="color:var(--c-adjust)"></i>Adjust</button></li>` : ''}
              <li><button class="dropdown-item" data-a="history" data-id="${h(r.item_id)}"><i class="bi bi-journal-text me-2"></i>Transaction history</button></li>
            </ul></div>`
        }
      ];
      const table = UI.dataTable(el.querySelector('#inv-table'), cols, {
        rows: [], pageSize: 25, initialSort: 'item_name',
        empty: UI.emptyState('boxes', 'No items found', 'Register items with Initial Stock or New Item.'),
        onRowClick: (r) => Shared.itemDetails(r.item_id),
        footerRow: (rows) => `<tr><td colspan="9">${rows.length} item(s)</td><td colspan="5" class="small text-muted fw-normal">Stock value: ${UI.money(rows.reduce((a, r) => a + r.stock_value, 0))}</td></tr>`
      });
      const filter = () => {
        const q = el.querySelector('#inv-q').value.trim().toLowerCase();
        const cat = el.querySelector('#inv-cat').value;
        const st = el.querySelector('#inv-status').value;
        table.setRows(data.items.filter((r) => (!q || `${r.item_name} ${r.item_id} ${r.category_name}`.toLowerCase().includes(q))
          && (!cat || r.category_id === cat)
          && (!st || (st === 'INACTIVE' ? r.item_status === 'INACTIVE' : r.flags.includes(st)))));
      };
      el.querySelector('#inv-q').addEventListener('input', filter);
      el.querySelector('#inv-cat').addEventListener('change', filter);
      el.querySelector('#inv-status').addEventListener('change', filter);
      filter();
      el.querySelector('#inv-initial').onclick = () => App.go('initial');
      el.querySelector('#inv-new').onclick = () => App.go('newitem');
      el.addEventListener('click', async (e) => {
        const b = e.target.closest('[data-a]');
        if (!b || b.classList.contains('disabled')) return;
        const id = b.dataset.id;
        const item = data.items.find((x) => x.item_id === id);
        switch (b.dataset.a) {
          case 'view': Shared.itemDetails(id); break;
          case 'edit': Shared.editItem(id); break;
          case 'additional': App.go('additional', { item: id }); break;
          case 'stockout': App.go('stockout', { item: id }); break;
          case 'adjust': Adjustments.open(id, () => App.refresh()); break;
          case 'history': App.go('transactions', { item: id }); break;
          case 'initial':
            if (await UI.confirm({
              title: 'Item already exists',
              body: `<p><strong>${h(item.item_name)}</strong> (${h(id)}) is already registered in the masterlist, so it cannot be entered as Initial Stock again.</p>
                <p class="mb-0">To add purchased quantity to this item, use <strong>Additional Stock</strong>.</p>`,
              okText: 'Use Additional Stock', okClass: 'btn-op-additional'
            })) App.go('additional', { item: id });
            break;
          default:
        }
      });
    }
  });
})();
