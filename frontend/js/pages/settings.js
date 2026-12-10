'use strict';
/* Settings: general, users & roles, backup & restore, network (LAN server), Excel import, diagnostics, audit log, about. */
(function () {
  const { h } = UI;

  const ROLE_CLASS = { ADMIN: 's-closed', STAFF: 's-open', WAREHOUSE_STAFF: 's-wh' };

  const TABS = [
    ['general', 'General', 'sliders2', false],
    ['users', 'Users & Roles', 'people', true],
    ['backup', 'Backup & Restore', 'shield-check', true],
    ['network', 'Network', 'hdd-network', true], // hidden on LAN clients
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
          <label class="form-check-label" for="s-bec">Exclude expired batches from Stock Out</label><div class="form-text">Expired batches then stay in the balance but cannot be used in Stock Out.</div></div></div>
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
    if (App.isClient()) {
      // Backups need the server's disk (serverOnly actions); the server PC makes them.
      el.innerHTML = `<div class="panel" style="max-width:820px"><div class="panel-b d-flex gap-3 align-items-start">
        <div class="net-ic"><i class="bi bi-hdd-network" aria-hidden="true"></i></div>
        <div><h3 class="h6 fw-bold mb-1">Backups are made on the server PC.</h3>
        <p class="small mb-0">This PC uses the data on <strong>${h(App.connectionWhere())}</strong> and stores nothing itself. Make backups and restores in Settings → Backup &amp; Restore on the server PC, and keep a copy on a USB drive.</p></div>
      </div></div>`;
      return;
    }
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

  /* ------------------------------------------------------------ network (LAN server) */
  const NET_INTRO = `<div class="panel mb-3"><div class="panel-b d-flex gap-3 align-items-start">
    <div class="net-ic"><i class="bi bi-hdd-network" aria-hidden="true"></i></div>
    <div><h3 class="h6 fw-bold mb-1">Share this PC's data on the office network</h3>
    <p class="small mb-0">Start the LAN server on the one PC that keeps the data. Other PCs on the same network can then connect to it and work on the same inventory with the accounts on this PC, while this PC keeps working normally.</p></div></div></div>`;
  const NET_POLL_MS = 10000;

  const stamp = (v) => {
    const t = typeof v === 'number' ? v : new Date(String(v || '').replace(' ', 'T')).getTime();
    return Number.isFinite(t) ? t : null;
  };
  /** "just now", "40 s ago", "3 min ago", or the date and time. */
  function lastSeen(v) {
    const t = stamp(v);
    if (t === null) return h(v || '—');
    const s = Math.max(0, Math.round((Date.now() - t) / 1000));
    const txt = s < 15 ? 'just now' : s < 60 ? `${s} s ago` : s < 3600 ? `${Math.round(s / 60)} min ago` : new Date(t).toLocaleString();
    return `<span title="${h(new Date(t).toLocaleString())}">${h(txt)}</span>`;
  }

  /**
   * Administrators on the server PC (or an offline PC) start and watch the LAN server.
   * The pairing code is fetched with lan.pairingCode only when the admin clicks Show or Copy. It is never polled,
   * kept in a variable, logged or stored; it is removed from the page on Hide, on re-render and when leaving the tab.
   * Returns a cleanup function that stops the 10-second refresh.
   */
  async function networkTab(el) {
    const root = document.createElement('div');
    root.id = 'net-root';
    el.replaceChildren(root);
    let st = null;
    let showCode = false;
    let table = null;

    const CODE_HIDDEN = '<span aria-hidden="true">••••••••••</span><span class="visually-hidden">Hidden</span>';
    const codeHtml = () => CODE_HIDDEN; // the real code is only inserted by Show
    /** lan.status / lan.start results: drop any pairing code an older backend still includes. */
    const clean = (x) => { if (x && typeof x === 'object') delete x.pairingCode; return x; };
    /** Asks the backend for the current pairing code (admin only). Older builds only had it in lan.status. */
    const fetchCode = async () => {
      try {
        const r = await API.call('lan.pairingCode');
        return typeof r === 'string' ? r : (r && r.pairingCode) || '';
      } catch (e) {
        if (e.code !== 'UNKNOWN_ACTION') throw e;
        return (await API.call('lan.status')).pairingCode || '';
      }
    };
    const hideCode = () => {
      showCode = false;
      const span = root.querySelector('#net-code');
      if (span) span.innerHTML = CODE_HIDDEN;
      const b = root.querySelector('#net-code-show');
      if (b) { b.setAttribute('aria-pressed', 'false'); b.innerHTML = '<i class="bi bi-eye me-1" aria-hidden="true"></i>Show'; }
    };
    const clientsTitle = () => `Connected client PCs (${(st.clients || []).length})`;

    const stoppedHtml = () => `<div class="panel"><div class="panel-h"><h3><i class="bi bi-broadcast me-2" aria-hidden="true"></i>LAN server</h3><span class="sbadge s-inactive">STOPPED</span></div><div class="panel-b">
      ${st.mode === 'server' ? `<div class="alert alert-warning small py-2"><i class="bi bi-exclamation-triangle me-1" aria-hidden="true"></i>This PC is set up as the LAN server, but the server is not running, so client PCs cannot connect.
        ${st.lastError ? `<div class="mt-1">It could not start when the app opened: ${h(st.lastError)}</div>` : ''}</div>` : ''}
      <form id="net-start" novalidate>
        <div class="row g-3 align-items-start">
          <div class="col-sm-4 col-md-3"><label class="form-label req" for="net-port">Port</label>
            <input type="number" class="form-control" id="net-port" name="port" min="1024" max="65535" step="1" required value="${h(st.port || 4500)}" aria-describedby="net-port-help">
            <div class="invalid-feedback">Enter a port from 1024 to 65535.</div></div>
          <div class="col-sm-8 col-md-9"><div class="form-check net-auto"><input class="form-check-input" type="checkbox" id="net-auto" name="autoStart" ${st.autoStart === false ? '' : 'checked'}>
            <label class="form-check-label" for="net-auto">Start automatically when the app opens</label>
            <div class="form-text mt-0">Client PCs can then work even before anyone signs in on this PC.</div></div></div>
        </div>
        <div class="form-text" id="net-port-help">Keep 4500 unless another program already uses it. Client PCs enter the same port.</div>
        <div id="net-err" class="mt-3" aria-live="polite"></div>
        <div class="d-flex gap-2 flex-wrap mt-2"><button type="submit" class="btn btn-primary" data-busy-text="Starting…"><i class="bi bi-play-fill me-1"></i>Start LAN server</button>
          ${st.mode === 'server' ? '<button type="button" class="btn btn-outline-secondary" id="net-offline" data-busy-text="Switching…"><i class="bi bi-wifi-off me-1" aria-hidden="true"></i>Switch this PC back to Offline</button>' : ''}</div>
      </form>
      <p class="small-muted mt-3 mb-0"><i class="bi bi-shield-lock me-1" aria-hidden="true"></i>Connections are encrypted and only accepted from this office network, from PCs an administrator approved on this PC or that know the pairing code. If Windows Firewall asks, allow RockGold Inventory on private networks.</p>
    </div></div>`;

    const runningHtml = () => {
      const addrs = st.addresses || [];
      const copyBtn = (value, label) => `<button type="button" class="btn btn-sm btn-light" data-copy="${h(value)}" data-copy-label="${h(label)}" aria-label="Copy ${h(label)}"><i class="bi bi-clipboard" aria-hidden="true"></i></button>`;
      return `<div class="row g-3">
        <div class="col-xl-7"><div class="panel"><div class="panel-h"><h3><i class="bi bi-broadcast me-2" aria-hidden="true"></i>LAN server</h3><span class="sbadge s-instock">RUNNING</span></div>
          <div class="panel-b">
            <p class="small mb-3">On each client PC, choose <strong>Another PC</strong> when setting it up, or click <strong>Change</strong> under the sign-in form. It finds this PC on the network; an administrator then approves it in the popup on this PC. If it is not found, enter these details on the client PC instead.</p>
            <div class="net-grid">
              <div><div class="form-label">IP address${addrs.length === 1 ? '' : 'es'} of this PC</div>
                ${addrs.length ? addrs.map((ip) => `<div class="net-copy"><span class="net-big">${h(ip)}</span>${copyBtn(ip, `IP address ${ip}`)}</div>`).join('')
                  : '<div class="alert alert-warning small py-2 mb-0">No network connection found. Connect this PC to the office network.</div>'}</div>
              <div><div class="form-label">Port</div><div class="net-copy"><span class="net-big">${h(st.port)}</span>${copyBtn(st.port, 'port')}</div></div>
            </div>
            <div class="form-label mt-3" id="net-code-lbl">Pairing code</div>
            <div class="net-copy"><span class="net-big mono" id="net-code" aria-labelledby="net-code-lbl">${codeHtml()}</span>
              <button type="button" class="btn btn-sm btn-light" id="net-code-show" aria-pressed="${showCode}" aria-controls="net-code"><i class="bi bi-eye${showCode ? '-slash' : ''} me-1" aria-hidden="true"></i>${showCode ? 'Hide' : 'Show'}</button>
              <button type="button" class="btn btn-sm btn-light" id="net-code-copy"><i class="bi bi-clipboard me-1" aria-hidden="true"></i>Copy</button></div>
            <div class="small-muted">Only administrators can see this code. Anyone on this network who has it can connect, so share it only with the people setting up client PCs.</div>
            <div class="form-label mt-3">Server fingerprint</div>
            <div id="net-fp">${UI.fingerprint(st.fingerprint)}</div>
            <div class="small-muted">When a client PC tests the connection it shows a fingerprint. It must match this one exactly.</div>
            <div class="form-check form-switch mt-3"><input class="form-check-input" type="checkbox" role="switch" id="net-auto-run" ${st.autoStart ? 'checked' : ''}>
              <label class="form-check-label" for="net-auto-run">Start automatically when the app opens</label></div>
          </div>
          <div class="form-foot"><button type="button" class="btn btn-outline-secondary" id="net-newcode" data-busy-text="Creating…"><i class="bi bi-key me-1" aria-hidden="true"></i>New pairing code</button>
            <button type="button" class="btn btn-outline-danger" id="net-stop" data-busy-text="Stopping…"><i class="bi bi-stop-circle me-1" aria-hidden="true"></i>Stop LAN server</button></div>
        </div></div>
        <div class="col-xl-5" id="net-side"><div class="panel"><div class="panel-h"><h3 id="net-clients-h">${clientsTitle()}</h3><span class="small-muted" id="net-updated"></span></div><div class="panel-b p0" id="net-clients"></div></div></div>
      </div>`;
    };

    const markUpdated = () => {
      const u = root.querySelector('#net-updated');
      if (u) u.textContent = `Updated ${new Date().toLocaleTimeString()} · refreshes every 10 s`;
    };

    /* ---- server PC (ADR 0005): approved PCs and this PC's server options ---- */
    let devTable = null;
    const isServerPc = () => !!st && (st.mode === 'server' || st.running);
    const when = (v) => { const t = stamp(v); return t === null ? h(v || '—') : h(new Date(t).toLocaleString()); };
    const OPTS_PANEL = `<div class="panel mt-3"><div class="panel-h"><h3><i class="bi bi-pc me-2" aria-hidden="true"></i>This PC as server</h3></div>
      <div class="panel-b" id="net-opts">${UI.loading()}</div></div>`;
    const DEV_PANEL = `<div class="panel mt-3"><div class="panel-h"><div><h3 id="net-dev-h" tabindex="-1"><i class="bi bi-pc-display me-2" aria-hidden="true"></i>Approved PCs</h3>
      <div class="small-muted">PCs an administrator approved in the popup on this PC. PCs paired with the pairing code are not listed.</div></div><span class="small-muted" id="net-dev-count"></span></div>
      <div class="panel-b p0" id="net-devices">${UI.loading()}</div></div>`;

    const optsHtml = (o) => {
      const canStart = o.canStartWithWindows !== false;
      return `<div class="alert alert-light border small py-2"><i class="bi bi-info-circle me-1" aria-hidden="true"></i>Closing the window keeps the server running in the tray, so client PCs can keep working.</div>
        <div class="form-check form-switch net-opt"><input class="form-check-input" type="checkbox" role="switch" id="net-sww" ${o.startWithWindows ? 'checked' : ''} ${canStart ? '' : 'disabled'} aria-describedby="net-sww-help">
          <label class="form-check-label" for="net-sww">Start with Windows</label>
          <div class="form-text mt-0" id="net-sww-help">${canStart ? 'Opens RockGold Inventory in the tray when you sign in to Windows, so client PCs can connect again after a restart.'
            : `<i class="bi bi-info-circle me-1" aria-hidden="true"></i>Not available: ${h(o.reason || 'this copy of RockGold Inventory cannot start with Windows.')}`}</div></div>
        <div class="form-check form-switch net-opt"><input class="form-check-input" type="checkbox" role="switch" id="net-awake" ${o.stayAwake ? 'checked' : ''} aria-describedby="net-awake-help">
          <label class="form-check-label" for="net-awake">Keep this PC awake while serving</label>
          <div class="form-text mt-0" id="net-awake-help">Windows does not go to sleep while the LAN server runs, so client PCs are not cut off. The screen can still turn off.</div></div>`;
    };

    /** Hides a panel when this build has no such action or the PC is not the server. */
    const dropPanel = (box, e) => {
      if (e.code === 'UNKNOWN_ACTION' || e.code === 'NOT_SERVER') { const p = box.closest('.panel'); if (p) p.remove(); return; }
      box.innerHTML = `<div class="p-3"><div class="alert alert-danger small py-2 mb-0"><i class="bi bi-x-octagon me-1" aria-hidden="true"></i>${h(e.message)}</div></div>`;
    };

    const loadOptions = async () => {
      const box = root.querySelector('#net-opts');
      if (!box) return;
      let o;
      try { o = await API.call('lan.serverOptions'); } catch (e) { if (root.contains(box)) dropPanel(box, e); return; }
      if (root.contains(box)) box.innerHTML = optsHtml(o || {});
    };

    const loadDevices = async () => {
      const box = root.querySelector('#net-devices');
      if (!box) return;
      let list;
      try { list = await API.call('lan.devices'); } catch (e) { if (root.contains(box)) { devTable = null; dropPanel(box, e); } return; }
      if (!root.contains(box)) return;
      list = Array.isArray(list) ? list : [];
      root.querySelector('#net-dev-count').textContent = `${list.length} PC${list.length === 1 ? '' : 's'}`;
      if (devTable) { devTable.setRows(list); return; }
      devTable = UI.dataTable(box, [
        { key: 'pcName', label: 'PC name', render: (r) => `<span class="fw-600">"${h(r.pcName)}"</span>` },
        { key: 'lastIp', label: 'Last IP address', render: (r) => `<span class="mono">${h(r.lastIp || '—')}</span>` },
        { key: 'approvedAt', label: 'Approved', value: (r) => stamp(r.approvedAt), render: (r) => `${when(r.approvedAt)}${r.approvedBy ? `<div class="small text-muted">by ${h(r.approvedBy)}</div>` : ''}` },
        { key: 'lastSeen', label: 'Last seen', value: (r) => stamp(r.lastSeen), render: (r) => (r.lastSeen ? lastSeen(r.lastSeen) : '<span class="text-muted">Never</span>') },
        { key: 'online', label: 'Status', value: (r) => (r.online ? 0 : 1), render: (r) => (r.online ? '<span class="sbadge s-instock">ONLINE</span>' : '<span class="sbadge s-inactive">OFFLINE</span>') },
        { key: 'a', label: '', sortable: false, cls: 'text-end', render: (r) => `<button type="button" class="btn btn-sm btn-outline-danger" data-remove-device="${h(r.deviceId)}" aria-label="Remove ${h(r.pcName)}"><i class="bi bi-x-circle me-1" aria-hidden="true"></i>Remove</button>` }
      ], { rows: list, pageSize: 10, initialSort: 'pcName', empty: UI.emptyState('pc-display', 'No approved PCs yet', 'When another PC asks to connect, a popup on this PC lets an administrator approve it.') });
    };
    const onDevicesChanged = () => { if (root.isConnected) loadDevices(); };

    const render = () => {
      table = null;
      devTable = null;
      showCode = false;
      root.style.maxWidth = st.running ? '1180px' : '880px';
      root.innerHTML = NET_INTRO + (st.running ? runningHtml() : stoppedHtml());
      if (isServerPc()) {
        (root.querySelector('#net-side') || root).insertAdjacentHTML('beforeend', OPTS_PANEL);
        root.insertAdjacentHTML('beforeend', DEV_PANEL);
        loadOptions();
        loadDevices();
      } else if (st.mode === 'offline') {
        // Offline (e.g. after Stop LAN server): keep the options reachable so Start with Windows can be turned off.
        (root.querySelector('#net-side') || root).insertAdjacentHTML('beforeend', OPTS_PANEL);
        loadOptions();
      }
      if (!st.running) return;
      table = UI.dataTable(root.querySelector('#net-clients'), [
        { key: 'ip', label: 'IP address', render: (r) => `<span class="mono">${h(r.ip)}</span>` },
        { key: 'user', label: 'User', render: (r) => (r.user ? h(r.user) : '<span class="text-muted">Not signed in</span>') },
        { key: 'lastSeen', label: 'Last seen', value: (r) => stamp(r.lastSeen), render: (r) => lastSeen(r.lastSeen) }
      ], { rows: st.clients || [], pageSize: 10, initialSort: 'lastSeen', initialDir: 'desc', empty: UI.emptyState('pc-display', 'No client PCs connected', 'Client PCs appear here once they connect.') });
      markUpdated();
    };

    /** Returns false when this build has no LAN support. */
    const load = async () => {
      try { st = clean(await API.call('lan.status')); } catch (e) {
        if (e.code !== 'UNKNOWN_ACTION') throw e;
        root.innerHTML = `${NET_INTRO}<div class="alert alert-light border small mb-0"><i class="bi bi-info-circle me-1"></i>LAN mode is not available in this version of RockGold Inventory.</div>`;
        return false;
      }
      App.setLanStatus(st);
      render();
      return true;
    };

    /** Every 10 s: refresh the clients list in place; re-render only when the server itself changed. */
    const poll = async () => {
      if (!root.isConnected || !st) return;
      let n;
      try { n = clean(await API.call('lan.status')); } catch (e) { return; }
      if (!root.isConnected) return;
      const changed = n.running !== st.running || n.port !== st.port || n.fingerprint !== st.fingerprint || n.autoStart !== st.autoStart
        || JSON.stringify(n.addresses || []) !== JSON.stringify(st.addresses || []);
      st = n;
      App.setLanStatus(n);
      if (changed) { render(); return; }
      if (devTable) loadDevices(); // online badges and last seen
      if (!n.running || !table) return;
      table.setRows(n.clients || []);
      root.querySelector('#net-clients-h').textContent = clientsTitle();
      markUpdated();
    };

    root.addEventListener('submit', (e) => {
      if (e.target.id !== 'net-start') return;
      e.preventDefault();
      const form = e.target;
      const portEl = form.querySelector('#net-port');
      const port = Number(portEl.value);
      const ok = Number.isInteger(port) && port >= 1024 && port <= 65535;
      portEl.classList.toggle('is-invalid', !ok);
      portEl.setAttribute('aria-invalid', ok ? 'false' : 'true');
      if (!ok) { portEl.focus(); return; }
      const errBox = form.querySelector('#net-err');
      UI.busy(form.querySelector('[type=submit]'), async () => {
        errBox.innerHTML = '';
        try { await API.call('lan.start', { port, autoStart: form.querySelector('#net-auto').checked }); } catch (ex) {
          errBox.innerHTML = `<div class="alert alert-danger small py-2 mb-0"><i class="bi bi-x-octagon me-1"></i>${h(ex.message)}</div>`;
          return;
        }
        await App.refreshConnection();
        await load().catch(UI.error);
        UI.toast('LAN server started. Client PCs can now connect.');
      });
    });

    root.addEventListener('change', async (e) => {
      if (e.target.id === 'net-sww' || e.target.id === 'net-awake') {
        const sw = e.target;
        const key = sw.id === 'net-sww' ? 'startWithWindows' : 'stayAwake';
        const on = sw.checked;
        sw.disabled = true;
        try {
          const o = await API.call('lan.setServerOptions', { [key]: on });
          const box = root.querySelector('#net-opts');
          if (box) { box.innerHTML = optsHtml(o || {}); const again = box.querySelector(`#${sw.id}`); if (again && !again.disabled) again.focus(); }
          UI.toast({
            startWithWindows: on ? 'RockGold Inventory will start in the tray when you sign in to Windows.' : 'RockGold Inventory will no longer start with Windows.',
            stayAwake: on ? 'This PC will stay awake while the LAN server runs.' : 'This PC may now go to sleep while serving. Client PCs are cut off while it sleeps.'
          }[key]);
        } catch (ex) { sw.checked = !on; sw.disabled = false; UI.error(ex); }
        return;
      }
      if (e.target.id !== 'net-auto-run') return;
      const sw = e.target;
      sw.disabled = true;
      try {
        st = clean(await API.call('lan.start', { port: st.port, autoStart: sw.checked }));
        UI.toast(sw.checked ? 'The LAN server will start automatically when the app opens.' : 'The LAN server will not start automatically. Start it here after opening the app.');
      } catch (ex) { sw.checked = !sw.checked; UI.error(ex); }
      sw.disabled = false;
    });

    root.addEventListener('input', (e) => {
      if (e.target.id === 'net-port' && e.target.classList.contains('is-invalid')) { e.target.classList.remove('is-invalid'); e.target.setAttribute('aria-invalid', 'false'); }
    });

    root.addEventListener('click', async (e) => {
      const rm = e.target.closest('[data-remove-device]');
      if (rm) {
        const d = (devTable ? devTable.rows() : []).find((x) => String(x.deviceId) === rm.dataset.removeDevice);
        if (!d) return;
        const ok = await UI.confirm({
          title: 'Remove this PC?', okText: 'Remove PC', okClass: 'btn-danger',
          body: `<p>Remove <strong>"${h(d.pcName)}"</strong>${d.lastIp ? ` (<span class="mono">${h(d.lastIp)}</span>)` : ''} from the approved PCs?</p>
            <p class="small text-muted mb-0">It is disconnected at once and anyone signed in on it is signed out. To use this server again, it must ask to connect and be approved again.</p>`
        });
        if (!ok) return;
        await UI.busy(rm, async () => {
          try {
            await API.call('lan.removeDevice', { deviceId: d.deviceId });
            UI.toast(`"${d.pcName}" was removed. It must be approved again to connect.`);
            await loadDevices();
            const hd = root.querySelector('#net-dev-h');
            if (hd) hd.focus(); // the row and its button are gone
          } catch (ex) { UI.error(ex); }
        });
        return;
      }
      const copy = e.target.closest('[data-copy]');
      if (copy) {
        const done = await UI.copyText(copy.dataset.copy);
        UI.toast(done ? `Copied ${copy.dataset.copyLabel}.` : 'Could not copy. Select the text and press Ctrl+C.', done ? 'success' : 'warning');
        return;
      }
      const showBtn = e.target.closest('#net-code-show');
      if (showBtn) {
        if (showCode) { hideCode(); return; }
        await UI.busy(showBtn, async () => {
          try {
            const code = await fetchCode();
            const span = root.querySelector('#net-code');
            if (!code || !span) return;
            span.textContent = code;
            showCode = true;
          } catch (ex) { UI.error(ex); }
        });
        // UI.busy restored the old label; set the real one
        const b = root.querySelector('#net-code-show');
        if (b && showCode) { b.setAttribute('aria-pressed', 'true'); b.innerHTML = '<i class="bi bi-eye-slash me-1" aria-hidden="true"></i>Hide'; }
        return;
      }
      const copyCode = e.target.closest('#net-code-copy');
      if (copyCode) {
        let done = false;
        await UI.busy(copyCode, async () => {
          try { const code = await fetchCode(); done = code ? await UI.copyText(code) : false; } catch (ex) { UI.error(ex); return; }
          UI.toast(done ? 'Pairing code copied.' : 'Could not copy. Click Show, select the code and press Ctrl+C.', done ? 'success' : 'warning');
        });
        return;
      }
      const newCode = e.target.closest('#net-newcode');
      if (newCode) {
        const ok = await UI.confirm({
          title: 'Create a new pairing code?', okText: 'Create new code', okClass: 'btn-danger',
          body: `<p>The current code stops working at once. <strong>Every client PC must pair again</strong>: on each one, open Connection on the sign-in screen and enter the new code.</p>
            <p class="small text-muted mb-0">Use this when the code was shared with someone who should not have it.</p>`
        });
        if (!ok) return;
        await UI.busy(newCode, async () => {
          try {
            await API.call('lan.newPairingCode');
            await load();
            UI.toast('New pairing code created. Pair every client PC again.');
          } catch (ex) { UI.error(ex); }
        });
        return;
      }
      const offline = e.target.closest('#net-offline');
      if (offline) {
        await UI.busy(offline, async () => {
          try {
            await API.call('lan.stop');
            await App.refreshConnection();
            await load();
            UI.toast('This PC is in Offline mode.');
          } catch (ex) { UI.error(ex); }
        });
        return;
      }
      const stop = e.target.closest('#net-stop');
      if (stop) {
        const n = (st.clients || []).length;
        const ok = await UI.confirm({
          title: 'Stop the LAN server?', okText: 'Stop LAN server', okClass: 'btn-danger',
          body: `<p>${n ? `<strong>${n} connected client PC${n === 1 ? '' : 's'}</strong> will be disconnected.` : 'Client PCs will no longer be able to connect.'} This PC goes back to Offline mode and keeps all its data.</p>
            <p class="small text-muted mb-0">The server will not start automatically the next time the app opens. You can start it again here at any time.</p>`
        });
        if (!ok) return;
        await UI.busy(stop, async () => {
          try {
            await API.call('lan.stop');
            await App.refreshConnection();
            await load();
            UI.toast('LAN server stopped. This PC is in Offline mode.');
          } catch (ex) { UI.error(ex); }
        });
      }
    });

    if (!(await load())) return null;
    const timer = setInterval(() => { if (root.isConnected) poll(); else clearInterval(timer); }, NET_POLL_MS);
    document.addEventListener('rg:lan-devices-changed', onDevicesChanged); // a PC was approved in the popup
    return () => { clearInterval(timer); document.removeEventListener('rg:lan-devices-changed', onDevicesChanged); hideCode(); };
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
    const c = App.connection;
    const client = c.mode === 'client';
    const conn = client
      ? `<dt>Connection</dt><dd>LAN client</dd><dt>Server</dt><dd>${h(App.connectionWhere())}</dd>
        <dt>Server fingerprint</dt><dd>${UI.fingerprint(c.client && c.client.fingerprint)}</dd>`
      : c.mode === 'server'
        ? `<dt>Connection</dt><dd>LAN server · ${c.server && c.server.running === false ? 'stopped' : `running on port ${h((c.server && c.server.port) || '')}`}</dd>`
        : '<dt>Connection</dt><dd>Offline (this PC only)</dd>';
    const note = {
      client: ['pc-display', 'This PC uses the data on the LAN server and stores none itself. Backups are made on the server PC.'],
      server: ['hdd-network', 'This PC is the LAN server: the data is stored on this computer and shared over an encrypted connection with client PCs on the office network only. Keep regular backups on a USB drive.']
    }[c.mode] || ['wifi-off', 'This application makes no network connections. All data is stored on this computer. Keep regular backups on a USB drive.'];
    el.innerHTML = `<div class="panel" style="max-width:820px"><div class="panel-b">
      <div class="d-flex align-items-center gap-3 mb-3"><img class="about-mark" src="img/rockgold-mark.png" alt="RockGold"><div><div class="fs-5 fw-bold">RockGold Inventory</div><div class="small-muted">Canteen and warehouse inventory management for your office</div></div></div>
      <img class="about-wordmark mb-3" src="img/rockgold-wordmark.jpg" alt="Rock Gold Trading &amp; Equipment Rentals">
      <dl class="kv"><dt>Version</dt><dd>${h(i.version)}</dd>${i.schemaVersion ? `<dt>Database schema</dt><dd>v${h(i.schemaVersion)}</dd>` : ''}<dt>Electron</dt><dd>${h(i.electron)}</dd><dt>System</dt><dd>${h(i.platform)}</dd>
      ${conn}
      ${client ? '' : `<dt>Database</dt><dd class="mono">${h(i.dbPath)}</dd><dt>Backups</dt><dd class="mono">${h(i.backupsDir)}</dd>`}
      <dt>Signed in as</dt><dd>${h(App.user.full_name)} (${h(App.roleLabel(App.user.role))})</dd></dl>
      <div class="alert alert-light border small mt-3 mb-0"><i class="bi bi-${note[0]} me-1" aria-hidden="true"></i>${h(note[1])}</div>
    </div></div>`;
  }

  const RENDER = { general, users, backup: backupTab, network: networkTab, import: importTab, diagnostics, audit, about };

  App.register('settings', {
    title: 'Settings',
    async render(el, params) {
      const admin = App.isAdmin();
      // LAN clients manage nothing network-related here: the server PC does.
      const tabs = TABS.filter((t) => (!t[3] || admin) && !(t[0] === 'network' && App.isClient()));
      const active = tabs.some((t) => t[0] === params.tab) ? params.tab : 'general';
      el.innerHTML = `<ul class="nav nav-tabs mb-3">${tabs.map(([k, l, i]) => `<li class="nav-item"><button class="nav-link ${k === active ? 'active' : ''}" data-tab="${k}"><i class="bi bi-${i} me-1"></i>${l}</button></li>`).join('')}</ul><div id="set-body"></div>`;
      const body = el.querySelector('#set-body');
      // A tab may return a cleanup function (e.g. the Network tab's refresh timer); run it when leaving the tab or page.
      let tabCleanup = null;
      let seq = 0;
      const stopTab = () => { if (tabCleanup) { try { tabCleanup(); } catch (e) { /* ignore */ } } tabCleanup = null; };
      const show = async (k) => {
        stopTab();
        const mine = ++seq;
        el.querySelectorAll('[data-tab]').forEach((b) => b.classList.toggle('active', b.dataset.tab === k));
        history.replaceState(null, '', `#/settings?tab=${k}`);
        body.innerHTML = UI.loading();
        body.onclick = null;
        try {
          const cleanup = await RENDER[k](body);
          if (typeof cleanup === 'function') { if (mine === seq) tabCleanup = cleanup; else cleanup(); }
        } catch (e) { if (mine === seq) body.innerHTML = `<div class="alert alert-danger">${h(e.message)}</div>`; }
      };
      el.querySelector('.nav-tabs').addEventListener('click', (e) => { const b = e.target.closest('[data-tab]'); if (b) show(b.dataset.tab); });
      await show(active);
      return stopTab;
    }
  });
})();
