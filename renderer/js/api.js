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

  async function call(action, payload) {
    if (!window.api || typeof window.api.call !== 'function') throw new ApiError({ code: 'NO_BRIDGE', message: 'The application bridge is not available.' });
    const res = await window.api.call(action, payload || {});
    if (res && res.ok) return res.data;
    const err = new ApiError(res && res.error);
    if (err.code === 'SESSION_EXPIRED' && !String(action).startsWith('auth.login')) listeners.sessionExpired.forEach((fn) => fn(err));
    throw err;
  }

  /** Returns the raw response (used when the caller wants the `replayed` flag). */
  async function raw(action, payload) {
    return window.api.call(action, payload || {});
  }

  window.API = { call, raw, ApiError, onSessionExpired: (fn) => listeners.sessionExpired.push(fn) };
})();
