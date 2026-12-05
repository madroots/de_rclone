'use strict';

// rclone is the only reader and writer of rclone.conf (issue #6).
//
// A private `rclone rcd` serves rclone's remote-control API on a unix socket inside a
// mkdtemp directory (mode 0700; rclone itself creates the socket 0755, so the directory
// is what keeps other users out). Config reads and writes are rc calls
// (config/dump, config/get, config/create, config/update, config/delete, core/obscure),
// so rclone does the parsing, obscuring, encryption and its own atomic save, and no
// secret ever appears on a command line: secrets travel in the request body, and the
// password of an encrypted config only in the child's environment (RCLONE_CONFIG_PASS,
// readable by the same user only).
//
// One daemon serves one config path; switching paths restarts it. A daemon that died
// is restarted on the next call. All I/O is injected (spawn, execFile, http, fs).

const path = require('path');
const { AppError } = require('./errors');
const { detectConfigFormat } = require('./configfile');

// Unix sockets for rc arrived in rclone v1.61.0 ("serve http: Support unix sockets").
const MIN_RCLONE_VERSION = [1, 61, 0];
const SOCKET_DIR_PREFIX = 'de_rclone-rc-';
const START_TIMEOUT_MS = 15000;
const CALL_TIMEOUT_MS = 30000;
const STDERR_LIMIT = 4096;
// Connection errors that prove the request never reached rclone, so retrying is safe.
const NOT_SENT = new Set(['ECONNREFUSED', 'ENOENT']);
const ENCRYPTED_MESSAGE = 'Your rclone config is encrypted. Unlock it with its password to list or change remotes.';

/** @returns {number[]|null} [major, minor, patch] from `rclone version` output. */
function parseRcloneVersion(stdout) {
    const m = /^rclone v(\d+)\.(\d+)\.(\d+)/m.exec(String(stdout || ''));
    return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

function versionAtLeast(version, minimum) {
    for (let i = 0; i < minimum.length; i++) {
        if (version[i] !== minimum[i]) return version[i] > minimum[i];
    }
    return true;
}

const formatVersion = (v) => `v${v.join('.')}`;

// rclone log lines start with "2026/12/05 00:46:15 CRITICAL : "; keep the message only.
function lastLogMessage(stderr) {
    const lines = String(stderr || '').trim().split('\n').filter(Boolean);
    const last = lines[lines.length - 1] || '';
    return last.replace(/^\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}:\d{2} [A-Z]+\s*: /, '').trim();
}

/**
 * @param {object} deps
 * @param {Function} deps.spawn child_process.spawn
 * @param {Function} deps.execFile child_process.execFile
 * @param {object} deps.http node:http (request with socketPath)
 * @param {object} deps.fsImpl node:fs
 * @param {() => string} deps.socketParent directory that receives the private socket directory
 * @param {object} deps.env environment for rclone children
 * @param {string} [deps.rclone] binary name
 * @param {number} [deps.ownerPid] pid recorded as the owner of the socket directories
 * @param {(pid: number, signal: string) => void} [deps.kill] process.kill
 * @param {number|null} [deps.uid] the user's uid; only their socket directories are cleaned up
 */
