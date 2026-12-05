'use strict';

// Issue #10: the startup health check. Part 1 reproduces every row of the issue's
// table from a fixture (lib/health.js is pure). Part 2 runs the real handlers
// (get_health and the fix actions) against the harness. Part 3 kills a real app
// process in the middle of mount, delete, edit and rename, starts the app again on
// the same files, and checks that the health check explains it and the fix works.

const baseTest = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const childProcess = require('node:child_process');

const { buildHealthReport, INSTALL_RCLONE } = require('../lib/health');
const { buildManagedLine } = require('../lib/cronentries');
const { createApp, rcloneSkip } = require('./helpers/app-harness.cjs');

const test = (name, fn) => baseTest(name, { timeout: 60000 }, fn);
const rcloneTest = (name, fn) => baseTest(name, { skip: rcloneSkip, timeout: 60000 }, fn);
const plain = (value) => JSON.parse(JSON.stringify(value));
const row = (report, id) => report.rows.find(r => r.id === id);

// ---------------------------------------------------------------- part 1: fixtures

const healthy = {
    rclone: { status: 'ok', version: [1, 76, 0] },
    mountTools: { found: ['fusermount3'] },
    config: { path: '/home/u/.config/rclone/rclone.conf', state: 'ok', permissions: { mode: 0o100600, owned: true } },
    mounts: [{ remote: 'a', state: 'unmounted', mountPoint: '/run/user/1000/rclone-mounts/a' }],
    orphanDirs: { empty: [], nonEmpty: [] },
    cron: { status: 'ok', orphanManaged: [], unattributed: [] },
    legacy: { mounts: [], crons: [] },
    interrupted: [],
    leftovers: { dirs: [], killed: [] },
    unknown: []
};

test('a healthy system has no rows and nothing blocking', () => {
    assert.deepEqual(buildHealthReport(healthy), { rows: [], blocking: false, counts: {} });
});

test('rclone missing or too old: a blocking banner with install guidance', () => {
    for (const code of ['RCLONE_MISSING', 'RCLONE_TOO_OLD']) {
        const report = buildHealthReport({ ...healthy, rclone: { status: 'error', code, message: 'm' } });
        const r = row(report, 'rclone');
        assert.equal(report.blocking, true);
        assert.equal(r.severity, 'error');
        assert.deepEqual(r.actions, [{ kind: 'open-url', label: 'Install instructions', url: INSTALL_RCLONE }]);
    }
});

test('fusermount missing: mount actions disabled, with the reason', () => {
    const r = row(buildHealthReport({ ...healthy, mountTools: { found: [] } }), 'mount-tools');
    assert.equal(r.severity, 'warning');
    assert.match(r.detail, /mounting and unmounting are disabled.*fuse3/);
});

test('stale managed mounts: per remote, with Recover on the ones the user selects', () => {
    const r = row(buildHealthReport({ ...healthy, mounts: [{ remote: 'a', state: 'stale', mountPoint: '/m/a' }, { remote: 'b', state: 'mounted', mountPoint: '/m/b' }] }), 'stale-mounts');
    assert.deepEqual(r.items, [{ value: 'a', label: 'a (/m/a)', selectable: true }]);
    assert.deepEqual(r.actions, [{ kind: 'recover', label: 'Recover selected' }]);
});

test('a foreign mount at a managed path: a warning with no action', () => {
    const r = row(buildHealthReport({ ...healthy, mounts: [{ remote: 'a', state: 'foreign', message: 'tmpfs is mounted at /m/a', mountPoint: '/m/a' }] }), 'foreign-mounts');
    assert.equal(r.severity, 'warning');
    assert.deepEqual(r.actions, []);
    assert.equal(r.items[0].selectable, false);
});

test('orphan mount directories: empty ones can be removed, others are only listed', () => {
    const report = buildHealthReport({ ...healthy, orphanDirs: { empty: ['/m/gone'], nonEmpty: ['/m/full'] } });
    assert.deepEqual(row(report, 'orphan-dirs').actions, [{ kind: 'remove-orphan-dirs', label: 'Remove selected' }]);
    assert.deepEqual(row(report, 'orphan-dirs').items, [{ value: '/m/gone', label: '/m/gone', selectable: true }]);
    assert.deepEqual(row(report, 'orphan-dirs-nonempty').actions, []);
});

