'use strict';
/**
 * One-time move of the user data after the app was renamed
 * "Canteen Stock" → "RockGold Inventory" (v1.2.0). See docs/adr/0003-rename-to-rockgold-inventory.md.
 *
 * Electron keeps data in %APPDATA%\<productName>, so the renamed app looks in a new,
 * empty folder. On start, if the new folder has no database yet and an old folder has
 * one, the database is copied with SQLite's online backup (consistent, includes the WAL,
 * safe even if the old app is still open), integrity-checked, and only then put in place.
 * Backup files (.csbak) and the window size are copied too.
 *
 * The old folder is never modified or deleted (apart from a short note explaining
 * the move), so it stays a fallback. If anything fails, nothing is put in the new
 * folder and the caller must stop: starting with an empty database would look like
 * data loss and would block a later retry.
 */
const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');

const LEGACY_FOLDERS = ['Canteen Stock'];
const DB_REL = path.join('data', 'canteen.db');

function samePath(a, b) {
  return path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
}

/**
 * @param {{appDataDir: string, userDataDir: string, legacyFolders?: string[]}} opts
 * @returns {Promise<{migrated: boolean, reason?: string, from?: string, backupsCopied?: number}>}
 */
async function migrateLegacyData({ appDataDir, userDataDir, legacyFolders = LEGACY_FOLDERS }) {
  // Only for the standard location (%APPDATA%\RockGold Inventory). A custom data folder
  // (tests, --user-data-dir, a test launcher) must never pick up the real installation's data.
  if (!samePath(path.dirname(path.resolve(userDataDir)), appDataDir)) return { migrated: false, reason: 'custom-location' };
  const newDb = path.join(userDataDir, DB_REL);
  if (fs.existsSync(newDb)) return { migrated: false, reason: 'already-has-data' };

  for (const name of legacyFolders) {
    const oldDir = path.join(appDataDir, name);
    if (samePath(oldDir, userDataDir)) continue;
    const oldDb = path.join(oldDir, DB_REL);
    if (!fs.existsSync(oldDb)) continue;

    fs.mkdirSync(path.dirname(newDb), { recursive: true });
    const tmp = `${newDb}.migrating`;
    fs.rmSync(tmp, { force: true });
    try {
      const src = new Database(oldDb, { readonly: true, fileMustExist: true });
      try { await src.backup(tmp); } finally { src.close(); }
      const chk = new Database(tmp, { readonly: true, fileMustExist: true });
      try {
        const res = chk.pragma('integrity_check', { simple: true });
        if (res !== 'ok') throw new Error(`integrity check of the copy failed: ${res}`);
      } finally { chk.close(); }
      fs.renameSync(tmp, newDb);
    } catch (e) {
      fs.rmSync(tmp, { force: true });
      const err = new Error(`Your existing data in "${oldDir}" could not be copied: ${e.message}`);
      err.legacyDir = oldDir;
      throw err;
    }

    // Backup files and window size: best effort (the database is already safely in place).
    let backupsCopied = 0;
    const oldBk = path.join(oldDir, 'backups');
    const newBk = path.join(userDataDir, 'backups');
    try {
      if (fs.existsSync(oldBk)) {
        fs.mkdirSync(newBk, { recursive: true });
        for (const f of fs.readdirSync(oldBk)) {
          if (!f.toLowerCase().endsWith('.csbak')) continue;
          const dest = path.join(newBk, f);
          if (!fs.existsSync(dest)) { fs.copyFileSync(path.join(oldBk, f), dest); backupsCopied++; }
        }
      }
    } catch (e) { /* the database is what matters; old backups remain in the old folder */ }
    try {
      const ws = path.join(oldDir, 'window-state.json');
      if (fs.existsSync(ws) && !fs.existsSync(path.join(userDataDir, 'window-state.json'))) fs.copyFileSync(ws, path.join(userDataDir, 'window-state.json'));
    } catch (e) { /* cosmetic */ }
    try {
      fs.writeFileSync(path.join(oldDir, 'MOVED-TO-RockGold-Inventory.txt'),
        `This app is now called RockGold Inventory.\r\nOn ${new Date().toISOString().slice(0, 10)} its data was copied to:\r\n${userDataDir}\r\n\r\n`
        + 'This folder was left unchanged as a fallback. You can delete it once you have checked that RockGold Inventory shows all your data.\r\n');
    } catch (e) { /* note is optional */ }
    return { migrated: true, from: oldDir, backupsCopied };
  }
  return { migrated: false, reason: 'no-legacy-data' };
}

module.exports = { migrateLegacyData, LEGACY_FOLDERS };
