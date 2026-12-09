'use strict';
/* Reports: in-app preview, PDF (printToPDF), Excel (.xlsx) and printing. */
(function () {
  const { h } = UI;

  /* Report HTML can come from a LAN server. Put a strict CSP first (after any <!DOCTYPE>, which keeps
     standards mode) so nothing in it can load files, network shares or scripts in the preview.
     Same policy as REPORT_CSP in backend/services/report.js. */
  const REPORT_CSP = '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; img-src data:;">';
  function withReportCsp(html) {
    const s = String(html == null ? '' : html);
    const m = /^\uFEFF?\s*<!doctype[^>]*>/i.exec(s);
    return m ? m[0] + REPORT_CSP + s.slice(m[0].length) : REPORT_CSP + s;
  }

  App.register('reports', {
    title: 'Reports', usesPeriod: true,
    async render(el) {
      const { month, year } = App.period;
      el.innerHTML = `
        <div class="panel mb-3"><div class="panel-b">
          <div class="d-flex flex-wrap gap-3 align-items-end">
            <div><div class="form-label" id="rp-mode-lbl">Report period</div><div class="btn-group" role="group" aria-labelledby="rp-mode-lbl">
              <input type="radio" class="btn-check" name="rp-mode" id="rp-m" value="month" checked><label class="btn btn-outline-primary btn-sm" for="rp-m">Monthly</label>
              <input type="radio" class="btn-check" name="rp-mode" id="rp-r" value="range"><label class="btn btn-outline-primary btn-sm" for="rp-r">Custom date range</label></div></div>
            <div id="rp-month"><label class="form-label">Month</label><div class="d-flex gap-1">
              <select class="form-select form-select-sm" id="rp-mo">${UI.MONTHS.map((n, i) => `<option value="${i + 1}" ${i + 1 === month ? 'selected' : ''}>${n}</option>`).join('')}</select>
              <input type="number" class="form-control form-control-sm" id="rp-yr" value="${year}" min="2000" max="2100" style="width:90px"></div></div>
            <div id="rp-range" class="d-none"><label class="form-label">From – to</label><div class="d-flex gap-1">
              <input type="date" class="form-control form-control-sm" id="rp-from" value="${year}-${String(month).padStart(2, '0')}-01" aria-label="From"><input type="date" class="form-control form-control-sm" id="rp-to" value="${UI.today()}" aria-label="To"></div></div>
            <div><div class="form-label" id="rp-contents-lbl">Contents</div><div class="btn-group" role="group" aria-labelledby="rp-contents-lbl">
              <input type="radio" class="btn-check" name="rp-contents" id="rp-cs" value="summary" checked><label class="btn btn-outline-primary btn-sm" for="rp-cs">Monthly summary only</label>
              <input type="radio" class="btn-check" name="rp-contents" id="rp-cf" value="full"><label class="btn btn-outline-primary btn-sm" for="rp-cf">Full report</label></div></div>
            <div class="ms-auto d-flex gap-2 flex-wrap">
              <button class="btn btn-sm btn-outline-primary" id="rp-preview"><i class="bi bi-eye me-1"></i>Preview</button>
              <button class="btn btn-sm btn-primary" id="rp-pdf" data-busy-text="Creating PDF…"><i class="bi bi-file-earmark-pdf me-1"></i>Export PDF</button>
              <button class="btn btn-sm btn-success" id="rp-xlsx" data-busy-text="Creating workbook…"><i class="bi bi-file-earmark-excel me-1"></i>Export Excel</button>
              <button class="btn btn-sm btn-outline-secondary" id="rp-print"><i class="bi bi-printer me-1"></i>Print</button>
            </div>
          </div>
          <div class="small-muted mt-2"><strong>Monthly summary only</strong> gives the summary table. <strong>Full report</strong> adds initial/new item stock, additional stock, ${h(App.t('consumption'))} (stock out), purchase expenses, and low-stock and expiration summaries.
            The PDF ends with signature lines (names from Settings). Excel workbook: Summary only: one sheet. Full: all sheets.</div>
        </div></div>
        <div class="panel"><div class="panel-h"><h3>Report preview</h3><span class="small-muted" id="rp-info"></span></div><div class="panel-b" id="rp-body">${UI.loading('Building preview…')}</div></div>`;
      // Every reports.* call carries contents: 'summary' (default) or 'full'.
      const params = () => {
        const contents = el.querySelector('#rp-cf').checked ? 'full' : 'summary';
        if (el.querySelector('#rp-r').checked) {
          const from = el.querySelector('#rp-from').value;
          const to = el.querySelector('#rp-to').value;
          if (!from || !to) throw new Error('Choose both dates.');
          return { mode: 'range', from, to, contents };
        }
        return { month: Number(el.querySelector('#rp-mo').value), year: Number(el.querySelector('#rp-yr').value), contents };
      };
      const preview = async () => {
        let p;
        try { p = params(); } catch (e) { UI.error(e); return; }
        const body = el.querySelector('#rp-body');
        body.innerHTML = UI.loading('Building preview…');
        try {
          const r = await API.call('reports.html', p);
          body.innerHTML = '<iframe class="report-frame" sandbox title="Report preview"></iframe>';
          body.querySelector('iframe').srcdoc = withReportCsp(r.html);
          el.querySelector('#rp-info').textContent = r.title;
        } catch (e) { body.innerHTML = `<div class="alert alert-danger">${h(e.message)}</div>`; }
      };
      el.querySelectorAll('[name=rp-mode]').forEach((r) => r.addEventListener('change', () => {
        const range = el.querySelector('#rp-r').checked;
        el.querySelector('#rp-range').classList.toggle('d-none', !range);
        el.querySelector('#rp-month').classList.toggle('d-none', range);
        preview();
      }));
      el.querySelectorAll('[name=rp-contents]').forEach((r) => r.addEventListener('change', preview));
      ['#rp-mo', '#rp-yr', '#rp-from', '#rp-to'].forEach((s) => el.querySelector(s).addEventListener('change', preview));
      el.querySelector('#rp-preview').onclick = preview;
      const exportTo = (btn, action, label) => UI.busy(btn, async () => {
        let p;
        try { p = params(); } catch (e) { UI.error(e); return; }
        try {
          const r = await API.call(action, p);
          if (r.canceled) return;
          UI.toast(`${label} saved: ${r.file}`);
          const m = UI.modal({
            title: `${label} saved`, body: `<p class="mb-1">The file was saved to:</p><p class="mono">${h(r.file)}</p>`,
            footer: '<button class="btn btn-light" data-bs-dismiss="modal">Close</button><button class="btn btn-primary" data-reveal>Show in folder</button>'
          });
          m.el.querySelector('[data-reveal]').onclick = () => { API.call('files.reveal', { file: r.file }).catch(UI.error); m.close(); };
        } catch (e) { UI.error(e); }
      });
      el.querySelector('#rp-pdf').onclick = (e) => exportTo(e.currentTarget, 'reports.exportPdf', 'PDF report');
      el.querySelector('#rp-xlsx').onclick = (e) => exportTo(e.currentTarget, 'reports.exportExcel', 'Excel workbook');
      el.querySelector('#rp-print').onclick = (e) => UI.busy(e.currentTarget, async () => {
        try { await API.call('reports.print', params()); } catch (ex) { UI.error(ex); }
      });
      await preview();
    }
  });
})();