test('managed cron entries of missing remotes can be removed; hand-written ones are only shown', () => {
    const report = buildHealthReport({ ...healthy, cron: { status: 'ok', orphanManaged: [{ line: 'L1', remote: 'ghost' }], unattributed: ['L2'] } });
    assert.equal(row(report, 'orphan-cron').severity, 'warning');
    assert.deepEqual(row(report, 'orphan-cron').actions, [{ kind: 'remove-orphan-cron', label: 'Remove selected' }]);
    assert.equal(row(report, 'manual-cron').severity, 'info');
    assert.deepEqual(row(report, 'manual-cron').actions, []);
});

test('crontab unavailable is informational; a crontab error is unknown', () => {
    assert.equal(row(buildHealthReport({ ...healthy, cron: { status: 'unavailable', problem: 'denied' } }), 'cron-unavailable').severity, 'info');
    assert.equal(row(buildHealthReport({ ...healthy, cron: { status: 'error', problem: 'boom' } }), 'cron-unknown').severity, 'unknown');
});

test('a config readable by others: chmod offered only when it is ours', () => {
    const own = row(buildHealthReport({ ...healthy, config: { ...healthy.config, permissions: { mode: 0o100644, owned: true } } }), 'config-permissions');
    assert.deepEqual(own.actions, [{ kind: 'fix-permissions', label: 'Restrict to 0600' }]);
    assert.match(own.detail, /0644/);
    const foreign = row(buildHealthReport({ ...healthy, config: { ...healthy.config, permissions: { mode: 0o100640, owned: false } } }), 'config-permissions');
    assert.deepEqual(foreign.actions, []);
});

test('an encrypted config: a blocking banner with Unlock', () => {
    const report = buildHealthReport({ ...healthy, config: { ...healthy.config, state: 'locked' }, mounts: undefined, orphanDirs: undefined });
    assert.equal(report.blocking, true);
    assert.deepEqual(row(report, 'config-locked').actions, [{ kind: 'unlock', label: 'Unlock' }]);
});

test('legacy ~/mnt leftovers: a warning that opens the per-item cleanup', () => {
    const r = row(buildHealthReport({ ...healthy, legacy: { mounts: ['/home/u/mnt/x'], crons: ['l1', 'l2'] } }), 'legacy');
    assert.match(r.detail, /1 rclone mount.*2 old auto-mount/);
    assert.deepEqual(r.actions, [{ kind: 'legacy', label: 'Review' }]);
});

test('a check that failed is unknown with its reason and never hides the others', () => {
    const report = buildHealthReport({ ...healthy, mountTools: { found: [] }, mounts: { error: 'mountinfo: EACCES' }, unknown: [{ id: 'legacy', title: 'Legacy setup could not be checked', message: 'boom' }] });
    assert.deepEqual(report.rows.map(r => [r.id, r.severity]), [['mount-tools', 'warning'], ['mounts-unknown', 'unknown'], ['legacy', 'unknown']]);
});

test('an interrupted rename offers to keep either name; any interrupted operation can be dismissed', () => {
    const entry = { id: '9-1-1', channel: 'update_remote_with_plugin', remoteName: 'foo', newName: 'bar', startedAt: '2026-12-05T00:00:00Z' };
    const report = buildHealthReport({ ...healthy, interrupted: [{ entry, now: { inConfig: { foo: true, bar: true }, renamePending: true } }] });
    const r = row(report, 'interrupted:9-1-1');
    assert.equal(r.title, 'Renaming foo to bar was interrupted');
    assert.deepEqual(r.actions.map(a => a.action), ['finish_rename', 'undo_rename', 'dismiss']);
    assert.match(r.detail, /foo is in the config; bar is in the config/);
});

// ---------------------------------------------------------------- part 2: handlers

// A PATH with exactly the tools a test wants (plus rclone), so results do not depend on the host.
function appWithTools(t, tools, options = {}) {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'de-rclone-test-')));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const bin = path.join(dir, 'bin');
    fs.mkdirSync(bin);
    for (const tool of tools) fs.writeFileSync(path.join(bin, tool), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    fs.symlinkSync(childProcess.execFileSync('sh', ['-c', 'command -v rclone'], { encoding: 'utf8' }).trim(), path.join(bin, 'rclone'));
    // rclone's --password-command runs `echo` from PATH (tests that encrypt a config).
    fs.symlinkSync(['/usr/bin/echo', '/bin/echo'].find(p => fs.existsSync(p)), path.join(bin, 'echo'));
    return createApp(t, { ...options, dir, env: { PATH: bin } });
}

