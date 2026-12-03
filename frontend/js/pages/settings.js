'use strict';
/* Settings: general, users & roles, backup & restore, Excel import, diagnostics, audit log, about. */
(function () {
  const { h } = UI;

  const ROLE_CLASS = { ADMIN: 's-closed', STAFF: 's-open', WAREHOUSE_STAFF: 's-wh' };

  const TABS = [
    ['general', 'General', 'sliders2', false],
    ['users', 'Users & Roles', 'people', true],
    ['backup', 'Backup & Restore', 'shield-check', true],
    ['import', 'Import from Excel', 'file-earmark-arrow-up', true],
    ['diagnostics', 'Diagnostics', 'clipboard2-pulse', true],
    ['audit', 'Audit Log', 'list-check', true],
    ['about', 'About', 'info-circle', false]
  ];

  /* ------------------------------------------------------------ general */
  async function general(el) {
    const s = await API.call('settings.get');
    const admin = App.isAdmin();
    const dis = admin ? '' : 'disabled';
    el.innerHTML = `<form id="set-form" novalidate style="max-width:820px">
      <div class="row g-3">
        <div class="col-md-4"><label class="form-label req" for="s-cn">Canteen name</label><input class="form-control" id="s-cn" name="CANTEEN_NAME" maxlength="100" required value="${h(s.CANTEEN_NAME)}" ${dis}></div>
        <div class="col-md-4"><label class="form-label req" for="s-wn">Warehouse name</label><input class="form-control" id="s-wn" name="WAREHOUSE_NAME" maxlength="100" required value="${h(s.WAREHOUSE_NAME)}" ${dis}></div>
        <div class="col-md-4"><label class="form-label req">Currency symbol</label><input class="form-control" name="CURRENCY_SYMBOL" maxlength="5" required value="${h(s.CURRENCY_SYMBOL)}" ${dis}></div>
        <div class="col-md-4"><label class="form-label">Expiring-soon warning (days)</label><input type="number" class="form-control" name="EXPIRY_WARNING_DAYS" min="1" max="365" value="${h(s.EXPIRY_WARNING_DAYS)}" ${dis}></div>
        <div class="col-md-4"><label class="form-label">Report expiry notice (days)</label><input type="number" class="form-control" name="EXPIRY_NOTICE_DAYS" min="1" max="365" value="${h(s.EXPIRY_NOTICE_DAYS)}" ${dis}></div>
        <div class="col-md-4"><label class="form-label">Auto-lock after idle (minutes)</label><input type="number" class="form-control" name="IDLE_LOCK_MINUTES" min="1" max="240" value="${h(s.IDLE_LOCK_MINUTES)}" ${dis}></div>
        <div class="col-md-6"><div class="form-check form-switch"><input class="form-check-input" type="checkbox" role="switch" name="BLOCK_EXPIRED_CONSUMPTION" id="s-bec" ${s.BLOCK_EXPIRED_CONSUMPTION === 'TRUE' ? 'checked' : ''} ${dis}>
          <label class="form-check-label" for="s-bec">Exclude expired batches from Stock Out</label><div class="form-text">Expired stock must then be discarded with an "Expired" adjustment.</div></div></div>
        <div class="col-md-6"><div class="form-check form-switch"><input class="form-check-input" type="checkbox" role="switch" name="ALLOW_FUTURE_DATES" id="s-afd" ${s.ALLOW_FUTURE_DATES === 'TRUE' ? 'checked' : ''} ${dis}>
          <label class="form-check-label" for="s-afd">Allow transactions dated in the future</label><div class="form-text">Normally off, so entries cannot be dated after today.</div></div></div>
        <div class="col-12"><h6 class="fw-bold mt-2 mb-0">Report signatories</h6><div class="form-text mt-0">Printed on the signature lines of PDF reports.</div></div>
        <div class="col-md-4"><label class="form-label">Prepared by</label><input class="form-control" name="PREPARED_BY" maxlength="80" value="${h(s.PREPARED_BY)}" ${dis}></div>
        <div class="col-md-4"><label class="form-label">Checked by</label><input class="form-control" name="CHECKED_BY" maxlength="80" value="${h(s.CHECKED_BY)}" ${dis}></div>
        <div class="col-md-4"><label class="form-label">Approved by</label><input class="form-control" name="APPROVED_BY" maxlength="80" value="${h(s.APPROVED_BY)}" ${dis}></div>
      </div>
      ${admin ? '<div class="mt-4"><button type="submit" class="btn btn-primary"><i class="bi bi-save me-1"></i>Save settings</button></div>' : '<div class="alert alert-light border small mt-4 mb-0">Only administrators can change settings.</div>'}
    </form>`;
    if (!admin) return;
    const form = el.querySelector('#set-form');
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      UI.busy(form.querySelector('[type=submit]'), async () => {
        if (!UI.requireFields(form)) return;
        try {
          await API.call('settings.save', UI.formData(form));
          await App.reloadSettings();
          UI.toast('Settings saved.');
        } catch (ex) { UI.error(ex); }
      });
    });
  }

  /* ------------------------------------------------------------ users */
  async function users(el) {
    const list = await API.call('users.list');
    el.innerHTML = `<div class="d-flex justify-content-between align-items-center mb-2"><div class="small-muted">Administrators can do everything in both the canteen and the warehouse. Canteen Staff and Warehouse Staff can record stock in/out, register suppliers and view or export reports for their own site only.</div>
      <button class="btn btn-primary btn-sm" id="u-add"><i class="bi bi-person-plus me-1"></i>Add user</button></div><div id="u-table" class="panel"></div>`;
    UI.dataTable(el.querySelector('#u-table'), [
      { key: 'user_id', label: 'ID', render: (r) => `<span class="mono">${h(r.user_id)}</span>` },
      { key: 'full_name', label: 'Name', render: (r) => `<span class="fw-600">${h(r.full_name)}</span>${r.user_id === App.user.user_id ? ' <span class="small text-muted">(you)</span>' : ''}` },
      { key: 'username', label: 'Username' },
      { key: 'role', label: 'Role', render: (r) => `<span class="sbadge ${ROLE_CLASS[r.role] || 's-inactive'}">${h(App.roleLabel(r.role))}</span>` },
      { key: 'status', label: 'Status', render: (r) => `${UI.badge(r.status)}${r.locked ? ` ${UI.badge('LOCKED')}` : ''}` },
      { key: 'last_login', label: 'Last login', render: (r) => h(r.last_login || '—') },
      { key: 'date_created', label: 'Created', render: (r) => h((r.date_created || '').slice(0, 10)) },
      {
        key: 'a', label: '', sortable: false, cls: 'text-end',
        render: (r) => `<div class="dropdown"><button class="btn btn-sm btn-light" data-bs-toggle="dropdown" aria-label="User actions"><i class="bi bi-three-dots-vertical"></i></button><ul class="dropdown-menu dropdown-menu-end">
          <li><button class="dropdown-item" data-u="edit" data-id="${h(r.user_id)}"><i class="bi bi-pencil me-2"></i>Edit</button></li>
          <li><button class="dropdown-item" data-u="reset" data-id="${h(r.user_id)}"><i class="bi bi-key me-2"></i>Reset password</button></li>
          ${r.locked ? `<li><button class="dropdown-item" data-u="unlock" data-id="${h(r.user_id)}"><i class="bi bi-unlock me-2"></i>Unlock</button></li>` : ''}
          ${r.user_id !== App.user.user_id ? `<li><hr class="dropdown-divider"></li><li><button class="dropdown-item text-danger" data-u="delete" data-id="${h(r.user_id)}"><i class="bi bi-trash me-2"></i>Delete user</button></li>` : ''}
        </ul></div>`
      }
    ], { rows: list, initialSort: 'full_name' });
    const reload = () => users(el);
    const form = (u) => {
      const m = UI.modal({
        title: u ? `Edit user <span class="text-muted fs-6">${h(u.user_id)}</span>` : 'Add user',
        body: `<form id="uf" novalidate><div class="row g-2">
          <div class="col-12"><label class="form-label req">Full name</label><input class="form-control" name="fullName" maxlength="100" required value="${h(u ? u.full_name : '')}"></div>
          <div class="col-12"><label class="form-label req">Username or email</label><input class="form-control" name="username" maxlength="80" required value="${h(u ? u.username : '')}"></div>
          <div class="col-md-6"><label class="form-label req">Role</label><select class="form-select" name="role">${['STAFF', 'WAREHOUSE_STAFF', 'ADMIN'].map((r) => `<option value="${r}" ${u && u.role === r ? 'selected' : ''}>${h(App.roleLabel(r))}</option>`).join('')}</select></div>
          ${u ? `<div class="col-md-6"><label class="form-label">Status</label><select class="form-select" name="status"><option value="ACTIVE" ${u.status === 'ACTIVE' ? 'selected' : ''}>Active</option><option value="INACTIVE" ${u.status === 'INACTIVE' ? 'selected' : ''}>Deactivated</option></select></div>`
            : '<div class="col-md-6"><label class="form-label req">Initial password</label><input type="password" class="form-control" name="password" required maxlength="128"><div class="form-text">8+ characters, a letter and a number.</div></div>'}
          </div><button type="submit" class="d-none"></button></form>`,
        footer: '<button class="btn btn-light" data-bs-dismiss="modal">Cancel</button><button class="btn btn-primary" id="uf-save">Save</button>'
      });
      const f = m.el.querySelector('#uf');
      const save = () => UI.busy(m.el.querySelector('#uf-save'), async () => {
        if (!UI.requireFields(f)) return;
        try {
          const d = UI.formData(f);
          if (u) await API.call('users.update', Object.assign({ userId: u.user_id }, d)); else await API.call('users.create', d);
          m.close(); UI.toast(u ? 'User updated.' : 'User added.'); reload();
        } catch (e) { UI.error(e); }
      });
      m.el.querySelector('#uf-save').onclick = save;
      f.addEventListener('submit', (e) => { e.preventDefault(); save(); });
    };
    el.querySelector('#u-add').onclick = () => form(null);
    el.onclick = async (e) => {
      const b = e.target.closest('[data-u]');
      if (!b) return;
      const u = list.find((x) => x.user_id === b.dataset.id);
      try {
        if (b.dataset.u === 'edit') form(u);
        if (b.dataset.u === 'unlock') { await API.call('users.unlock', { userId: u.user_id }); UI.toast(`${u.full_name} unlocked.`); reload(); }
        if (b.dataset.u === 'reset') {
          const pw = await UI.prompt({ title: `Reset password for ${u.full_name}`, label: 'New password (8+ characters, a letter and a number)', okText: 'Reset password', minLength: 8, multiline: false });
          if (!pw) return;
          await API.call('users.resetPassword', { userId: u.user_id, password: pw });
          UI.toast('Password reset. The user\'s sessions were signed out.');
        }
        if (b.dataset.u === 'delete') {
          const ok = await UI.confirm({ title: 'Delete user?', okText: 'Delete user', okClass: 'btn-danger', body: `<p>Delete <strong>${h(u.full_name)}</strong> (${h(u.username)})?</p><p class="small text-muted mb-0">The account is removed permanently and cannot sign in. Their name stays on past transactions, and the deletion is recorded in the audit log.</p>` });
          if (!ok) return;
          await API.call('users.delete', { userId: u.user_id });
          UI.toast('User deleted.'); reload();
        }
      } catch (ex) { UI.error(ex); }
    };
  }

  /* ------------------------------------------------------------ backup */
  async function backupTab(el) {
    const info = await API.call('backup.info');
    const size = (n) => (n > 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
    el.innerHTML = `<div class="row g-3">
      <div class="col-lg-6"><div class="panel h-100"><div class="panel-h"><h3><i class="bi bi-database me-2"></i>Data location</h3></div><div class="panel-b">
        <dl class="kv"><dt>Database file</dt><dd class="mono">${h(info.dbPath)}</dd><dt>Size</dt><dd>${size(info.dbSize)}</dd>
        <dt>Backups folder</dt><dd class="mono">${h(info.backupsDir)}</dd><dt>Last backup</dt><dd>${info.lastBackup ? h(info.lastBackup) : '<span class="text-danger">Never</span>'}</dd></dl>
        <div class="d-flex gap-2 mt-3 flex-wrap"><button class="btn btn-sm btn-outline-secondary" data-open="data"><i class="bi bi-folder2-open me-1"></i>Open data folder</button>
        <button class="btn btn-sm btn-outline-secondary" data-open="backups"><i class="bi bi-folder2-open me-1"></i>Open backups folder</button></div>
        <div class="small-muted mt-3">Automatic backups are made when the app closes and once a day; the newest 30 are kept.</div>
      </div></div></div>
      <div class="col-lg-6"><div class="panel h-100"><div class="panel-h"><h3><i class="bi bi-shield-check me-2"></i>Backup &amp; restore</h3></div><div class="panel-b">
        <p class="small">Save a backup to any folder or a USB flash drive. A <code>.csbak</code> file contains the whole database plus a checksum.</p>
        <div class="d-flex gap-2 flex-wrap"><button class="btn btn-primary" id="bk-now" data-busy-text="Backing up…"><i class="bi bi-usb-drive me-1"></i>Backup now…</button>
        <button class="btn btn-outline-primary" id="bk-quick" data-busy-text="Backing up…"><i class="bi bi-save me-1"></i>Backup to backups folder</button></div>
        <hr><p class="small mb-2"><strong>Restore</strong> replaces all current data with a backup. A safety backup of the current data is taken first, then the app restarts.</p>
        <button class="btn btn-outline-danger" id="bk-restore"><i class="bi bi-arrow-counterclockwise me-1"></i>Restore from backup…</button>
      </div></div></div>
      <div class="col-12"><div class="panel"><div class="panel-h"><h3>Backups in the backups folder</h3></div><div class="panel-b p0" id="bk-list"></div></div></div></div>`;
    UI.dataTable(el.querySelector('#bk-list'), [
      { key: 'name', label: 'File', render: (r) => `<span class="mono">${h(r.name)}</span>` },
      { key: 'size', label: 'Size', num: true, render: (r) => size(r.size) },
      { key: 'modified', label: 'Saved', render: (r) => h(new Date(r.modified).toLocaleString()) },
      { key: 'a', label: '', sortable: false, cls: 'text-end', render: (r) => `<button class="btn btn-sm btn-light" data-reveal="${h(r.file)}" title="Show in folder"><i class="bi bi-folder2-open"></i></button> <button class="btn btn-sm btn-outline-danger" data-restore="${h(r.file)}">Restore</button>` }
    ], { rows: info.backups, pageSize: 10, initialSort: 'name', initialDir: 'desc', empty: UI.emptyState('archive', 'No backups yet') });
    const restoreFlow = async (file, manifest) => {
      const v = await UI.prompt({
        title: 'Restore backup', label: 'Type RESTORE to confirm', okText: 'Restore and restart', okClass: 'btn-danger', minLength: 7, multiline: false,
        intro: `<dl class="kv mb-3"><dt>File</dt><dd class="mono">${h(file)}</dd><dt>Created</dt><dd>${h(manifest.createdAt)}</dd><dt>Canteen</dt><dd>${h(manifest.canteenName)}</dd>
          <dt>App version</dt><dd>${h(manifest.appVersion)}</dd><dt>Contents</dt><dd>${manifest.counts.items} items, ${manifest.counts.transactions} transactions</dd></dl>
          <div class="alert alert-danger small">All current data will be replaced by this backup. A safety backup of the current data is saved first.</div>`
      });
      if (v === null) return;
      if (v !== 'RESTORE') { UI.toast('Restore cancelled: confirmation text did not match.', 'warning'); return; }
      try {
        const r = await API.call('backup.restore', { file, confirm: 'RESTORE' });
        UI.modal({ title: 'Restore complete', static: true, footer: false, body: `<p>The backup was restored. Safety backup of the previous data:</p><p class="mono small">${h(r.safetyBackup)}</p><p class="mb-0"><span class="spinner-border spinner-border-sm me-2"></span>Restarting RockGold Inventory…</p>` });
      } catch (e) { UI.error(e); }
    };
    el.querySelector('#bk-now').onclick = (e) => UI.busy(e.currentTarget, async () => {
      try { const r = await API.call('backup.now', {}); if (!r.canceled) { UI.toast(`Backup saved: ${r.file}`); backupTab(el); } } catch (ex) { UI.error(ex); }
    });
    el.querySelector('#bk-quick').onclick = (e) => UI.busy(e.currentTarget, async () => {
      try { const r = await API.call('backup.now', { toBackupsFolder: true }); UI.toast(`Backup saved: ${r.file}`); backupTab(el); } catch (ex) { UI.error(ex); }
    });
    el.querySelector('#bk-restore').onclick = async () => {
      try { const r = await API.call('backup.chooseRestore'); if (!r.canceled) restoreFlow(r.file, r.manifest); } catch (ex) { UI.error(ex); }
    };
    el.onclick = async (e) => {
      const o = e.target.closest('[data-open]');
      if (o) API.call('backup.openFolder', { which: o.dataset.open }).catch(UI.error);
      const rv = e.target.closest('[data-reveal]');
      if (rv) API.call('files.reveal', { file: rv.dataset.reveal }).catch(UI.error);
      const rs = e.target.closest('[data-restore]');
      if (rs) { try { const r = await API.call('backup.inspect', { file: rs.dataset.restore }); restoreFlow(r.file, r.manifest); } catch (ex) { UI.error(ex); } }
    };
  }

  /* ------------------------------------------------------------ import */
  async function importTab(el) {
    const sups = (await Shared.suppliers(true)).filter((s) => s.status === 'ACTIVE');
    const d = new Date(); d.setDate(0);
    const lastMonthEnd = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    el.innerHTML = `<div class="panel mb-3"><div class="panel-b">
      <div class="alert ${App.isWarehouse() ? 'alert-warning' : 'alert-info'} small py-2"><i class="bi bi-${App.siteUi().icon} me-1"></i>Items will be imported into the <strong>${h(App.siteName())}</strong> inventory. Use the site switcher at the top to import into the other site.</div>
      ${App.isWarehouse() ? `<h6 class="fw-bold">Import warehouse opening stock</h6>
      <p class="small mb-2">Use a sheet with the columns <strong>Item Name</strong>, <strong>Unit</strong>, <strong>Quantity</strong> and optionally <strong>Section</strong> (e.g. Office/Canteen, Truck/Service) and <strong>Unit Cost</strong>. Rows without a cost are imported with a zero value.</p>` : ''}
      <h6 class="fw-bold">Import from the Canteen Stock Excel export (Google Sheets version)</h6>
      <ol class="small mb-3"><li>In the Google Sheets app open <strong>Reports</strong> and click <strong>Export Excel</strong> for the last month you used it.</li>
        <li>Copy the <code>.xlsx</code> file to this computer and choose it below. The <em>Item Masterlist</em> sheet supplies items and opening balances; <em>Supplier Directory</em> supplies suppliers.</li>
        <li>Check the preview, choose the cut-over date (usually the last day before you start using this app) and import.</li></ol>
      <button class="btn btn-primary" id="im-choose" data-busy-text="Reading workbook…"><i class="bi bi-file-earmark-excel me-1"></i>Choose Excel file…</button>
    </div></div><div id="im-preview"></div>`;
    el.querySelector('#im-choose').onclick = (e) => UI.busy(e.currentTarget, async () => {
      let p;
      try { p = await API.call('import.chooseFile'); } catch (ex) { UI.error(ex); return; }
      if (p.canceled) return;
      const s = p.summary;
      const box = el.querySelector('#im-preview');
      box.innerHTML = `<div class="panel"><div class="panel-h"><div><h3>Preview · ${h(p.fileName)}</h3><div class="small-muted">Items from sheet "${h(p.itemSheet)}"${p.supplierSheet ? `, suppliers from "${h(p.supplierSheet)}"` : ''}</div></div></div>
        <div class="panel-b"><div class="row g-2 mb-3">
          <div class="col-md-2"><div class="stat-card"><div><div class="lbl">Rows</div><div class="val">${s.rows}</div></div></div></div>
          <div class="col-md-2"><div class="stat-card"><div><div class="lbl">To import</div><div class="val text-success">${s.toImport}</div><div class="sub">${s.withBalance} with balance</div></div></div></div>
          <div class="col-md-2"><div class="stat-card"><div><div class="lbl">Skipped (exist)</div><div class="val">${s.skipped}</div></div></div></div>
          <div class="col-md-2"><div class="stat-card"><div><div class="lbl">Errors</div><div class="val ${s.errors ? 'text-danger' : ''}">${s.errors}</div></div></div></div>
          <div class="col-md-2"><div class="stat-card"><div><div class="lbl">Opening value</div><div class="val fs-6">${UI.money(s.openingValue)}</div></div></div></div>
          <div class="col-md-2"><div class="stat-card"><div><div class="lbl">Suppliers</div><div class="val">${s.suppliersToImport}</div><div class="sub">${s.suppliersSkipped} skipped</div></div></div></div></div>
          ${s.newCategories.length ? `<div class="alert alert-info small py-2">New ${App.t('categories')} will be created: ${s.newCategories.map(h).join(', ')}</div>` : ''}
          ${s.errors ? '<div class="alert alert-warning small py-2">Rows with errors will not be imported. Fix them in the file and choose it again, or continue without them.</div>' : ''}
          <div id="im-table" class="border rounded mb-3"></div>
          <div class="row g-2 align-items-end">
            <div class="col-md-3"><label class="form-label req">Cut-over date</label><input type="date" class="form-control" id="im-date" value="${lastMonthEnd}" max="${UI.today()}"></div>
            <div class="col-md-4"><label class="form-label">Supplier for opening balances</label><select class="form-select" id="im-sup">${UI.options(sups, 'supplier_id', (x) => x.supplier_name)}</select></div>
            <div class="col-md-5 text-end"><button class="btn btn-op-initial" id="im-go" ${s.toImport ? '' : 'disabled'}><i class="bi bi-box-arrow-in-down me-1"></i>Import ${s.toImport} item(s)</button></div>
          </div>
          <div class="form-text">Opening balances are recorded as INITIAL STOCK transactions dated on the cut-over date, so they become the next month's beginning stock.</div>
        </div></div>`;
      UI.dataTable(box.querySelector('#im-table'), [
        { key: 'row', label: 'Row', num: true },
        { key: 'action', label: 'Action', render: (r) => (r.action === 'IMPORT' ? '<span class="sbadge s-instock">IMPORT</span>' : r.action === 'SKIP' ? '<span class="sbadge s-inactive">SKIP</span>' : '<span class="sbadge s-out">ERROR</span>') },
        { key: 'item_name', label: 'Item' }, { key: 'category', label: App.t('Category') }, { key: 'unit', label: 'Unit' },
        { key: 'quantity', label: 'Opening qty', num: true, render: (r) => UI.qty(r.quantity) },
        { key: 'unit_price', label: 'Unit price', num: true, render: (r) => UI.money(r.unit_price) },
        { key: 'minimum', label: 'Min', num: true, render: (r) => UI.qty(r.minimum) },
        { key: 'expiry', label: 'Expiry', render: (r) => h(r.expiry || '') },
        { key: 'notes', label: 'Notes', sortable: false, render: (r) => [...r.errors.map((x) => `<div class="text-danger small">${h(x)}</div>`), ...r.warnings.map((x) => `<div class="text-warning-emphasis small">${h(x)}</div>`)].join('') }
      ], { rows: p.items, pageSize: 10 });
      box.querySelector('#im-go').onclick = (ev) => UI.busy(ev.currentTarget, async () => {
        const date = box.querySelector('#im-date').value;
        if (!date) { UI.toast('Choose the cut-over date.', 'warning'); return; }
        const ok = await UI.confirm({ title: 'Import now?', okText: 'Import', okClass: 'btn-op-initial', body: `<p>${s.toImport} item(s) and ${s.suppliersToImport} supplier(s) will be added. Opening balances will be dated <strong>${h(date)}</strong>.</p><p class="small text-muted mb-0">Tip: make a backup first.</p>` });
        if (!ok) return;
        try {
          const r = await API.call('import.commit', { requestId: UI.rid(), token: p.token, cutoverDate: date, supplierId: box.querySelector('#im-sup').value });
          Shared.invalidate();
          App.changed();
          box.innerHTML = `<div class="alert alert-success"><i class="bi bi-check-circle me-1"></i>Imported ${r.itemsAdded} item(s), ${r.openingBalances} opening balance(s) dated ${h(r.cutoverDate)} and ${r.suppliersAdded} supplier(s).
            <button class="btn btn-sm btn-success ms-2" id="im-view">View inventory</button></div>`;
          box.querySelector('#im-view').onclick = () => App.go('inventory');
        } catch (ex) { UI.error(ex); }
      });
    });
  }

  /* ------------------------------------------------------------ diagnostics */
  async function diagnostics(el) {
    el.innerHTML = `<div class="panel" style="max-width:900px"><div class="panel-h"><div><h3>Integrity check</h3><div class="small-muted">Verifies that the ledger-derived balance equals the batch balance for every item, plus database health.</div></div>
      <button class="btn btn-primary btn-sm" id="dg-run" data-busy-text="Checking…"><i class="bi bi-play-fill me-1"></i>Run check</button></div><div class="panel-b" id="dg-out">${UI.emptyState('clipboard2-pulse', 'Run the integrity check')}</div></div>`;
    const run = (btn) => UI.busy(btn, async () => {
      try {
        const r = await API.call('diagnostics.integrity');
        el.querySelector('#dg-out').innerHTML = `<div class="alert ${r.ok ? 'alert-success' : 'alert-danger'}"><i class="bi bi-${r.ok ? 'check-circle' : 'x-octagon'} me-1"></i>${r.ok ? 'All checks passed.' : 'Problems were found.'} ${r.itemsChecked} item(s) checked at ${h(r.checkedAt)}.</div>
          ${r.checks.map((c) => `<div class="check-row"><i class="bi bi-${c.ok ? 'check-circle-fill text-success' : 'x-circle-fill text-danger'}"></i><div class="flex-grow-1">${h(c.name)}</div><div class="small-muted">${h(c.detail)}</div></div>`).join('')}
          ${r.mismatches.length ? `<h6 class="mt-3">Mismatched items</h6><table class="table table-sm"><thead><tr><th>Item</th><th class="num">Batch balance</th><th class="num">Ledger balance</th><th class="num">Difference</th></tr></thead><tbody>${r.mismatches.map((m) => `<tr><td>${h(m.item_name)} <span class="mono small">${h(m.item_id)}</span></td><td class="num">${UI.qty(m.batch_balance)}</td><td class="num">${UI.qty(m.ledger_balance)}</td><td class="num text-danger">${UI.qty(m.difference)}</td></tr>`).join('')}</tbody></table>` : ''}`;
      } catch (e) { UI.error(e); }
    });
    el.querySelector('#dg-run').onclick = (e) => run(e.currentTarget);
    run(el.querySelector('#dg-run'));
  }

  /* ------------------------------------------------------------ audit */
  async function audit(el) {
    const st = { page: 1, search: '', from: '', to: '' };
    el.innerHTML = `<div class="panel"><div class="panel-b border-bottom d-flex gap-2 flex-wrap align-items-end">
      <div><label class="form-label">Search</label><input type="search" class="form-control form-control-sm" id="au-q" placeholder="User, action, entity, details" style="width:260px"></div>
      <div><label class="form-label">From</label><input type="date" class="form-control form-control-sm" id="au-from"></div>
      <div><label class="form-label">To</label><input type="date" class="form-control form-control-sm" id="au-to"></div></div><div id="au-table"></div></div>`;
    const load = async () => {
      const r = await API.call('audit.list', { page: st.page, pageSize: 50, search: st.search, from: st.from, to: st.to });
      const pages = Math.max(1, Math.ceil(r.total / r.pageSize));
      el.querySelector('#au-table').innerHTML = `<div class="table-wrap"><table class="table table-sm"><thead><tr><th>Time</th><th>User</th><th>Action</th><th>Entity</th><th>ID</th><th>Details</th></tr></thead><tbody>
        ${r.rows.map((a) => `<tr><td class="text-nowrap small">${h(a.timestamp)}</td><td class="small">${h(a.user)}</td><td><span class="badge text-bg-light border">${h(a.action)}</span></td><td class="small">${h(a.entity)}</td><td class="mono small">${h(a.entity_id)}</td><td class="small" style="max-width:480px">${h(a.details)}</td></tr>`).join('') || `<tr><td colspan="6">${UI.emptyState('list-check', 'No audit entries')}</td></tr>`}</tbody></table></div>
        <div class="dt-foot"><div>${r.total} entr${r.total === 1 ? 'y' : 'ies'}</div><div class="d-flex gap-1 align-items-center"><button class="btn btn-sm btn-light" data-pg="-1" ${st.page <= 1 ? 'disabled' : ''}>‹ Prev</button><span class="px-2">Page ${st.page} of ${pages}</span><button class="btn btn-sm btn-light" data-pg="1" ${st.page >= pages ? 'disabled' : ''}>Next ›</button></div></div>`;
    };
    el.querySelector('#au-table').addEventListener('click', (e) => { const b = e.target.closest('[data-pg]'); if (b) { st.page += Number(b.dataset.pg); load().catch(UI.error); } });
    let t = null;
    el.querySelector('#au-q').addEventListener('input', (e) => { clearTimeout(t); t = setTimeout(() => { st.search = e.target.value.trim(); st.page = 1; load().catch(UI.error); }, 300); });
    el.querySelector('#au-from').addEventListener('change', (e) => { st.from = e.target.value; st.page = 1; load().catch(UI.error); });
    el.querySelector('#au-to').addEventListener('change', (e) => { st.to = e.target.value; st.page = 1; load().catch(UI.error); });
    await load();
  }

  /* ------------------------------------------------------------ about */
  async function about(el) {
    const i = await API.call('app.info');
    el.innerHTML = `<div class="panel" style="max-width:820px"><div class="panel-b">
      <div class="d-flex align-items-center gap-3 mb-3"><div class="logo-mark"><i class="bi bi-box-seam"></i></div><div><div class="fs-5 fw-bold">RockGold Inventory</div><div class="small-muted">Offline canteen and warehouse inventory management</div></div></div>
      <dl class="kv"><dt>Version</dt><dd>${h(i.version)}</dd><dt>Database schema</dt><dd>v${h(i.schemaVersion)}</dd><dt>Electron</dt><dd>${h(i.electron)}</dd><dt>System</dt><dd>${h(i.platform)}</dd>
      <dt>Database</dt><dd class="mono">${h(i.dbPath)}</dd><dt>Backups</dt><dd class="mono">${h(i.backupsDir)}</dd><dt>Signed in as</dt><dd>${h(App.user.full_name)} (${h(App.roleLabel(App.user.role))})</dd></dl>
      <div class="alert alert-light border small mt-3 mb-0"><i class="bi bi-wifi-off me-1"></i>This application makes no network connections. All data is stored on this computer. Keep regular backups on a USB drive.</div>
    </div></div>`;
  }

  const RENDER = { general, users, backup: backupTab, import: importTab, diagnostics, audit, about };

  App.register('settings', {
    title: 'Settings',
    async render(el, params) {
      const admin = App.isAdmin();
      const tabs = TABS.filter((t) => !t[3] || admin);
      const active = tabs.some((t) => t[0] === params.tab) ? params.tab : 'general';
      el.innerHTML = `<ul class="nav nav-tabs mb-3">${tabs.map(([k, l, i]) => `<li class="nav-item"><button class="nav-link ${k === active ? 'active' : ''}" data-tab="${k}"><i class="bi bi-${i} me-1"></i>${l}</button></li>`).join('')}</ul><div id="set-body"></div>`;
      const body = el.querySelector('#set-body');
      const show = async (k) => {
        el.querySelectorAll('[data-tab]').forEach((b) => b.classList.toggle('active', b.dataset.tab === k));
        history.replaceState(null, '', `#/settings?tab=${k}`);
        body.innerHTML = UI.loading();
        body.onclick = null;
        try { await RENDER[k](body); } catch (e) { body.innerHTML = `<div class="alert alert-danger">${h(e.message)}</div>`; }
      };
      el.querySelector('.nav-tabs').addEventListener('click', (e) => { const b = e.target.closest('[data-tab]'); if (b) show(b.dataset.tab); });
      await show(active);
    }
  });
})();
