'use strict';

// lib/configfile.js: encryption header detection, the rolling recovery backup and
// the permission fix after a save. Real files in a temp directory; failures are
// injected through a wrapped fs.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { detectConfigFormat, backupConfig, restrictPermissions, BACKUP_SUFFIX } = require('../lib/configfile');
const { AppError } = require('../lib/errors');

function tmpDir(t) {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'de-rclone-test-')));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
}

const modeOf = (file) => fs.statSync(file).mode & 0o777;
const uid = process.getuid();

// ---------------------------------------------------------------- format detection

test('detectConfigFormat follows rclone Decrypt: skip blanks/#/; lines, first line decides', () => {
    const header = 'RCLONE_ENCRYPT_V0:';
    const cases = [
        ['', 'plain'],
        ['\n\n  \n', 'plain'],
        ['# only a comment\n', 'plain'],
        ['[a]\ntype = x\n', 'plain'],
        [`${header}\nabc`, 'encrypted'],
        [`${header}`, 'encrypted'],
        [`# Encrypted rclone configuration File\n\n${header}\nabc\n`, 'encrypted'],
        [`; comment\n# comment\n\n${header}\n`, 'encrypted'],
        [`\r\n# Encrypted\r\n\r\n${header}\r\nabc\r\n`, 'encrypted'],
        [`   \t${header}  \n`, 'encrypted'],
        [`  # indented comment\n${header}\n`, 'encrypted'],
        // The header must be the FIRST significant line.
        [`[a]\ntype = x\n${header}\n`, 'plain'],
        [`# c\n[a]\n${header}\n`, 'plain'],
        // A header-looking string that is a value, not a line start.
        [`[a]\nkey = ${header}\n`, 'plain'],
        // rclone refuses other versions ("unsupported configuration encryption"); the user is asked anyway.
        ['RCLONE_ENCRYPT_V1:\nabc\n', 'encrypted'],
    ];
    for (const [content, expected] of cases) {
        assert.equal(detectConfigFormat(content), expected, JSON.stringify(content));
    }
});

test('detectConfigFormat rejects non-string input instead of guessing', () => {
    assert.throws(() => detectConfigFormat(undefined), TypeError);
    assert.throws(() => detectConfigFormat(null), TypeError);
});

// ---------------------------------------------------------------- backup

test('backupConfig keeps a byte-exact 0600 copy beside the config and replaces the previous one', (t) => {
    const dir = tmpDir(t);
    const config = path.join(dir, 'rclone.conf');
    fs.writeFileSync(config, '[a]\ntype = local\n', { mode: 0o644 });
    const backup = backupConfig(config, fs);
    assert.equal(backup, config + BACKUP_SUFFIX);
    assert.equal(fs.readFileSync(backup, 'utf8'), '[a]\ntype = local\n');
    assert.equal(modeOf(backup), 0o600, 'never more readable than 0600, whatever the config mode');

    fs.writeFileSync(config, Buffer.from([0, 1, 2, 255]));
    backupConfig(config, fs);
    assert.deepEqual([...fs.readFileSync(backup)], [0, 1, 2, 255], 'one rolling copy, binary-safe');
    assert.deepEqual(fs.readdirSync(dir).sort(), ['rclone.conf', `rclone.conf${BACKUP_SUFFIX}`], 'no temp files left');
});

test('backupConfig of a missing config is a no-op', (t) => {
    const dir = tmpDir(t);
    assert.equal(backupConfig(path.join(dir, 'none.conf'), fs), null);
    assert.deepEqual(fs.readdirSync(dir), []);
});

test('backupConfig follows a symlinked config: the copy sits beside the real file, the link is untouched', (t) => {
    const dir = tmpDir(t);
    fs.mkdirSync(path.join(dir, 'real'));
    const target = path.join(dir, 'real', 'rclone.conf');
    fs.writeFileSync(target, '[a]\ntype = local\n');
    const link = path.join(dir, 'link.conf');
    fs.symlinkSync(target, link);
    assert.equal(backupConfig(link, fs), target + BACKUP_SUFFIX);
    assert.ok(fs.lstatSync(link).isSymbolicLink());
    assert.equal(fs.existsSync(link + BACKUP_SUFFIX), false);
});

