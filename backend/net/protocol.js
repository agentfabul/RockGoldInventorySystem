'use strict';
/**
 * LAN protocol constants shared by lanServer.js and lanClient.js (ADR 0004).
 *
 *   GET  /rg/hello  -> { ok: true, data: { app, appVersion, schemaVersion, serverName, fingerprint } }   (no secrets)
 *   POST /rg/call   headers X-RG-Pairing (proof), X-RG-Version, X-RG-Schema, X-RG-Action (= body.action);
 *                   body { action, payload, token } -> the normal router response { ok, data | error }
 */
const APP_ID = 'rockgold-inventory';
const PATH_HELLO = '/rg/hello';
const PATH_CALL = '/rg/call';
const HEADER_PAIRING = 'x-rg-pairing';
const HEADER_VERSION = 'x-rg-version';
const HEADER_SCHEMA = 'x-rg-schema';
const HEADER_ACTION = 'x-rg-action';

// Request bodies: 1 MiB, except the Excel import. A 30 MiB file is exactly 40 MiB as base64, plus the JSON
// envelope; 41 MiB lets import.preview give its own clear "too large" message instead of the transport cutting it off.
const IMPORT_ACTION = 'import.preview';
const MAX_BODY_BYTES = 1024 * 1024;
const MAX_IMPORT_BODY_BYTES = 41 * 1024 * 1024;
const MAX_INFLIGHT_BYTES = 100 * 1024 * 1024; // all request bodies being received at once
const MAX_RESPONSE_BYTES = 80 * 1024 * 1024;
const MAX_CONNECTIONS_PER_IP = 8;
const HANDSHAKE_TIMEOUT_MS = 10 * 1000;
const HEADERS_TIMEOUT_MS = 10 * 1000;
const REQUEST_TIMEOUT_MS = 120 * 1000;
const CALL_TIMEOUT_MS = 15 * 1000;
const LONG_CALL_TIMEOUT_MS = 120 * 1000;
const REACHABLE_TIMEOUT_MS = 4 * 1000;

const MAX_PAIRING_FAILURES = 10;
const PAIRING_BLOCK_MS = 15 * 60 * 1000;

const MESSAGES = {
  INCOMPATIBLE: 'Update RockGold Inventory on this PC and the server to the same version.',
  PAIRING_FAILED: 'The pairing code is wrong or has been changed. Get the current code from the server PC (Settings → Network) and connect again.',
  BLOCKED: 'Too many wrong pairing codes were sent from this PC, so the server blocks it for 15 minutes. Get the current code from the server PC (Settings → Network).',
  NOT_AVAILABLE_REMOTELY: 'This action can only be used on the server PC itself, not from another PC on the network.',
  NOT_AVAILABLE_ON_CLIENT: 'This can only be done on the server PC.',
  TOO_LARGE: 'This is too large to send to the server. Excel files can be at most 30 MB.',
  BUSY: 'The server is busy receiving other files. Try again in a moment.'
};

/** Largest request body allowed for an action. */
function bodyLimitFor(action) {
  return action === IMPORT_ACTION ? MAX_IMPORT_BODY_BYTES : MAX_BODY_BYTES;
}

/** "1.3.0" -> "1.3" */
function majorMinor(v) {
  const m = /^(\d+)\.(\d+)/.exec(String(v || ''));
  return m ? `${Number(m[1])}.${Number(m[2])}` : '';
}

/** Client and server must share appVersion major.minor and the schema version. */
function compatible(a, b) {
  return !!majorMinor(a.appVersion) && majorMinor(a.appVersion) === majorMinor(b.appVersion)
    && Number(a.schemaVersion) === Number(b.schemaVersion);
}

/** Reports and imports can take long; everything else uses the 15 s timeout. */
function timeoutFor(action) {
  return /^(reports|import)\./.test(action) || action === 'inventory.delete' || action === 'inventory.deleteAll'
    ? LONG_CALL_TIMEOUT_MS : CALL_TIMEOUT_MS;
}

module.exports = {
  APP_ID, PATH_HELLO, PATH_CALL, HEADER_PAIRING, HEADER_VERSION, HEADER_SCHEMA, HEADER_ACTION,
  IMPORT_ACTION, MAX_BODY_BYTES, MAX_IMPORT_BODY_BYTES, MAX_INFLIGHT_BYTES, MAX_RESPONSE_BYTES, MAX_CONNECTIONS_PER_IP,
  HANDSHAKE_TIMEOUT_MS, HEADERS_TIMEOUT_MS, REQUEST_TIMEOUT_MS, CALL_TIMEOUT_MS, LONG_CALL_TIMEOUT_MS, REACHABLE_TIMEOUT_MS,
  MAX_PAIRING_FAILURES, PAIRING_BLOCK_MS, MESSAGES, bodyLimitFor, majorMinor, compatible, timeoutFor
};
