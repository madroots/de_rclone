'use strict';

// Runs the real main.js inside a vm with faithful fakes for everything outside
// the process: the kernel mount table, crontab, fusermount/umount, and the rclone
// commands that touch the network or the kernel (mount, lsf).
//
// Config reads and writes go through a REAL `rclone rcd` (issue #6): rclone is the
// config authority, so faking it would test nothing. Tests that need it skip when
// rclone is missing or older than the app's minimum (see `rcloneSkip`). The real
// rclone runs with HOME / XDG_* inside the test directory, no RCLONE_* variables
// from the developer's environment, and an explicit --config in the test directory.
//
// ISOLATION: every filesystem write main.js (or the lib modules it injects `fs`
// into) performs is checked against the test's temp root and throws otherwise,
// so a test that forgets a config path can never touch the developer's real
// ~/.config/rclone/rclone.conf. Real rclone processes are only ever started with
// a --config inside the temp root.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const http = require('node:http');
const childProcess = require('node:child_process');
const { EventEmitter } = require('node:events');
const { createRequire } = require('node:module');
const { parseRcloneVersion, versionAtLeast, MIN_RCLONE_VERSION } = require('../../lib/rclonerc');

const root = path.resolve(__dirname, '..', '..');
const source = fs.readFileSync(path.join(root, 'main.js'), 'utf8');
const appRequire = createRequire(path.join(root, 'main.js'));

const DEFAULT_CONFIG = '[foo]\ntype = sftp\nhost = foo.example\npass = stored-secret\n\n[prefixfoo]\ntype = sftp\nhost = prefix.example\npass = keep-secret\n';

// Why config tests are skipped on this machine, or false when real rclone is usable.
const rcloneSkip = (() => {
    try {
        const out = childProcess.execFileSync('rclone', ['version'], { encoding: 'utf8', env: { PATH: process.env.PATH }, timeout: 10000 });
        const version = parseRcloneVersion(out);
        if (!version) return 'cannot read the rclone version';
        if (!versionAtLeast(version, MIN_RCLONE_VERSION)) return `rclone v${version.join('.')} is older than v${MIN_RCLONE_VERSION.join('.')}`;
        return false;
    } catch (e) {
        return `rclone not usable: ${e.code || e.message}`;
    }
})();

// The kernel escapes these four characters in mountinfo fields (proc(5)).
const escapeMountinfo = (value) => value
    .replace(/\\/g, '\\134').replace(/ /g, '\\040').replace(/\t/g, '\\011').replace(/\n/g, '\\012');

const noSuchTool = (tool) => Object.assign(new Error(`spawn ${tool} ENOENT`), { code: 'ENOENT' });
const exitError = (code, stderr) => ({ error: Object.assign(new Error('Command failed'), { code }), stdout: '', stderr });

// Exact messages: cronie / vixie-cron crontab.c.
const CRON_MESSAGES = {
    none: (user) => `no crontab for ${user}\n`,
    denied: (user) => `You (${user}) are not allowed to use this program (crontab)\nSee crontab(1) for more information\n`
};

// The developer's own rclone settings must never reach a test rclone.
function isolatedEnv(dir, runtimeDir) {
    const env = {};
    for (const [key, value] of Object.entries(process.env)) {
        if (!key.startsWith('RCLONE_')) env[key] = value;
    }
    return {
        ...env,
        HOME: dir,
        XDG_RUNTIME_DIR: runtimeDir,
        XDG_CONFIG_HOME: path.join(dir, 'xdg-config'),
        XDG_CACHE_HOME: path.join(dir, 'xdg-cache'),
        XDG_STATE_HOME: path.join(dir, 'xdg-state')
    };
}

