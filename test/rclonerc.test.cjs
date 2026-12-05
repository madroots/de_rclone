'use strict';

// lib/rclonerc.js: the private rclone rcd that owns every config read and write.
// Version parsing is pure; everything else runs a REAL rclone rcd in a temp
// directory (skipped when rclone is missing or too old).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const childProcess = require('node:child_process');

const { createRcloneConfig, parseRcloneVersion, versionAtLeast, MIN_RCLONE_VERSION, SOCKET_DIR_PREFIX } = require('../lib/rclonerc');
const { rcloneSkip } = require('./helpers/app-harness.cjs');

function tmpDir(t) {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'de-rclone-test-')));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
}

function isolatedEnv(dir) {
    const env = {};
    for (const [key, value] of Object.entries(process.env)) if (!key.startsWith('RCLONE_')) env[key] = value;
    return { ...env, HOME: dir, XDG_CONFIG_HOME: path.join(dir, 'xdg'), XDG_CACHE_HOME: path.join(dir, 'cache') };
}

// A real authority in `dir`, with every spawn recorded (argv and env).
function makeAuthority(t, dir, overrides = {}) {
    const spawns = [];
    const sockets = path.join(dir, 'run');
    fs.mkdirSync(sockets, { recursive: true });
    const rc = createRcloneConfig({
        spawn: (file, args, options) => {
            const child = childProcess.spawn(file, args, options);
            spawns.push({ file, args, env: options.env, child });
            return child;
        },
        execFile: childProcess.execFile,
        http,
        fsImpl: fs,
        socketParent: () => sockets,
        env: isolatedEnv(dir),
        ...overrides
    });
    t.after(() => {
        rc.stop();
        for (const s of spawns) if (s.child.exitCode === null && s.child.signalCode === null) s.child.kill('SIGKILL');
    });
    return { rc, spawns, sockets };
}

const waitExit = (child) => (child.exitCode !== null || child.signalCode !== null)
    ? Promise.resolve()
    : new Promise((resolve) => child.once('exit', resolve));

// ---------------------------------------------------------------- version

test('parseRcloneVersion reads release, beta and dev builds, and refuses anything else', () => {
    assert.deepEqual(parseRcloneVersion('rclone v1.76.0\n- os/version: x\n'), [1, 76, 0]);
    assert.deepEqual(parseRcloneVersion('rclone v1.77.0-DEV\n'), [1, 77, 0]);
    assert.deepEqual(parseRcloneVersion('rclone v1.68.2-beta.8250.f2c0e4a.fix\n'), [1, 68, 2]);
    assert.equal(parseRcloneVersion('rclone version unknown'), null);
    assert.equal(parseRcloneVersion(''), null);
});

test('versionAtLeast compares numerically, component by component', () => {
    assert.equal(versionAtLeast([1, 61, 0], MIN_RCLONE_VERSION), true);
    assert.equal(versionAtLeast([1, 60, 1], MIN_RCLONE_VERSION), false);
    assert.equal(versionAtLeast([1, 100, 0], [1, 61, 0]), true);
    assert.equal(versionAtLeast([2, 0, 0], [1, 61, 0]), true);
    assert.equal(versionAtLeast([0, 99, 99], [1, 0, 0]), false);
});

function fakeVersion(answer) {
    let calls = 0;
    const execFile = (file, args, options, callback) => {
        calls++;
        const r = answer();
        queueMicrotask(() => callback(r.error || null, r.stdout || '', r.stderr || ''));
    };
    return { execFile, calls: () => calls };
}

const noSpawn = () => { throw new Error('rcd must not start'); };

test('an rclone older than the minimum is refused with install guidance before any rcd starts', async (t) => {
    const dir = tmpDir(t);
    const v = fakeVersion(() => ({ stdout: 'rclone v1.60.1\n' }));
    const rc = createRcloneConfig({ spawn: noSpawn, execFile: v.execFile, http, fsImpl: fs, socketParent: () => dir, env: {} });
    await assert.rejects(rc.call(path.join(dir, 'c.conf'), 'config/dump', {}), (e) => e.code === 'RCLONE_TOO_OLD' && /v1\.60\.1.*v1\.61\.0.*rclone\.org\/install/.test(e.message));
    assert.deepEqual(fs.readdirSync(dir), [], 'no socket directory created');
});

