'use strict';

const fs = require('fs');
const path = require('path');
const { validateAccountKey } = require('./accountKey');

/**
 * Permanent per-account auth/state directory purge.
 *
 * Safety contract:
 * - accountKey must pass the strict managed-account validation (no slashes,
 *   no traversal, bounded charset/length).
 * - The target must resolve to a direct child of the resolved auth base dir
 *   whose basename is exactly the accountKey.
 * - Symlinks are refused, never followed.
 * - A live V7 `.owner.lock` means another process owns the session; the
 *   directory is left untouched and the failure is reported, not hidden.
 * Only file counts are reported — never file names or contents.
 */
function countFiles(dir) {
  let count = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) count += countFiles(path.join(dir, entry.name));
    else count += 1;
  }
  return count;
}

function purgeAccountAuthDir(baseDir, accountKey) {
  const validated = validateAccountKey(accountKey);
  if (!validated.ok) {
    return { existed: false, removed: false, filesRemoved: 0, errorCode: 'INVALID_ACCOUNT_KEY' };
  }
  const key = validated.accountKey;
  const base = path.resolve(String(baseDir));
  const target = path.resolve(base, key);
  if (path.dirname(target) !== base || path.basename(target) !== key) {
    return { existed: false, removed: false, filesRemoved: 0, errorCode: 'UNSAFE_AUTH_DIR' };
  }

  let stat;
  try {
    stat = fs.lstatSync(target);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return { existed: false, removed: false, filesRemoved: 0, errorCode: null };
    }
    return { existed: false, removed: false, filesRemoved: 0, errorCode: 'AUTH_DIR_STAT_FAILED' };
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    return { existed: true, removed: false, filesRemoved: 0, errorCode: 'UNSAFE_AUTH_DIR' };
  }
  if (fs.existsSync(path.join(target, '.owner.lock'))) {
    return { existed: true, removed: false, filesRemoved: 0, errorCode: 'AUTH_DIR_OWNED' };
  }

  try {
    const filesRemoved = countFiles(target);
    fs.rmSync(target, { recursive: true, force: false });
    return { existed: true, removed: true, filesRemoved, errorCode: null };
  } catch (_) {
    return { existed: true, removed: false, filesRemoved: 0, errorCode: 'AUTH_DIR_REMOVE_FAILED' };
  }
}

/** List valid account keys that have an auth/state directory under a base. */
function listAuthDirAccountKeys(baseDir) {
  const base = path.resolve(String(baseDir));
  let entries;
  try {
    entries = fs.readdirSync(base, { withFileTypes: true });
  } catch (_) {
    return [];
  }
  const keys = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const validated = validateAccountKey(entry.name);
    if (validated.ok && validated.accountKey === entry.name) keys.push(entry.name);
  }
  return keys;
}

function authDirExists(baseDir, accountKey) {
  const validated = validateAccountKey(accountKey);
  if (!validated.ok) return false;
  try {
    return fs.lstatSync(path.join(path.resolve(String(baseDir)), validated.accountKey)).isDirectory();
  } catch (_) {
    return false;
  }
}

/** Mask an account key for admin listings: keep a short prefix/suffix only. */
function maskAccountKey(accountKey) {
  const key = String(accountKey || '');
  if (key.length <= 4) return '****';
  return `${key.slice(0, 2)}…${key.slice(-2)}`;
}

module.exports = {
  purgeAccountAuthDir,
  listAuthDirAccountKeys,
  authDirExists,
  maskAccountKey,
};