// Options: `config` (null = leave the config alone), `dir` (reuse an existing test
// directory, e.g. to start the app again after a crash; it is not removed), and
// `env` (extra environment, e.g. a PATH with fake tools).
function createApp(t, { config = DEFAULT_CONFIG, dir: existingDir = null, env: extraEnv = {} } = {}) {
    const dir = existingDir || fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'de-rclone-test-')));
    const realChildren = [];
    t.after(() => {
        // Stop the app's rclone rcd (as on quit) and anything else real it started.
        const quit = appEvents.get('will-quit');
        if (quit) quit();
        for (const child of realChildren) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        if (!existingDir) fs.rmSync(dir, { recursive: true, force: true });
    });
    const runtimeDir = path.join(dir, 'runtime');
    fs.mkdirSync(runtimeDir, { recursive: true });
    const configPath = path.join(dir, 'config', 'rclone.conf');
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    if (config !== null) fs.writeFileSync(configPath, config);
    const env = { ...isolatedEnv(dir, runtimeDir), ...extraEnv };
    const state = {
        // null = the user has no crontab at all; a string = installed table.
        cron: '',
        // ok | denied | missing | error
        cronMode: 'ok',
        cronWriteError: null,
        mounts: new Map(),        // remote name -> { stale: boolean }
        foreignMounts: [],        // { mountPoint, fsType, source }
        mountinfoError: null,
        missingTools: new Set(['fusermount3']),
        toolFailures: {},         // tool name -> stderr; every call of the tool fails
        keepMountedAfterUnmount: false,
        mountBehavior: 'success', // success | fail | invisible
        onDump: null,
        mountGate: null,          // a promise a mount waits on before rclone "exits"
        lsfBehavior: 'ok',        // ok | fail | hang
        killed: [],               // signals sent to hung lsf children
        quitCalls: 0,
        calls: [],
        spawnEnvs: [],            // env passed to each fake spawn (rclone mount)
        realCalls: [],            // real rclone invocations (rcd, version, config dump)
        rcCalls: [],              // every rc request: { method, params }
        onRc: null                // (method, params) => maybe a promise; a rejection fails the request
    };
    const mountDir = (name) => path.join(runtimeDir, 'rclone-mounts', name);

    const guardedPaths = (...paths) => {
        for (const p of paths) {
            if (typeof p === 'number') continue; // an already-open (and already-guarded) file descriptor
            const resolved = path.resolve(String(p));
            if (resolved !== dir && !resolved.startsWith(dir + path.sep)) {
                throw new Error(`TEST ISOLATION: write outside the test directory: ${resolved}`);
            }
        }
    };
    const guardWrites = (real) => {
        const wrapped = { ...real };
        for (const name of ['writeFileSync', 'mkdirSync', 'rmdirSync', 'rmSync', 'unlinkSync', 'copyFileSync', 'symlinkSync', 'linkSync', 'appendFileSync', 'truncateSync', 'mkdtempSync', 'chmodSync', 'fchmodSync']) {
            wrapped[name] = (p, ...rest) => {
                guardedPaths(p);
                // state.fsFault(name, path) may return an error to inject (EPERM on chmod, ...).
                const fault = state.fsFault && state.fsFault(name, String(p));
                if (fault) throw fault;
                return real[name](p, ...rest);
            };
        }
        wrapped.renameSync = (from, to) => { guardedPaths(from, to); return real.renameSync(from, to); };
        wrapped.openSync = (p, flags, ...rest) => {
            if (typeof flags === 'string' && /[wax+]/.test(flags)) guardedPaths(p);
            return real.openSync(p, flags, ...rest);
        };
        wrapped.promises = {
            ...real.promises,
            readFile: async (file, ...rest) => {
                if (file === '/proc/self/mountinfo') {
                    if (state.mountinfoError) throw state.mountinfoError;
                    return mountinfoText();
                }
                return real.promises.readFile(file, ...rest);
            },
            stat: async (file, ...rest) => {
                for (const [name, info] of state.mounts) {
                    if (file === mountDir(name) && info.stale) {
                        throw Object.assign(new Error('Transport endpoint is not connected'), { code: 'ENOTCONN' });
                    }
                }
                return real.promises.stat(file, ...rest);
            }
        };
        return wrapped;
    };
    const guardedFs = guardWrites(fs);

    function mountinfoText() {
        let id = 100;
        const lines = [
            '22 1 0:21 / /proc rw,nosuid,nodev,noexec,relatime shared:12 - proc proc rw',
            '23 1 0:22 / /run rw,nosuid,nodev shared:5 - tmpfs tmpfs rw,mode=755'
        ];
        for (const [name, info] of state.mounts) {
            // rclone records the backend's fs string as the source (for an alias
            // remote that is the underlying path, not "name:"), so tests use that.
            const source = info.source ?? `/srv/backend/${name}`;
            lines.push(`${id++} 23 0:${id} / ${escapeMountinfo(mountDir(name))} rw,nosuid,nodev,relatime shared:${id} - fuse.rclone ${escapeMountinfo(source)} rw,user_id=1000,group_id=1000`);
        }
        for (const m of state.foreignMounts) {
            lines.push(`${id++} 23 0:${id} / ${escapeMountinfo(m.mountPoint)} rw,relatime - ${m.fsType} ${escapeMountinfo(m.source)} rw`);
        }
        return lines.join('\n') + '\n';
    }

    // Real rclone, only ever with a config inside the test directory.
    const assertConfigInside = (args) => {
        const i = args.indexOf('--config');
        if (i === -1) throw new Error(`TEST ISOLATION: rclone without --config: ${args.join(' ')}`);
        guardedPaths(args[i + 1]);
    };
    // Only the password of an unlocked config may pass from the app's env to rclone.
    const pickRclonePass = (appEnv) => (appEnv && appEnv.RCLONE_CONFIG_PASS !== undefined ? { RCLONE_CONFIG_PASS: appEnv.RCLONE_CONFIG_PASS } : {});
    function realExecFile(file, args, options, callback) {
        if (args[0] !== 'version') assertConfigInside(args);
        state.realCalls.push([file, ...args]);
        return childProcess.execFile(file, args, { ...options, env: { ...env, ...pickRclonePass(options.env) } }, callback);
    }

    function cronRead() {
        if (state.cronMode === 'missing') return { error: noSuchTool('crontab') };
        if (state.cronMode === 'denied') return exitError(1, CRON_MESSAGES.denied('tester'));
        if (state.cronMode === 'error') return exitError(1, 'crontab: temporary failure in the cron spool\n');
        if (state.cron === null) return exitError(1, CRON_MESSAGES.none('tester'));
        return { stdout: state.cron, stderr: '' };
    }

    function execFile(file, args, options, callback) {
        if (typeof options === 'function') { callback = options; options = {}; }
        if (file === 'rclone' && (args[0] === 'version' || args.includes('config'))) {
            return realExecFile(file, args, options, callback);
        }
        state.calls.push([file, ...args]);
        const done = (error, stdout = '', stderr = '') => queueMicrotask(() => callback(error, stdout, stderr));
        const child = { stdin: null };

        if (state.missingTools.has(file) && file !== 'crontab') {
            done(noSuchTool(file));
            return child;
        }
        if (state.toolFailures[file]) {
            done(Object.assign(new Error('Command failed'), { code: 1 }), '', state.toolFailures[file]);
            return child;
        }

        if (file === 'crontab' && args[0] === '-l') {
            const r = cronRead();
            done(r.error || null, r.stdout || '', r.stderr || '');
        } else if (file === 'crontab' && args[0] === '-') {
            // `crontab -` reads the new table from stdin.
            const chunks = [];
            child.stdin = {
                write: (data) => { chunks.push(String(data)); return true; },
                end: (data) => {
                    if (data !== undefined) chunks.push(String(data));
                    if (state.cronMode === 'denied') return done(...Object.values(exitError(1, CRON_MESSAGES.denied('tester'))));
                    if (state.cronMode === 'missing') return done(noSuchTool('crontab'));
                    if (state.cronWriteError) return done(Object.assign(new Error('Command failed'), { code: 1 }), '', state.cronWriteError);
                    // cronIgnoresWrites models a crontab that exits 0 but installs nothing.
                    if (!state.cronIgnoresWrites) state.cron = chunks.join('');
                    done(null, '', '');
                },
                on() {}, once() {}, emit() {}
            };
        } else if (file === 'fusermount' || file === 'fusermount3' || file === 'umount') {
            const target = args[args.length - 1];
            // Models a mount that only a lazy unmount (-uz) can release.
            if (state.requireLazy && !args.includes('-uz')) {
                done(Object.assign(new Error('Command failed'), { code: 1 }), '', `${file}: failed to unmount ${target}: Device or resource busy\n`);
                return child;
            }
            const entry = [...state.mounts.keys()].find(name => mountDir(name) === target);
            if (entry !== undefined && !state.keepMountedAfterUnmount) state.mounts.delete(entry);
            if (!state.keepMountedAfterUnmount) state.foreignMounts = state.foreignMounts.filter(m => m.mountPoint !== target);
            done(null);
        } else if (file === 'rclone' && args[0] === 'lsf') {
            // lsfBehavior: 'ok' | 'fail' | 'hang' (until the child is killed, like a stuck network)
            if (state.lsfBehavior === 'hang') {
                child.kill = (signal) => {
                    state.killed.push(signal);
                    done(Object.assign(new Error('Command failed'), { killed: true, signal, code: null }));
                };
            } else if (state.lsfBehavior === 'fail') {
                done(Object.assign(new Error('Command failed'), { code: 1 }), '', 'Failed to create file system: nope\n');
            } else {
                done(null, 'a/\n', '');
            }
        } else {
            throw new Error(`Unexpected external command: ${file} ${args.join(' ')}`);
        }
        return child;
    }

    function spawn(file, args, options = {}) {
        if (file === 'rclone' && args[0] === 'rcd') {
            assertConfigInside(args);
            state.realCalls.push([file, ...args]);
            const child = childProcess.spawn(file, args, { ...options, env: { ...env, ...pickRclonePass(options.env) } });
            realChildren.push(child);
            return child;
        }
        state.calls.push([file, ...args]);
        state.spawnEnvs.push(options.env || null);
        const child = new EventEmitter();
        child.stderr = Object.assign(new EventEmitter(), { destroy() {} });
        child.unref = () => {};
        const afterGate = async () => {
            if (state.mountGate) await state.mountGate; // lets a test hold a mount open
        };
        setImmediate(async () => {
            await afterGate();
            if (state.mountBehavior === 'fail') {
                child.stderr.emit('data', Buffer.from('Failed to create file system for "x:": boom'));
                child.emit('exit', 1, null);
                return;
            }
            if (state.mountBehavior === 'success') state.mounts.set(args[1].slice(0, -1), { stale: false });
            child.emit('exit', 0, null);
        });
        return child;
    }

    // Every rc request is recorded, and a test can hold or fail one (state.onRc).
    const httpHooked = {
        request(options, callback) {
            const req = http.request(options, callback);
            const end = req.end.bind(req);
            req.end = (body) => {
                const method = String(options.path).replace(/^\//, '');
                const params = body ? JSON.parse(body) : {};
                state.rcCalls.push({ method, params });
                Promise.resolve()
                    .then(() => (state.onRc ? state.onRc(method, params) : undefined))
                    .then(() => end(body), (e) => req.destroy(e));
                return req;
            };
            return req;
        }
    };

    const handlers = new Map();
    const appEvents = new Map();
    let onReady = null;
    class BrowserWindow {
        static getAllWindows() { return []; }
        constructor() { this.webContents = { on() {}, setWindowOpenHandler() {} }; }
        setMenu() {}
        loadFile() {}
    }
    vm.runInNewContext(source, {
        require(name) {
            if (name === 'electron') return {
                app: { whenReady: () => ({ then(fn) { onReady = fn; } }), on: (event, fn) => appEvents.set(event, fn), quit() { state.quitCalls++; } },
                ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) },
                BrowserWindow
            };
            if (name === 'child_process') return { execFile, spawn };
            if (name === 'fs') return guardedFs;
            if (name === 'http') return httpHooked;
            if (name === 'os') return { ...os, homedir: () => dir, tmpdir: () => dir };
            return appRequire(name);
        },
        __dirname: root,
        process: { ...process, env },
        console, setInterval, clearInterval, setTimeout, clearTimeout
    }, { filename: path.join(root, 'main.js') });

    // What real rclone sees in the config (the authority), with an optional password.
    const dumpConfig = ({ password } = {}) => JSON.parse(childProcess.execFileSync('rclone', ['--config', configPath, '--ask-password=false', 'config', 'dump'], {
        encoding: 'utf8', env: { ...env, ...(password === undefined ? {} : { RCLONE_CONFIG_PASS: password }) }, timeout: 20000
    }));
    // Runs real rclone in the isolated environment (e.g. to encrypt the test config).
    const runRclone = (args, options = {}) => childProcess.execFileSync('rclone', args, { encoding: 'utf8', env, timeout: 20000, ...options });

    return {
        dir, state, configPath, mountDir, env, dumpConfig, runRclone,
        readConfig: () => fs.readFileSync(configPath, 'utf8'),
        // The app's rclone rcd processes started so far.
        rcdProcesses: () => realChildren.filter(child => child.spawnargs.includes('rcd')),
        // Runs what the app does once Electron is ready (startup cleanup, window).
        startup: () => onReady(),
        invoke: (name, options = {}) => handlers.get(name)(null, { configPathOpt: configPath, ...options }),
        // For handlers whose argument is the data itself (not an options object).
        invokeRaw: (name, data) => handlers.get(name)(null, data),
        appEvents,
        // A healthy rclone mount of `name`, with its managed directory in place.
        mount(name, { stale = false } = {}) {
            fs.mkdirSync(mountDir(name), { recursive: true });
            state.mounts.set(name, { stale });
        },
        calls: (file) => state.calls.filter(call => call[0] === file),
        // Every external command, fake or real, for argv assertions.
        allCalls: () => [...state.calls, ...state.realCalls],
        cronWrites: () => state.calls.filter(call => call[0] === 'crontab' && call[1] === '-')
    };
}

module.exports = { createApp, DEFAULT_CONFIG, CRON_MESSAGES, rcloneSkip };