function createRcloneConfig({ spawn, execFile, http, fsImpl, socketParent, env, rclone = 'rclone', ownerPid = process.pid, kill = (pid, signal) => process.kill(pid, signal), uid = process.getuid ? process.getuid() : null }) {
    let daemon = null;          // { configPath, password, child, dir, socket, exited, stderr, sawFile }
    let starting = null;        // Promise<daemon> while a start is in flight
    let startingDaemon = null;  // the daemon of that start, until it is ready
    let shutDown = false;       // stop() was called (the app is quitting)

    // The user's RCLONE_* variables are flags for every rclone process. For the private
    // rcd and the parse check they could log request bodies with plain-text secrets
    // (RCLONE_LOG_LEVEL=DEBUG plus RCLONE_LOG_FILE) or demand basic auth
    // (RCLONE_RC_USER), so only the config password is passed on.
    const baseEnv = Object.fromEntries(Object.entries(env).filter(([key]) => !key.startsWith('RCLONE_') || key === 'RCLONE_CONFIG_PASS'));
    let versionCheck = null;    // Promise<number[]>, once per session
    const passwords = new Map(); // config path -> password of an encrypted config (memory only)

    function execRclone(args, options = {}) {
        return new Promise((resolve, reject) => {
            execFile(rclone, args, { timeout: CALL_TIMEOUT_MS, killSignal: 'SIGKILL', maxBuffer: 32 * 1024 * 1024, ...options }, (error, stdout, stderr) => {
                if (error) reject(Object.assign(error, { stdout, stderr }));
                else resolve({ stdout, stderr });
            });
        });
    }

    function checkVersion() {
        if (!versionCheck) {
            versionCheck = execRclone(['version'], { env: baseEnv, timeout: 10000 }).then(({ stdout }) => {
                const version = parseRcloneVersion(stdout);
                if (!version) throw new AppError('RCLONE_VERSION_UNKNOWN', `Could not read the rclone version from: ${String(stdout).split('\n')[0]}`);
                if (!versionAtLeast(version, MIN_RCLONE_VERSION)) {
                    throw new AppError('RCLONE_TOO_OLD', `rclone ${formatVersion(version)} is too old; de_rclone needs ${formatVersion(MIN_RCLONE_VERSION)} or newer. Install a current rclone from https://rclone.org/install/`);
                }
                return version;
            }, (e) => {
                if (e.code === 'ENOENT') throw new AppError('RCLONE_MISSING', 'rclone is not installed or not on PATH. Install it from https://rclone.org/install/');
                throw new AppError('RCLONE_VERSION_UNKNOWN', `rclone version failed: ${lastLogMessage(e.stderr) || e.message}`);
            });
            // A missing or old rclone may be fixed while the app runs; check again next time.
            versionCheck.catch(() => { versionCheck = null; });
        }
        return versionCheck;
    }

    // rclone is always given the real file: older rclone (v1.61) replaces a symlinked
    // config with a regular file when it saves, which would cut the user's link.
    function canonical(configPath) {
        const resolved = path.resolve(configPath);
        try {
            return fsImpl.realpathSync(resolved);
        } catch {
            return resolved; // not created yet: rclone creates it at this path
        }
    }

    function childEnv(password) {
        if (password === undefined) return baseEnv;
        return { ...baseEnv, RCLONE_CONFIG_PASS: password };
    }

    function post(socket, method, params, timeoutMs = CALL_TIMEOUT_MS) {
        return new Promise((resolve, reject) => {
            const body = JSON.stringify(params || {});
            const req = http.request({
                socketPath: socket,
                path: `/${method}`,
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }
            }, (res) => {
                const chunks = [];
                res.on('data', (c) => chunks.push(c));
                res.on('error', reject);
                res.on('end', () => {
                    const text = Buffer.concat(chunks).toString('utf8');
                    let json;
                    try {
                        json = text ? JSON.parse(text) : {};
                    } catch {
                        reject(new AppError('RCLONE_RC_ERROR', `rclone answered ${method} with something that is not JSON (HTTP ${res.statusCode})`));
                        return;
                    }
                    if (res.statusCode === 200) resolve(json);
                    else reject(Object.assign(new AppError('RCLONE_RC_ERROR', `${method}: ${json.error || `HTTP ${res.statusCode}`}`), { rcStatus: res.statusCode, rcError: json.error || '' }));
                });
            });
            req.setTimeout(timeoutMs, () => req.destroy(new AppError('RCLONE_TIMEOUT', `rclone did not answer ${method} within ${Math.round(timeoutMs / 1000)}s`)));
            req.on('error', (e) => {
                if (e instanceof AppError) reject(e);
                else reject(Object.assign(new AppError('RCLONE_RC_UNREACHABLE', `Could not reach rclone rcd: ${e.message}`), { notSent: NOT_SENT.has(e.code), sysCode: e.code }));
            });
            req.end(body);
        });
    }

    function removeDir(dir) {
        try {
            fsImpl.rmSync(dir, { recursive: true, force: true });
        } catch (e) {
            console.error(`Could not remove ${dir}: ${e.message}`);
        }
    }

    function stopDaemon(d) {
        if (!d) return;
        if (daemon === d) daemon = null;
        if (!d.exited) d.child.kill('SIGTERM');
        removeDir(d.dir);
    }

    async function startDaemon(configPath, password) {
        await checkVersion();
        const dir = fsImpl.mkdtempSync(path.join(socketParent(), SOCKET_DIR_PREFIX));
        fsImpl.chmodSync(dir, 0o700);
        // Lets a later start tell a daemon left behind by a crashed app from a live one.
        fsImpl.writeFileSync(path.join(dir, 'owner'), `${ownerPid}\n`, { mode: 0o600 });
        const socket = path.join(dir, 'rc.sock');
        const args = ['rcd', '--rc-addr', `unix://${socket}`, '--rc-no-auth', '--config', configPath, '--ask-password=false', '--log-level', 'NOTICE'];
        let child;
        try {
            child = spawn(rclone, args, { stdio: ['ignore', 'ignore', 'pipe'], env: childEnv(password) });
        } catch (e) {
            removeDir(dir);
            throw new AppError('RCLONE_MISSING', `Could not start rclone: ${e.message}`);
        }
        const d = { configPath, password, child, dir, socket, exited: false, stderr: '', spawnError: null, sawFile: fsImpl.existsSync(configPath) };
        startingDaemon = d;
        child.stderr.on('data', (chunk) => {
            d.stderr = (d.stderr + chunk.toString()).slice(-STDERR_LIMIT);
        });
        child.on('error', (e) => { d.spawnError = e; d.exited = true; d.closed = true; });
        child.on('close', () => { d.closed = true; });
        child.on('exit', () => {
            d.exited = true;
            if (daemon === d) daemon = null;
            removeDir(d.dir);
        });

        const deadline = Date.now() + START_TIMEOUT_MS;
        for (;;) {
            if (d.exited) {
                startingDaemon = null;
                await waitForExit(d, 1000);
                removeDir(dir);
                if (d.spawnError) throw new AppError(d.spawnError.code === 'ENOENT' ? 'RCLONE_MISSING' : 'RCD_FAILED', `Could not start rclone: ${d.spawnError.message}`);
                throw new AppError('RCD_FAILED', `rclone rcd exited: ${lastLogMessage(d.stderr) || 'no output'}`);
            }
            try {
                await post(socket, 'core/version', {}, 2000);
                startingDaemon = null;
                if (shutDown) {
                    stopDaemon(d);
                    throw new AppError('RCD_FAILED', 'de_rclone is quitting');
                }
                return d;
            } catch (e) {
                if (e.code === 'RCD_FAILED') throw e;
                if (Date.now() > deadline) {
                    startingDaemon = null;
                    stopDaemon(d);
                    throw new AppError('RCD_FAILED', `rclone rcd did not become ready within ${START_TIMEOUT_MS / 1000}s: ${lastLogMessage(d.stderr) || e.message}`);
                }
                await new Promise((r) => setTimeout(r, 50));
            }
        }
    }

    function isEncryptedOnDisk(configPath) {
        let content;
        try {
            content = fsImpl.readFileSync(configPath, 'utf8');
        } catch (e) {
            if (e.code === 'ENOENT') return false;
            throw new AppError('CONFIG_UNREADABLE', `Could not read ${configPath}: ${e.message}`);
        }
        return detectConfigFormat(content) === 'encrypted';
    }

    // The daemon for `configPath`, started (or restarted) as needed.
    async function daemonFor(configPath) {
        configPath = canonical(configPath);
        const password = passwords.get(configPath);
        if (password === undefined && !env.RCLONE_CONFIG_PASS && isEncryptedOnDisk(configPath)) {
            throw new AppError('CONFIG_ENCRYPTED', ENCRYPTED_MESSAGE);
        }
        for (;;) {
            if (starting) {
                await starting.catch(() => {});
                continue;
            }
            if (daemon && !daemon.exited && daemon.configPath === configPath && daemon.password === password) {
                // A config deleted after rcd loaded it would come back from rcd's memory
                // with the next save; start over from the (missing) file instead.
                if (fsImpl.existsSync(configPath)) daemon.sawFile = true;
                else if (daemon.sawFile) stopDaemon(daemon);
                if (daemon) return daemon;
                continue;
            }
            stopDaemon(daemon);
            starting = startDaemon(configPath, password);
            try {
                daemon = await starting;
                return daemon;
            } finally {
                starting = null;
            }
        }
    }

    // A config rclone cannot load: newer rcd answers with a recovered panic, older
    // versions (v1.61) exit with a CRITICAL log line. Either way: a typed error.
    function classifyReason(reason, configPath) {
        if (/unable to decrypt configuration|configuration data too short|unsupported configuration encryption|failed to load base64 encoded data/.test(reason)) {
            return Object.assign(new AppError('CONFIG_LOCKED', `rclone cannot decrypt ${configPath}: ${reason}`), { rcError: reason });
        }
        if (/Failed to load config file/.test(reason)) {
            return Object.assign(new AppError('CONFIG_INVALID', `rclone cannot read the config: ${reason}`), { rcError: reason });
        }
        return null;
    }

    // 'close' comes after the last stderr chunk, so the reason is complete.
    function waitForExit(d, ms) {
        if (d.closed) return Promise.resolve();
        return new Promise((resolve) => {
            const timer = setTimeout(resolve, ms);
            d.child.once('close', () => { clearTimeout(timer); resolve(); });
        });
    }

    async function failureOf(e, d) {
        if (e.code === 'RCLONE_RC_ERROR' && e.rcError) {
            return classifyReason(e.rcError.replace(/^panic received: (?:fatal error: )?/, ''), d.configPath) || e;
        }
        // The connection broke mid-request: did rclone die, and why?
        if (e.code === 'RCLONE_RC_UNREACHABLE' && (e.sysCode === 'ECONNRESET' || e.sysCode === 'EPIPE')) {
            await waitForExit(d, 1000);
            if (d.exited) {
                const reason = lastLogMessage(d.stderr);
                return classifyReason(reason, d.configPath) || new AppError('RCD_FAILED', `rclone rcd exited during the request: ${reason || 'no output'}`);
            }
        }
        return e;
    }

    /** One rc call. A daemon that died is restarted; a request that never reached rclone is retried once. */
    async function call(configPath, method, params) {
        let d = await daemonFor(configPath);
        try {
            return await post(d.socket, method, params);
        } catch (e) {
            if (!e.notSent) throw await failureOf(e, d);
            stopDaemon(d);
            d = await daemonFor(configPath);
            try {
                return await post(d.socket, method, params);
            } catch (again) {
                throw await failureOf(again, d);
            }
        }
    }

    /**
     * Fails unless rclone can parse the file on disk right now. rcd keeps serving its
     * previous copy when a reload fails ("Failed to read config file - using previous
     * config"), so a write would silently drop whatever someone else added.
     */
    async function assertParsesOnDisk(configPath) {
        configPath = canonical(configPath);
        try {
            fsImpl.statSync(configPath);
        } catch (e) {
            if (e.code === 'ENOENT') return;
            throw new AppError('CONFIG_UNREADABLE', `Could not read ${configPath}: ${e.message}`);
        }
        try {
            await execRclone(['--config', configPath, '--ask-password=false', 'config', 'dump'], { env: childEnv(passwords.get(configPath)) });
        } catch (e) {
            if (e.code === 'ENOENT') throw new AppError('RCLONE_MISSING', 'rclone is not installed or not on PATH');
            throw new AppError('CONFIG_INVALID', `rclone cannot read ${configPath} as it is on disk now: ${lastLogMessage(e.stderr) || e.message}`);
        }
    }

    /** Starts a daemon with `password`; it is kept (in memory only) once rclone accepts it. */
    async function unlock(configPath, password) {
        configPath = canonical(configPath);
        if (typeof password !== 'string' || password === '') throw new AppError('INVALID_ARGUMENT', 'Enter the config password');
        const previous = passwords.get(configPath);
        passwords.set(configPath, password);
        try {
            await call(configPath, 'config/dump', {});
        } catch (e) {
            if (previous === undefined) passwords.delete(configPath);
            else passwords.set(configPath, previous);
            if (daemon && daemon.password === password) stopDaemon(daemon);
            if (e.code === 'CONFIG_LOCKED') throw new AppError('CONFIG_WRONG_PASSWORD', `rclone could not decrypt the config with this password (${e.rcError || e.message})`);
            throw e;
        }
    }

    /** Extra environment for other rclone processes that read the same config. */
    function envFor(configPath) {
        const password = passwords.get(canonical(configPath));
        return password === undefined ? null : { RCLONE_CONFIG_PASS: password };
    }

    function isUnlocked(configPath) {
        return passwords.has(canonical(configPath));
    }

    /** Shuts down for good (app quit), including a daemon that is still starting. */
    function stop() {
        shutDown = true;
        stopDaemon(daemon);
        if (startingDaemon) stopDaemon(startingDaemon);
    }

    /**
     * Stops daemons left behind by an app that crashed or was killed: socket directories
     * whose owner process is gone, and the rclone rcd still serving them. Directories of a
     * running app instance are left alone. Returns what was cleaned up.
     */
    async function cleanupStale() {
        const parent = socketParent();
        let names;
        try {
            names = fsImpl.readdirSync(parent);
        } catch {
            return { dirs: [], killed: [] };
        }
        const stale = names
            .filter((name) => name.startsWith(SOCKET_DIR_PREFIX))
            .map((name) => path.join(parent, name))
            .filter((dir) => {
                if ((daemon && daemon.dir === dir) || (startingDaemon && startingDaemon.dir === dir)) return false;
                let st;
                try {
                    st = fsImpl.lstatSync(dir);
                } catch {
                    return false; // gone meanwhile
                }
                // Only real directories of this user (the parent may be a shared /tmp).
                if (!st.isDirectory() || (uid !== null && st.uid !== uid)) return false;
                let owner;
                try {
                    owner = Number(fsImpl.readFileSync(path.join(dir, 'owner'), 'utf8').trim());
                } catch (e) {
                    // No owner yet: either another instance is starting right now, or a
                    // start died before writing it. Only an old directory is the latter.
                    return e.code === 'ENOENT' && Date.now() - st.mtimeMs > START_TIMEOUT_MS;
                }
                if (owner === ownerPid) return false;
                return !Number.isInteger(owner) || owner <= 0 || !fsImpl.existsSync(`/proc/${owner}`);
            });
        if (!stale.length) return { dirs: [], killed: [] };
        const addresses = new Set(stale.map((dir) => `unix://${path.join(dir, 'rc.sock')}`));
        const killed = [];
        let pids = [];
        try {
            pids = fsImpl.readdirSync('/proc').filter((name) => /^\d+$/.test(name));
        } catch (e) {
            console.error(`Cannot list processes: ${e.message}`);
        }
        for (const pid of pids) {
            let argv;
            try {
                argv = fsImpl.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0');
            } catch {
                continue; // exited meanwhile, or not ours
            }
            const i = argv.indexOf('--rc-addr');
            if (argv.includes('rcd') && i !== -1 && addresses.has(argv[i + 1])) {
                try {
                    kill(Number(pid), 'SIGTERM');
                    killed.push(Number(pid));
                } catch (e) {
                    console.error(`Could not stop leftover rclone rcd ${pid}: ${e.message}`);
                }
            }
        }
        // Remove the directories only once their rcd is gone, so its own shutdown
        // (which deletes the socket) cannot race the removal.
        const deadline = Date.now() + 3000;
        while (killed.some((pid) => fsImpl.existsSync(`/proc/${pid}`)) && Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, 50));
        }
        stale.forEach(removeDir);
        return { dirs: stale.filter((dir) => !fsImpl.existsSync(dir)), killed };
    }

    return { call, assertParsesOnDisk, unlock, envFor, isUnlocked, isEncrypted: (configPath) => isEncryptedOnDisk(canonical(configPath)), checkVersion, cleanupStale, stop };
}

module.exports = { createRcloneConfig, parseRcloneVersion, versionAtLeast, MIN_RCLONE_VERSION, SOCKET_DIR_PREFIX };
