'use strict';
/*
 * Easy LAN pairing (ADR 0005).
 *  - Pairing.finder(): client PC. Lists the servers found on the network (lan.discover), asks to join one
 *    (lan.pairStart) and waits for the administrator on the server to approve it (lan.pairStatus).
 *    Used by the setup wizard ("Another PC") and by the Connection dialog.
 *  - Pairing.approvals: server PC. Polls lan.pairRequests and shows an Approve / Deny popup for each request.
 * Passwords are read from the fields only when sent and are cleared after every attempt; nothing is stored.
 */
(function () {
  const { h } = UI;

  const DISCOVER_MS = 2000;
  const STATUS_POLL_MS = 1500;
  const REQUESTS_POLL_MS = 3000;
  const REQUEST_LIFETIME_MS = 3 * 60000; // a pairing request expires after 3 minutes
  const SNOOZE_MS = 30000; // a request popup closed without a decision shows again after this
  const ADMIN_ERRORS = ['FORBIDDEN', 'AUTH_FAILED', 'ACCOUNT_LOCKED', 'ACCOUNT_INACTIVE'];
  /** Errors that only mean "could not ask right now": keep waiting. */
  const TRANSIENT = ['SERVER_UNREACHABLE', 'ERROR', 'INTERNAL'];

  /* ---------------- helpers ---------------- */
  /** "482193" → "482 193". */
  const formatCode = (c) => {
    const d = String(c || '').replace(/\D/g, '');
    return d.length === 6 ? `${d.slice(0, 3)} ${d.slice(3)}` : d;
  };
  /** Screen readers read the digits one by one: "4 8 2 1 9 3". */
  const spokenCode = (c) => String(c || '').replace(/\D/g, '').split('').join(' ');
  const codeHtml = (c) => `<div class="pair-code" aria-hidden="true">${h(formatCode(c))}</div><span class="visually-hidden">Match code: ${h(spokenCode(c))}</span>`;
  const stamp = (v) => {
    const t = typeof v === 'number' ? v : new Date(String(v || '').replace(' ', 'T')).getTime();
    return Number.isFinite(t) ? t : null;
  };
  /** Local time when a request expires. The other PC's clock may be off, so an implausible expiresAt falls back to the 3-minute lifetime. */
  const deadline = (expiresAt) => {
    const t = stamp(expiresAt);
    const now = Date.now();
    return t !== null && t > now && t - now <= 10 * 60000 ? t : now + REQUEST_LIFETIME_MS;
  };
  const mmss = (ms) => {
    const s = Math.max(0, Math.ceil(ms / 1000));
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  };
  /** Names chosen on another PC are always quoted (and escaped). */
  const quoted = (name) => `"${h(name || '')}"`;
  const alertBox = (kind, icon, html, role) => `<div class="alert alert-${kind} small py-2 mb-0"${role ? ` role="${role}"` : ''}><i class="bi bi-${icon} me-1" aria-hidden="true"></i>${html}</div>`;
  const thisVersion = () => (App.connection && App.connection.appVersion) || (App.info && App.info.version) || '';

  const ADMIN_TEXT = {
    localAdmin: ['Admin account on this PC', 'Changing where this PC gets its data needs an administrator of this PC.'],
    serverAdmin: ['Admin account on the server', 'This PC uses the server\'s data, so an administrator of the server must approve the change.'],
    approve: ['Admin account on this PC', 'Only an administrator can let another PC use this PC\'s data.']
  };

  /** The "Administrator sign-in required" box, the same as in the Connection dialog. */
  function adminFieldsHtml(prefix, kind) {
    const [title, help] = ADMIN_TEXT[kind] || ADMIN_TEXT.localAdmin;
    return `<fieldset class="conn-admin" aria-describedby="${prefix}-admin-help">
      <legend class="form-label"><i class="bi bi-shield-lock me-1" aria-hidden="true"></i>Administrator sign-in required</legend>
      <div class="fw-600 small" id="${prefix}-admin-kind">${h(title)}</div>
      <p class="small text-muted mb-2" id="${prefix}-admin-help">${h(help)}</p>
      <div class="row g-2">
        <div class="col-sm-6"><label class="form-label req" for="${prefix}-admin-user">Username</label>
          <input class="form-control" id="${prefix}-admin-user" maxlength="80" autocomplete="off" spellcheck="false" aria-describedby="${prefix}-admin-kind">
          <div class="invalid-feedback"></div></div>
        <div class="col-sm-6"><label class="form-label req" for="${prefix}-admin-pw">Password</label>
          <input type="password" class="form-control" id="${prefix}-admin-pw" maxlength="128" autocomplete="current-password" aria-describedby="${prefix}-admin-kind">
          <div class="invalid-feedback"></div></div>
      </div>
    </fieldset>`;
  }

  function mark(input, msg) {
    input.classList.toggle('is-invalid', !!msg);
    input.setAttribute('aria-invalid', msg ? 'true' : 'false');
    const fb = input.parentElement.querySelector('.invalid-feedback');
    if (fb) fb.textContent = msg || '';
    return !msg;
  }

  /** Reads { username, password } from an admin box, or flags the first empty field and returns null. */
  function readAdmin(root, prefix) {
    const user = root.querySelector(`#${prefix}-admin-user`);
    const pw = root.querySelector(`#${prefix}-admin-pw`);
    if (!user || !pw) return null;
    const okUser = mark(user, user.value.trim() ? '' : 'Enter the administrator username.');
    const okPw = mark(pw, pw.value ? '' : 'Enter the administrator password.');
    if (!okUser) { user.focus(); return null; }
    if (!okPw) { pw.focus(); return null; }
    return { username: user.value.trim(), password: pw.value };
  }

  /** After a refused attempt: clear the password and put the cursor where it is needed. */
  function retryAdmin(root, prefix) {
    const user = root.querySelector(`#${prefix}-admin-user`);
    const pw = root.querySelector(`#${prefix}-admin-pw`);
    if (!user || !pw) return;
    pw.value = '';
    (user.value.trim() ? pw : user).focus();
  }

  /** Why an incompatible server cannot be used. */
  function incompatibleReason(s) {
    const mine = thisVersion();
    if (s.appVersion && mine && s.appVersion !== mine) {
      return `It runs version ${h(s.appVersion)} and this PC runs ${h(mine)}. Update RockGold Inventory on both PCs to the same version.`;
    }
    return 'It runs a different version of RockGold Inventory. Update RockGold Inventory on both PCs to the same version.';
  }

  /* ======================================================================
     Client PC: find a server and wait for approval
     ====================================================================== */
  /**
   * Mounts the Find-server flow in container.
   * opts: { requirement(): 'none'|'localAdmin'|'serverAdmin', onManual(), onState(state) }
   * States: 'list' · 'admin' · 'sending' · 'waiting' · 'approved' · 'outcome'.
   * Returns { destroy(), search(), state() }. destroy() cancels a request that is still waiting.
   */
  function finder(container, opts = {}) {
    const root = document.createElement('div');
    root.className = 'finder';
    container.replaceChildren(root);
    let state = '';
    let servers = null; // last discovery result
    let target = null; // the server picked
    let pending = null; // { requestId, code, serverName, pcName, until }
    let reqOverride = null; // changeRequires reported by a refused pairStart
    let destroyed = false;
    let seq = 0;
    let pollTimer = null;
    let tickTimer = null;

    const $ = (sel) => root.querySelector(sel);
    const setState = (s) => { state = s; if (opts.onState) opts.onState(s); };
    const requirement = () => {
      const r = reqOverride || (opts.requirement ? opts.requirement() : App.connection.changeRequires);
      return r === 'localAdmin' || r === 'serverAdmin' ? r : 'none';
    };
    const stopTimers = () => { clearTimeout(pollTimer); clearInterval(tickTimer); pollTimer = null; tickTimer = null; };
    const alive = () => !destroyed && root.isConnected;
    const serverLabel = (s) => `${quoted(s.name)} (<span class="mono">${h(s.host)}:${h(s.port)}</span>)`;

    /* ---- list ---- */
    function renderList() {
      setState('list');
      root.innerHTML = `
        <div class="d-flex align-items-center gap-2 mb-2 flex-wrap">
          <h6 class="fw-bold mb-0 flex-grow-1" id="fs-title" tabindex="-1">Servers on this network</h6>
          <button type="button" class="btn btn-sm btn-outline-primary" id="fs-search" data-busy-text="Searching…"><i class="bi bi-arrow-clockwise me-1" aria-hidden="true"></i>Search again</button>
        </div>
        <div id="fs-status" class="visually-hidden" role="status" aria-live="polite"></div>
        <div id="fs-list"></div>
        <div class="mt-3 small"><button type="button" class="btn btn-link btn-sm p-0 align-baseline" id="fs-manual">Enter address manually</button>
          <span class="text-muted">· IP address, port and pairing code from the main PC</span></div>`;
      $('#fs-search').addEventListener('click', () => search());
      $('#fs-manual').addEventListener('click', () => { if (opts.onManual) opts.onManual(); });
      $('#fs-list').addEventListener('click', (e) => {
        const b = e.target.closest('[data-server]');
        if (b && b.getAttribute('aria-disabled') !== 'true') pick(Number(b.dataset.server));
      });
      if (servers) renderServers();
    }

    function renderServers() {
      const list = $('#fs-list');
      const status = $('#fs-status');
      if (!list) return;
      if (!servers.length) {
        status.textContent = 'No server found.';
        list.innerHTML = `<div class="find-empty">
          <div class="fw-600 mb-1"><i class="bi bi-search me-1" aria-hidden="true"></i>No server found</div>
          <p class="small mb-1">Check that:</p>
          <ul class="small mb-2">
            <li>the main PC is on, RockGold Inventory is open there, and the LAN server is started in <strong>Settings → Network</strong></li>
            <li>both PCs are connected to the same office network</li>
            <li>Windows shows the network as <strong>Private</strong> on both PCs (Windows Settings → Network &amp; internet → your network → Network profile type)</li>
          </ul>
          <p class="small mb-0">Then click <strong>Search again</strong>, or enter the address manually.</p></div>`;
        return;
      }
      const current = App.isClient() && App.connection.client ? String(App.connection.client.fingerprint || '').toUpperCase() : '';
      const usable = servers.filter((s) => s.compatible).length;
      status.textContent = `${servers.length} server${servers.length === 1 ? '' : 's'} found${usable < servers.length ? `, ${servers.length - usable} cannot be used` : ''}.`;
      list.innerHTML = `<ul class="server-list" aria-label="Servers found">${servers.map((s, i) => {
        const ok = !!s.compatible;
        const inUse = current && String(s.fingerprint || '').toUpperCase() === current;
        return `<li><button type="button" class="server-item" data-server="${i}" ${ok ? '' : `aria-disabled="true" aria-describedby="fs-why-${i}"`}>
          <i class="bi bi-hdd-network si-ic" aria-hidden="true"></i>
          <span class="si-main"><span class="d-block fw-600">${quoted(s.name)}${inUse ? ' <span class="sbadge s-open ms-1">IN USE</span>' : ''}</span>
            <span class="d-block small text-muted"><span class="mono">${h(s.host)}:${h(s.port)}</span> · Version ${h(s.appVersion || '?')}</span>
            ${ok ? '' : `<span class="d-block small si-why" id="fs-why-${i}"><i class="bi bi-x-octagon me-1" aria-hidden="true"></i>Cannot be used. ${incompatibleReason(s)}</span>`}</span>
          ${ok ? '<i class="bi bi-chevron-right si-go" aria-hidden="true"></i>' : ''}
        </button></li>`;
      }).join('')}</ul>
      <div class="small text-muted mt-2">Pick the server to ask its administrator for approval.</div>`;
    }

    async function search() {
      if (!alive()) return;
      if (state !== 'list') renderList();
      const mine = ++seq;
      const btn = $('#fs-search');
      $('#fs-status').textContent = 'Looking for servers…';
      $('#fs-list').innerHTML = UI.loading('Looking for RockGold Inventory servers on this network…');
      await UI.busy(btn, async () => {
        try {
          const r = await API.call('lan.discover', { timeoutMs: DISCOVER_MS });
          if (mine !== seq || !alive() || state !== 'list') return;
          servers = Array.isArray(r) ? r.filter((s) => s && s.host) : [];
          renderServers();
        } catch (e) {
          if (mine !== seq || !alive() || state !== 'list') return;
          servers = null;
          $('#fs-status').textContent = 'The search did not work.';
          $('#fs-list').innerHTML = e.code === 'UNKNOWN_ACTION'
            ? alertBox('light border', 'info-circle', 'This version of RockGold Inventory cannot search the network. Enter the address manually.')
            : alertBox('danger', 'x-octagon', `${h(e.message)}<div class="mt-1">You can still enter the address manually.</div>`);
        }
      });
    }

    /* ---- pick → admin sign-in (if needed) → request ---- */
    function pick(i) {
      const s = servers && servers[i];
      if (!s || !s.compatible) return;
      target = s;
      if (requirement() !== 'none') renderAdmin(); else start(null);
    }

    function renderAdmin(errHtml) {
      setState('admin');
      root.innerHTML = `
        <h6 class="fw-bold mb-2" id="fs-admin-h" tabindex="-1">Connect to ${quoted(target.name)}</h6>
        <p class="small mb-2">Server ${serverLabel(target)}.</p>
        ${adminFieldsHtml('fs', requirement())}
        <div id="fs-err" class="mt-2" aria-live="assertive">${errHtml || ''}</div>
        <div class="d-flex gap-2 mt-3">
          <button type="button" class="btn btn-light" id="fs-back"><i class="bi bi-arrow-left me-1" aria-hidden="true"></i>Back</button>
          <button type="button" class="btn btn-primary flex-grow-1" id="fs-go" data-busy-text="Sending…">Ask to connect</button>
        </div>`;
      $('#fs-back').addEventListener('click', () => { renderList(); $('#fs-title').focus(); });
      const go = () => {
        const admin = readAdmin(root, 'fs');
        if (admin) UI.busy($('#fs-go'), () => start(admin));
      };
      $('#fs-go').addEventListener('click', go);
      root.querySelectorAll('#fs-admin-user, #fs-admin-pw').forEach((f) => {
        f.addEventListener('input', () => { if (f.classList.contains('is-invalid')) mark(f, ''); });
        // Enter sends the request here; it must not submit a surrounding form.
        f.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); go(); } });
      });
      if (errHtml) retryAdmin(root, 'fs'); else $('#fs-admin-user').focus();
    }

    async function start(admin) {
      if (!target || !alive()) return;
      if (!admin) {
        setState('sending');
        root.innerHTML = `<div role="status">${UI.loading(`Asking "${target.name}" to let this PC connect…`)}</div>`;
      }
      let res;
      try {
        res = await API.call('lan.pairStart', Object.assign({ host: target.host, port: target.port, fingerprint: target.fingerprint }, admin ? { admin } : {}));
      } catch (e) {
        if (!alive()) return;
        const req = e.details && e.details.changeRequires;
        if (req === 'localAdmin' || req === 'serverAdmin') reqOverride = req;
        if (ADMIN_ERRORS.includes(e.code) && requirement() !== 'none') {
          const msg = alertBox('danger', 'x-octagon', h(e.message), 'alert');
          const kind = $('#fs-admin-kind');
          // Same sign-in box still on screen: keep the username, clear the password.
          if (state === 'admin' && kind && kind.textContent === ADMIN_TEXT[requirement()][0]) { $('#fs-err').innerHTML = msg; retryAdmin(root, 'fs'); } else renderAdmin(msg);
          return;
        }
        renderOutcome('error', e);
        return;
      }
      if (!alive()) { // closed meanwhile: withdraw the request
        if (res && res.requestId) API.call('lan.pairCancel', { requestId: res.requestId }).catch(() => {});
        return;
      }
      pending = { requestId: res.requestId, code: res.code, serverName: res.serverName || target.name, pcName: res.pcName || '', until: deadline(res.expiresAt) };
      renderWaiting();
    }

    /* ---- waiting for approval ---- */
    function renderWaiting() {
      setState('waiting');
      const p = pending;
      root.innerHTML = `<div class="pair-wait">
        <h6 class="fw-bold mb-3" id="fs-wait-h" tabindex="-1">Waiting for approval</h6>
        <div class="small text-muted">Match code</div>
        ${codeHtml(p.code)}
        <p class="mb-1 mt-2">Ask the administrator at <strong>${quoted(p.serverName)}</strong> to approve.</p>
        <p class="small text-muted mb-3">Check that the server shows the same code.</p>
        <div id="fs-wait-status" class="small fw-600" role="status" aria-live="polite"><span class="spinner-grow spinner-grow-sm text-success me-2" aria-hidden="true"></span>Waiting for the administrator…</div>
        <div class="small text-muted mt-1" role="timer" aria-live="off" id="fs-countdown"></div>
        ${p.pcName ? `<div class="small text-muted mt-1">The server sees this PC as <strong>${quoted(p.pcName)}</strong>.</div>` : ''}
        <button type="button" class="btn btn-outline-secondary mt-3" id="fs-cancel" data-busy-text="Cancelling…">Cancel request</button>
      </div>`;
      $('#fs-cancel').addEventListener('click', (e) => UI.busy(e.currentTarget, cancel));
      $('#fs-wait-h').focus();
      tick();
      tickTimer = setInterval(tick, 1000);
      schedulePoll();
    }

    function tick() {
      if (!alive()) { destroy(); return; }
      if (!pending) return;
      const left = pending.until - Date.now();
      const c = $('#fs-countdown');
      if (c) c.textContent = `The request expires in ${mmss(left)}`;
      if (left <= 0) {
        // Ask once more: the approval may have arrived in the last second.
        clearInterval(tickTimer); tickTimer = null;
        clearTimeout(pollTimer);
        poll(true);
      }
    }

    function schedulePoll() {
      clearTimeout(pollTimer);
      pollTimer = setTimeout(() => poll(false), STATUS_POLL_MS);
    }

    async function poll(final) {
      pollTimer = null;
      if (!alive()) { destroy(); return; }
      if (!pending) return;
      const id = pending.requestId;
      let r = null;
      let err = null;
      try { r = await API.call('lan.pairStatus', { requestId: id }); } catch (e) { err = e; }
      if (!alive() || !pending || pending.requestId !== id) return;
      const status = r ? r.status : { PAIR_DENIED: 'denied', PAIR_EXPIRED: 'expired', PAIR_MISMATCH: 'mismatch' }[err.code];
      if (status === 'approved') { approved(); return; }
      if (status === 'denied' || status === 'expired' || status === 'mismatch') { finish(status, err); return; }
      if (err && !TRANSIENT.includes(err.code)) { finish('error', err); return; }
      const st = $('#fs-wait-status');
      if (st) {
        st.innerHTML = err
          ? '<span class="spinner-grow spinner-grow-sm text-warning me-2" aria-hidden="true"></span>Trying to reach the server…'
          : '<span class="spinner-grow spinner-grow-sm text-success me-2" aria-hidden="true"></span>Waiting for the administrator…';
      }
      if (final || Date.now() >= pending.until) { finish('expired'); return; }
      schedulePoll();
    }

    function approved() {
      stopTimers();
      pending = null;
      setState('approved');
      const st = $('#fs-wait-status');
      if (st) st.innerHTML = '<span class="spinner-border spinner-border-sm me-2" aria-hidden="true"></span>Approved, connecting…';
      const c = $('#fs-countdown');
      if (c) c.textContent = '';
      const cancelBtn = $('#fs-cancel');
      if (cancelBtn) cancelBtn.remove();
      // The backend saves the server and reloads the window; reload here too in case it only saved the setting.
      setTimeout(() => location.reload(), 8000);
    }

    function finish(kind, err) {
      const p = pending;
      stopTimers();
      pending = null;
      if (kind === 'expired' && p) API.call('lan.pairCancel', { requestId: p.requestId }).catch(() => {});
      renderOutcome(kind, err, p);
    }

    async function cancel() {
      const p = pending;
      stopTimers();
      pending = null;
      if (p) { try { await API.call('lan.pairCancel', { requestId: p.requestId }); } catch (e) { /* it expires anyway */ } }
      if (!alive()) return;
      renderList();
      $('#fs-title').focus();
    }

    /* ---- denied, expired, refused, failed ---- */
    function renderOutcome(kind, err, p) {
      setState('outcome');
      const name = quoted((p && p.serverName) || (target && target.name) || 'the server');
      const code = err && err.code;
      let box;
      if (kind === 'denied') box = alertBox('danger', 'x-circle', `The administrator at <strong>${name}</strong> denied the request. If this was a mistake, try again and ask them to approve it.`, 'alert');
      else if (kind === 'expired') box = alertBox('warning', 'hourglass-bottom', 'The request expired: nobody approved it within 3 minutes. Try again, and ask the administrator to watch for the popup on the server.', 'alert');
      else if (kind === 'mismatch' || code === 'PAIR_MISMATCH') {
        box = alertBox('danger', 'shield-exclamation', 'The security check failed, so this PC did not connect. Another computer on the network may be pretending to be the server. Try again; if it happens again, do not continue and tell your administrator.', 'alert');
      } else if (code === 'PAIR_BUSY') box = alertBox('warning', 'hourglass-split', (err && err.message) ? h(err.message) : `${name} is not taking more requests right now. Wait a few minutes, then try again.`, 'alert');
      else if (code === 'PAIR_DENIED') box = alertBox('danger', 'x-circle', `The administrator at <strong>${name}</strong> denied the request.`, 'alert');
      else if (code === 'PAIR_EXPIRED') box = alertBox('warning', 'hourglass-bottom', 'The request expired: nobody approved it within 3 minutes.', 'alert');
      else {
        const hint = code === 'SERVER_UNREACHABLE' ? '<div class="mt-1">Check that the main PC is on and its LAN server is started (Settings → Network).</div>' : '';
        box = alertBox('danger', 'x-octagon', `${h((err && err.message) || 'The request could not be sent.')}${hint}`, 'alert');
      }
      root.innerHTML = `${box}
        <div class="d-flex gap-2 mt-3 flex-wrap">
          <button type="button" class="btn btn-light" id="fs-list-back"><i class="bi bi-arrow-left me-1" aria-hidden="true"></i>Back to the list</button>
          <button type="button" class="btn btn-primary" id="fs-retry"><i class="bi bi-arrow-repeat me-1" aria-hidden="true"></i>Try again</button>
        </div>`;
      $('#fs-list-back').addEventListener('click', () => { renderList(); search(); });
      $('#fs-retry').addEventListener('click', () => { if (requirement() !== 'none') renderAdmin(); else start(null); });
      $('#fs-retry').focus();
    }

    function destroy() {
      if (destroyed) return;
      destroyed = true;
      stopTimers();
      seq++;
      if (pending) API.call('lan.pairCancel', { requestId: pending.requestId }).catch(() => {});
      pending = null;
    }

    renderList();
    search();
    return { destroy, search, state: () => state };
  }

  /* ======================================================================
     Server PC: approve or deny requests
     ====================================================================== */
  const approvals = {
    timer: null,
    inFlight: false,
    off: false, // this build has no pairing actions
    queue: new Map(), // requestId → request (pending on the server)
    snoozed: new Map(), // requestId → time when it may show again
    notified: new Set(), // requests already announced with a toast while another dialog was open
    open: null, // the popup on screen

    /** Polls only in server mode while the LAN server runs. */
    active() {
      const c = App.connection || {};
      return !this.off && c.mode === 'server' && !(c.server && c.server.running === false);
    },

    /** Call after the connection mode may have changed. */
    sync() {
      if (!this.bound) {
        this.bound = true;
        document.addEventListener('visibilitychange', () => { if (!document.hidden) this.sync(); });
      }
      if (!this.active()) { this.stop(); return; }
      if (!this.timer && !this.inFlight) this.schedule(0);
    },

    schedule(ms) {
      clearTimeout(this.timer);
      this.timer = setTimeout(() => { this.timer = null; this.poll(); }, ms);
    },

    stop() {
      clearTimeout(this.timer);
      this.timer = null;
      this.queue.clear();
      if (this.open && !this.open.busy) this.open.close('stopped');
    },

    async poll() {
      if (!this.active()) { this.stop(); return; }
      if (document.hidden) return; // nobody can see a popup; visibilitychange resumes
      this.inFlight = true;
      let list = null;
      let again = true;
      try { list = await API.call('lan.pairRequests', {}); } catch (e) {
        if (e.code === 'UNKNOWN_ACTION') { this.off = true; again = false; } else if (e.code === 'NOT_SERVER') again = false; // resumes on the next sync()
      } finally { this.inFlight = false; }
      if (Array.isArray(list)) this.update(list);
      if (again && this.active()) this.schedule(REQUESTS_POLL_MS); else if (!again) this.stop();
    },

    update(list) {
      const ids = new Set();
      list.forEach((r) => {
        if (!r || !r.requestId) return;
        ids.add(r.requestId);
        if (!this.queue.has(r.requestId)) this.queue.set(r.requestId, Object.assign({}, r, { until: deadline(r.expiresAt) }));
      });
      for (const id of [...this.queue.keys()]) if (!ids.has(id)) this.queue.delete(id);
      for (const id of [...this.snoozed.keys()]) if (!ids.has(id)) this.snoozed.delete(id);
      for (const id of [...this.notified]) if (!ids.has(id)) this.notified.delete(id);
      if (this.open && !ids.has(this.open.req.requestId) && !this.open.busy) this.open.close(Date.now() >= this.open.req.until - 2000 ? 'expired' : 'gone');
      this.showNext();
    },

    waiting() {
      const now = Date.now();
      return [...this.queue.values()]
        .filter((r) => r.until > now && !(this.snoozed.get(r.requestId) > now))
        .sort((a, b) => a.until - b.until);
    },

    showNext() {
      const list = this.waiting();
      if (this.open) { this.open.setMore(list.filter((r) => r.requestId !== this.open.req.requestId).length); return; }
      const next = list[0];
      if (!next) return;
      // Bootstrap modals do not stack well: wait until the other dialog is closed, but say that a PC is waiting.
      if (document.querySelector('#modal-root .modal')) {
        if (!this.notified.has(next.requestId)) {
          this.notified.add(next.requestId);
          UI.toast(`"${next.pcName}" (${next.ip}) wants to connect. Close the open dialog to approve or deny it.`, 'info', 8000);
        }
        return;
      }
      this.openPopup(next, list.length - 1);
    },

    openPopup(req, more) {
      const prevFocus = document.activeElement;
      const who = `${quoted(req.pcName)} (<span class="mono">${h(req.ip)}</span>)`;
      const m = UI.modal({
        title: '<i class="bi bi-pc-display me-2" aria-hidden="true"></i>A PC wants to connect',
        static: true,
        body: `<p class="mb-2" id="pr-desc"><strong>${who}</strong> wants to connect to this LAN server.</p>
          <div class="pair-code-box"><div class="small text-muted">Match code</div>${codeHtml(req.code)}</div>
          <p class="small mb-1">Check the other PC shows the same code. Approve only if it does and you expect this PC.</p>
          <div class="small text-muted" role="timer" aria-live="off" data-left></div>
          <div data-admin class="mt-3"></div>
          <div data-err class="mt-2" aria-live="assertive"></div>`,
        footer: `<span class="me-auto small text-muted" data-more aria-live="polite"></span>
          <button type="button" class="btn btn-outline-danger" data-deny data-busy-text="Denying…"><i class="bi bi-x-circle me-1" aria-hidden="true"></i>Deny</button>
          <button type="button" class="btn btn-primary" data-approve data-busy-text="Approving…"><i class="bi bi-check-circle me-1" aria-hidden="true"></i>Approve</button>`,
        onShow: () => { const u = m.el.querySelector('#pr-admin-user'); if (u) u.focus(); }
      });
      m.el.setAttribute('aria-describedby', 'pr-desc');
      const q = (sel) => m.el.querySelector(sel);
      const adminWrap = q('[data-admin]');
      const errBox = q('[data-err]');
      let decided = false;
      let userClosed = false;
      let reason = null;
      const showAdmin = () => {
        if (adminWrap.firstElementChild) return;
        adminWrap.innerHTML = adminFieldsHtml('pr', 'approve');
        adminWrap.querySelectorAll('input').forEach((f) => {
          f.addEventListener('input', () => { if (f.classList.contains('is-invalid')) mark(f, ''); errBox.innerHTML = ''; });
          f.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); decide('approve'); } });
        });
      };
      // Nobody signed in, or not an administrator: Approve and Deny need an administrator's password.
      if (!App.isAdmin()) showAdmin();

      const popup = {
        req,
        busy: false,
        close: (why) => { reason = why; m.close(); },
        setMore: (n) => { q('[data-more]').textContent = n > 0 ? `${n} more request${n === 1 ? '' : 's'} waiting` : ''; }
      };
      popup.setMore(more);
      this.open = popup;

      const left = q('[data-left]');
      const tick = () => {
        const ms = req.until - Date.now();
        left.textContent = `The request expires in ${mmss(ms)}`;
        if (ms <= 0 && !popup.busy) popup.close('expired');
      };
      tick();
      const tickTimer = setInterval(tick, 1000);

      const decide = async (action) => {
        if (popup.busy) return;
        let admin = null;
        if (adminWrap.firstElementChild) { admin = readAdmin(m.el, 'pr'); if (!admin) return; }
        const btn = q(action === 'approve' ? '[data-approve]' : '[data-deny]');
        const other = q(action === 'approve' ? '[data-deny]' : '[data-approve]');
        popup.busy = true;
        other.disabled = true;
        errBox.innerHTML = '';
        await UI.busy(btn, async () => {
          try {
            await API.call(action === 'approve' ? 'lan.pairApprove' : 'lan.pairDeny', Object.assign({ requestId: req.requestId }, admin ? { admin } : {}));
            decided = true;
            this.queue.delete(req.requestId);
            if (action === 'approve') {
              UI.toast(`"${req.pcName}" (${req.ip}) was approved and can now connect.`);
              document.dispatchEvent(new CustomEvent('rg:lan-devices-changed'));
            } else UI.toast(`The request from "${req.pcName}" (${req.ip}) was denied.`, 'info');
            popup.close('decided');
          } catch (e) {
            if (e.code === 'PAIR_EXPIRED' || e.code === 'NOT_FOUND') {
              this.queue.delete(req.requestId);
              popup.close('expired');
              return;
            }
            errBox.innerHTML = alertBox('danger', 'x-octagon', h(e.message), 'alert');
            if (ADMIN_ERRORS.includes(e.code)) {
              const fresh = !adminWrap.firstElementChild;
              showAdmin();
              if (fresh) q('#pr-admin-user').focus(); else retryAdmin(m.el, 'pr');
            } else if (adminWrap.firstElementChild) q('#pr-admin-pw').value = '';
          }
        });
        popup.busy = false;
        if (!decided) other.disabled = false;
      };
      q('[data-approve]').addEventListener('click', () => decide('approve'));
      q('[data-deny]').addEventListener('click', () => decide('deny'));
      // Closing with Esc or × is not a decision: the request shows again a little later while it is still waiting.
      m.el.addEventListener('keydown', (e) => { if (e.key === 'Escape') userClosed = true; });
      m.el.querySelectorAll('[data-bs-dismiss="modal"]').forEach((b) => b.addEventListener('click', () => { userClosed = true; }));
      m.el.addEventListener('hide.bs.modal', (e) => { if (popup.busy && !reason) e.preventDefault(); }); // not while Approve / Deny runs
      m.el.addEventListener('hidden.bs.modal', () => {
        clearInterval(tickTimer);
        if (this.open === popup) this.open = null;
        if (!decided && userClosed && !reason) this.snoozed.set(req.requestId, Date.now() + SNOOZE_MS);
        if (reason === 'expired') UI.toast(`The request from "${req.pcName}" (${req.ip}) expired.`, 'warning');
        else if (reason === 'gone') UI.toast(`The request from "${req.pcName}" (${req.ip}) is no longer waiting.`, 'info');
        if (prevFocus && prevFocus.isConnected && typeof prevFocus.focus === 'function') prevFocus.focus();
        setTimeout(() => this.showNext(), 300);
      });
    }
  };

  window.Pairing = { finder, approvals, formatCode };
})();
