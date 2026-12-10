'use strict';
/* Application shell: authentication screens, navigation, top bar, notifications, idle lock. */
(function () {
  const { h } = UI;

  const NAV = [
    { section: 'Overview' },
    { page: 'dashboard', label: 'Dashboard', icon: 'speedometer2' },
    { page: 'inventory', label: 'Inventory', icon: 'boxes' },
    { section: 'Stock entry' },
    { page: 'initial', label: 'Initial Stock', icon: 'box-arrow-in-down', dot: 'var(--c-initial)' },
    { page: 'additional', label: 'Additional Stock', icon: 'plus-circle', dot: 'var(--c-additional)' },
    { page: 'newitem', label: 'New Item', icon: 'stars', dot: 'var(--c-new)' },
    { page: 'stockout', label: 'Stock Out', icon: 'box-arrow-up', dot: 'var(--c-out)' },
    { section: 'Monitoring' },
    { page: 'availability', label: 'Item Availability', icon: 'search' },
    { page: 'monthly', label: 'Monthly Monitoring', icon: 'calendar-check' },
    { page: 'transactions', label: 'Transactions', icon: 'journal-text' },
    { page: 'reports', label: 'Reports', icon: 'file-earmark-bar-graph' },
    { section: 'Master data' },
    { page: 'categories', label: 'Categories', icon: 'tags' }, // "Sections" in the warehouse
    { page: 'suppliers', label: 'Suppliers', icon: 'truck' },
    { section: 'System' },
    { page: 'settings', label: 'Settings', icon: 'gear' }
  ];

  /** Site look and wording. The canteen wording is the default; the warehouse overrides some terms. */
  const SITE_UI = {
    CANTEEN: { product: 'RockGold Inventory', icon: 'box-seam', nameKey: 'CANTEEN_NAME', label: 'Canteen' },
    WAREHOUSE: { product: 'RockGold Inventory', icon: 'buildings', nameKey: 'WAREHOUSE_NAME', label: 'Warehouse' }
  };
  const WAREHOUSE_TERMS = {
    Category: 'Section', Categories: 'Sections', category: 'section', categories: 'sections',
    'Stock Out · Daily Consumption': 'Stock Out · Issue Supplies',
    'Consumption date': 'Issue date', 'Qty consumed': 'Qty issued', Consumed: 'Issued', consumed: 'issued',
    Consumption: 'Issued', consumption: 'issued stock', 'Last consumption': 'Last issued',
    'FIFO consumption cost': 'FIFO cost of issued stock',
    canteen: 'warehouse' // the site itself, e.g. "from this canteen"
  };
  const SITE_KEY = 'rginventory.adminSite';

  /** Error codes that mean the LAN server link (not the action) failed. */
  const LINK_ERRORS = ['SERVER_UNREACHABLE', 'SERVER_CERT_CHANGED', 'SERVER_INCOMPATIBLE', 'DEVICE_REMOVED'];
  const DEFAULT_LAN_PORT = 4500;
  /** The last username that signed in on this PC (never the password), to prefill the sign-in form. */
  const LAST_USER_KEY = 'rg.lastUsername';
  const lastUsername = () => { try { return localStorage.getItem(LAST_USER_KEY) || ''; } catch (e) { return ''; } };
  const rememberUsername = (u) => { try { if (u) localStorage.setItem(LAST_USER_KEY, String(u).slice(0, 80)); } catch (e) { /* ignore */ } };
  const forgetUsername = () => { try { localStorage.removeItem(LAST_USER_KEY); } catch (e) { /* ignore */ } };
  /** An IPv4 or IPv6 address (the backend also requires a private, LAN address). */
  const isIpAddress = (v) => /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/.test(v)
    || (/^\[?[0-9A-Fa-f:.]+(%\w+)?\]?$/.test(v) && v.includes(':'));
  /** Pairing codes are compared without spaces and dashes (ABCD-EFGH-JK = abcdefghjk). */
  const pairingLength = (v) => String(v || '').replace(/[\s-]/g, '').length;

  const App = {
    /** This PC's connection mode, from connection.get: { mode: 'offline'|'server'|'client', appVersion, server?, client? }. */
    connection: { mode: 'offline' },
    /** Connected client count for the top-bar badge (server mode, administrators only). Never holds the pairing code. */
    lanClientCount: null,
    serverDown: false,
    user: null,
    site: null, // CANTEEN | WAREHOUSE — staff: fixed by their role; admin: chosen with the site switcher
    settings: {},
    constants: {},
    info: {},
    pages: {},
    current: null,
    cleanup: null,
    period: { month: new Date().getMonth() + 1, year: new Date().getFullYear() },
    lastInput: Date.now(),
    lastPing: Date.now(),

    isAdmin() { return !!(this.user && this.user.role === 'ADMIN'); },
    isWarehouse() { return this.site === 'WAREHOUSE'; },
    /** Site wording: App.t('Category') → "Section" in the warehouse. */
    t(text) { return this.isWarehouse() && WAREHOUSE_TERMS[text] ? WAREHOUSE_TERMS[text] : text; },
    siteUi() { return SITE_UI[this.site] || SITE_UI.CANTEEN; },
    siteName() { return this.settings[this.siteUi().nameKey] || this.siteUi().label; },
    /** Unit price is optional in the warehouse (quantity-only stock is allowed). */
    priceRequired() { return !this.isWarehouse(); },
    roleLabel(role) { return ((this.constants && this.constants.roleLabels) || {})[role] || role; },

    applySiteTheme() {
      document.body.classList.toggle('site-warehouse', this.isWarehouse());
      document.body.classList.toggle('site-canteen', !this.isWarehouse());
      document.body.dataset.site = this.site || '';
    },

    /** Administrator: switch between canteen and warehouse. */
    async setSite(site) {
      if (!this.isAdmin() || site === this.site || !SITE_UI[site]) return;
      this.site = site;
      try { localStorage.setItem(SITE_KEY, site); } catch (e) { /* ignore */ }
      if (window.Shared) Shared.clearCache();
      this.applySiteTheme();
      this.renderChrome();
      this.refreshNotifications();
      UI.toast(`Switched to ${this.siteName()}.`, 'info');
      await this.go(this.current && this.canOpen(this.current) ? this.current : 'dashboard');
    },

    register(name, def) { this.pages[name] = def; },

    /* ---------------- boot ---------------- */
    async boot() {
      API.onSessionExpired((err) => this.showLogin(err.message));
      API.onNetwork((ev) => this.onNetwork(ev));
      this.bindShell();
      await this.loadConnection();
      if (window.Pairing) Pairing.approvals.sync(); // server PC: approval popups, also on the sign-in screen
      try {
        const st = await API.call('setup.status');
        document.getElementById('boot-loader').remove();
        // A client PC never creates a local administrator: the accounts live on the server.
        if (st.needsSetup && !this.isClient()) this.showSetup(); else this.showLogin(null, st.canteenName);
      } catch (e) {
        if (this.isClient() && LINK_ERRORS.includes(e.code)) {
          // The server is down or changed: still show sign-in so the banner/modal and the Connection link are reachable.
          document.getElementById('boot-loader').remove();
          this.showLogin();
          return;
        }
        document.getElementById('boot-loader').innerHTML = `<div class="text-danger p-4">${h(e.message)}</div>`;
      }
    },

    /* ---------------- connection mode (offline / LAN server / LAN client) ---------------- */
    isClient() { return this.connection.mode === 'client'; },
    isLanServer() { return this.connection.mode === 'server'; },

    async loadConnection() {
      try {
        const c = await API.call('connection.get');
        this.connection = Object.assign({ mode: 'offline' }, c);
      } catch (e) {
        this.connection = { mode: 'offline' }; // a build without LAN support behaves as before
      }
      this.noticeServerMoved();
    },

    /** A client that found its server at a new address (re-discovery) says so once. */
    noticeServerMoved() {
      const cl = this.connection.client;
      if (!this.isClient() || !cl || !cl.movedFrom || !cl.host) return;
      const key = `${cl.movedFrom}>${cl.host}`;
      if (this.movedNoticed === key) return;
      this.movedNoticed = key;
      UI.toast(`Server found at its new address ${cl.host}.`, 'info', 6000);
      if (!document.getElementById('auth-screen').classList.contains('d-none')) this.renderAuthConnection();
      this.renderConnection();
    },

    /** Re-reads the mode after the LAN server was started or stopped, then updates the badge and footer. */
    async refreshConnection() {
      await this.loadConnection();
      if (window.Pairing) Pairing.approvals.sync();
      this.lanClientCount = null;
      this.renderConnection();
      await this.refreshLanBadge();
    },

    /** "host:port" of the LAN server this client uses. */
    serverAddress() {
      const c = this.connection.client || {};
      return c.host ? `${c.host}:${c.port || DEFAULT_LAN_PORT}` : 'the LAN server';
    },

    /** Plain-text description of where this PC's data is. */
    /** The server name is chosen on the server PC, so it is always shown in quotes (and escaped by the caller). */
    serverNameQuoted() {
      const n = this.connection.client && this.connection.client.serverName;
      return n ? `"${n}"` : 'LAN server';
    },

    /** First 8 hex digits of the pinned fingerprint, e.g. "AB12 CD34…", to compare with the server screen at a glance. */
    shortFingerprint() {
      const hex = String((this.connection.client && this.connection.client.fingerprint) || '').replace(/[^0-9a-f]/gi, '').toUpperCase();
      return hex.length >= 8 ? `${hex.slice(0, 4)} ${hex.slice(4, 8)}…` : '';
    },

    connectionWhere() {
      const c = this.connection;
      if (c.mode === 'client') return `${this.serverNameQuoted()} (${this.serverAddress()})`;
      if (c.mode === 'server') return 'This PC (LAN server)';
      return 'This PC (offline)';
    },

    modeLabel() { return { client: 'LAN client', server: 'LAN server' }[this.connection.mode] || 'Offline'; },

    /** Top-bar badge and sidebar footer. */
    renderConnection() {
      const c = this.connection;
      const version = this.info.version || c.appVersion || '';
      document.getElementById('sidebar-foot').textContent = `${version ? `v${version} · ` : ''}${this.modeLabel()}`;
      const wrap = document.getElementById('conn-badge');
      if (!wrap) return;
      let icon = 'wifi-off'; let cls = 'cb-offline'; let text = 'Offline';
      let title = 'Offline: the data is stored on this computer only.';
      if (c.mode === 'server') {
        const running = !c.server || c.server.running !== false;
        icon = 'hdd-network'; cls = running ? 'cb-server' : 'cb-warn';
        const n = this.lanClientCount;
        text = !running ? 'LAN server stopped' : n === null ? 'LAN server' : `LAN server · ${n} client${n === 1 ? '' : 's'}`;
        title = running ? 'This PC shares its data with client PCs on the office network.' : 'The LAN server is not running. Client PCs cannot connect.';
      } else if (c.mode === 'client') {
        const name = this.serverNameQuoted();
        icon = 'pc-display'; cls = this.serverDown ? 'cb-warn' : 'cb-client'; text = `LAN · ${name}`;
        title = `${this.serverDown ? 'Cannot reach' : 'Using the data on'} ${name} at ${this.serverAddress()}`;
      }
      const inner = `<i class="bi bi-${icon}" aria-hidden="true"></i><span class="cb-text">${h(text)}</span>`;
      // Administrators (not on a client) can jump to Settings → Network.
      wrap.innerHTML = this.user && this.isAdmin() && c.mode !== 'client'
        ? `<button type="button" class="conn-badge ${cls}" id="conn-badge-btn" title="${h(title)} Open network settings.">${inner}</button>`
        : `<span class="conn-badge ${cls}" title="${h(title)}">${inner}</span>`;
    },

    /** Updates the client count from a lan.status result. Only the count is kept. */
    setLanStatus(st) {
      if (!st || !this.isLanServer()) return;
      this.connection.server = Object.assign({}, this.connection.server, { running: !!st.running, port: st.port });
      this.lanClientCount = st.running && Array.isArray(st.clients) ? st.clients.length : null;
      this.renderConnection();
    },

    async refreshLanBadge() {
      if (!this.user || !this.isLanServer() || !this.isAdmin()) return;
      try { this.setLanStatus(await API.call('lan.status')); } catch (e) { /* the badge keeps its last value */ }
    },

    /** "Connected to: … · Change" under the sign-in and setup forms, plus the footer line. */
    renderAuthConnection() {
      const c = this.connection;
      const icon = { client: 'pc-display', server: 'hdd-network' }[c.mode] || 'wifi-off';
      document.getElementById('auth-conn').innerHTML = `<i class="bi bi-${icon}" aria-hidden="true"></i>
        <span>Connected to: ${c.mode === 'client'
          ? `<strong>${h(this.serverNameQuoted())}</strong> (<span class="mono">${h(this.serverAddress())}${this.shortFingerprint() ? ` · ${h(this.shortFingerprint())}` : ''}</span>)`
          : `<strong>${h(this.connectionWhere())}</strong>`}</span><span aria-hidden="true">·</span>
        <button type="button" class="btn btn-link btn-sm p-0 align-baseline" id="auth-conn-change" aria-label="Change connection" data-busy-text="Checking…">Change</button>`;
      document.getElementById('auth-conn-change').addEventListener('click', (e) => this.openConnectionDialog({}, e.currentTarget));
      document.getElementById('auth-foot').textContent = {
        client: 'LAN client · The data is kept on the server PC',
        server: 'LAN server · The data stays on this computer and is shared on the office network'
      }[c.mode] || 'Works fully offline · Your data stays on this computer';
    },

    /* ---------------- LAN client: server link problems ---------------- */
    onNetwork(ev) {
      if (!this.isClient()) return;
      if (ev.type === 'up') { if (this.serverDown) this.hideServerDown(); return; }
      if (ev.type === 'down') { if (!this.deviceRemoved) this.showServerDown(); return; }
      if (ev.type === 'removed') { this.showDeviceRemoved(); return; }
      // Let the caller finish first (e.g. boot replacing the screen) so the modal is not closed by it.
      setTimeout(() => this.showServerProblem(ev.type, ev.error), 0);
    },

    /** The banner at the bottom: either "cannot reach the server" (Retry) or "no longer approved" (Find server). */
    setBanner(kind, html) {
      const banner = document.getElementById('conn-banner');
      banner.querySelector(':scope > i').className = `bi bi-${kind === 'removed' ? 'shield-x' : 'wifi-off'}`;
      document.getElementById('conn-banner-text').innerHTML = html;
      document.getElementById('conn-retry').hidden = kind === 'removed';
      document.getElementById('conn-find').hidden = kind !== 'removed';
      banner.hidden = false;
    },

    showServerDown() {
      this.setBanner('down', `Cannot reach the server at <strong>${h(this.serverAddress())}</strong>. Check that the server PC is on and RockGold Inventory is open.`);
      if (!this.serverDown) {
        this.serverDown = true;
        this.renderConnection();
        clearInterval(this.retryTimer);
        this.retryTimer = setInterval(() => this.retryServer(false), 20000); // quiet automatic retry
      }
    },

    /** The administrator removed this PC on the server (DEVICE_REMOVED). Retrying cannot help: it must be approved again. */
    showDeviceRemoved() {
      this.deviceRemoved = true;
      clearInterval(this.retryTimer);
      this.retryTimer = null;
      this.setBanner('removed', '<strong>This PC is no longer approved by the server.</strong> Find the server and ask its administrator to approve this PC again.');
      if (!this.serverDown) { this.serverDown = true; this.renderConnection(); }
    },

    hideServerDown() {
      const wasRemoved = this.deviceRemoved;
      this.serverDown = false;
      this.deviceRemoved = false;
      clearInterval(this.retryTimer);
      this.retryTimer = null;
      document.getElementById('conn-banner').hidden = true;
      document.getElementById('conn-find').hidden = true;
      document.getElementById('conn-retry').hidden = false;
      this.renderConnection();
      if (!wasRemoved) UI.toast('Connected to the server again.', 'success');
      // The client may have found its server at a new address meanwhile (connection.get reports it once).
      API.call('connection.get').then((c) => {
        if (!c || c.mode !== 'client' || !this.isClient()) return;
        this.connection = Object.assign({ mode: 'offline' }, c);
        this.renderConnection();
        this.noticeServerMoved();
      }).catch(() => { /* keep the known connection */ });
    },

    /** Any successful call clears the banner (see onNetwork). A manual retry also reloads the page that failed. */
    async retryServer(manual) {
      const run = async () => {
        try {
          await API.call(this.user ? 'auth.ping' : 'setup.status');
          if (manual && this.user) this.refresh();
        } catch (e) { /* still down: the banner stays */ }
      };
      if (manual) await UI.busy(document.getElementById('conn-retry'), run); else await run();
    },

    showServerProblem(type, error) {
      if (!this.isClient() || this.problemOpen) return;
      this.problemOpen = true;
      const cert = type === 'cert';
      const body = cert
        ? `<p>The server at <strong>${h(this.serverAddress())}</strong> presented a different security certificate from the one this PC paired with.</p>
           <p>This happens when RockGold Inventory was reinstalled or reset on the server PC. If nobody changed the server, do not continue and tell your administrator: another computer may be pretending to be the server.</p>
           <p class="mb-0">Ask the administrator to open <strong>Settings → Network</strong> on the server PC, then pair again in the Connection dialog and check that the fingerprints match.</p>`
        : `<p>${h((error && error.message) || 'Update RockGold Inventory on this PC and the server to the same version.')}</p>
           <p class="mb-0">This PC runs version <strong>${h(this.connection.appVersion || this.info.version || '?')}</strong>. After updating, open the Connection dialog and test the connection again.</p>`;
      let openDialog = false;
      const m = UI.modal({
        title: `<i class="bi bi-${cert ? 'shield-exclamation' : 'arrow-repeat'} me-2"></i>${cert ? 'The server&#39;s certificate changed' : 'The server runs a different version'}`,
        headerClass: 'text-danger', static: true, body,
        footer: '<button class="btn btn-light" data-bs-dismiss="modal">Close</button><button class="btn btn-primary" data-open-conn><i class="bi bi-plug me-1"></i>Open Connection settings</button>'
      });
      m.el.querySelector('[data-open-conn]').addEventListener('click', () => { openDialog = true; m.close(); });
      m.el.addEventListener('hidden.bs.modal', () => {
        this.problemOpen = false;
        if (openDialog) this.connectionDialog({ preferLan: true });
      });
    },

    /* ---------------- auth screens ---------------- */
    showAuth(html, wide) {
      this.teardownPage();
      this.site = null;
      this.applySiteTheme();
      document.querySelectorAll('.modal.show').forEach((m) => { const i = bootstrap.Modal.getInstance(m); if (i) i.hide(); });
      document.getElementById('app-shell').classList.add('d-none');
      const scr = document.getElementById('auth-screen');
      scr.classList.remove('d-none');
      scr.querySelector('.auth-card').classList.toggle('wide', !!wide);
      document.getElementById('auth-body').innerHTML = html;
      this.renderAuthConnection();
    },

    showSetup() {
      let step = 0; // 0: main PC or another PC? · 1: canteen name · 2: first administrator · 'find': find the main PC
      let finder = null;
      const data = { canteenName: '', fullName: '', username: '', password: '', confirmPassword: '' };
      const stopFinder = () => { if (finder) finder.destroy(); finder = null; };
      const bar = (on, total) => `<div class="wizard-steps" aria-hidden="true">${Array.from({ length: total }, (x, i) => `<span class="${i < on ? 'on' : ''}"></span>`).join('')}</div>`;

      /** First screen: the main PC keeps the data; another PC uses it over the network. */
      const renderRole = () => {
        stopFinder();
        this.showAuth(`
          ${bar(1, 3)}
          <h5 class="fw-bold mb-1" id="setup-role-h">Welcome! Let's set up RockGold Inventory</h5>
          <p class="text-muted small mb-3">This runs once. Is this the main PC or another PC?</p>
          <div class="d-grid gap-2" role="group" aria-labelledby="setup-role-h">
            <button type="button" class="btn choice-btn w-100" id="setup-main">
              <i class="bi bi-hdd-network" aria-hidden="true"></i>
              <span><span class="d-block fw-600">Main PC</span>
              <span class="d-block small text-muted">The data is stored on this computer. Use it on its own, or let other PCs in the office connect to it later.</span></span>
              <i class="bi bi-chevron-right ms-auto align-self-center text-muted" aria-hidden="true"></i>
            </button>
            <button type="button" class="btn choice-btn w-100" id="setup-other">
              <i class="bi bi-pc-display" aria-hidden="true"></i>
              <span><span class="d-block fw-600">Another PC</span>
              <span class="d-block small text-muted">Use the data on the main PC over the office network. No administrator is created on this PC.</span></span>
              <i class="bi bi-chevron-right ms-auto align-self-center text-muted" aria-hidden="true"></i>
            </button>
          </div>`);
        document.getElementById('setup-main').addEventListener('click', () => { step = 1; render(); });
        document.getElementById('setup-other').addEventListener('click', () => { step = 'find'; render(); });
        setTimeout(() => { const b = document.getElementById('setup-main'); if (b) b.focus(); }, 50);
      };

      /** "Another PC": find the main PC on the network and ask its administrator to approve this PC. */
      const renderFind = () => {
        stopFinder();
        this.showAuth(`
          ${bar(2, 2)}
          <h5 class="fw-bold mb-1">Connect to the main PC</h5>
          <p class="text-muted small mb-3">This PC will use the data on the main PC. Pick it from the list, then an administrator approves this PC there.</p>
          <div id="setup-find"></div>
          <div class="mt-3"><button type="button" class="btn btn-light" id="setup-find-back"><i class="bi bi-arrow-left" aria-hidden="true"></i> Back</button></div>`, true);
        finder = Pairing.finder(document.getElementById('setup-find'), {
          requirement: () => this.connection.changeRequires,
          onManual: () => this.openConnectionDialog({ preferLan: true, manual: true }, document.getElementById('fs-manual')),
          onState: (s) => { const b = document.getElementById('setup-find-back'); if (b) b.disabled = s === 'approved'; }
        });
        document.getElementById('setup-find-back').addEventListener('click', () => { step = 0; render(); });
      };

      const render = () => {
        if (step === 0) { renderRole(); return; }
        if (step === 'find') { renderFind(); return; }
        stopFinder();
        this.showAuth(`
          ${bar(step + 1, 3)}
          <h5 class="fw-bold mb-1">${step === 1 ? 'Set up the main PC' : 'Create the first administrator'}</h5>
          <p class="text-muted small mb-3">${step === 1 ? 'Everything is stored on this computer and works without internet.'
            : 'The administrator can add staff accounts, close months, restore backups and change settings. There are no default passwords.'}</p>
          <form id="setup-form" novalidate>
            ${step === 1 ? `
              <label class="form-label req" for="setup-cn">Canteen name</label>
              <input class="form-control mb-3" id="setup-cn" name="canteenName" maxlength="100" required value="${h(data.canteenName)}" placeholder="e.g. RockGold Trading Canteen" autofocus>
              <div class="d-flex gap-2"><button class="btn btn-light" type="button" id="setup-back"><i class="bi bi-arrow-left" aria-hidden="true"></i> Back</button>
              <button class="btn btn-primary flex-grow-1" type="submit">Continue <i class="bi bi-arrow-right" aria-hidden="true"></i></button></div>`
            : `
              <label class="form-label req">Full name</label>
              <input class="form-control mb-2" name="fullName" maxlength="100" required value="${h(data.fullName)}" autofocus>
              <label class="form-label req">Username or email</label>
              <input class="form-control mb-2" name="username" maxlength="80" required value="${h(data.username)}" placeholder="e.g. admin or name@company.com">
              <div class="row g-2">
                <div class="col"><label class="form-label req">Password</label><input type="password" class="form-control" name="password" maxlength="128" required></div>
                <div class="col"><label class="form-label req">Confirm password</label><input type="password" class="form-control" name="confirmPassword" maxlength="128" required></div>
              </div>
              <div class="form-text mb-3">At least 8 characters with a letter and a number.</div>
              <div class="alert alert-danger py-2 small d-none" id="setup-err"></div>
              <div class="d-flex gap-2"><button class="btn btn-light" type="button" id="setup-back"><i class="bi bi-arrow-left"></i> Back</button>
              <button class="btn btn-primary flex-grow-1" type="submit">Finish setup</button></div>`}
          </form>`);
        const form = document.getElementById('setup-form');
        const back = document.getElementById('setup-back');
        if (back) back.onclick = () => { Object.assign(data, UI.formData(form)); step -= 1; render(); };
        form.addEventListener('submit', async (e) => {
          e.preventDefault();
          if (!UI.requireFields(form)) return;
          Object.assign(data, UI.formData(form));
          if (step === 1) { step = 2; render(); return; }
          const err = document.getElementById('setup-err');
          if (data.password !== data.confirmPassword) { err.textContent = 'Passwords do not match.'; err.classList.remove('d-none'); return; }
          await UI.busy(form.querySelector('[type=submit]'), async () => {
            try {
              const res = await API.call('setup.complete', data);
              rememberUsername((res.user && res.user.username) || data.username);
              await this.enter(res.user);
              UI.toast('Setup complete. Welcome to RockGold Inventory!');
            } catch (ex) { err.textContent = ex.message; err.classList.remove('d-none'); }
          });
        });
      };
      render();
    },

    showLogin(message, canteenName) {
      this.user = null;
      if (canteenName) document.getElementById('auth-canteen').textContent = canteenName;
      this.showAuth(`
        <h5 class="fw-bold mb-3">Sign in</h5>
        ${message ? `<div class="alert alert-warning py-2 small"><i class="bi bi-lock me-1"></i>${h(message)}</div>` : ''}
        <form id="login-form" novalidate>
          <div class="d-flex align-items-baseline gap-2">
            <label class="form-label" for="login-user">Username</label>
            <button type="button" class="btn btn-link btn-sm p-0 ms-auto login-notyou" id="login-notyou" hidden>Not you?</button>
          </div>
          <input class="form-control mb-3" id="login-user" name="username" autocomplete="username" spellcheck="false" required>
          <label class="form-label" for="login-pw">Password</label>
          <div class="input-group mb-3">
            <input type="password" class="form-control" id="login-pw" name="password" autocomplete="current-password" required>
            <button class="btn btn-outline-secondary" type="button" id="pw-toggle" aria-label="Show password" aria-pressed="false" aria-controls="login-pw"><i class="bi bi-eye" aria-hidden="true"></i></button>
          </div>
          <div class="alert alert-danger py-2 small d-none" id="login-err" role="alert"></div>
          <button class="btn btn-primary w-100" type="submit">Sign in</button>
        </form>
        <div class="small text-muted mt-3">Forgot your password? Ask an administrator to reset it in Settings → Users.</div>`);
      const form = document.getElementById('login-form');
      const userField = form.querySelector('[name=username]');
      const pwField = form.querySelector('[name=password]');
      const notYou = document.getElementById('login-notyou');
      // Prefill the last username used on this PC (never a password) and start in the password field.
      const remembered = lastUsername();
      if (remembered) {
        userField.value = remembered;
        notYou.hidden = false;
        notYou.setAttribute('aria-label', `Not ${remembered}? Sign in with another username`);
      }
      setTimeout(() => (remembered ? pwField : userField).focus(), 50);
      notYou.addEventListener('click', () => {
        forgetUsername();
        userField.value = '';
        pwField.value = '';
        notYou.hidden = true;
        userField.focus();
      });
      document.getElementById('pw-toggle').onclick = (e) => {
        const show = pwField.type === 'password';
        pwField.type = show ? 'text' : 'password';
        e.currentTarget.setAttribute('aria-pressed', show ? 'true' : 'false');
        e.currentTarget.setAttribute('aria-label', show ? 'Hide password' : 'Show password');
        e.currentTarget.innerHTML = `<i class="bi bi-eye${show ? '-slash' : ''}" aria-hidden="true"></i>`;
      };
      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        const err = document.getElementById('login-err');
        if (!UI.requireFields(form)) return;
        await UI.busy(form.querySelector('[type=submit]'), async () => {
          try {
            const creds = UI.formData(form);
            const res = await API.call('auth.login', creds);
            rememberUsername((res.user && res.user.username) || creds.username.trim());
            await this.enter(res.user);
          } catch (ex) {
            err.textContent = ex.message; err.classList.remove('d-none');
            form.querySelector('[name=password]').value = '';
            form.querySelector('[name=password]').focus();
          }
        });
      });
    },

    /* ---------------- enter the app ---------------- */
    async enter(user) {
      this.user = user;
      // Set the site BEFORE any call: staff are locked to theirs; admins resume their last choice.
      let saved = null;
      try { saved = localStorage.getItem(SITE_KEY); } catch (e) { /* ignore */ }
      this.site = user.site || (SITE_UI[saved] ? saved : 'CANTEEN');
      if (window.Shared) Shared.clearCache();
      this.applySiteTheme();
      const [me, constants, info] = await Promise.all([API.call('auth.me'), API.call('meta.constants'), API.call('app.info').catch(() => ({}))]);
      this.user = me.user;
      this.settings = me.settings;
      this.constants = constants;
      this.info = info;
      document.getElementById('auth-screen').classList.add('d-none');
      document.getElementById('app-shell').classList.remove('d-none');
      this.renderChrome();
      this.lastInput = Date.now();
      this.refreshNotifications();
      this.refreshLanBadge();
      const target = (location.hash || '').replace(/^#\/?/, '');
      const [name, query] = target.split('?');
      this.go(this.canOpen(name) ? name : 'dashboard', Object.fromEntries(new URLSearchParams(query || '')));
    },

    async reloadSettings() {
      this.settings = await API.call('settings.get');
      this.renderChrome();
    },

    renderChrome() {
      const ui = this.siteUi();
      document.getElementById('brand-name').textContent = ui.product;
      document.getElementById('brand-canteen').textContent = this.siteName();
      document.getElementById('brand-icon').className = `bi bi-${ui.icon}`;
      document.title = `${ui.product} – ${this.siteName()}`;
      document.getElementById('user-name').textContent = this.user.full_name;
      document.getElementById('user-role').textContent = this.roleLabel(this.user.role);
      const sw = document.getElementById('site-switch');
      sw.classList.toggle('d-none', !this.isAdmin());
      sw.querySelectorAll('[data-site]').forEach((b) => {
        const on = b.dataset.site === this.site;
        b.classList.toggle('active', on);
        b.setAttribute('aria-pressed', on ? 'true' : 'false');
      });
      document.getElementById('user-avatar').textContent = this.user.full_name.split(/\s+/).map((p) => p[0]).slice(0, 2).join('').toUpperCase();
      const d = new Date();
      document.getElementById('today-label').textContent = d.toLocaleDateString('en-US', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });
      this.renderConnection();
      const nav = document.getElementById('nav');
      nav.innerHTML = NAV.filter((n) => !n.admin || this.isAdmin()).map((n) => (n.section
        ? `<div class="nav-section">${h(n.section)}</div>`
        : `<button class="nav-link-item" data-page="${n.page}" title="${h(this.t(n.label))}"><i class="bi bi-${n.icon}"></i><span>${h(this.t(n.label))}</span>${n.dot ? `<span class="op-dot" style="background:${n.dot}"></span>` : ''}</button>`)).join('');
      this.highlightNav();
      const ms = document.getElementById('g-month');
      const ys = document.getElementById('g-year');
      ms.innerHTML = UI.MONTHS.map((m, i) => `<option value="${i + 1}" ${i + 1 === this.period.month ? 'selected' : ''}>${m}</option>`).join('');
      const thisYear = new Date().getFullYear();
      const years = [];
      for (let y = thisYear + 1; y >= Math.min(2020, this.period.year); y--) years.push(y);
      ys.innerHTML = years.map((y) => `<option ${y === this.period.year ? 'selected' : ''}>${y}</option>`).join('');
    },

    highlightNav() {
      document.querySelectorAll('.nav-link-item').forEach((b) => b.classList.toggle('active', b.dataset.page === this.current));
    },

    canOpen(name) {
      const p = this.pages[name];
      return !!p && (!p.admin || this.isAdmin());
    },

    setPeriod(month, year) {
      this.period = { month: Number(month), year: Number(year) };
      document.getElementById('g-month').value = String(this.period.month);
      const ys = document.getElementById('g-year');
      if (![...ys.options].some((o) => o.value === String(year))) ys.insertAdjacentHTML('beforeend', `<option>${year}</option>`);
      ys.value = String(this.period.year);
    },

    teardownPage() {
      if (typeof this.cleanup === 'function') { try { this.cleanup(); } catch (e) { /* ignore */ } }
      this.cleanup = null;
    },

    /* ---------------- navigation ---------------- */
    async go(name, params = {}) {
      if (!this.canOpen(name)) { UI.toast('You do not have access to that page.', 'warning'); name = 'dashboard'; params = {}; }
      const page = this.pages[name];
      this.teardownPage();
      this.current = name;
      this.highlightNav();
      const qs = new URLSearchParams(params).toString();
      history.replaceState(null, '', `#/${name}${qs ? `?${qs}` : ''}`);
      document.getElementById('page-title').textContent = this.t(page.title);
      // Each page gets a brand-new container so its event listeners die with it.
      const host = document.getElementById('page');
      const el = document.createElement('div');
      el.className = 'page-inner';
      el.innerHTML = UI.loading();
      host.replaceChildren(el);
      host.scrollTop = 0;
      try {
        const cleanup = await page.render(el, params);
        if (this.current === name) this.cleanup = cleanup || null;
      } catch (e) {
        if (e.code === 'SESSION_EXPIRED') return;
        el.innerHTML = `<div class="alert alert-danger">${h(e.message)}</div>`;
        console.error(e);
      }
    },

    refresh() { if (this.current) this.go(this.current, Object.fromEntries(new URLSearchParams((location.hash.split('?')[1]) || ''))); },

    /** Called after any stock write so badges and the bell stay current. */
    changed() { this.refreshNotifications(); },

    /* ---------------- notifications ---------------- */
    async refreshNotifications() {
      if (!this.user) return;
      try {
        const n = await API.call('inventory.notifications');
        const cnt = document.getElementById('notif-count');
        cnt.textContent = n.total > 99 ? '99+' : String(n.total);
        cnt.classList.toggle('d-none', n.total === 0);
        const group = (title, list, icon, cls, sub) => (list.length ? `<div class="ng">${title} (${list.length})</div>${list.slice(0, 12).map((i) => `
          <div class="ni" data-item="${h(i.item_id)}"><i class="bi bi-${icon} ${cls}"></i><div class="flex-grow-1"><div class="fw-600">${h(i.item_name)}</div><div class="small text-muted">${sub(i)}</div></div></div>`).join('')}` : '');
        document.getElementById('notif-menu').innerHTML = `<div class="nh">Notifications</div>${n.total === 0 ? UI.emptyState('bell-slash', 'All clear', 'No stock or expiry alerts.') : ''}
          ${group('Expired', n.expired, 'exclamation-octagon-fill', 'text-danger', (i) => `${UI.qty(i.expired_qty)} ${h(i.unit)} expired`)}
          ${group('Out of stock', n.outOfStock, 'x-circle-fill', 'text-danger', () => 'No stock available')}
          ${group('Low stock', n.lowStock, 'exclamation-triangle-fill', 'text-warning', (i) => `${UI.qty(i.available)} ${h(i.unit)} left (minimum ${UI.qty(i.minimum_stock)})`)}
          ${group('Expiring soon', n.expiring, 'hourglass-split', 'text-warning', (i) => `${UI.qty(i.expiring_qty)} ${h(i.unit)} expires ${i.nearest_expiry} (${i.days_to_expiry} day${i.days_to_expiry === 1 ? '' : 's'})`)}`;
      } catch (e) { /* ignore background errors */ }
    },

    /* ---------------- shell events ---------------- */
    bindShell() {
      document.getElementById('site-switch').addEventListener('click', (e) => {
        const b = e.target.closest('[data-site]');
        if (b) this.setSite(b.dataset.site);
      });
      document.getElementById('nav').addEventListener('click', (e) => {
        const b = e.target.closest('[data-page]');
        if (b) this.go(b.dataset.page);
      });
      const onPeriod = () => {
        this.period = { month: Number(document.getElementById('g-month').value), year: Number(document.getElementById('g-year').value) };
        if (this.current && this.pages[this.current].usesPeriod) this.go(this.current);
      };
      document.getElementById('g-month').addEventListener('change', onPeriod);
      document.getElementById('g-year').addEventListener('change', onPeriod);
      const gs = document.getElementById('g-search');
      let t = null;
      gs.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { e.preventDefault(); this.go('availability', { q: gs.value.trim() }); }
        if (e.key === 'Escape') { gs.value = ''; gs.blur(); }
      });
      gs.addEventListener('input', () => {
        clearTimeout(t);
        t = setTimeout(() => {
          if (this.current === 'availability' && window.Availability) window.Availability.setSearch(gs.value.trim());
          else if (gs.value.trim().length >= 2) this.go('availability', { q: gs.value.trim() }).then(() => { gs.focus(); });
        }, 300);
      });
      document.addEventListener('keydown', (e) => {
        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k' && this.user) { e.preventDefault(); gs.focus(); gs.select(); }
      });
      document.getElementById('notif-menu').addEventListener('click', (e) => {
        const it = e.target.closest('[data-item]');
        if (it) {
          bootstrap.Dropdown.getOrCreateInstance(document.getElementById('notif-btn')).hide();
          Shared.itemDetails(it.dataset.item);
        }
      });
      document.getElementById('notif-btn').addEventListener('show.bs.dropdown', () => this.refreshNotifications());
      document.getElementById('conn-badge').addEventListener('click', (e) => {
        if (e.target.closest('#conn-badge-btn')) this.go('settings', { tab: 'network' });
      });
      document.getElementById('conn-retry').addEventListener('click', () => this.retryServer(true));
      document.getElementById('conn-find').addEventListener('click', (e) => this.openConnectionDialog({ preferLan: true }, e.currentTarget));
      setInterval(() => this.refreshLanBadge(), 30000);
      document.getElementById('menu-password').onclick = () => this.changePassword();
      document.getElementById('menu-lock').onclick = () => this.lock('Locked. Sign in to continue.');
      document.getElementById('menu-logout').onclick = async () => {
        try { await API.call('auth.logout'); } catch (e) { /* ignore */ }
        this.showLogin('You have signed out.');
      };

      // idle tracking & auto-lock
      ['mousemove', 'mousedown', 'keydown', 'wheel', 'touchstart'].forEach((ev) => document.addEventListener(ev, () => { this.lastInput = Date.now(); }, { passive: true }));
      setInterval(() => this.idleTick(), 20000);
      setInterval(() => this.refreshNotifications(), 120000);
    },

    async idleTick() {
      if (!this.user) return;
      const idleMin = Number(this.settings.IDLE_LOCK_MINUTES) || 15;
      const idle = Date.now() - this.lastInput;
      if (idle > idleMin * 60000) { this.lock('The app was locked after a period of inactivity.'); return; }
      if (this.lastInput > this.lastPing && Date.now() - this.lastPing > 60000) {
        this.lastPing = Date.now();
        try { await API.call('auth.ping'); } catch (e) { /* session handler shows login */ }
      }
    },

    async lock(message) {
      try { await API.call('auth.lock'); } catch (e) { /* ignore */ }
      this.showLogin(message);
    },

    changePassword() {
      const m = UI.modal({
        title: '<i class="bi bi-key me-2"></i>Change password',
        body: `<form id="cp-form" novalidate>
          <label class="form-label req">Current password</label><input type="password" class="form-control mb-2" name="currentPassword" required>
          <label class="form-label req">New password</label><input type="password" class="form-control mb-2" name="newPassword" required>
          <label class="form-label req">Confirm new password</label><input type="password" class="form-control" name="confirmPassword" required>
          <div class="form-text">At least 8 characters with a letter and a number. Your other sessions will be signed out.</div>
          <button type="submit" class="d-none"></button></form>`,
        footer: '<button class="btn btn-light" data-bs-dismiss="modal">Cancel</button><button class="btn btn-primary" id="cp-save">Change password</button>'
      });
      const form = m.el.querySelector('#cp-form');
      const save = () => UI.busy(m.el.querySelector('#cp-save'), async () => {
        if (!UI.requireFields(form)) return;
        try {
          await API.call('auth.changePassword', UI.formData(form));
          m.close();
          UI.toast('Password changed. Other sessions were signed out.');
        } catch (e) { UI.error(e); }
      });
      m.el.querySelector('#cp-save').onclick = save;
      form.addEventListener('submit', (e) => { e.preventDefault(); save(); });
    },

    /* ---------------- Connection dialog (sign-in and setup screens) ---------------- */
    /**
     * Choose Offline (this PC) or a LAN server. Saving reloads the app (the backend does it).
     * The pairing code only lives in the form field and is sent straight to the backend.
     */
    /** Re-reads the mode first: whether a change needs an administrator (changeRequires) changes once the PC is set up. */
    async openConnectionDialog(opts, trigger) {
      await UI.busy(trigger, () => this.loadConnection()); // may ask a LAN server, so show progress
      this.connectionDialog(opts);
    },

    /**
     * preferLan: preselect "Connect to a LAN server". manual: open the address + pairing-code form instead of the
     * list of servers found on the network (the default since ADR 0005).
     */
    connectionDialog({ preferLan = false, manual: startManual = false } = {}) {
      const c = this.connection;
      if (c.mode === 'server') {
        UI.modal({
          title: '<i class="bi bi-hdd-network me-2"></i>Connection',
          body: `<p>This PC is the <strong>LAN server</strong>: it keeps the data and other PCs on the office network connect to it.</p>
            <p class="mb-0">To use this PC on its own again, or to connect it to a different server, an administrator must first stop the LAN server in <strong>Settings → Network</strong>.</p>`
        });
        return;
      }
      const cl = c.client || {};
      const startLan = c.mode === 'client' || preferLan;
      const m = UI.modal({
        title: '<i class="bi bi-plug me-2"></i>Connection',
        body: `<form id="cn-form" novalidate>
          <fieldset class="mb-3" id="cn-mode">
            <legend class="form-label">Where should this PC get its data?</legend>
            <div class="conn-choice">
              <input class="form-check-input" type="radio" name="mode" id="cn-off" value="offline" ${startLan ? '' : 'checked'}>
              <label for="cn-off"><span class="d-block fw-600">Offline (this PC)</span><span class="d-block small text-muted">Use the data stored on this computer.</span></label>
            </div>
            <div class="conn-choice">
              <input class="form-check-input" type="radio" name="mode" id="cn-lan" value="client" ${startLan ? 'checked' : ''}>
              <label for="cn-lan"><span class="d-block fw-600">Connect to a LAN server</span><span class="d-block small text-muted">Use the data on another PC in this office that runs the RockGold Inventory LAN server.</span></label>
            </div>
          </fieldset>
          <div id="cn-find" hidden></div>
          <fieldset id="cn-fields">
            <legend class="visually-hidden">LAN server address and pairing code</legend>
            <div class="d-flex align-items-center gap-2 mb-2 flex-wrap">
              <span class="fw-600 small flex-grow-1">Enter the server's address</span>
              <button type="button" class="btn btn-link btn-sm p-0" id="cn-search-net"><i class="bi bi-search me-1" aria-hidden="true"></i>Search the network instead</button>
            </div>
            <div class="row g-2">
              <div class="col-8"><label class="form-label req" for="cn-host">Server IP address</label>
                <input class="form-control" id="cn-host" maxlength="64" required placeholder="e.g. 192.168.1.10" autocomplete="off" spellcheck="false" value="${h(cl.host || '')}">
                <div class="invalid-feedback"></div></div>
              <div class="col-4"><label class="form-label req" for="cn-port">Port</label>
                <input type="number" class="form-control" id="cn-port" min="1024" max="65535" step="1" required value="${h(cl.port || DEFAULT_LAN_PORT)}">
                <div class="invalid-feedback"></div></div>
            </div>
            <button type="button" class="btn btn-outline-primary mt-3" id="cn-test" data-busy-text="Testing…"><i class="bi bi-plug me-1"></i>Test connection</button>
            <div id="cn-result" class="mt-3" aria-live="polite"></div>
            <label class="form-label req mt-3" for="cn-code">Pairing code</label>
            <input class="form-control mono" id="cn-code" maxlength="64" required autocomplete="off" spellcheck="false" aria-describedby="cn-code-help">
            <div class="invalid-feedback"></div>
            <div class="form-text" id="cn-code-help">Shown to administrators on the server PC in Settings → Network. It is checked when you save.</div>
          </fieldset>
          <fieldset id="cn-admin" class="conn-admin mt-3" aria-describedby="cn-admin-help" hidden>
            <legend class="form-label"><i class="bi bi-shield-lock me-1" aria-hidden="true"></i>Administrator sign-in required</legend>
            <div class="fw-600 small" id="cn-admin-kind"></div>
            <p class="small text-muted mb-2" id="cn-admin-help"></p>
            <div class="row g-2">
              <div class="col-sm-6"><label class="form-label req" for="cn-admin-user">Username</label>
                <input class="form-control" id="cn-admin-user" maxlength="80" autocomplete="off" spellcheck="false" aria-describedby="cn-admin-kind">
                <div class="invalid-feedback"></div></div>
              <div class="col-sm-6"><label class="form-label req" for="cn-admin-pw">Password</label>
                <input type="password" class="form-control" id="cn-admin-pw" maxlength="128" autocomplete="current-password" aria-describedby="cn-admin-kind">
                <div class="invalid-feedback"></div></div>
            </div>
          </fieldset>
          <div id="cn-save-err" class="mt-3" aria-live="assertive"></div>
          <button type="submit" class="d-none"></button>
        </form>`,
        footer: '<button class="btn btn-light" data-bs-dismiss="modal">Cancel</button><button class="btn btn-primary" id="cn-save" data-busy-text="Switching…" disabled>Save and reload</button>',
        // Focus the chosen option, or the first empty server field when connecting to a LAN server.
        onShow: (node) => {
          const target = startLan && manual ? [...node.querySelectorAll('#cn-host, #cn-port, #cn-code')].find((f) => !f.value) : node.querySelector('[name=mode]:checked');
          if (target) target.focus();
        }
      });
      const $ = (sel) => m.el.querySelector(sel);
      const form = $('#cn-form');
      const fields = $('#cn-fields');
      const host = $('#cn-host');
      const port = $('#cn-port');
      const code = $('#cn-code');
      const result = $('#cn-result');
      const save = $('#cn-save');
      const adminBox = $('#cn-admin');
      const adminUser = $('#cn-admin-user');
      const adminPw = $('#cn-admin-pw');
      const saveErr = $('#cn-save-err');
      const findBox = $('#cn-find');
      let tested = null; // { fingerprint } of the last successful, compatible test of the current host and port
      let switching = false;
      let requirement = 'none';
      let manual = startManual || !window.Pairing; // false: list the servers found on the network
      let finder = null;
      let pairing = false; // a pairing request is being sent or waits for approval

      /** Once a PC is set up, switching needs an administrator (the backend checks it): of this PC, or of the server a client uses. */
      const setRequirement = (req) => {
        requirement = req === 'localAdmin' || req === 'serverAdmin' ? req : 'none';
        $('#cn-admin-kind').textContent = requirement === 'serverAdmin' ? 'Admin account on the server' : 'Admin account on this PC';
        $('#cn-admin-help').textContent = requirement === 'serverAdmin'
          ? 'This PC uses the server\'s data, so an administrator of the server must approve the change.'
          : 'Changing where this PC gets its data needs an administrator of this PC.';
      };
      setRequirement(c.changeRequires);

      const mode = () => (form.querySelector('[name=mode]:checked') || {}).value;
      const mark = (input, msg) => {
        input.classList.toggle('is-invalid', !!msg);
        input.setAttribute('aria-invalid', msg ? 'true' : 'false');
        input.parentElement.querySelector('.invalid-feedback').textContent = msg || '';
        return !msg;
      };
      /** Checks the fields in order and focuses the first bad one. Returns false when any is invalid. */
      const check = (rules) => {
        const bad = rules.map(([input, msg]) => (mark(input, msg) ? null : input)).find(Boolean);
        if (bad) bad.focus();
        return !bad;
      };
      const server = () => ({ host: host.value.trim(), port: Number(port.value) });
      const serverRules = () => {
        const v = server();
        return [
          [host, !v.host ? 'Enter the IP address shown on the server PC.' : !isIpAddress(v.host) ? 'Use the IP address shown on the server PC, for example 192.168.1.10.' : ''],
          [port, Number.isInteger(v.port) && v.port >= 1024 && v.port <= 65535 ? '' : 'Enter a port from 1024 to 65535 (usually 4500).']
        ];
      };
      const codeRule = () => {
        const v = code.value.trim();
        return [code, !v ? 'Enter the pairing code from the server PC.' : pairingLength(v) < 10 || pairingLength(v) > 32 ? 'The pairing code has 10 or more letters and numbers, for example ABCD-EFGH-JK.' : ''];
      };
      const adminRules = () => (requirement === 'none' ? [] : [
        [adminUser, adminUser.value.trim() ? '' : 'Enter the administrator username.'],
        [adminPw, adminPw.value ? '' : 'Enter the administrator password.']
      ]);

      const update = () => {
        const lan = mode() === 'client';
        const finding = lan && !manual;
        fields.hidden = !lan || finding;
        fields.disabled = !lan || finding || switching;
        findBox.hidden = !finding;
        // The list asks for the administrator itself when a server is picked.
        adminBox.hidden = requirement === 'none' || finding;
        adminBox.disabled = switching;
        save.hidden = finding;
        $('#cn-mode').disabled = switching || pairing;
        if (finding && !finder) {
          finder = Pairing.finder(findBox, {
            requirement: () => requirement,
            onManual: () => {
              manual = true;
              update();
              const f = [host, port, code].find((x) => !x.value) || code;
              f.focus();
            },
            onState: (s) => { pairing = ['sending', 'waiting', 'approved'].includes(s); $('#cn-mode').disabled = switching || pairing; }
          });
        } else if (!finding && finder) {
          finder.destroy();
          finder = null;
          pairing = false;
          findBox.replaceChildren();
        }
        if (lan) {
          save.disabled = switching || !tested;
          save.textContent = 'Save and reload';
        } else {
          save.disabled = switching || c.mode === 'offline';
          save.textContent = c.mode === 'offline' ? 'Already offline' : 'Use offline and reload';
        }
      };
      form.addEventListener('change', (e) => { if (e.target.name === 'mode') { saveErr.innerHTML = ''; update(); } });
      // A new host or port means the test result no longer applies.
      [host, port].forEach((f) => f.addEventListener('input', () => {
        if (f.classList.contains('is-invalid')) mark(f, '');
        if (tested || result.innerHTML) { tested = null; result.innerHTML = ''; }
        update();
      }));
      [code, adminUser, adminPw].forEach((f) => f.addEventListener('input', () => {
        if (f.classList.contains('is-invalid')) mark(f, '');
        saveErr.innerHTML = '';
      }));

      $('#cn-test').addEventListener('click', (ev) => {
        if (!check(serverRules())) return;
        const v = server(); // only the address: the test reads the server's public facts, nothing secret is sent
        UI.busy(ev.currentTarget, async () => {
          tested = null; result.innerHTML = ''; update();
          try {
            const r = await API.call('connection.test', v);
            if (host.value.trim() !== v.host || Number(port.value) !== v.port) return; // edited meanwhile
            const details = `<dl class="kv mb-2"><dt>Server name</dt><dd>"${h(r.serverName)}"</dd>
              <dt>Version</dt><dd>RockGold Inventory ${h(r.appVersion)} <span class="text-muted">(database v${h(r.schemaVersion)})</span></dd>
              <dt>Fingerprint</dt><dd>${UI.fingerprint(r.fingerprint)}</dd></dl>`;
            if (r.compatible) {
              tested = { fingerprint: r.fingerprint };
              result.innerHTML = `<div class="alert alert-success small py-2 mb-2"><i class="bi bi-check-circle me-1"></i>Server found. Check the details before you save.</div>${details}
                <div class="alert alert-warning small py-2 mb-0"><i class="bi bi-shield-check me-1"></i>Check this matches the fingerprint on the server's Settings → Network screen.</div>`;
            } else {
              result.innerHTML = `${details}<div class="alert alert-danger small py-2 mb-0"><i class="bi bi-x-octagon me-1"></i>This PC runs version ${h(r.thisAppVersion || c.appVersion || this.info.version || '?')}.
                Update RockGold Inventory on this PC and the server to the same version.</div>`;
            }
          } catch (e) {
            const hint = e.code === 'SERVER_UNREACHABLE' ? '<div class="mt-1">Also check the IP address and port, and that the LAN server is started on the server PC (Settings → Network).</div>' : '';
            result.innerHTML = `<div class="alert alert-danger small py-2 mb-0"><i class="bi bi-x-octagon me-1"></i>${h(e.message)}${hint}</div>`;
          }
          update();
        });
      });

      const ADMIN_ERRORS = ['FORBIDDEN', 'AUTH_FAILED', 'ACCOUNT_LOCKED', 'ACCOUNT_INACTIVE'];
      const doSave = () => {
        if (save.disabled || save.hidden) return;
        UI.busy(save, async () => {
          saveErr.innerHTML = '';
          const lan = mode() === 'client';
          if (lan && (!tested || !check([...serverRules(), codeRule()]))) return;
          if (!check(adminRules())) return;
          // Credentials are read from the fields only now and sent straight to the backend.
          const admin = requirement === 'none' ? {} : { admin: { username: adminUser.value.trim(), password: adminPw.value } };
          try {
            if (lan) await API.call('connection.useServer', Object.assign(server(), { pairingCode: code.value.trim(), fingerprint: tested.fingerprint }, admin));
            else await API.call('connection.useOffline', admin);
          } catch (e) {
            adminPw.value = ''; // never keep a password after a failed attempt
            saveErr.innerHTML = `<div class="alert alert-danger small py-2 mb-0"><i class="bi bi-x-octagon me-1"></i>${h(e.message)}</div>`;
            const req = e.details && e.details.changeRequires;
            if (req && req !== requirement) setRequirement(req); // e.g. the server became reachable meanwhile
            if (e.code === 'PAIRING_FAILED') { mark(code, 'The server did not accept this pairing code.'); code.focus(); }
            else if (requirement !== 'none' && (req || ADMIN_ERRORS.includes(e.code))) (adminUser.value.trim() ? adminPw : adminUser).focus();
            return;
          }
          adminPw.value = '';
          switching = true;
          form.insertAdjacentHTML('beforeend', '<div class="alert alert-info small py-2 mt-3 mb-0"><span class="spinner-border spinner-border-sm me-2"></span>Saved. RockGold Inventory is reloading…</div>');
          // The backend reloads the window; reload here too in case it only saved the setting.
          setTimeout(() => location.reload(), 5000);
        }).then(update); // UI.busy re-enables the button; update() applies the real state
      };
      save.addEventListener('click', doSave);
      form.addEventListener('submit', (e) => {
        e.preventDefault();
        if (mode() === 'client' && !manual) return; // the server list has its own buttons
        if (mode() === 'client' && !tested) $('#cn-test').click(); else doSave();
      });
      $('#cn-search-net').addEventListener('click', () => {
        if (!window.Pairing) return;
        manual = false;
        saveErr.innerHTML = '';
        update();
        const t = findBox.querySelector('#fs-title');
        if (t) t.focus();
      });
      if (!window.Pairing) $('#cn-search-net').hidden = true;
      // Closing the dialog withdraws a request that still waits for approval.
      m.el.addEventListener('hidden.bs.modal', () => { if (finder) finder.destroy(); finder = null; });
      update();
    }
  };

  window.App = App;
})();
