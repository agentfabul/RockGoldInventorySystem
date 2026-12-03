# 0001. Split the code into frontend / electron / backend (api, services, db)

**Status:** Accepted, 2026-12-03

## Context
The code was organised by Electron process names: `main/` (main process) and `renderer/` (UI).
`main/` mixed three concerns: the desktop shell, the API, and the business logic.
About 12 API actions (PDF/Excel export, print, backup/restore, Excel import) were defined
inside `main/main.js` next to the window and security code, while the rest were in
`main/ipc/router.js`. That made it hard to answer "where is this action handled?" when
tracking down a bug.

## Decision
- `frontend/` (was `renderer/`): the UI.
- `electron/` (was `main/main.js`, `main/preload.js`): the desktop shell only.
- `backend/api/`: `actions.js` (the action catalogue), `desktop-actions.js` (actions that
  need Electron dialogs, PDF or printing, moved out of `main.js`), `router.js` (dispatch,
  permissions, transactions, idempotency).
- `backend/services/` and `backend/db/`: moved unchanged.
- `tests/` grouped into `backend/`, `security/`, `e2e/`.

We did not convert to a client/server web app (Express + React). The app is intentionally
offline, single PC, with no network access. An HTTP server would add an attack surface and
gain nothing for this deployment.

## Consequences
- Positive: each bug maps to one folder, every API action is in `backend/api/`, and `main.js`
  went from 360 to about 170 lines. File history is kept (moved with `git mv`).
- Positive: no behaviour change. All 40 automated tests pass, including the end-to-end UI test.
  The user data location (`%APPDATA%\Canteen Stock`) depends on the product name, not on
  folder names, so existing installations keep their data.
- Negative: `git log` needs `--follow` to see history from before the move. Open branches that
  edit the old paths need a rebase.
