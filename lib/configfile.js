'use strict';

// File-level helpers around rclone.conf. Nothing here parses or writes config content:
// rclone owns that (lib/rclonerc.js). These only look at the encryption header, keep a
// byte copy for manual recovery, and fix permissions.

const crypto = require('crypto');
const path = require('path');
const { AppError } = require('./errors');

const ENCRYPTED_PREFIX = 'RCLONE_ENCRYPT_V';
const BACKUP_SUFFIX = '.de_rclone.bak';

/**
 * Mirrors rclone fs/config/crypt.go `Decrypt`: lines are trimmed, blank lines and lines
 * starting with `;` or `#` are skipped, and the first remaining line decides. rclone
 * itself only decrypts `RCLONE_ENCRYPT_V0:` and aborts with "unsupported configuration
 * encryption" for any other `RCLONE_ENCRYPT_V*` header; both are reported as 'encrypted'
 * so the user is asked for the password and rclone gives the precise answer.
 * @param {string} content
 * @returns {'plain'|'encrypted'}
 */
function detectConfigFormat(content) {
    if (typeof content !== 'string') throw new TypeError('config content must be a string');
    let start = 0;
    while (start <= content.length) {
        let end = content.indexOf('\n', start);
        if (end === -1) end = content.length;
        const line = content.slice(start, end).trim();
        start = end + 1;
        if (line === '' || line.startsWith(';') || line.startsWith('#')) continue;
        return line.startsWith(ENCRYPTED_PREFIX) ? 'encrypted' : 'plain';
    }
    return 'plain';
}

// The file rclone actually replaces: a symlinked config keeps its link.
function resolveExisting(configPath, fsImpl) {
    try {
        return fsImpl.realpathSync(configPath);
    } catch (e) {
        if (e.code === 'ENOENT') return null;
        throw new AppError('CONFIG_UNREADABLE', `Could not resolve ${configPath}: ${e.message}`);
    }
}

/**
 * Before every change, keeps one rolling byte copy of the current config beside it
 * (`<config>.de_rclone.bak`, mode 0600, written atomically). Nothing to copy when the
 * config does not exist yet. A copy that cannot be made stops the change.
 * @returns {string|null} path of the backup
 */
function backupConfig(configPath, fsImpl) {
    const target = resolveExisting(configPath, fsImpl);
    if (!target) return null;
    const backup = target + BACKUP_SUFFIX;
    // A fresh, unpredictable temp name opened exclusively ('wx'): never follows a link
    // someone planted in a shared directory, never reuses a file with wider permissions.
    const temp = `${backup}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    let created = false;
    try {
        const data = fsImpl.readFileSync(target);
        fsImpl.writeFileSync(temp, data, { mode: 0o600, flag: 'wx' });
        created = true;
        fsImpl.renameSync(temp, backup);
        return backup;
    } catch (e) {
        if (created) {
            try { fsImpl.rmSync(temp, { force: true }); } catch (cleanup) { console.error(`Could not remove ${temp}: ${cleanup.message}`); }
        }
        throw new AppError('CONFIG_BACKUP_FAILED', `Could not save a backup copy of ${target} (nothing was changed): ${e.message}`);
    }
}

/**
 * After a save: a config readable by group or others is restricted to 0600 when it
 * belongs to the current user. A config owned by someone else, or one whose mode cannot
 * be changed (vfat, some FUSE filesystems), keeps working; the caller gets a warning.
 * @returns {{changed: boolean, warning: string|null}}
 */
function restrictPermissions(configPath, fsImpl, uid) {
    const target = resolveExisting(configPath, fsImpl);
    if (!target) return { changed: false, warning: null };
    // Through one descriptor opened without following links: what is checked is what
    // is changed, even if the path is swapped in between.
    let fd;
    try {
        fd = fsImpl.openSync(target, fsImpl.constants.O_RDONLY | fsImpl.constants.O_NOFOLLOW);
    } catch (e) {
        return { changed: false, warning: `Could not check the permissions of ${target}: ${e.message}` };
    }
    try {
        const st = fsImpl.fstatSync(fd);
        if ((st.mode & 0o077) === 0) return { changed: false, warning: null };
        const mode = (st.mode & 0o777).toString(8).padStart(4, '0');
        if (st.uid !== uid) {
            return { changed: false, warning: `${target} is readable by other users (mode ${mode}) and belongs to another user, so de_rclone left its permissions alone.` };
        }
        try {
            fsImpl.fchmodSync(fd, 0o600);
        } catch (e) {
            return { changed: false, warning: `${target} is readable by other users (mode ${mode}) and its permissions could not be restricted: ${e.message}` };
        }
        if ((fsImpl.fstatSync(fd).mode & 0o077) !== 0) {
            return { changed: false, warning: `${target} is readable by other users (mode ${mode}); this filesystem does not keep permission changes.` };
        }
        return { changed: true, warning: null, message: `${path.basename(target)} was readable by other users (mode ${mode}); it is now restricted to you (0600).` };
    } finally {
        fsImpl.closeSync(fd);
    }
}

module.exports = { detectConfigFormat, backupConfig, restrictPermissions, BACKUP_SUFFIX };
