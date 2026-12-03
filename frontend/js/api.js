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

  const listeners = { sessionExpired: [] };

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
    if (res && res.ok) return res.data;
    const err = new ApiError(res && res.error);
    if (err.code === 'SESSION_EXPIRED' && !String(action).startsWith('auth.login')) listeners.sessionExpired.forEach((fn) => fn(err));
    throw err;
  }

  /** Returns the raw response (used when the caller wants the `replayed` flag). */
  async function raw(action, payload) {
    return window.api.call(action, withSite(payload));
  }

  window.API = { call, raw, ApiError, onSessionExpired: (fn) => listeners.sessionExpired.push(fn) };
})();