rcloneTest('a clean setup reports no problems', async t => {
    const app = appWithTools(t, ['fusermount3']);
    fs.chmodSync(app.configPath, 0o600);
    const report = await app.invoke('get_health');
    assert.deepEqual(plain(report.rows), []);
});

rcloneTest('without fusermount the health check says why mounting is disabled', async t => {
    const app = appWithTools(t, []);
    fs.chmodSync(app.configPath, 0o600);
    assert.ok(row(await app.invoke('get_health'), 'mount-tools'));
});

rcloneTest('stale and foreign mounts are listed; Recover from the panel releases the stale one', async t => {
    const app = appWithTools(t, ['fusermount3']);
    fs.chmodSync(app.configPath, 0o600);
    app.mount('foo', { stale: true });
    app.state.foreignMounts.push({ mountPoint: app.mountDir('prefixfoo'), fsType: 'tmpfs', source: 'tmpfs' });
    fs.mkdirSync(app.mountDir('prefixfoo'), { recursive: true });
    const report = await app.invoke('get_health');
    assert.deepEqual(plain(row(report, 'stale-mounts').items.map(i => i.value)), ['foo']);
    assert.deepEqual(plain(row(report, 'foreign-mounts').items.map(i => i.value)), ['prefixfoo']);
    assert.equal((await app.invoke('recover_mount', { remoteName: 'foo' })).success, true);
    assert.equal(row(await app.invoke('get_health'), 'stale-mounts'), undefined);
});

rcloneTest('orphan mount directories: only empty ones of missing remotes under the managed root are removed', async t => {
    const app = appWithTools(t, ['fusermount3']);
    fs.chmodSync(app.configPath, 0o600);
    const root = path.dirname(app.mountDir('x'));
    fs.mkdirSync(path.join(root, 'gone'), { recursive: true });
    fs.mkdirSync(path.join(root, 'full'));
    fs.writeFileSync(path.join(root, 'full', 'keep.txt'), 'data');
    fs.mkdirSync(app.mountDir('foo')); // belongs to a remote
    const report = await app.invoke('get_health');
    assert.deepEqual(plain(row(report, 'orphan-dirs').items.map(i => i.value)), [path.join(root, 'gone')]);
    assert.deepEqual(plain(row(report, 'orphan-dirs-nonempty').items.map(i => i.value)), [path.join(root, 'full')]);

    const outside = path.join(app.dir, 'outside');
    fs.mkdirSync(outside);
    const result = await app.invoke('remove_orphan_dirs', { paths: [path.join(root, 'gone'), path.join(root, 'full'), app.mountDir('foo'), outside] });
    assert.deepEqual(plain(result.results.map(r => [path.basename(r.path), r.ok])), [['gone', true], ['full', false], ['foo', false], ['outside', false]]);
    assert.match(result.results[2].error, /belongs to the remote foo/);
    assert.match(result.results[3].error, /not directly under/);
    assert.ok(fs.existsSync(path.join(root, 'full', 'keep.txt')));
    assert.ok(fs.existsSync(app.mountDir('foo')));
    assert.ok(fs.existsSync(outside));
});

rcloneTest('auto-mount lines of missing remotes: only the selected managed line is removed', async t => {
    const app = appWithTools(t, ['fusermount3']);
    fs.chmodSync(app.configPath, 0o600);
    const ghost = buildManagedLine({ remoteName: 'ghost', mountPoint: '/m/ghost', configPath: app.configPath });
    const fooLine = buildManagedLine({ remoteName: 'foo', mountPoint: '/m/foo', configPath: app.configPath });
    const manualGhost = '@reboot rclone mount ghost: /mnt/ghost --daemon';
    app.state.cron = `# my comment\n${ghost}\n${fooLine}\n${manualGhost}\n`;
    const report = await app.invoke('get_health');
    assert.deepEqual(plain(row(report, 'orphan-cron').items.map(i => i.value)), [ghost]);
    assert.deepEqual(plain(row(report, 'manual-cron').items.map(i => i.value)), [manualGhost]);

    const refused = await app.invoke('remove_orphan_cron', { lines: [ghost, fooLine] });
    assert.deepEqual([refused.success, refused.code], [false, 'CRON_LINE_NOT_ELIGIBLE']);
    assert.equal(app.cronWrites().length, 0, 'nothing written when any selected line is not eligible');

    assert.equal((await app.invoke('remove_orphan_cron', { lines: [ghost] })).success, true);
    assert.equal(app.state.cron, `# my comment\n${fooLine}\n${manualGhost}\n`);
});