test('backupConfig failure is CONFIG_BACKUP_FAILED and leaves no temp file', (t) => {
    const dir = tmpDir(t);
    const config = path.join(dir, 'rclone.conf');
    fs.writeFileSync(config, 'x');
    fs.mkdirSync(config + BACKUP_SUFFIX); // the rename onto a directory fails
    assert.throws(() => backupConfig(config, fs), (e) => e instanceof AppError && e.code === 'CONFIG_BACKUP_FAILED');
    assert.deepEqual(fs.readdirSync(dir).sort(), ['rclone.conf', `rclone.conf${BACKUP_SUFFIX}`]);
    assert.equal(fs.readFileSync(config, 'utf8'), 'x');
});

test('backupConfig never writes through a link planted at a temp-like name', (t) => {
    const dir = tmpDir(t);
    const config = path.join(dir, 'rclone.conf');
    fs.writeFileSync(config, 'secret');
    const victim = path.join(dir, 'victim');
    fs.writeFileSync(victim, 'untouched', { mode: 0o644 });
    for (const name of [`rclone.conf${BACKUP_SUFFIX}.${process.pid}.tmp`, `rclone.conf${BACKUP_SUFFIX}.tmp`]) {
        fs.symlinkSync(victim, path.join(dir, name));
    }
    backupConfig(config, fs);
    assert.equal(fs.readFileSync(victim, 'utf8'), 'untouched');
    assert.equal(modeOf(victim), 0o644);
});

// ---------------------------------------------------------------- permissions

test('restrictPermissions makes an own, group/other-readable config 0600 and says so', (t) => {
    const dir = tmpDir(t);
    const config = path.join(dir, 'rclone.conf');
    fs.writeFileSync(config, 'x');
    fs.chmodSync(config, 0o644);
    const result = restrictPermissions(config, fs, uid);
    assert.equal(result.changed, true);
    assert.match(result.message, /0644.*0600/);
    assert.equal(modeOf(config), 0o600);
});

test('restrictPermissions leaves an already private config alone', (t) => {
    const dir = tmpDir(t);
    const config = path.join(dir, 'rclone.conf');
    fs.writeFileSync(config, 'x', { mode: 0o600 });
    fs.chmodSync(config, 0o600);
    assert.deepEqual(restrictPermissions(config, fs, uid), { changed: false, warning: null });
});

test('restrictPermissions never changes a config owned by someone else: warning only', (t) => {
    const dir = tmpDir(t);
    const config = path.join(dir, 'rclone.conf');
    fs.writeFileSync(config, 'x');
    fs.chmodSync(config, 0o640);
    const chmods = [];
    const fsSpy = { ...fs, fchmodSync: (...args) => { chmods.push(args); return fs.fchmodSync(...args); } };
    const result = restrictPermissions(config, fsSpy, uid + 1);
    assert.equal(result.changed, false);
    assert.match(result.warning, /another user/);
    assert.deepEqual(chmods, []);
    assert.equal(modeOf(config), 0o640);
});

test('restrictPermissions turns a failing chmod (vfat, EPERM) into a warning instead of an error', (t) => {
    const dir = tmpDir(t);
    const config = path.join(dir, 'rclone.conf');
    fs.writeFileSync(config, 'x');
    fs.chmodSync(config, 0o644);
    const failing = { ...fs, fchmodSync: () => { throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' }); } };
    const result = restrictPermissions(config, failing, uid);
    assert.equal(result.changed, false);
    assert.match(result.warning, /could not be restricted.*EPERM/);
});

test('restrictPermissions reports a filesystem that silently ignores chmod', (t) => {
    const dir = tmpDir(t);
    const config = path.join(dir, 'rclone.conf');
    fs.writeFileSync(config, 'x');
    fs.chmodSync(config, 0o644);
    const ignoring = { ...fs, fchmodSync: () => {} };
    const result = restrictPermissions(config, ignoring, uid);
    assert.equal(result.changed, false);
    assert.match(result.warning, /does not keep permission changes/);
});
