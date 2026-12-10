'use strict';
/**
 * LAN protocol constants shared by lanServer.js, lanClient.js, pairing.js and discovery.js (ADR 0004, ADR 0005).
 *
 *   GET  /rg/hello  -> { ok: true, data: { app, appVersion, schemaVersion, serverName, fingerprint } }   (no secrets)
 *   POST /rg/call   headers X-RG-Device ("v1.<deviceId>.<deviceKey>", approved devices, ADR 0005) or
 *                   X-RG-Pairing (proof of the 1.3.0 pairing code), X-RG-Version, X-RG-Schema, X-RG-Action (= body.action);
 *                   body { action, payload, token } -> the normal router response { ok, data | error }
 *
 * Approve-on-server pairing (ADR 0005). JSON bodies (4 KiB max); every answer is { ok, data | error }:
 *   POST /rg/pair/start   { v: 1, commit, pcName, appVersion, schemaVersion }
 *                         -> { requestId, serverNonce, serverName, expiresInMs }
 *                         commit = base64url(SHA-256(clientNonce)), sent before the client learns serverNonce
 *   POST /rg/pair/reveal  { requestId, clientNonce } -> { status: "waiting", expiresInMs }   (commit checked: PAIR_MISMATCH)
 *   POST /rg/pair/status  { requestId, clientNonce } -> { status: "waiting" | "denied" | "expired", expiresInMs? }
 *                                                      | { status: "approved", deviceId, deviceKey }   (the key only once)
 *   POST /rg/pair/cancel  { requestId, clientNonce } -> { cancelled: true }
 *   Both screens show code = 6 digits of SHA-256(fingerprint bytes ‖ clientNonce ‖ serverNonce) (pairing.js codeFor).
 *
 * Discovery (UDP DISCOVERY_PORT, IPv4): query = DISCOVERY_QUERY_MAGIC + 16-byte nonce, zero-padded to at least
 * DISCOVERY_MIN_REQUEST bytes; answer = DISCOVERY_REPLY_MAGIC + JSON { app, n, name, port, fp, v, s }, never longer
 * than the query. See discovery.js.
 */
const APP_ID = 'rockgold-inventory';
const PATH_HELLO = '/rg/hello';
const PATH_CALL = '/rg/call';
const HEADER_PAIRING = 'x-rg-pairing';
const HEADER_VERSION = 'x-rg-version';
const HEADER_SCHEMA = 'x-rg-schema';
const HEADER_ACTION = 'x-rg-action';
const HEADER_DEVICE = 'x-rg-device';

const PATH_PAIR_START = '/rg/pair/start';
const PATH_PAIR_REVEAL = '/rg/pair/reveal';
const PATH_PAIR_STATUS = '/rg/pair/status';
const PATH_PAIR_CANCEL = '/rg/pair/cancel';
const PAIR_PATHS = Object.freeze([PATH_PAIR_START, PATH_PAIR_REVEAL, PATH_PAIR_STATUS, PATH_PAIR_CANCEL]);
const MAX_PAIR_BODY_BYTES = 4 * 1024;

/* Approve-on-server pairing limits (ADR 0005 security properties). */
const PAIR_EXPIRES_MS = 3 * 60 * 1000; // a request waits at most 3 minutes for the administrator
const PAIR_REVEAL_MS = 15 * 1000; // a started request must be revealed within 15 s, or its slot is freed
const PAIR_MAX_PENDING_PER_IP = 1;
const PAIR_MAX_PENDING = 5;
const PAIR_MAX_STARTS_PER_IP = 10;
const PAIR_STARTS_WINDOW_MS = 15 * 60 * 1000;
// Requests that end without an administrator's decision (cancelled, never revealed, failed commit check, expired),
// counted over all IPs together. Whoever reveals last can work out the match code before the administrator sees
// the request, so a man-in-the-middle could otherwise try many server nonces (from many IP addresses, e.g. IPv6)
// and silently drop every request whose code differs from the client's. This caps those tries per 15 minutes.
const PAIR_MAX_ABANDONED = 20;
const PC_NAME_MAX = 40;

