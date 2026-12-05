'use strict';

// Startup health check (issue #10): turns the facts main.js gathered (read-only)
// into rows for the health panel. Pure: no I/O, so each row can be reproduced from
// a fixture. A check that could not run is reported as 'unknown' with its reason and
// never hides the other rows.
//
// Row: { id, severity: 'error'|'warning'|'info'|'unknown', blocking?, title, detail,
//        items?: [{ value, label, selectable }], actions: [{ kind, label, ... }] }

const INSTALL_RCLONE = 'https://rclone.org/install/';

function rcloneRows(rclone) {
    if (!rclone || rclone.status === 'ok') return [];
    const title = {
        RCLONE_MISSING: 'rclone is not installed',
        RCLONE_TOO_OLD: 'rclone is too old'
    }[rclone.code] || 'rclone does not work';
    return [{
        id: 'rclone', severity: 'error', blocking: true, title, detail: rclone.message,
        actions: [{ kind: 'open-url', label: 'Install instructions', url: INSTALL_RCLONE }]
    }];
}

function mountToolRows(mountTools) {
    if (!mountTools || mountTools.found.length) return [];
    return [{
        id: 'mount-tools', severity: 'warning', title: 'fusermount is missing',
        detail: 'Neither fusermount3 nor fusermount is installed, so mounting and unmounting are disabled. Install the fuse3 package of your distribution.',
        actions: []
    }];
}

function configRows(config) {
    if (!config) return [];
    const rows = [];
    if (config.state === 'locked') {
        rows.push({
            id: 'config-locked', severity: 'error', blocking: true, title: 'The rclone config is encrypted',
            detail: `${config.path} is encrypted. Unlock it with its password for this session; the password is never stored.`,
            actions: [{ kind: 'unlock', label: 'Unlock' }]
        });
    } else if (config.state === 'invalid' || config.state === 'error') {
        rows.push({ id: 'config-unreadable', severity: 'error', title: 'The rclone config cannot be read', detail: config.message, actions: [] });
    } else if (config.state === 'missing') {
        rows.push({ id: 'config-missing', severity: 'info', title: 'No rclone config yet', detail: `${config.path} does not exist; adding a remote creates it.`, actions: [] });
    }
    if (config.plainBackup) {
        rows.push({
            id: 'plain-backup', severity: 'warning', title: 'An unencrypted backup sits beside your encrypted config',
            detail: `${config.plainBackup} was saved before the config was encrypted and still holds its settings without encryption. Delete it unless you need it.`,
            actions: [{ kind: 'delete-backup', label: 'Delete the backup' }]
        });
    }
    const perms = config.permissions;
    if (perms && (perms.mode & 0o077) !== 0) {
        const mode = (perms.mode & 0o777).toString(8).padStart(4, '0');
        rows.push({
            id: 'config-permissions', severity: 'warning', title: 'The rclone config is readable by other users',
            detail: perms.owned
                ? `${config.path} has mode ${mode}; it holds your credentials. Restrict it to you (0600).`
                : `${config.path} has mode ${mode} and belongs to another user, so de_rclone cannot change it.`,
            actions: perms.owned ? [{ kind: 'fix-permissions', label: 'Restrict to 0600' }] : []
        });
    }
    return rows;
}

function mountRows(mounts) {
    if (mounts === null) return [];
    if (mounts.error) return [{ id: 'mounts-unknown', severity: 'unknown', title: 'Mount state unknown', detail: mounts.error, actions: [] }];
    const rows = [];
    const stale = mounts.filter(m => m.state === 'stale');
    if (stale.length) {
        rows.push({
            id: 'stale-mounts', severity: 'warning', title: 'Stale mounts',
            detail: 'The rclone process of these mounts is gone and left a dead mount behind. Recover releases it (lazy unmount); nothing else is touched.',
            items: stale.map(m => ({ value: m.remote, label: `${m.remote} (${m.mountPoint})`, selectable: true })),
            actions: [{ kind: 'recover', label: 'Recover selected' }]
        });
    }
    const foreign = mounts.filter(m => m.state === 'foreign');
    if (foreign.length) {
        rows.push({
            id: 'foreign-mounts', severity: 'warning', title: 'Something else is mounted at a managed path',
            detail: 'de_rclone never mounts, unmounts or deletes over these.',
            items: foreign.map(m => ({ value: m.remote, label: `${m.remote}: ${m.message}`, selectable: false })),
            actions: []
        });
    }
    const unknown = mounts.filter(m => m.state === 'unknown');
    if (unknown.length) {
        rows.push({
            id: 'mounts-unknown', severity: 'unknown', title: 'Mount state unknown',
            items: unknown.map(m => ({ value: m.remote, label: `${m.remote}: ${m.message}`, selectable: false })),
            actions: []
        });
    }
    return rows;
}

