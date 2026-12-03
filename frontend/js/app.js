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
    { page: 'adjustments', label: 'Adjustments', icon: 'sliders', dot: 'var(--c-adjust)', admin: true },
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
    'FIFO consumption cost': 'FIFO cost of issued stock'
  };
  const SITE_KEY = 'rginventory.adminSite';

  const App = {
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
      this.bindShell();
      try {
        const st = await API.call('setup.status');
        document.getElementById('boot-loader').remove();
        if (st.needsSetup) this.showSetup(); else this.showLogin(null, st.canteenName);
      } catch (e) {
        document.getElementById('boot-loader').innerHTML = `<div class="text-danger p-4">${h(e.message)}</div>`;
      }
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
    },

    showSetup() {
      let step = 1;
      const data = { canteenName: '', fullName: '', username: '', password: '', confirmPassword: '' };
      const render = () => {
        this.showAuth(`
          <div class="wizard-steps"><span class="on"></span><span class="${step === 2 ? 'on' : ''}"></span></div>
          <h5 class="fw-bold mb-1">${step === 1 ? 'Welcome! Let\'s set up RockGold Inventory' : 'Create the first administrator'}</h5>
          <p class="text-muted small mb-3">${step === 1 ? 'This runs once. Everything is stored on this computer and works without internet.'
            : 'The administrator can add staff accounts, close months, restore backups and change settings. There are no default passwords.'}</p>
          <form id="setup-form" novalidate>
            ${step === 1 ? `
              <label class="form-label req">Canteen name</label>
              <input class="form-control mb-3" name="canteenName" maxlength="100" required value="${h(data.canteenName)}" placeholder="e.g. RockGold Trading Canteen" autofocus>
              <button class="btn btn-primary w-100" type="submit">Continue <i class="bi bi-arrow-right"></i></button>`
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
        if (back) back.onclick = () => { Object.assign(data, UI.formData(form)); step = 1; render(); };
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
          <label class="form-label">Username</label>
          <input class="form-control mb-3" name="username" autocomplete="username" required autofocus>
          <label class="form-label">Password</label>
          <div class="input-group mb-3">
            <input type="password" class="form-control" name="password" autocomplete="current-password" required>
            <button class="btn btn-outline-secondary" type="button" id="pw-toggle" aria-label="Show password"><i class="bi bi-eye"></i></button>
          </div>
          <div class="alert alert-danger py-2 small d-none" id="login-err"></div>
          <button class="btn btn-primary w-100" type="submit">Sign in</button>
        </form>
        <div class="small text-muted mt-3">Forgot your password? Ask an administrator to reset it in Settings → Users.</div>`);
      const form = document.getElementById('login-form');
      setTimeout(() => form.querySelector('[name=username]').focus(), 50);
      document.getElementById('pw-toggle').onclick = () => {
        const f = form.querySelector('[name=password]');
        f.type = f.type === 'password' ? 'text' : 'password';
      };
      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        const err = document.getElementById('login-err');
        if (!UI.requireFields(form)) return;
        await UI.busy(form.querySelector('[type=submit]'), async () => {
          try {
            const res = await API.call('auth.login', UI.formData(form));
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
      document.getElementById('sidebar-foot').textContent = `v${this.info.version || ''} · Offline`;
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
          ${group('Expired', n.expired, 'exclamation-octagon-fill', 'text-danger', (i) => `${UI.qty(i.expired_qty)} ${h(i.unit)} expired — discard with an Expired adjustment`)}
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
    }
  };

  window.App = App;
})();
