'use strict';
/**
 * Which URLs the app window may load (used by main.js for onBeforeRequest, will-navigate and the
 * IPC sender check). Plain Node, so tests can check it without Electron.
 */
const path = require('path');
const { fileURLToPath } = require('url');

/**
 * Returns isAppUrl(url): true only for a file: URL with no host whose path is inside `frontendDir`.
 * A host means a UNC path (file://server/share), which Windows would open with the user's login
 * hash; any other local file is not part of the app either.
 */
function createAppUrlCheck(frontendDir) {
  const dir = path.normalize(frontendDir).toLowerCase();
  return function isAppUrl(url) {
    try {
      const u = new URL(url);
      if (u.protocol !== 'file:' || u.hostname) return false;
      const file = path.normalize(fileURLToPath(u)).toLowerCase();
      return file === dir || file.startsWith(dir + path.sep);
    } catch (e) {
      return false;
    }
  };
}

/** The default session's request rule: app files only for file:, plus devtools / data / blob. */
function requestAllowed(isAppUrl, url) {
  const s = String(url);
  return /^file:/i.test(s) ? isAppUrl(s) : /^(devtools|data|blob):/i.test(s);
}

module.exports = { createAppUrlCheck, requestAllowed };
