'use strict';
/* Monthly monitoring, closing and reopening. */
(function () {
  const { h } = UI;

  App.register('monthly', {
    title: 'Monthly Monitoring', usesPeriod: true,
    async render(el) {
      const { month, year } = App.period;
      const [m, hist] = await Promise.all([API.call('monthly.get', { month, year }), API.call('monthly.history')]);
      const admin = App.isAdmin();
      const t = m.totals;
      // Adjustments were retired; their columns only appear for months that still have old adjustment movement.
      const hasAdj = m.rows.some((r) => Number(r.adj_in || 0) !== 0 || Number(r.adj_out || 0) !== 0);
      el.innerHTML = `
        <div class="row g-3">
          <div class="col-xl-9">
            <div class="panel">
              <div class="panel-h">
                <div><h2>${h(m.label)} ${UI.badge(m.status)}</h2>
                  <div class="small-muted">${m.status === 'CLOSED' ? `Frozen snapshot · closed ${h(m.closedAt)} by ${h(m.closedBy)}` : 'Live figures from the transaction ledger'} · ${h(m.start)} to ${h(m.end)}</div></div>
                <div class="d-flex gap-2 align-items-center">
                  <input type="search" class="form-control form-control-sm" id="mm-q" placeholder="Filter items" style="width:180px">
                  ${admin && m.canClose ? '<button class="btn btn-sm btn-primary" id="mm-close"><i class="bi bi-lock me-1"></i>Close month</button>' : ''}
                  ${admin && m.canReopen ? '<button class="btn btn-sm btn-outline-danger" id="mm-reopen"><i class="bi bi-unlock me-1"></i>Reopen month</button>' : ''}
                  <button class="btn btn-sm btn-outline-secondary" id="mm-report"><i class="bi bi-file-earmark-bar-graph me-1"></i>Report</button>
                </div>
              </div>
              <div class="panel-b border-bottom bg-cream py-2 small"><strong>Ending</strong> = Beginning + Initial + Additional − Stock Out${hasAdj ? ' + Adjustment In − Adjustment Out (past adjustments)' : ''}.
                Beginning equals the previous month's ending. "Initial" counts Initial Stock and New Item Registration once.</div>
              <div class="panel-b p0" id="mm-table"></div>
            </div>
          </div>
          <div class="col-xl-3">
            <div class="panel mb-3"><div class="panel-h"><h3>Month totals</h3></div><div class="panel-b">
              <dl class="kv" style="grid-template-columns:1fr auto"><dt>Items</dt><dd class="num">${t.items}</dd><dt>Items with movement</dt><dd class="num">${t.entries}</dd>
              <dt>Purchase cost</dt><dd class="num fw-600">${UI.money(t.purchase_cost)}</dd><dt>${App.isWarehouse() ? 'Issued cost (FIFO)' : 'Consumption cost (FIFO)'}</dt><dd class="num fw-600">${UI.money(t.consumption_cost)}</dd></dl>
              ${m.status === 'OPEN' && !m.monthEnded && m.canClose ? '<div class="alert alert-warning small mt-3 mb-0">This month has not ended yet. Closing it now blocks any further entries dated in this month.</div>' : ''}
            </div></div>
            <div class="panel"><div class="panel-h"><h3>Period history</h3></div><div class="panel-b p0" style="max-height:520px;overflow:auto">
              <ul class="list-compact">${hist.map((p) => `<li class="${p.month === month && p.year === year ? 'bg-sage' : ''}" style="cursor:pointer" data-m="${p.month}" data-y="${p.year}">
                <div><div class="fw-600">${h(p.label)}</div><div class="small-muted">${p.transactions} transaction(s)${p.closedBy ? ` · closed by ${h(p.closedBy)}` : ''}${p.reopenCount ? ` · reopened ${p.reopenCount}×` : ''}</div>
                ${p.lastReopen ? `<div class="small text-muted" title="${h(p.lastReopen.reason)}"><i class="bi bi-arrow-counterclockwise"></i> ${h(p.lastReopen.reason).slice(0, 60)}</div>` : ''}</div>
                <div>${UI.badge(p.status)}</div></li>`).join('') || '<li>No periods yet</li>'}</ul></div></div>
          </div>
        </div>`;
      const table = UI.dataTable(el.querySelector('#mm-table'), [
        { key: 'item_name', label: 'Item', render: (r) => `<div class="fw-600">${h(r.item_name)}</div><div class="small-muted">${h(r.item_id)}</div>` },
        { key: 'unit', label: 'Unit' },
        { key: 'beginning', label: 'Beginning', num: true, render: (r) => UI.qty(r.beginning) },
        { key: 'initial', label: 'Initial', num: true, render: (r) => UI.qty(r.initial) },
        { key: 'additional', label: 'Additional', num: true, render: (r) => UI.qty(r.additional) },
        { key: 'stock_out', label: 'Stock Out', num: true, render: (r) => UI.qty(r.stock_out) },
        ...(hasAdj ? [{ key: 'adj_in', label: 'Adj In', num: true, render: (r) => UI.qty(r.adj_in) },
          { key: 'adj_out', label: 'Adj Out', num: true, render: (r) => UI.qty(r.adj_out) }] : []),
        { key: 'ending', label: 'Ending', num: true, render: (r) => `<strong>${UI.qty(r.ending)}</strong>` },
        { key: 'purchase_cost', label: 'Purchase cost', num: true, render: (r) => UI.money(r.purchase_cost) },
        { key: 'consumption_cost', label: App.isWarehouse() ? 'Issued cost' : 'Consumption cost', num: true, render: (r) => UI.money(r.consumption_cost) }
      ], {
        rows: m.rows, initialSort: 'item_name', pageSize: 50,
        empty: UI.emptyState('calendar-x', 'No balances or movements in this month'),
        footerRow: (rows) => `<tr><td colspan="${hasAdj ? 9 : 7}">Total (${rows.length} items)</td><td class="num">${UI.money(rows.reduce((a, r) => a + r.purchase_cost, 0))}</td><td class="num">${UI.money(rows.reduce((a, r) => a + r.consumption_cost, 0))}</td></tr>`
      });
      el.querySelector('#mm-q').addEventListener('input', (e) => {
        const q = e.target.value.trim().toLowerCase();
        table.setRows(m.rows.filter((r) => `${r.item_name} ${r.item_id}`.toLowerCase().includes(q)));
      });
      el.querySelector('#mm-report').onclick = () => App.go('reports');
      el.addEventListener('click', (e) => {
        const li = e.target.closest('[data-m]');
        if (li) { App.setPeriod(li.dataset.m, li.dataset.y); App.go('monthly'); }
      });
      const closeBtn = el.querySelector('#mm-close');
      if (closeBtn) {
        closeBtn.onclick = async () => {
          const ok = await UI.confirm({
            title: `Close ${m.label}?`, okText: `Close ${m.label}`, okClass: 'btn-primary',
            body: `<p>Closing freezes a snapshot of the figures shown and <strong>blocks new transactions dated on or before ${h(m.end)}</strong>.</p>
              <ul class="small"><li>Earlier months with activity must already be closed.</li><li>Each item's beginning balance is verified against the previous closing.</li>
              <li>Only the latest closed month can be reopened, with a documented reason.</li></ul>
              ${!m.monthEnded ? '<div class="alert alert-warning small mb-0">This month has not ended yet.</div>' : ''}`
          });
          if (!ok) return;
          await UI.busy(closeBtn, async () => {
            try {
              const r = await API.call('monthly.close', { requestId: UI.rid(), month, year });
              UI.toast(`${r.label} closed (${r.items} items).`);
              App.refresh();
            } catch (e) {
              if (e.code === 'BEGINNING_MISMATCH' && e.details) {
                UI.modal({ title: 'Cannot close month', size: 'lg', body: `<p>${h(e.message)}</p><table class="table table-sm"><thead><tr><th>Item</th><th class="num">Beginning</th><th class="num">Previous ending</th></tr></thead><tbody>${e.details.map((d) => `<tr><td>${h(d.item_name)}</td><td class="num">${UI.qty(d.beginning)}</td><td class="num">${UI.qty(d.previous_ending)}</td></tr>`).join('')}</tbody></table>` });
              } else UI.error(e);
            }
          });
        };
      }
      const reopenBtn = el.querySelector('#mm-reopen');
      if (reopenBtn) {
        reopenBtn.onclick = async () => {
          const reason = await UI.prompt({
            title: `Reopen ${m.label}`, label: 'Documented reason for reopening', okText: 'Reopen month', okClass: 'btn-danger', minLength: 5,
            intro: '<div class="alert alert-warning small">The current snapshot is kept as SUPERSEDED and transactions dated in this month will be allowed again until it is closed.</div>'
          });
          if (!reason) return;
          try {
            await API.call('monthly.reopen', { requestId: UI.rid(), month, year, reason });
            UI.toast(`${m.label} reopened.`);
            App.refresh();
          } catch (e) { UI.error(e); }
        };
      }
    }
  });
})();
