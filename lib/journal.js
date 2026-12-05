'use strict';

// Records each state-changing operation while it runs (issue #10), so that an app
// that crashed or was killed mid-operation can say at the next start what was
// interrupted. One small JSON file per operation, removed when it finishes.
// Entries hold names and paths only, never field values or passwords.
//
// An entry is "interrupted" when the process that wrote it is gone; entries of a
// running instance (two windows, two app copies) are never reported. A pid alone
// is not enough after a crash and reboot (pids are reused), so each entry also
// records the boot id and the writer's start time from /proc.

const path = require('path');

function procStartTime(fsImpl, pid) {
    try {
        const stat = fsImpl.readFileSync(`/proc/${pid}/stat`, 'utf8');
        // Field 22 (starttime); fields after the parenthesised command name start at 3.
        return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] || null;
    } catch {
        return null; // no such process
    }
}

function readBootId(fsImpl) {
    try {
        return fsImpl.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() || null;
    } catch {
        return null; // not Linux, or /proc hidden
    }
}

function createJournal({
    fsImpl, dir, pid = process.pid,
    isAlive = (p) => fsImpl.existsSync(`/proc/${p}`),
    procStart = (p) => procStartTime(fsImpl, p),
    bootId = () => readBootId(fsImpl),
    now = () => new Date().toISOString()
}) {
    let counter = 0;
    const boot = bootId();
    const start = procStart(pid);

    // Is the process that wrote `entry` still running?
    function writerAlive(entry) {
        if (entry.boot && entry.start && boot && start) {
            return entry.boot === boot && procStart(entry.pid) === entry.start;
        }
        return entry.pid === pid || isAlive(entry.pid);
    }

    function ensureDir() {
        const d = dir();
        fsImpl.mkdirSync(d, { recursive: true, mode: 0o700 });
        return d;
    }

    /** @returns {string|null} id, or null when the journal cannot be written (logged, not fatal) */
    function begin(entry) {
        const id = `${pid}-${Date.now()}-${++counter}`;
        try {
            const d = ensureDir();
            const file = path.join(d, `${id}.json`);
            const temp = `${file}.tmp`;
            fsImpl.writeFileSync(temp, JSON.stringify({ id, pid, boot, start, startedAt: now(), ...entry }), { mode: 0o600 });
            fsImpl.renameSync(temp, file);
            return id;
        } catch (e) {
            console.error(`Operation journal unavailable (${e.message}); an interruption of this operation will not be reported.`);
            return null;
        }
    }

    function end(id) {
        if (!id) return;
        try {
            fsImpl.unlinkSync(path.join(dir(), `${id}.json`));
        } catch (e) {
            if (e.code !== 'ENOENT') console.error(`Could not close journal entry ${id}: ${e.message}`);
        }
    }

    /** Entries whose writer is gone. Unreadable files are reported, not hidden. */
    function interrupted() {
        let names;
        try {
            names = fsImpl.readdirSync(dir());
        } catch (e) {
            if (e.code === 'ENOENT') return [];
            throw e;
        }
        const found = [];
        for (const name of names.filter(n => n.endsWith('.json')).sort()) {
            const id = name.slice(0, -'.json'.length);
            let entry;
            try {
                entry = JSON.parse(fsImpl.readFileSync(path.join(dir(), name), 'utf8'));
            } catch (e) {
                found.push({ id, corrupt: true, error: e.message });
                continue;
            }
            if (!entry || typeof entry !== 'object' || entry.id !== id) {
                found.push({ id, corrupt: true, error: 'not a journal entry' });
                continue;
            }
            if (writerAlive(entry)) continue;
            found.push(entry);
        }
        return found;
    }

    /** Forgets an interrupted entry; refuses entries of a live process. */
    function dismiss(id) {
        if (typeof id !== 'string' || !/^[0-9]+-[0-9]+-[0-9]+$/.test(id)) return false;
        if (!interrupted().some(entry => entry.id === id)) return false;
        end(id);
        return true;
    }

    return { begin, end, interrupted, dismiss };
}

module.exports = { createJournal };
