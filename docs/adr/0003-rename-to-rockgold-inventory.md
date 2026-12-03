# 0003. Rename "Canteen Stock" to "RockGold Inventory"

**Status:** Accepted, 2026-12-03

## Context
Since 1.1.0 the app manages both the canteen and the warehouse, so "Canteen Stock" no longer
describes it. The repository is also renamed from `RockGoldCanteenSystem` to `RockGoldInventorySystem`.

Electron stores user data in `%APPDATA%\<productName>`. Changing the product name therefore
moves the data folder: without care, existing installations would start with an empty
database, which looks like data loss.

## Decision
- **Visible name:** product name, window title, sidebar, login screen, setup wizard, About page,
  installer and shortcut are now *RockGold Inventory*; installer files are
  `RockGoldInventory-Setup-x.y.z.exe` / `RockGoldInventory-Portable-x.y.z.exe`; new backup files are
  named `RockGoldInventory-….csbak`.
- **Kept on purpose (internal identifiers):**
  - `appId` / AppUserModelID `com.rockgold.canteenstock`: Windows and the NSIS installer use it to
    recognise the installed app. Keeping it makes 1.2.0 upgrade 1.1.0 in place instead of
    installing a second app alongside it.
  - Backup format `canteen-stock-backup` and the `.csbak` extension: every existing backup keeps restoring.
  - Database file name `canteen.db`.
- **One-time data copy** (`backend/db/legacy-data.js`, called from `electron/main.js` before the
  database is opened): if `%APPDATA%\RockGold Inventory\data\canteen.db` does not exist and
  `%APPDATA%\Canteen Stock\data\canteen.db` does, copy it with SQLite's online backup API
  (consistent and includes the WAL), run an integrity check, then rename it into place. Backup
  files and window size are copied too. The old folder is left unchanged apart from a note.
  On failure nothing is created and the app stops with instructions, so the next start retries.

### Alternatives rejected
- **Keep using the old folder** (`app.setPath('userData', …\Canteen Stock)`): no copy needed, but the
  old name would stay in the data path forever and new installs would be inconsistent with old ones.
- **Move instead of copy:** saves disk space but leaves no fallback if anything goes wrong.
- **New appId:** a clean identity, but users would end up with two apps installed and confused shortcuts.

## Consequences
- Positive: one consistent name everywhere users look; upgrade keeps all data, users and backups.
- Positive: covered by `tests/backend/legacy-data.test.js` (copy, run-once, WAL contents, damaged source).
- Negative: the old data folder stays on disk until someone deletes it (it is small).
- Negative: the internal ID still says "canteenstock". Changing it later would need the same care.