rcloneTest('a config readable by others is reported and fixed on request', async t => {
    const app = appWithTools(t, ['fusermount3']);
    fs.chmodSync(app.configPath, 0o644);
    assert.ok(row(await app.invoke('get_health'), 'config-permissions'));
    const fixed = await app.invoke('fix_config_permissions');
    assert.equal(fixed.success, true, fixed.message);
    assert.equal(fs.statSync(app.configPath).mode & 0o777, 0o600);
    assert.equal(row(await app.invoke('get_health'), 'config-permissions'), undefined);
});

rcloneTest('an encrypted config blocks with Unlock, and the other checks still run', async t => {
    const app = appWithTools(t, []);
    fs.writeFileSync(app.configPath, '# Encrypted rclone configuration File\n\nRCLONE_ENCRYPT_V0:\nAAAA\n', { mode: 0o600 });
    fs.chmodSync(app.configPath, 0o600);
    const report = await app.invoke('get_health');
    assert.equal(report.blocking, true);
    assert.ok(row(report, 'config-locked'));
    assert.ok(row(report, 'mount-tools'), 'independent checks are not hidden');
});

rcloneTest('crontab denied is explained; an unreadable mount table is unknown, not fatal', async t => {
    const app = appWithTools(t, ['fusermount3']);
    fs.chmodSync(app.configPath, 0o600);
    app.state.cronMode = 'denied';
    app.state.mountinfoError = Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
    const report = await app.invoke('get_health');
    assert.match(row(report, 'cron-unavailable').detail, /denied/);
    assert.equal(row(report, 'mounts-unknown').severity, 'unknown');
});

rcloneTest('legacy ~/mnt leftovers are reported for review', async t => {
    const app = appWithTools(t, ['fusermount3']);
    fs.chmodSync(app.configPath, 0o600);
    app.state.cron = `@reboot rclone mount old: ${path.join(app.dir, 'mnt', 'old')} --daemon\n`;
    assert.ok(row(await app.invoke('get_health'), 'legacy'));
});

// ---------------------------------------------------------------- part 3: real crashes

const childScript = path.join(__dirname, 'helpers', 'crash-child.cjs');

// Runs the app in a child process, holds `scenario` mid-operation, and SIGKILLs it.
async function crashDuring(t, scenario, config) {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'de-rclone-test-')));
    t.after(() => {
        // Never leave a process of this test behind, whatever happened.
        childProcess.spawnSync('pkill', ['-KILL', '-f', dir]);
        fs.rmSync(dir, { recursive: true, force: true });
    });
    fs.mkdirSync(path.join(dir, 'config'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'config', 'rclone.conf'), config, { mode: 0o600 });
    const child = childProcess.spawn(process.execPath, [childScript, dir, scenario], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (d) => { stderr += d; });
    await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`child never got ready: ${stderr}`)), 20000);
        child.stdout.on('data', (d) => { if (String(d).includes('READY')) { clearTimeout(timer); resolve(); } });
        child.on('exit', (code) => { clearTimeout(timer); reject(new Error(`child exited ${code}: ${stderr}`)); });
    });
    child.removeAllListeners('exit');
    child.kill('SIGKILL');
    await new Promise((resolve) => child.once('exit', resolve));
    return dir;
}

const CRASH_CONFIG = '[foo]\ntype = sftp\nhost = foo.example\nuser = u\n\n[other]\ntype = sftp\nhost = o.example\nuser = u\n';

