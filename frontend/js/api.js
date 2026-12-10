'use strict';
/* Thin wrapper around the preload bridge: returns data or throws an ApiError. */
(function () {
  class ApiError extends Error {
    constructor(err) {
      super(err && err.message ? err.message : 'Unexpected error');
      this.code = err && err.code ? err.code : 'ERROR';
      this.details = err ? err.details : undefined;
    }
  }

  const listeners = { sessionExpired: [], network: [] };

  /* LAN client mode: the main process forwards calls to the server PC. These codes describe the link, not the action. */
  const NETWORK_CODES = { SERVER_UNREACHABLE: 'down', SERVER_CERT_CHANGED: 'cert', SERVER_INCOMPATIBLE: 'incompatible', DEVICE_REMOVED: 'removed' };
  /** connection.* and lan.* always run on this PC (connection.test probes other hosts), so they say nothing about the server link. */
  const isLocalOnly = (action) => /^(connection|lan)\./.test(String(action));

  /** Tells the app shell whether the server answered ({type:'up'}) or why it did not ({type:'down'|'cert'|'incompatible'|'removed', error}). */
  function reportNetwork(action, res) {
    if (!listeners.network.length || isLocalOnly(action)) return;
    let ev = null;
    if (res && res.ok) ev = { type: 'up' };
    else {
      const code = res && res.error && res.error.code;
      if (NETWORK_CODES[code]) ev = { type: NETWORK_CODES[code], error: new ApiError(res.error) };
    }
    if (ev) listeners.network.forEach((fn) => { try { fn(ev); } catch (e) { console.error(e); } });
  }

  /**
   * Adds the current inventory site (CANTEEN / WAREHOUSE) to every request. The backend
   * decides what is allowed: staff are locked to their own site whatever is sent here.
   */
  function withSite(payload) {
    const p = Object.assign({}, payload || {});
    if (p.site === undefined && window.App && window.App.site) p.site = window.App.site;
    return p;
  }

  async function call(action, payload) {
    if (!window.api || typeof window.api.call !== 'function') throw new ApiError({ code: 'NO_BRIDGE', message: 'The application bridge is not available.' });
    const res = await window.api.call(action, withSite(payload));
    reportNetwork(action, res);
    if (res && res.ok) return res.data;
    const err = new ApiError(res && res.error);
    if (err.code === 'SESSION_EXPIRED' && !String(action).startsWith('auth.login')) listeners.sessionExpired.forEach((fn) => fn(err));
    throw err;
  }

  /** Returns the raw response (used when the caller wants the `replayed` flag). */
  async function raw(action, payload) {
    const res = await window.api.call(action, withSite(payload));
    reportNetwork(action, res);
    return res;
  }

  window.API = {
    call, raw, ApiError,
    onSessionExpired: (fn) => listeners.sessionExpired.push(fn),
    /** fn({ type: 'up' | 'down' | 'cert' | 'incompatible' | 'removed', error? }) after every call that reached (or failed to reach) the data. */
    onNetwork: (fn) => listeners.network.push(fn)
  };
})();
