// Every error code the main process returns (as `result.code`, or as the "CODE: "
// prefix of a thrown error's message), with a title and what the user can do.
// The backend message says what happened; the hint says what to do next.
// test/errors.test.cjs fails when the backend gains a code that is missing here.

export const ERROR_CODES = {
    BUSY: { title: 'Busy', hint: 'Wait for the running operation to finish, then retry.' },
    OPERATION_FAILED: { title: 'Operation failed', hint: '' },
    INVALID_ARGUMENT: { title: 'Invalid request', hint: '' },
    INVALID_NAME: { title: 'Invalid name', hint: 'Use letters, digits, ".", "_" and "-" only.' },
    INVALID_VALUE: { title: 'Invalid value', hint: 'Remove line breaks from the field.' },
    FIELD_REQUIRED: { title: 'Missing field', hint: 'Fill in every field marked with *.' },
    NOT_FOUND: { title: 'Already settled', hint: 'Refresh the health panel.' },

    RCLONE_MISSING: { title: 'rclone is missing', hint: 'Install rclone (https://rclone.org/install/) and restart de_rclone.' },
    RCLONE_TOO_OLD: { title: 'rclone is too old', hint: 'Install a current rclone from https://rclone.org/install/; distribution packages are often outdated.' },
    RCLONE_VERSION_UNKNOWN: { title: 'rclone does not work', hint: 'Run `rclone version` in a terminal to see what is wrong.' },
    RCLONE_RC_ERROR: { title: 'rclone refused the request', hint: '' },
    RCLONE_RC_UNREACHABLE: { title: 'rclone stopped answering', hint: 'Retry; de_rclone restarts its rclone helper.' },
    RCLONE_TIMEOUT: { title: 'rclone did not answer', hint: 'Retry; if it keeps happening, check that the config file is on a responsive disk.' },
    RCD_FAILED: { title: 'rclone helper failed', hint: 'Retry; the reason above comes from rclone.' },

    CONFIG_MISSING: { title: 'No rclone config', hint: 'Select your rclone.conf in Settings, or add a remote to create one.' },
    CONFIG_UNREADABLE: { title: 'Config cannot be read', hint: 'Check that the file exists and that you may read it.' },
    CONFIG_INVALID: { title: 'Config cannot be parsed', hint: 'Fix the line rclone reports (or restore rclone.conf.de_rclone.bak), then refresh. Nothing was changed.' },
    CONFIG_ENCRYPTED: { title: 'Config is encrypted', hint: 'Unlock it with its password for this session.' },
    CONFIG_LOCKED: { title: 'Config cannot be decrypted', hint: 'Unlock it again with the right password.' },
    CONFIG_WRONG_PASSWORD: { title: 'Wrong password', hint: 'Enter the password that was set with `rclone config`.' },
    CONFIG_BACKUP_FAILED: { title: 'No backup, no change', hint: 'Make the folder of rclone.conf writable; nothing was changed.' },
    CONFIG_REJECTED: { title: 'rclone rejected the settings', hint: 'Correct the field rclone names and save again.' },
    CONFIG_NEEDS_INPUT: { title: 'Needs interactive setup', hint: 'Configure this remote with `rclone config` in a terminal.' },
    CONFIG_VERIFY_FAILED: { title: 'Change not confirmed', hint: 'Refresh to see the current state; a copy of the previous config is in rclone.conf.de_rclone.bak.' },
    CONFIG_CHANGE_FAILED: { title: 'Change failed', hint: 'Refresh to see the current state; a copy of the previous config is in rclone.conf.de_rclone.bak.' },
    CONFIG_PERMISSIONS: { title: 'Permissions unchanged', hint: 'Change the file mode yourself, or ask its owner.' },

    REMOTE_EXISTS: { title: 'Name taken', hint: 'Choose another name.' },
    REMOTE_NOT_FOUND: { title: 'Remote not found', hint: 'It was removed meanwhile; refresh the list.' },
    TYPE_MISMATCH: { title: 'Different remote type', hint: 'Edit it with the plugin of its own type, or with `rclone config`.' },
    PLUGIN_NOT_FOUND: { title: 'Unsupported type', hint: 'Edit this remote with `rclone config`.' },
    BACKEND_UNKNOWN: { title: 'Unknown backend', hint: 'Update rclone; this version does not know the backend.' },
    RENAME_REFUSED: { title: 'Cannot rename now', hint: 'Unmount the remote and disable auto-mount, then rename it.' },
    RENAME_UNCERTAIN: { title: 'Rename may be incomplete', hint: 'Refresh: if both names are listed, delete the one you do not want.' },
    RENAME_STATE_CHANGED: { title: 'Nothing changed', hint: 'Refresh the health panel; the remotes changed meanwhile.' },
    ROLLBACK_NOT_ALLOWED: { title: 'Not removed automatically', hint: 'Delete it from the right-click menu if you do not want it.' },
    DELETE_FAILED: { title: 'Delete failed', hint: '' },

    MOUNT_STALE: { title: 'Stale mount', hint: 'Select the remote and click Recover first.' },
    MOUNT_FOREIGN: { title: 'Something else is mounted there', hint: 'Unmount it yourself; de_rclone never touches mounts it did not create.' },
    MOUNT_UNKNOWN: { title: 'Mount state unknown', hint: 'Refresh; if it persists, check /proc/self/mountinfo.' },
    MOUNT_BUSY: { title: 'Mount is busy', hint: 'Close programs and terminals using the mount folder, then retry.' },
    MOUNT_TOOL_MISSING: { title: 'fusermount is missing', hint: 'Install the fuse3 package.' },
    MOUNT_DIR_NOT_EMPTY: { title: 'Mount folder not empty', hint: 'Check the folder contents and remove them yourself.' },
    MOUNT_NOT_STALE: { title: 'Not stale', hint: 'Use Unmount instead.' },
    MOUNT_FAILED: { title: 'Mount failed', hint: 'The reason above comes from rclone; Test Connection helps narrow it down.' },
    MOUNT_TIMEOUT: { title: 'Mount still starting', hint: 'Refresh in a moment to see whether it mounted.' },
    MOUNT_NOT_VISIBLE: { title: 'Mount not visible', hint: 'Refresh; if it stays missing, check that FUSE works (`fusermount3 -V`).' },

    CRON_UNAVAILABLE: { title: 'Auto-mount unavailable', hint: 'crontab is missing or not allowed for your user (see cron.allow / cron.deny).' },
    CRON_CONFLICT: { title: 'crontab changed meanwhile', hint: 'Retry.' },
    CRON_WRITE_FAILED: { title: 'crontab not saved', hint: 'The reason above comes from crontab.' },
    CRON_ERROR: { title: 'crontab error', hint: 'Run `crontab -l` in a terminal to see what is wrong.' },
    CRON_VERIFY_FAILED: { title: 'crontab change not confirmed', hint: 'Check `crontab -l`; crontab reported success but the change is not there.' },
    CRON_MANUAL_EXISTS: { title: 'Already started by your own cron line', hint: 'Remove your line first if you want de_rclone to manage auto-mount.' },
    CRON_LINE_NOT_ELIGIBLE: { title: 'crontab changed meanwhile', hint: 'Reopen the dialog and select again.' },
    CRON_CONFIG_ENCRYPTED: { title: 'Encrypted config', hint: 'Mount from the app after unlocking instead.' }
};