/* Discovery (ADR 0005 decision 1). */
const DISCOVERY_PORT = 4501;
const DISCOVERY_QUERY_MAGIC = 'RGDQ1';
const DISCOVERY_REPLY_MAGIC = 'RGDA1';
const DISCOVERY_MIN_REQUEST = 400; // queries are padded to this size; an answer is never larger than its query
const DISCOVERY_MAX_REQUEST = 1200;
const DISCOVERY_DEFAULT_TIMEOUT_MS = 2000;
const DISCOVERY_RATE_PER_IP = 20; // answers per source IP per window
const DISCOVERY_RATE_TOTAL = 300; // answers in total per window
const DISCOVERY_RATE_WINDOW_MS = 10 * 1000;
const DISCOVERY_MIN_SOURCE_PORT = 1024; // queries come from ephemeral ports: never answer port 0 or a well-known service port
const DISCOVERY_MAX_RESULTS = 64; // servers kept by one discover() (a hostile host could otherwise flood the list)

/* Client re-discovery (ADR 0005 decision 3). */
const REDISCOVER_INTERVAL_MS = 30 * 1000;
const REDISCOVER_TIMEOUT_MS = 1500;

/** An approved device counts as online (lan.devices) when seen within this window. */
const ONLINE_WINDOW_MS = 3 * 60 * 1000;
/** net.onChange's "connected clients": client IPs seen within this window (same as the close warning and the tray). */
const CONNECTED_WINDOW_MS = 5 * 60 * 1000;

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
  BUSY: 'The server is busy receiving other files. Try again in a moment.',
  DEVICE_REMOVED: 'This PC was removed from the server\'s list of approved PCs. Use "Find server" in the Connection dialog to ask to join again.',
  PAIR_BUSY_IP: 'This PC already has a request waiting on the server. Cancel it, or wait up to 3 minutes and try again.',
  PAIR_BUSY_TOTAL: 'The server has too many requests waiting. Ask the administrator to answer them, then try again.',
  PAIR_BUSY_RATE: 'Too many requests to join were sent from this PC. Wait 15 minutes and try again.',
  PAIR_BUSY_ABANDONED: 'Too many requests to join were started and then dropped, so the server takes no new requests for up to 15 minutes. Try again later; if this keeps happening, tell your administrator.',
  PAIR_EXPIRED: 'The request to join has expired or was cancelled. Start again.',
  PAIR_DENIED: 'The administrator declined the request to join.',
  PAIR_MISMATCH: 'The security check of the request to join failed. Start again; if it keeps failing, another computer may be pretending to be the server.'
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
  APP_ID, PATH_HELLO, PATH_CALL, HEADER_PAIRING, HEADER_VERSION, HEADER_SCHEMA, HEADER_ACTION, HEADER_DEVICE,
  PATH_PAIR_START, PATH_PAIR_REVEAL, PATH_PAIR_STATUS, PATH_PAIR_CANCEL, PAIR_PATHS, MAX_PAIR_BODY_BYTES,
  PAIR_EXPIRES_MS, PAIR_REVEAL_MS, PAIR_MAX_PENDING_PER_IP, PAIR_MAX_PENDING, PAIR_MAX_STARTS_PER_IP, PAIR_STARTS_WINDOW_MS, PAIR_MAX_ABANDONED, PC_NAME_MAX,
  DISCOVERY_PORT, DISCOVERY_QUERY_MAGIC, DISCOVERY_REPLY_MAGIC, DISCOVERY_MIN_REQUEST, DISCOVERY_MAX_REQUEST, DISCOVERY_DEFAULT_TIMEOUT_MS,
  DISCOVERY_RATE_PER_IP, DISCOVERY_RATE_TOTAL, DISCOVERY_RATE_WINDOW_MS, DISCOVERY_MIN_SOURCE_PORT, DISCOVERY_MAX_RESULTS, REDISCOVER_INTERVAL_MS, REDISCOVER_TIMEOUT_MS, ONLINE_WINDOW_MS, CONNECTED_WINDOW_MS,
  IMPORT_ACTION, MAX_BODY_BYTES, MAX_IMPORT_BODY_BYTES, MAX_INFLIGHT_BYTES, MAX_RESPONSE_BYTES, MAX_CONNECTIONS_PER_IP,
  HANDSHAKE_TIMEOUT_MS, HEADERS_TIMEOUT_MS, REQUEST_TIMEOUT_MS, CALL_TIMEOUT_MS, LONG_CALL_TIMEOUT_MS, REACHABLE_TIMEOUT_MS,
  MAX_PAIRING_FAILURES, PAIRING_BLOCK_MS, MESSAGES, bodyLimitFor, majorMinor, compatible, timeoutFor
};
