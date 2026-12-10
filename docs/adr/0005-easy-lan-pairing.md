# ADR 0005: Easy LAN pairing and server-PC options

Status: accepted (2026-12-10). Extends [ADR 0004](0004-lan-mode.md); everything there still applies unless changed here.

## Context

In 1.3.0 a client PC must type the server's IP and port, compare a 64-hex fingerprint by eye and type a
12-character pairing code. If the server's IP changes (DHCP), every client must be set up again. The server
also stops whenever its window is closed, Windows sleeps, or the PC restarts.

## Decision

1. **Discovery.** A running LAN server answers discovery queries on **UDP 4501**. A client lists the servers
   it finds; typing an address stays available as a fallback.
2. **Approve-on-server pairing.** The client asks to join; the server shows a popup with the PC name and a
   **6-digit match code** that both screens show. An administrator approves. The client receives its own
   **device key**; no pairing code is typed. The 1.3.0 pairing-code path stays as a fallback.
3. **Automatic re-discovery.** A paired client that cannot reach its server looks for the same fingerprint on
   the network and, if found at a new address, updates its saved host by itself.
4. **Server-PC options.** In server mode, closing the window hides the app to the tray (server keeps
   running); optional **Start with Windows**; **Keep this PC awake while serving** (default on).
5. **Remembered username** on the sign-in screen (username only, never the password).

## Security properties (must hold)

- Discovery only says "a server is here". It never carries secrets and never grants access. The server
  replies only while the LAN server is running, only to private source addresses (`ipFilter`), rate-limited
  per IP, and its reply is not much larger than the request (requests must be padded to a minimum size).
- Pairing uses **commit-then-reveal** so a man-in-the-middle cannot grind nonces to make the two 6-digit codes
  match: the client commits to `H(clientNonce)` before it learns `serverNonce`, then reveals `clientNonce`.
  Both sides compute `code = 6 digits from SHA-256(serverFingerprint ‖ clientNonce ‖ serverNonce)`, the
  client using the fingerprint of the TLS certificate it actually saw (pinned for the rest of pairing).
- Pairing endpoints accept no credentials but are rate-limited: at most 1 pending request per IP, at most 5
  pending in total, at most 10 starts per IP per 15 minutes. Requests expire after **3 minutes**.
  The PC name is client-supplied: sanitized (printable, max 40 chars) and always shown with the IP.
- Requests that end without an administrator's decision (cancelled, never revealed, failed commit, expired)
  are counted across **all** IPs: after 20 in 15 minutes new requests get `PAIR_BUSY` and `LAN_PAIRING_PAUSED` is
  audited once. Without this, a LAN host could silently start-and-drop requests from many (IPv6) addresses until
  a server code matched the one a client was showing (security review, 2026-12-10). Approved and denied requests
  do not count.
- The discovery responder never throws on hostile packets, only answers source ports 1024–65535, never replies
  to this PC's own broadcast addresses, and a client accepts at most 64 replies with ports 1024–65535.
- The device key is 32 random bytes, returned **once**, only to the holder of `clientNonce`. The server stores
  only its SHA-256 hash in `lan/devices.json` (written like the other private LAN files).
- Removing a device invalidates its key at once and ends every session created through it. Its next request
  fails with `DEVICE_REMOVED`.
- Approving requires an administrator: either the signed-in user on the server PC is an ADMIN, or the payload
  carries `admin: { username, password }` of an active ADMIN (failures count toward the normal lockout).
- All pairing-approval and device actions are `local` (refused over the network). Approvals, denials and
  removals are written to the audit log.
- Rotating the pairing code (1.3.0 button) affects only code-paired clients, not approved devices.

## IPC contract (frontend ↔ backend)

All are `local`. Errors use the existing `{ ok:false, code, message }` shape.

### Client PC (mode offline or client; refused on the server PC)
| Action | Access | Payload → Result |
|---|---|---|
| `lan.discover` | public | `{ timeoutMs? = 2000 }` → `[{ name, host, port, fingerprint, appVersion, schemaVersion, compatible }]` (deduplicated by fingerprint) |
| `lan.pairStart` | public* | `{ host, port, fingerprint, admin? }` → `{ requestId, code: "482193", pcName, serverName, expiresAt }` |
| `lan.pairStatus` | public | `{ requestId }` → `{ status: "waiting" \| "approved" \| "denied" \| "expired" }`. On `approved` the backend saves the client config and switches to client mode exactly like `connection.useServer` (window reloads). |
| `lan.pairCancel` | public | `{ requestId }` → `{ ok: true }` |

\* `lan.pairStart` applies the same `changeRequires` rule as `connection.useServer` (`admin` needed when
`connection.get` says `localAdmin` / `serverAdmin`).

### Server PC (mode server; refused elsewhere)
| Action | Access | Payload → Result |
|---|---|---|
| `lan.pairRequests` | public | `{}` → `[{ requestId, pcName, ip, code, requestedAt, expiresAt }]` (pending only; polled by the UI, also on the sign-in screen) |
| `lan.pairApprove` | public** | `{ requestId, admin? }` → `{ deviceId, pcName }` |
| `lan.pairDeny` | public** | `{ requestId, admin? }` → `{ ok: true }` |
| `lan.devices` | admin | `{}` → `[{ deviceId, pcName, lastIp, approvedAt, approvedBy, lastSeen, online }]` |
| `lan.removeDevice` | admin | `{ deviceId }` → `{ ok: true }` |
| `lan.serverOptions` | admin | `{}` → `{ startWithWindows, stayAwake, canStartWithWindows, reason? }` |
| `lan.setServerOptions` | admin | `{ startWithWindows?, stayAwake? }` → same shape as `lan.serverOptions` |

\*\* allowed when the signed-in user is ADMIN, otherwise `admin: { username, password }` is required.

### New error codes
`PAIR_BUSY` (rate or pending limit), `PAIR_DENIED`, `PAIR_EXPIRED`, `PAIR_MISMATCH` (commit check failed),
`DEVICE_REMOVED` (client was removed; UI offers "Find server" to pair again), `NOT_SERVER` / `NOT_CLIENT`
(action used in the wrong mode).

### Other contract points
- `connection.get` additionally returns `client.paired: "device" | "code"` and, when the client updated its
  host by re-discovery since the last call, `client.movedFrom: "<old host>"` (UI shows one toast).
- `net.onChange(listener)` in `backend/net/mode.js` fires after start/stop/mode change and when the connected
  client count changes; the Electron main process uses it for the tray and stay-awake.
- Server-PC options are stored in `<userData>/server-pc.json`, separate from `network.json`.
- Start with Windows uses `app.setLoginItemSettings` with the arg `--hidden` (start in the tray if in server
  mode, otherwise show the window). Unavailable when not packaged; for the portable exe it uses
  `PORTABLE_EXECUTABLE_FILE`.
- Stay awake uses `powerSaveBlocker.start('prevent-app-suspension')` only while the LAN server is running.

## Consequences

- One more firewall rule: **UDP 4501, Private profile, local subnet**, added and removed by the installer.
- The server PC must still be on with the app running (now in the tray); this does not change.
- Version 1.4.0. As in ADR 0004, every PC must run the same major.minor version (`protocol.compatible()`), so a
  1.3.x client is refused by a 1.4.0 server: update all PCs together. The manual address + pairing code path
  stays available between 1.4.0 PCs as a fallback when discovery is blocked.
- `lan.serverOptions` / `lan.setServerOptions` also work in Offline mode (refused only on a LAN client), so an
  administrator who stopped the LAN server can still turn Start with Windows off.