function orphanDirRows(orphanDirs) {
    if (!orphanDirs) return [];
    if (orphanDirs.error) return [{ id: 'orphan-dirs', severity: 'unknown', title: 'Managed mount directories could not be checked', detail: orphanDirs.error, actions: [] }];
    const rows = [];
    if (orphanDirs.empty.length) {
        rows.push({
            id: 'orphan-dirs', severity: 'info', title: 'Empty mount directories without a remote',
            detail: 'Left behind by remotes that no longer exist. Only empty directories are removed, one by one.',
            items: orphanDirs.empty.map(p => ({ value: p, label: p, selectable: true })),
            actions: [{ kind: 'remove-orphan-dirs', label: 'Remove selected' }]
        });
    }
    if (orphanDirs.nonEmpty.length) {
        rows.push({
            id: 'orphan-dirs-nonempty', severity: 'info', title: 'Mount directories without a remote that are not empty',
            detail: 'de_rclone does not remove directories with content; check them yourself.',
            items: orphanDirs.nonEmpty.map(p => ({ value: p, label: p, selectable: false })),
            actions: []
        });
    }
    return rows;
}

function cronRows(cron) {
    if (!cron) return [];
    if (cron.status === 'unavailable') {
        return [{ id: 'cron-unavailable', severity: 'info', title: 'Auto-mount is unavailable', detail: cron.problem, actions: [] }];
    }
    if (cron.status === 'error') {
        return [{ id: 'cron-unknown', severity: 'unknown', title: 'The crontab could not be read', detail: cron.problem, actions: [] }];
    }
    const rows = [];
    if (cron.orphanManaged.length) {
        rows.push({
            id: 'orphan-cron', severity: 'warning', title: 'Auto-mount entries for remotes that no longer exist',
            detail: 'These lines were written by de_rclone. Only the lines you select are removed.',
            items: cron.orphanManaged.map(e => ({ value: e.line, label: `${e.remote}: ${e.line}`, selectable: true })),
            actions: [{ kind: 'remove-orphan-cron', label: 'Remove selected' }]
        });
    }
    if (cron.otherConfig && cron.otherConfig.length) {
        rows.push({
            id: 'other-config-cron', severity: 'info', title: 'Auto-mount entries of another config file',
            detail: 'These de_rclone lines mount remotes from a different rclone.conf than the one selected, so they are not checked or offered for removal here.',
            items: cron.otherConfig.map(line => ({ value: line, label: line, selectable: false })),
            actions: []
        });
    }
    if (cron.unattributed.length) {
        rows.push({
            id: 'manual-cron', severity: 'info', title: 'Hand-written rclone mount entries for other remotes',
            detail: 'These cron lines mount something that is not one of your remotes. de_rclone never changes lines you wrote.',
            items: cron.unattributed.map(line => ({ value: line, label: line, selectable: false })),
            actions: []
        });
    }
    return rows;
}

function legacyRows(legacy) {
    if (!legacy) return [];
    const count = legacy.mounts.length + legacy.crons.length;
    if (!count) return [];
    return [{
        id: 'legacy', severity: 'warning', title: 'Leftovers of the old ~/mnt setup',
        detail: `${legacy.mounts.length} rclone mount(s) under ~/mnt and ${legacy.crons.length} old auto-mount line(s).`,
        actions: [{ kind: 'legacy', label: 'Review' }]
    }];
}

