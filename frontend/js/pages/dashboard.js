'use strict';
/* Dashboard: cards, charts and lists — all figures come from the database. */
(function () {
  const { h } = UI;
  const PALETTE = ['#245C45', '#C98A0B', '#1F6FD1', '#C8372D', '#7A4BC2', '#2A9D8F', '#E76F51', '#6C757D', '#8AB17D', '#E9C46A', '#264653', '#F4A261', '#9D4EDD', '#4D908E', '#577590'];
  const TYPE_COLORS = { 'INITIAL STOCK': '#245C45', 'NEW ITEM REGISTRATION': '#1F6FD1', 'ADDITIONAL STOCK': '#C98A0B', 'STOCK OUT': '#C8372D', 'ADJUSTMENT IN': '#9D7BD8', 'ADJUSTMENT OUT': '#5E35A0' };

  function card(icon, cls, label, value, sub, link) {
    return `<div class="col-xxl-3 col-xl-3 col-md-4 col-sm-6"><div class="stat-card ${link ? 'clickable' : ''}" ${link ? `data-link="${h(link)}"` : ''}>
      <div class="ic ${cls}"><i class="bi bi-${icon}"></i></div><div class="min-w-0"><div class="lbl">${h(label)}</div><div class="val">${value}</div><div class="sub">${sub || '&nbsp;'}</div></div></div></div>`;
  }

  function list(title, icon, items, render, empty, link) {
    return `<div class="col-xl-4 col-lg-6"><div class="panel h-100"><div class="panel-h"><h3><i class="bi bi-${icon} me-2 text-forest"></i>${h(title)}</h3>
      ${link ? `<button class="btn btn-sm btn-link p-0" data-link="${h(link)}">View all</button>` : ''}</div>
      <div class="panel-b p0">${items.length ? `<ul class="list-compact">${items.map(render).join('')}</ul>` : UI.emptyState('inbox', empty)}</div></div></div>`;
  }

  App.register('dashboard', {
    title: 'Dashboard', usesPeriod: true,
    async render(el) {
      const IN_COLOR = App.isWarehouse() ? '#2F5D8A' : '#245C45'; // stock-in series follows the site theme
      const { month, year } = App.period;
      const d = await API.call('dashboard.get', { month, year });
      const c = d.cards;
      el.innerHTML = `
        <div class="d-flex justify-content-between align-items-center mb-3 flex-wrap gap-2">
          <div><div class="small-muted">Showing</div><div class="fs-5 fw-bold">${h(d.label)}</div></div>
          <div class="d-flex gap-2 flex-wrap">
            <button class="btn btn-sm btn-op-initial" data-link="initial"><i class="bi bi-box-arrow-in-down me-1"></i>Initial Stock</button>
            <button class="btn btn-sm btn-op-additional" data-link="additional"><i class="bi bi-plus-circle me-1"></i>Additional Stock</button>
            <button class="btn btn-sm btn-op-new" data-link="newitem"><i class="bi bi-stars me-1"></i>New Item</button>
            <button class="btn btn-sm btn-op-out" data-link="stockout"><i class="bi bi-box-arrow-up me-1"></i>Stock Out</button>
          </div>
        </div>
        <div class="row g-3 mb-3">
          ${card('boxes', 'ic-gray', 'Total registered items', c.totalItems, c.inactiveItems ? `${c.inactiveItems} inactive not counted` : 'Active items', 'inventory')}
          ${card('box-seam', 'ic-green', 'Items in stock', c.itemsInStock, `Stock value ${UI.money(c.stockValue)}`, 'availability?f=AVAILABLE')}
          ${card('box-arrow-in-down', 'ic-green', 'Initial / new item stock', `${c.initialEntries} <small class="fs-6 text-muted">entries</small>`, UI.money(c.initialCost), 'transactions?type=INITIAL STOCK')}
          ${card('plus-circle', 'ic-amber', 'Additional stock', `${c.additionalEntries} <small class="fs-6 text-muted">entries</small>`, UI.money(c.additionalCost), 'transactions?type=ADDITIONAL STOCK')}
          ${card('box-arrow-up', 'ic-red', App.t('Consumption'), `${c.consumptionEntries} <small class="fs-6 text-muted">entries</small>`, `FIFO cost ${UI.money(c.consumptionCost)}`, 'transactions?type=STOCK OUT')}
          ${card('cash-coin', 'ic-cream', 'Monthly purchase expenses', UI.money(c.purchaseExpense), `${c.purchaseCount} purchase${c.purchaseCount === 1 ? '' : 's'}`, 'reports')}
          ${card('exclamation-triangle', 'ic-amber', 'Low stock', c.lowStock, 'At or below minimum', 'availability?f=LOW')}
          ${card('x-octagon', 'ic-red', 'Out of stock', c.outOfStock, 'No quantity available', 'availability?f=OUT')}
          ${card('hourglass-split', 'ic-purple', 'Expiring soon', c.expiringSoon, `Within ${h(App.settings.EXPIRY_WARNING_DAYS)} days${c.expired ? ` · <span class="text-danger fw-600">${c.expired} expired</span>` : ''}`, 'availability?f=EXPIRING')}
        </div>
        <div class="row g-3 mb-3">
          <div class="col-xl-8"><div class="panel h-100"><div class="panel-h"><h3>Stock in vs stock out (peso value, 12 months)</h3></div><div class="panel-b"><div class="chart-box tall"><canvas id="ch-inout"></canvas></div></div></div></div>
          <div class="col-xl-4"><div class="panel h-100"><div class="panel-h"><h3>Inventory value by ${App.t('category')}</h3></div><div class="panel-b"><div class="chart-box tall"><canvas id="ch-cat"></canvas></div></div></div></div>
          <div class="col-xl-6"><div class="panel h-100"><div class="panel-h"><h3>Initial vs additional purchases</h3></div><div class="panel-b"><div class="chart-box"><canvas id="ch-initadd"></canvas></div></div></div></div>
          <div class="col-xl-6"><div class="panel h-100"><div class="panel-h"><h3>Purchase expense trend</h3></div><div class="panel-b"><div class="chart-box"><canvas id="ch-exp"></canvas></div></div></div></div>
          <div class="col-xl-6"><div class="panel h-100"><div class="panel-h"><h3>Top 10 ${App.t('consumed')} items · ${h(d.label)}</h3><span class="small-muted">by FIFO value</span></div><div class="panel-b"><div class="chart-box tall"><canvas id="ch-top"></canvas></div></div></div></div>
          <div class="col-xl-6"><div class="panel h-100"><div class="panel-h"><h3>Monthly movement by transaction type</h3><span class="small-muted">number of entries</span></div><div class="panel-b"><div class="chart-box tall"><canvas id="ch-move"></canvas></div></div></div></div>
        </div>
        <div class="row g-3">
          ${list('Recent purchases', 'cart', d.lists.recentPurchases, (p) => `<li><div><div class="fw-600">${h(p.supplier_name)}</div><div class="small-muted">${UI.date(p.purchase_date)} · ${p.line_count} line(s) · <span class="mono">${h(p.purchase_id)}</span></div></div><div class="num fw-600">${UI.money(p.total_amount)}</div></li>`, 'No purchases this month', 'transactions?type=ADDITIONAL STOCK')}
          ${list(App.isWarehouse() ? 'Recently issued' : 'Recent consumption', 'box-arrow-up', d.lists.recentConsumption, (t) => `<li><div><div class="fw-600">${h(t.item_name)}</div><div class="small-muted">${UI.date(t.date)} · ${h(t.remarks)}</div></div><div class="num text-danger">−${UI.qtyUnit(t.quantity, t.unit)}</div></li>`, 'No consumption this month', 'transactions?type=STOCK OUT')}
          ${list('Recent adjustments', 'sliders', d.lists.recentAdjustments, (a) => `<li><div><div class="fw-600">${h(a.item_name)}</div><div class="small-muted">${UI.date(a.date)} · ${h(a.adjustment_type)} · ${h(a.reason)}</div></div><div class="num">${a.direction === 'INCREASE' ? '+' : '−'}${UI.qtyUnit(a.quantity, a.unit)}</div></li>`, 'No adjustments this month')}
          ${list('Low stock alerts', 'exclamation-triangle', d.lists.lowStock, (i) => `<li data-item="${h(i.item_id)}" style="cursor:pointer"><div><div class="fw-600">${h(i.item_name)}</div><div class="small-muted">Minimum ${UI.qty(i.minimum_stock)} ${h(i.unit)}</div></div><div class="text-end">${UI.badge(i.status)}<div class="num small">${UI.qtyUnit(i.available, i.unit)}</div></div></li>`, 'No low-stock items', 'availability?f=LOW')}
          ${list('Expiration alerts', 'hourglass-split', d.lists.expiring, (b) => `<li data-item="${h(b.item_id)}" style="cursor:pointer"><div><div class="fw-600">${h(b.item_name)}</div><div class="small-muted">Batch <span class="mono">${h(b.batch_id)}</span> · ${UI.qtyUnit(b.remaining_quantity, b.unit)}</div></div><div class="text-end">${UI.badge(b.expired ? 'EXPIRED' : 'EXPIRING SOON')}<div class="small">${UI.date(b.expiration_date)}</div></div></li>`, 'Nothing expiring soon', 'availability?f=EXPIRING')}
          ${list('Recent transactions', 'journal-text', d.lists.recentTransactions, (t) => `<li><div><div class="fw-600">${h(t.item_name)}</div><div class="small-muted">${UI.date(t.date)} · <span class="mono">${h(t.transaction_id)}</span></div></div><div class="text-end">${UI.txnPill(t.transaction_type)}<div class="num small">${UI.qtyUnit(t.quantity, t.unit)}</div></div></li>`, 'No transactions this month', 'transactions')}
        </div>`;

      el.addEventListener('click', (e) => {
        const l = e.target.closest('[data-link]');
        if (l) {
          const [page, q] = l.dataset.link.split('?');
          const params = Object.fromEntries(new URLSearchParams(q || ''));
          if (params.f) { params.f = params.f; }
          App.go(page, params);
          return;
        }
        const it = e.target.closest('[data-item]');
        if (it) Shared.itemDetails(it.dataset.item);
      });

      // ---------------- charts ----------------
      const ch = d.charts;
      const peso = (v) => UI.money(v);
      Chart.defaults.font.family = '"Segoe UI", system-ui, sans-serif';
      Chart.defaults.color = '#5b645f';
      Chart.defaults.animation = { duration: 300 };
      const moneyAxis = { ticks: { callback: (v) => `${App.settings.CURRENCY_SYMBOL || '₱'}${Number(v).toLocaleString()}` }, beginAtZero: true, grid: { color: '#EEF1EF' } };
      const moneyTip = { callbacks: { label: (c) => `${c.dataset.label}: ${peso(c.parsed.y !== undefined ? c.parsed.y : c.parsed)}` } };
      const charts = [];
      const make = (id, cfg) => { const cv = el.querySelector(`#${id}`); if (cv) charts.push(new Chart(cv, cfg)); };
      const noData = (arr) => !arr.some((v) => v > 0);

      make('ch-inout', {
        type: 'bar',
        data: { labels: ch.labels, datasets: [
          { label: 'Stock in', data: ch.stockInValue, backgroundColor: IN_COLOR, borderRadius: 4 },
          { label: 'Stock out', data: ch.stockOutValue, backgroundColor: '#C8372D', borderRadius: 4 }] },
        options: { maintainAspectRatio: false, plugins: { tooltip: moneyTip }, scales: { y: moneyAxis, x: { grid: { display: false } } } }
      });
      if (ch.valueByCategory.length) {
        make('ch-cat', {
          type: 'doughnut',
          data: { labels: ch.valueByCategory.map((c) => c.category), datasets: [{ data: ch.valueByCategory.map((c) => c.value), backgroundColor: PALETTE, borderWidth: 1 }] },
          options: { maintainAspectRatio: false, cutout: '58%', plugins: { legend: { position: 'bottom', labels: { boxWidth: 10, font: { size: 11 } } }, tooltip: { callbacks: { label: (c) => `${c.label}: ${peso(c.parsed)}` } } } }
        });
      } else el.querySelector('#ch-cat').parentElement.innerHTML = UI.emptyState('pie-chart', 'No stock value yet');
      make('ch-initadd', {
        type: 'bar',
        data: { labels: ch.labels, datasets: [
          { label: 'Initial / new item', data: ch.initialValue, backgroundColor: IN_COLOR, borderRadius: 4, stack: 's' },
          { label: 'Additional', data: ch.additionalValue, backgroundColor: '#C98A0B', borderRadius: 4, stack: 's' }] },
        options: { maintainAspectRatio: false, plugins: { tooltip: moneyTip }, scales: { y: Object.assign({ stacked: true }, moneyAxis), x: { stacked: true, grid: { display: false } } } }
      });
      make('ch-exp', {
        type: 'line',
        data: { labels: ch.labels, datasets: [{ label: 'Purchase expenses', data: ch.purchaseExpense, borderColor: IN_COLOR, backgroundColor: App.isWarehouse() ? 'rgba(47,93,138,.12)' : 'rgba(36,92,69,.12)', fill: true, tension: .3, pointRadius: 3 }] },
        options: { maintainAspectRatio: false, plugins: { legend: { display: false }, tooltip: moneyTip }, scales: { y: moneyAxis, x: { grid: { display: false } } } }
      });
      if (ch.topConsumed.length) {
        make('ch-top', {
          type: 'bar',
          data: { labels: ch.topConsumed.map((t) => t.item_name), datasets: [{ label: App.isWarehouse() ? 'Issued value' : 'Consumption value', data: ch.topConsumed.map((t) => t.value), backgroundColor: '#C8372D', borderRadius: 4 }] },
          options: {
            indexAxis: 'y', maintainAspectRatio: false,
            plugins: { legend: { display: false }, tooltip: { callbacks: { label: (c) => { const t = ch.topConsumed[c.dataIndex]; return `${peso(t.value)} · ${UI.qty(t.quantity)} ${t.unit} (${t.entries} entr${t.entries === 1 ? 'y' : 'ies'})`; } } } },
            scales: { x: moneyAxis, y: { grid: { display: false } } }
          }
        });
      } else el.querySelector('#ch-top').parentElement.innerHTML = UI.emptyState('bar-chart', App.isWarehouse() ? 'Nothing issued this month' : 'No consumption recorded this month');
      make('ch-move', {
        type: 'bar',
        data: { labels: ch.labels, datasets: ch.movementByType.map((m) => ({ label: m.type, data: m.counts, backgroundColor: TYPE_COLORS[m.type], stack: 's', borderRadius: 2 })) },
        options: { maintainAspectRatio: false, plugins: { legend: { position: 'bottom', labels: { boxWidth: 10, font: { size: 11 } } } },
          scales: { y: { stacked: true, beginAtZero: true, ticks: { precision: 0 }, grid: { color: '#EEF1EF' } }, x: { stacked: true, grid: { display: false } } } }
      });
      if (noData(ch.stockInValue) && noData(ch.stockOutValue)) {
        el.querySelector('#ch-inout').closest('.panel-b').insertAdjacentHTML('afterbegin', '<div class="small-muted mb-1">No stock movement in the last 12 months yet.</div>');
      }
      return () => charts.forEach((x) => x.destroy());
    }
  });
})();