rcloneTest('killed mid-rename: the next start explains it, and either name can be kept', async t => {
    const dir = await crashDuring(t, 'rename', CRASH_CONFIG);
    const app = createApp(t, { dir, config: null });
    await app.startup();
    assert.deepEqual(Object.keys(app.dumpConfig()).sort(), ['bar', 'foo', 'other'], 'the crash left both names');

    const report = await app.invoke('get_health');
    assert.ok(row(report, 'leftover-rcd'), 'the rcd of the killed app was stopped');
    const r = report.rows.find(x => x.id.startsWith('interrupted:'));
    assert.equal(r.title, 'Renaming foo to bar was interrupted');
    assert.deepEqual(plain(r.actions.map(a => a.action)), ['finish_rename', 'undo_rename', 'dismiss']);

    const result = await app.invoke('resolve_interrupted', { id: r.actions[0].id, action: 'finish_rename' });
    assert.equal(result.success, true, result.message);
    assert.deepEqual(Object.keys(app.dumpConfig()).sort(), ['bar', 'other']);
    assert.equal(app.dumpConfig().bar.host, 'foo.example');
    const after = await app.invoke('get_health');
    assert.equal(after.rows.some(x => x.id.startsWith('interrupted:')), false, 'settled');
});

rcloneTest('killed mid-rename: keeping the old name removes the copy', async t => {
    const dir = await crashDuring(t, 'rename', CRASH_CONFIG);
    const app = createApp(t, { dir, config: null });
    await app.startup();
    const r = (await app.invoke('get_health')).rows.find(x => x.id.startsWith('interrupted:'));
    const result = await app.invoke('resolve_interrupted', { id: r.actions[1].id, action: 'undo_rename' });
    assert.equal(result.success, true, result.message);
    assert.deepEqual(Object.keys(app.dumpConfig()).sort(), ['foo', 'other']);
});

for (const [scenario, title, check] of [
    ['delete', 'Deleting foo was interrupted', (r) => assert.match(r.detail, /foo is in the config/)],
    ['edit', 'Editing foo was interrupted', (r) => assert.match(r.detail, /foo is in the config/)],
    ['mount', 'Mounting foo was interrupted', (r) => assert.match(r.detail, /mounted: No/)]
]) {
    rcloneTest(`killed mid-${scenario}: the next start explains it with the current state, and it can be dismissed`, async t => {
        const dir = await crashDuring(t, scenario, CRASH_CONFIG);
        const app = createApp(t, { dir, config: null });
        await app.startup();
        assert.deepEqual(Object.keys(app.dumpConfig()).sort(), ['foo', 'other'], 'config is the old one, never partial');
        const r = (await app.invoke('get_health')).rows.find(x => x.id.startsWith('interrupted:'));
        assert.equal(r.title, title);
        check(r);
        assert.deepEqual(plain(r.actions.map(a => a.action)), ['dismiss']);
        assert.equal((await app.invoke('resolve_interrupted', { id: r.actions[0].id, action: 'dismiss' })).success, true);
        assert.equal((await app.invoke('get_health')).rows.some(x => x.id.startsWith('interrupted:')), false);
        // And the operation itself works again.
        if (scenario === 'delete') assert.equal((await app.invoke('delete_remote', { remoteName: 'foo' })).success, true);
    });
}

rcloneTest('killed mid-rename: nothing is deleted once the two copies differ', async t => {
    const dir = await crashDuring(t, 'rename', CRASH_CONFIG);
    const app = createApp(t, { dir, config: null });
    await app.startup();
    app.runRclone(['--config', app.configPath, 'config', 'update', 'bar', 'host', 'changed.example']);
    const r = (await app.invoke('get_health')).rows.find(x => x.id.startsWith('interrupted:'));
    assert.deepEqual(plain(r.actions.map(a => a.action)), ['dismiss'], 'no keep-one choice for copies that differ');
    const result = await app.invoke('resolve_interrupted', { id: r.actions[0].id, action: 'finish_rename' });
    assert.deepEqual([result.success, result.code], [false, 'RENAME_STATE_CHANGED']);
    assert.deepEqual(Object.keys(app.dumpConfig()).sort(), ['bar', 'foo', 'other']);
});

// ---------------------------------------------------------------- review regressions

