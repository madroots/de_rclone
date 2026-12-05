'use strict';

// lib/journal.js: records operations while they run; reports the ones whose
// process is gone (crashed or killed), never those of a live instance.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createJournal } = require('../lib/journal');

function tmpDir(t) {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'de-rclone-test-')));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
}

const DEAD = 2 ** 22 + 7; // above pid_max: never alive

test('an entry exists while the operation runs and is gone when it ends', (t) => {
    const dir = path.join(tmpDir(t), 'journal');
    const journal = createJournal({ fsImpl: fs, dir: () => dir });
    const id = journal.begin({ channel: 'delete_remote', remoteName: 'foo' });
    const files = fs.readdirSync(dir);
    assert.deepEqual(files, [`${id}.json`]);
    assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
    assert.equal(fs.statSync(path.join(dir, files[0])).mode & 0o777, 0o600);
    const entry = JSON.parse(fs.readFileSync(path.join(dir, files[0]), 'utf8'));
    assert.equal(entry.pid, process.pid);
    assert.equal(entry.remoteName, 'foo');
    journal.end(id);
    assert.deepEqual(fs.readdirSync(dir), []);
});

test('only entries of processes that are gone are interrupted; a live instance (real /proc identity) is never reported', (t) => {
    const dir = path.join(tmpDir(t), 'journal');
    const crashed = createJournal({ fsImpl: fs, dir: () => dir, pid: DEAD });
    const other = createJournal({ fsImpl: fs, dir: () => dir, pid: process.ppid });
    const me = createJournal({ fsImpl: fs, dir: () => dir });
    const lost = crashed.begin({ channel: 'mount_remote', remoteName: 'a' });
    other.begin({ channel: 'mount_remote', remoteName: 'b' });
    me.begin({ channel: 'mount_remote', remoteName: 'c' });
    assert.deepEqual(me.interrupted().map(e => e.id), [lost]);
});

test('an unreadable entry is reported, not hidden, and can be dismissed', (t) => {
    const dir = path.join(tmpDir(t), 'journal');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, '1-2-3.json'), '{ not json');
    const journal = createJournal({ fsImpl: fs, dir: () => dir });
    const [entry] = journal.interrupted();
    assert.equal(entry.id, '1-2-3');
    assert.equal(entry.corrupt, true);
    assert.equal(journal.dismiss('1-2-3'), true);
    assert.deepEqual(journal.interrupted(), []);
});

test('dismiss refuses entries of live processes and anything that is not an id', (t) => {
    const dir = path.join(tmpDir(t), 'journal');
    const me = createJournal({ fsImpl: fs, dir: () => dir });
    const running = me.begin({ channel: 'x' });
    assert.equal(me.dismiss(running), false, 'own running entry');
    assert.equal(me.dismiss('../../etc/passwd'), false);
    assert.equal(me.dismiss(42), false);
    assert.equal(fs.existsSync(path.join(dir, `${running}.json`)), true);
});

test('a journal that cannot be written never blocks the operation', (t) => {
    const base = tmpDir(t);
    fs.writeFileSync(path.join(base, 'file'), 'x');
    const journal = createJournal({ fsImpl: fs, dir: () => path.join(base, 'file', 'journal') });
    const errors = [];
    const original = console.error;
    console.error = (msg) => errors.push(msg);
    t.after(() => { console.error = original; });
    const id = journal.begin({ channel: 'x' });
    assert.equal(id, null);
    journal.end(id);
    assert.match(errors[0], /journal unavailable/);
    assert.throws(() => journal.interrupted(), /ENOTDIR/, 'an unreadable journal is an error for the health check to report');
});

test('after a reboot or pid reuse, an entry is interrupted even though its pid is alive again', (t) => {
    const dir = path.join(tmpDir(t), 'journal');
    let boot = 'boot-1';
    const starts = new Map([[1234, '500']]);
    const journal = (pid) => createJournal({ fsImpl: fs, dir: () => dir, pid, bootId: () => boot, procStart: (p) => starts.get(p) || null });
    const id = journal(1234).begin({ channel: 'update_remote_with_plugin', remoteName: 'foo', newName: 'bar' });
    const observer = () => journal(99);
    starts.set(99, '900');
    assert.deepEqual(observer().interrupted(), [], 'same boot, same start time: still running');
    starts.set(1234, '777'); // the pid now belongs to another process
    assert.deepEqual(observer().interrupted().map(e => e.id), [id]);
    starts.set(1234, '500');
    boot = 'boot-2'; // same pid and start time, but after a reboot
    assert.deepEqual(observer().interrupted().map(e => e.id), [id]);
});