/** The error code of an IPC result or of a thrown IPC error, or null. */
export function codeOf(resultOrError) {
    if (!resultOrError) return null;
    if (typeof resultOrError.code === 'string' && /^[A-Z][A-Z_]+$/.test(resultOrError.code)) return resultOrError.code;
    const raw = typeof resultOrError === 'string' ? resultOrError : String(resultOrError.message || '');
    const m = /(?:^|: )([A-Z][A-Z_]+[A-Z]): /.exec(raw.replace(/^Error invoking remote method '[^']*': (?:\w*Error: )?/, ''));
    return m ? m[1] : null;
}

/**
 * Title, message and hint for an IPC failure (a `{ success: false, code, message }`
 * result or a thrown error).
 */
export function explain(resultOrError, fallbackTitle = 'Error') {
    const code = codeOf(resultOrError);
    const raw = typeof resultOrError === 'string' ? resultOrError : String((resultOrError && resultOrError.message) || 'Unknown error');
    const message = raw
        .replace(/^Error invoking remote method '[^']*': (?:\w*Error: )?/, '')
        .replace(/^[A-Z][A-Z_]+[A-Z]: /, '');
    const entry = code ? ERROR_CODES[code] : null;
    return { code, title: entry ? entry.title : fallbackTitle, message, hint: entry ? entry.hint : '' };
}
