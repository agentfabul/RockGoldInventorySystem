'use strict';
/**
 * Preload (sandboxed). Exposes ONE narrow API to the page: window.api.call(action, payload).
 * The session token is kept here, out of reach of page scripts.
 */
const { contextBridge, ipcRenderer } = require('electron');

let token = null;

async function call(action, payload) {
  if (typeof action !== 'string' || action.length > 64) throw new Error('Invalid action');
  const res = await ipcRenderer.invoke('api', { action, payload: payload === undefined ? {} : payload, token });
  if (res && res.ok && res.data && typeof res.data.token === 'string' && (action === 'auth.login' || action === 'setup.complete')) {
    token = res.data.token;
    const data = Object.assign({}, res.data);
    delete data.token;
    return Object.assign({}, res, { data });
  }
  if (action === 'auth.logout' || action === 'auth.lock') token = null;
  if (res && !res.ok && res.error && res.error.code === 'SESSION_EXPIRED') token = null;
  return res;
}

contextBridge.exposeInMainWorld('api', Object.freeze({ call }));