rcloneTest('a missing config never turns auto-mount lines or mount folders into orphans', async t => {
    const app = appWithTools(t, ['fusermount3']);
    const fooLine = buildManagedLine({ remoteName: 'foo', mountPoint: app.mountDir('foo'), configPath: app.configPath });
    app.state.cron = `${fooLine}\n`;
    fs.mkdirSync(app.mountDir('foo'), { recursive: true });
    const missing = path.join(app.dir, 'typo.conf');
    const report = await app.invoke('get_health', { configPathOpt: missing });
    assert.equal(row(report, 'orphan-cron'), undefined);
    assert.equal(row(report, 'orphan-dirs'), undefined);
    assert.ok(row(report, 'config-missing'));
    const refused = await app.invoke('remove_orphan_cron', { lines: [fooLine], configPathOpt: missing });
    assert.equal(refused.success, false);
    const dirs = await app.invoke('remove_orphan_dirs', { paths: [app.mountDir('foo')], configPathOpt: missing });
    assert.equal(dirs.success, false);
    assert.equal(app.state.cron, `${fooLine}\n`);
    assert.ok(fs.existsSync(app.mountDir('foo')));
});

rcloneTest('auto-mount lines of another config file are shown, never offered for removal', async t => {
    const app = appWithTools(t, ['fusermount3']);
    fs.chmodSync(app.configPath, 0o600);
    const other = buildManagedLine({ remoteName: 'work', mountPoint: app.mountDir('work'), configPath: path.join(app.dir, 'other.conf') });
    const mine = buildManagedLine({ remoteName: 'ghost', mountPoint: app.mountDir('ghost'), configPath: app.configPath });
    app.state.cron = `${other}\n${mine}\n`;
    const report = await app.invoke('get_health');
    assert.deepEqual(plain(row(report, 'orphan-cron').items.map(i => i.value)), [mine]);
    assert.deepEqual(plain(row(report, 'other-config-cron').items.map(i => [i.value, i.selectable])), [[other, false]]);
    const refused = await app.invoke('remove_orphan_cron', { lines: [other] });
    assert.deepEqual([refused.success, refused.code], [false, 'CRON_LINE_NOT_ELIGIBLE']);
    assert.equal(app.state.cron, `${other}\n${mine}\n`);
});

rcloneTest('a config rclone cannot decrypt with the password it has offers Unlock', async t => {
    const app = appWithTools(t, ['fusermount3']);
    try {
        app.runRclone(['--config', app.configPath, 'config', 'encryption', 'set', '--password-command', 'echo right'], { stdio: 'pipe' });
    } catch (e) {
        return t.skip(`this rclone cannot encrypt a config: ${String(e.stderr || e.message).split('\n')[0]}`);
    }
    assert.match(fs.readFileSync(app.configPath, 'utf8'), /RCLONE_ENCRYPT_V0:/, 'the fixture really is encrypted');
    // A wrong RCLONE_CONFIG_PASS in the user's environment.
    const wrong = createApp(t, { dir: app.dir, config: null, env: { PATH: app.env.PATH, RCLONE_CONFIG_PASS: 'wrong' } });
    const report = await wrong.invoke('get_health');
    assert.equal(report.blocking, true);
    assert.deepEqual(plain(row(report, 'config-locked').actions), [{ kind: 'unlock', label: 'Unlock' }]);
    assert.equal((await wrong.invoke('unlock_config', { password: 'right' })).success, true);
    assert.equal(row(await wrong.invoke('get_health'), 'config-locked'), undefined);
});

rcloneTest('an unencrypted backup beside an encrypted config is reported and can be deleted', async t => {
    const app = appWithTools(t, ['fusermount3']);
    assert.equal((await app.invoke('delete_remote', { remoteName: 'prefixfoo' })).success, true); // writes a plain backup
    try {
        app.runRclone(['--config', app.configPath, 'config', 'encryption', 'set', '--password-command', 'echo pw'], { stdio: 'pipe' });
    } catch (e) {
        return t.skip(`this rclone cannot encrypt a config: ${String(e.stderr || e.message).split('\n')[0]}`);
    }
    assert.match(fs.readFileSync(app.configPath, 'utf8'), /RCLONE_ENCRYPT_V0:/, 'the fixture really is encrypted');
    fs.chmodSync(app.configPath, 0o600);
    assert.equal((await app.invoke('unlock_config', { password: 'pw' })).success, true);
    const r = row(await app.invoke('get_health'), 'plain-backup');
    assert.deepEqual(plain(r.actions), [{ kind: 'delete-backup', label: 'Delete the backup' }]);
    assert.equal((await app.invoke('delete_config_backup')).success, true);
    assert.equal(fs.existsSync(`${app.configPath}.de_rclone.bak`), false);
    assert.equal(row(await app.invoke('get_health'), 'plain-backup'), undefined);
});