test('a missing rclone is RCLONE_MISSING, and the check runs again once rclone appears', async (t) => {
    const dir = tmpDir(t);
    let installed = false;
    const v = fakeVersion(() => (installed ? { stdout: 'rclone v1.61.0\n' } : { error: Object.assign(new Error('spawn rclone ENOENT'), { code: 'ENOENT' }) }));
    const rc = createRcloneConfig({ spawn: noSpawn, execFile: v.execFile, http, fsImpl: fs, socketParent: () => dir, env: {} });
    await assert.rejects(rc.checkVersion(), { code: 'RCLONE_MISSING' });
    installed = true;
    assert.deepEqual(await rc.checkVersion(), [1, 61, 0]);
    assert.deepEqual(await rc.checkVersion(), [1, 61, 0]);
    assert.equal(v.calls(), 2, 'a good answer is cached, a failure is not');
});

test('an encrypted config without a password is CONFIG_ENCRYPTED before anything is started', async (t) => {
    const dir = tmpDir(t);
    const config = path.join(dir, 'c.conf');
    fs.writeFileSync(config, '# Encrypted rclone configuration File\n\nRCLONE_ENCRYPT_V0:\nAAAA\n');
    const v = fakeVersion(() => ({ stdout: 'rclone v1.76.0\n' }));
    const rc = createRcloneConfig({ spawn: noSpawn, execFile: v.execFile, http, fsImpl: fs, socketParent: () => dir, env: {} });
    await assert.rejects(rc.call(config, 'config/dump', {}), { code: 'CONFIG_ENCRYPTED' });
    assert.equal(rc.isEncrypted(config), true);
    assert.equal(v.calls(), 0);
});

// ---------------------------------------------------------------- real rcd