const OPERATION_TITLES = {
    mount_remote: (e) => `Mounting ${e.remoteName} was interrupted`,
    unmount_remote: (e) => `Unmounting ${e.remoteName} was interrupted`,
    recover_mount: (e) => `Recovering the mount of ${e.remoteName} was interrupted`,
    add_remote_with_plugin: (e) => `Adding ${e.remoteName} was interrupted`,
    update_remote_with_plugin: (e) => (e.newName && e.newName !== e.remoteName
        ? `Renaming ${e.remoteName} to ${e.newName} was interrupted`
        : `Editing ${e.remoteName} was interrupted`),
    delete_remote: (e) => `Deleting ${e.remoteName} was interrupted`,
    add_to_cron: (e) => `Enabling auto-mount for ${e.remoteName} was interrupted`,
    remove_from_cron: (e) => `Disabling auto-mount for ${e.remoteName} was interrupted`
};

// `now` is the current state of what the operation touched, gathered by main.js.
function interruptedRows(interrupted) {
    return (interrupted || []).map(({ entry, now }) => {
        const dismiss = { kind: 'interrupted', action: 'dismiss', id: entry.id, label: 'Dismiss' };
        if (entry.corrupt) {
            return { id: `interrupted:${entry.id}`, severity: 'info', title: 'An unreadable record of an interrupted operation', detail: entry.error, actions: [dismiss] };
        }
        const title = (OPERATION_TITLES[entry.channel] || ((e) => `${e.operation || e.channel} was interrupted`))(entry);
        const facts = [];
        if (now.inConfig) facts.push(...Object.entries(now.inConfig).map(([name, present]) => `${name} is ${present ? '' : 'not '}in the config`));
        if (now.mount) facts.push(`mounted: ${now.mount}`);
        if (now.cron) facts.push(`auto-mount: ${now.cron}`);
        if (now.error) facts.push(`current state unknown: ${now.error}`);
        const actions = [];
        if (now.renamePending) {
            actions.push(
                { kind: 'interrupted', action: 'finish_rename', id: entry.id, label: `Keep ${entry.newName}` },
                { kind: 'interrupted', action: 'undo_rename', id: entry.id, label: `Keep ${entry.remoteName}` }
            );
        }
        actions.push(dismiss);
        return {
            id: `interrupted:${entry.id}`, severity: 'warning', title,
            detail: `The app stopped during this operation (started ${entry.startedAt}). Now: ${facts.join('; ') || 'nothing left to check'}.${now.renamePending ? ` Both names exist with the same settings; choose which one to keep.` : ''}`,
            actions
        };
    });
}

function leftoverRows(leftovers) {
    if (!leftovers || !leftovers.dirs.length) return [];
    return [{
        id: 'leftover-rcd', severity: 'info', title: 'Cleaned up after an earlier crash',
        detail: `Stopped ${leftovers.killed.length} rclone helper process(es) and removed ${leftovers.dirs.length} socket directory(ies) left by a previous run.`,
        actions: []
    }];
}

const ORDER = { error: 0, warning: 1, unknown: 2, info: 3 };

function buildHealthReport(facts) {
    const rows = [
        ...rcloneRows(facts.rclone),
        ...configRows(facts.config),
        ...mountToolRows(facts.mountTools),
        ...interruptedRows(facts.interrupted),
        ...mountRows(facts.mounts ?? null),
        ...cronRows(facts.cron),
        ...orphanDirRows(facts.orphanDirs),
        ...legacyRows(facts.legacy),
        ...leftoverRows(facts.leftovers),
        ...(facts.unknown || []).map(({ id, title, message }) => ({ id, severity: 'unknown', title, detail: message, actions: [] }))
    ].sort((a, b) => ORDER[a.severity] - ORDER[b.severity]);
    return {
        rows,
        blocking: rows.some(r => r.blocking),
        counts: rows.reduce((acc, r) => ({ ...acc, [r.severity]: (acc[r.severity] || 0) + 1 }), {})
    };
}

module.exports = { buildHealthReport, INSTALL_RCLONE };