test('rcd listens on a socket in a private 0700 directory, never on TCP, and is stopped with its directory', { skip: rcloneSkip }, async (t) => {
    const dir = tmpDir(t);
    const config = path.join(dir, 'c.conf');
    fs.writeFileSync(config, '[a]\ntype = local\n');
    const { rc, spawns, sockets } = makeAuthority(t, dir);
    assert.deepEqual(await rc.call(config, 'config/dump', {}), { a: { type: 'local' } });

    assert.equal(spawns.length, 1);
    const { args } = spawns[0];
    const addr = args[args.indexOf('--rc-addr') + 1];
    assert.match(addr, /^unix:\/\//);
    const socketDir = path.dirname(addr.slice('unix://'.length));
    assert.equal(path.dirname(socketDir), sockets);
    assert.ok(path.basename(socketDir).startsWith(SOCKET_DIR_PREFIX));
    assert.equal(fs.statSync(socketDir).mode & 0o777, 0o700);
    assert.equal(fs.readFileSync(path.join(socketDir, 'owner'), 'utf8').trim(), String(process.pid));
    assert.ok(args.includes('--ask-password=false'));
    assert.equal(args[args.indexOf('--config') + 1], config);

    rc.stop();
    await waitExit(spawns[0].child);
    assert.equal(fs.existsSync(socketDir), false);
});

test('a daemon that died is restarted on the next call; a request that never reached it is retried once', { skip: rcloneSkip }, async (t) => {
    const dir = tmpDir(t);
    const config = path.join(dir, 'c.conf');
    fs.writeFileSync(config, '[a]\ntype = local\n');
    const { rc, spawns } = makeAuthority(t, dir);
    await rc.call(config, 'config/dump', {});
    spawns[0].child.kill('SIGKILL');
    await waitExit(spawns[0].child);
    assert.deepEqual(await rc.call(config, 'config/get', { name: 'a' }), { type: 'local' });
    assert.equal(spawns.length, 2);
});

test('switching to another config path restarts rcd on that file', { skip: rcloneSkip }, async (t) => {
    const dir = tmpDir(t);
    const one = path.join(dir, 'one.conf');
    const two = path.join(dir, 'two.conf');
    fs.writeFileSync(one, '[one]\ntype = local\n');
    fs.writeFileSync(two, '[two]\ntype = local\n');
    const { rc, spawns } = makeAuthority(t, dir);
    assert.deepEqual(Object.keys(await rc.call(one, 'config/dump', {})), ['one']);
    assert.deepEqual(Object.keys(await rc.call(two, 'config/dump', {})), ['two']);
    await waitExit(spawns[0].child);
    assert.equal(spawns.length, 2);
});

test('concurrent first calls start exactly one daemon', { skip: rcloneSkip }, async (t) => {
    const dir = tmpDir(t);
    const config = path.join(dir, 'c.conf');
    fs.writeFileSync(config, '[a]\ntype = local\n');
    const { rc, spawns } = makeAuthority(t, dir);
    await Promise.all([1, 2, 3, 4].map(() => rc.call(config, 'config/dump', {})));
    assert.equal(spawns.length, 1);
});

test('an unparsable config is CONFIG_INVALID from rcd and from the on-disk check', { skip: rcloneSkip }, async (t) => {
    const dir = tmpDir(t);
    const config = path.join(dir, 'c.conf');
    fs.writeFileSync(config, '[a]\ntype = local\nthis is not a key value line\n');
    const { rc } = makeAuthority(t, dir);
    await assert.rejects(rc.call(config, 'config/dump', {}), (e) => e.code === 'CONFIG_INVALID' && /could not parse line/.test(e.message));
    await assert.rejects(rc.assertParsesOnDisk(config), (e) => e.code === 'CONFIG_INVALID' && /could not parse line/.test(e.message));
    await rc.assertParsesOnDisk(path.join(dir, 'missing.conf')); // nothing to check yet
});

test('cleanupStale stops the rcd of a crashed app, and leaves a live instance alone', { skip: rcloneSkip }, async (t) => {
    const dir = tmpDir(t);
    const config = path.join(dir, 'c.conf');
    fs.writeFileSync(config, '[a]\ntype = local\n');
    // pid_max is at most 2^22, so this owner can never be alive.
    const crashed = makeAuthority(t, dir, { ownerPid: 2 ** 22 + 1 });
    await crashed.rc.call(config, 'config/dump', {});
    const live = makeAuthority(t, dir, { ownerPid: process.ppid });
    await live.rc.call(config, 'config/dump', {});
    const [crashedDir, liveDir] = [crashed, live].map(({ spawns }) => path.dirname(spawns[0].args[spawns[0].args.indexOf('--rc-addr') + 1].slice('unix://'.length)));

    const me = makeAuthority(t, dir);
    const result = await me.rc.cleanupStale();
    assert.deepEqual(result.dirs, [crashedDir]);
    assert.deepEqual(result.killed, [crashed.spawns[0].child.pid]);
    await waitExit(crashed.spawns[0].child);
    assert.equal(fs.existsSync(crashedDir), false);
    assert.equal(fs.existsSync(liveDir), true);
    assert.equal(live.spawns[0].child.exitCode, null, 'the live instance keeps running');
    assert.deepEqual(await live.rc.call(config, 'config/get', { name: 'a' }), { type: 'local' });
});

test('an encrypted config: wrong password refused, right password unlocks; it only ever travels in the environment', { skip: rcloneSkip }, async (t) => {
    const dir = tmpDir(t);
    const config = path.join(dir, 'c.conf');
    fs.writeFileSync(config, '[a]\ntype = local\n');
    try {
        childProcess.execFileSync('rclone', ['--config', config, 'config', 'encryption', 'set', '--password-command', 'echo pw-Ünï $x'], { env: isolatedEnv(dir), stdio: 'pipe' });
    } catch (e) {
        t.skip(`this rclone cannot encrypt a config: ${String(e.stderr || e.message).split('\n')[0]}`);
        return;
    }
    const { rc, spawns } = makeAuthority(t, dir);
    await assert.rejects(rc.call(config, 'config/dump', {}), { code: 'CONFIG_ENCRYPTED' });
    await assert.rejects(rc.unlock(config, 'wrong'), { code: 'CONFIG_WRONG_PASSWORD' });
    assert.equal(rc.isUnlocked(config), false);
    assert.equal(rc.envFor(config), null);
    await rc.unlock(config, 'pw-Ünï $x');
    assert.deepEqual(await rc.call(config, 'config/dump', {}), { a: { type: 'local' } });
    assert.deepEqual(rc.envFor(config), { RCLONE_CONFIG_PASS: 'pw-Ünï $x' });
    for (const s of spawns) {
        assert.ok(!s.args.some(arg => arg.includes('pw-Ünï') || arg.includes('wrong')), `password in argv: ${s.args.join(' ')}`);
    }
    assert.equal(spawns[spawns.length - 1].env.RCLONE_CONFIG_PASS, 'pw-Ünï $x');
});

test('the user\'s RCLONE_* settings never reach the private rcd: no debug logs of secrets, no basic auth', { skip: rcloneSkip }, async (t) => {
    const dir = tmpDir(t);
    const config = path.join(dir, 'c.conf');
    const log = path.join(dir, 'rclone.log');
    fs.writeFileSync(config, '');
    const env = { ...isolatedEnv(dir), RCLONE_LOG_LEVEL: 'DEBUG', RCLONE_LOG_FILE: log, RCLONE_RC_USER: 'u', RCLONE_RC_PASS: 'p', RCLONE_CONFIG_PASS: 'kept' };
    const { rc, spawns } = makeAuthority(t, dir, { env });
    await rc.call(config, 'config/create', { name: 'x', type: 'sftp', parameters: { host: 'h', pass: 'PLAIN-SECRET-1' }, opt: { obscure: true, nonInteractive: true } });
    const childEnv = spawns[0].env;
    assert.equal(childEnv.RCLONE_RC_USER, undefined);
    assert.equal(childEnv.RCLONE_LOG_LEVEL, undefined);
    assert.equal(childEnv.RCLONE_LOG_FILE, undefined);
    assert.equal(childEnv.RCLONE_CONFIG_PASS, 'kept', 'the config password is the one variable passed on');
    assert.ok(!fs.existsSync(log) || !fs.readFileSync(log, 'utf8').includes('PLAIN-SECRET-1'));
});

test('quitting while rcd is still starting leaves no rcd behind', { skip: rcloneSkip }, async (t) => {
    const dir = tmpDir(t);
    const config = path.join(dir, 'c.conf');
    fs.writeFileSync(config, '[a]\ntype = local\n');
    const { rc, spawns } = makeAuthority(t, dir);
    const pending = rc.call(config, 'config/dump', {});
    while (spawns.length === 0) await new Promise(r => setTimeout(r, 5));
    rc.stop();
    await assert.rejects(pending);
    await waitExit(spawns[0].child);
});

test('cleanupStale leaves a socket directory without owner alone while it is new, and removes an old one', { skip: rcloneSkip }, async (t) => {
    const dir = tmpDir(t);
    const { rc, sockets } = makeAuthority(t, dir);
    const young = path.join(sockets, `${SOCKET_DIR_PREFIX}young`);
    const old = path.join(sockets, `${SOCKET_DIR_PREFIX}old`);
    fs.mkdirSync(young, { mode: 0o700 });
    fs.mkdirSync(old, { mode: 0o700 });
    const past = (Date.now() - 60000) / 1000;
    fs.utimesSync(old, past, past);
    fs.symlinkSync(old, path.join(sockets, `${SOCKET_DIR_PREFIX}link`));
    const result = await rc.cleanupStale();
    assert.deepEqual(result.dirs, [old]);
    assert.ok(fs.existsSync(young), 'another instance may be starting there right now');
    assert.ok(fs.lstatSync(path.join(sockets, `${SOCKET_DIR_PREFIX}link`)).isSymbolicLink(), 'links are never followed or removed');
});
