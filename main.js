const { app, BrowserWindow, ipcMain, shell, dialog } = require('electron');
const path = require('path');
const fs = require('fs');
const http = require('http');
const { execFile, spawn } = require('child_process');
const os = require('os');
const { AppError } = require('./lib/errors');
const mountinfo = require('./lib/mountinfo');
const { createCrontabClient } = require('./lib/crontab');
const { buildManagedLine, classifyCronLine, findEntries, looksLikeRcloneMount, managedConfigOf, managedRemoteOf, removeLines, removeManaged } = require('./lib/cronentries');
const { backupConfig, restrictPermissions, detectConfigFormat, BACKUP_SUFFIX } = require('./lib/configfile');
const { createRcloneConfig } = require('./lib/rclonerc');
const { createOperationLocks, busyMessage } = require('./lib/oplock');
const { createJournal } = require('./lib/journal');
const { buildHealthReport } = require('./lib/health');

let mainWindow;

function createWindow() {
    mainWindow = new BrowserWindow({
        width: 800,
        height: 600,
        title: "de_rclone",
        icon: path.join(__dirname, 'icon.png'),
        autoHideMenuBar: true, // Hide menu bar (File, Edit, etc.)
        webPreferences: {
            preload: path.join(__dirname, 'preload.js'),
            nodeIntegration: false,
            contextIsolation: true,
            sandbox: true,
        },
    });

    // Explicitly remove the menu for production feel
    mainWindow.setMenu(null);
    // The window only ever shows the bundled UI: no navigation, no new windows.
    mainWindow.webContents.on('will-navigate', (event) => event.preventDefault());
    mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    mainWindow.loadFile('renderer/index.html');
}

// What the startup cleanup found; the health panel reports it.
let startupLeftovers = { dirs: [], killed: [] };

app.whenReady().then(async () => {
    // An rclone rcd left behind by a crashed or killed earlier run is stopped here.
    startupLeftovers = await rcloneConfig.cleanupStale();
    createWindow();

    app.on('activate', () => {
        if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
});

app.on('will-quit', () => rcloneConfig.stop());

app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
});

// --- Helper Functions ---

function expandTilde(filePath) {
    if (filePath.startsWith('~')) {
        return path.join(os.homedir(), filePath.slice(1));
    }
    return filePath;
}

function getRcloneConfigPath(customPath) {
    if (customPath) return path.resolve(expandTilde(customPath));
    return path.join(os.homedir(), '.config', 'rclone', 'rclone.conf');
}

// Names created by add_remote_with_plugin during this session. Only these may be
// removed through the rollback path of delete_remote, which skips cron and mount
// cleanup because nothing of ours can exist for a remote that was just created.
const createdThisSession = new Set();

function getRuntimeDir() {
    return process.env.XDG_RUNTIME_DIR || `/run/user/${os.userInfo().uid}`;
}

function getMountDir(remoteName) {
    // Existing rclone names may contain spaces; only forbid unsafe path components.
    if (typeof remoteName !== 'string' || !remoteName ||
        /[/\\\0\r\n]/.test(remoteName) || remoteName === '.' || remoteName === '..') {
        throw new Error('Remote name cannot be used as a managed mount path');
    }
    return path.join(getRuntimeDir(), 'rclone-mounts', remoteName);
}

// --- rclone config authority (issue #6) ---
// Every read and write of rclone.conf is an rc call to a private `rclone rcd`;
// nothing in this app parses or writes the config itself.
const rcloneConfig = createRcloneConfig({
    spawn,
    execFile,
    http,
    fsImpl: fs,
    env: process.env,
    socketParent: () => (fs.existsSync(getRuntimeDir()) ? getRuntimeDir() : os.tmpdir())
});

function rcCall(configPath, method, params) {
    return rcloneConfig.call(configPath, method, params);
}

// Parameters of one remote as rclone stores them (secrets obscured); {} when absent.
async function getRemoteParams(configPath, remoteName) {
    const params = await rcCall(configPath, 'config/get', { name: remoteName });
    return params && typeof params === 'object' ? params : {};
}

function remoteExists(params) {
    return Object.keys(params).length > 0;
}

// config/create and config/update answer 200 even when the backend refused the
// values or wants more answers; both are failures here.
function checkConfigResult(result, what) {
    if (result && result.Error) throw new AppError('CONFIG_REJECTED', `rclone refused to ${what}: ${result.Error}`);
    if (result && result.State) throw new AppError('CONFIG_NEEDS_INPUT', `rclone needs interactive answers to ${what}; use \`rclone config\` for this remote.`);
}

// Environment for rclone processes that read the config (mount, lsf): the password
// of an unlocked encrypted config goes in RCLONE_CONFIG_PASS, never in argv.
function rcloneEnv(configPath) {
    const extra = rcloneConfig.envFor(configPath);
    return extra ? { ...process.env, ...extra } : process.env;
}

// Permission warnings are shown once per config path and session.
const permissionWarned = new Set();

// Every config change: rclone must be able to read the file as it is now, a byte
// copy is kept beside it, then rclone saves (its own atomic temp + rename), and
// finally the permissions are checked. Returns a note for the user, or ''.
async function changeConfig(configPath, change) {
    await rcloneConfig.assertParsesOnDisk(configPath);
    const backup = backupConfig(configPath, fs);
    await change(backup);
    const perms = restrictPermissions(configPath, fs, os.userInfo().uid);
    if (perms.changed) return perms.message;
    if (perms.warning && !permissionWarned.has(configPath)) {
        permissionWarned.add(configPath);
        return perms.warning;
    }
    return '';
}

const withNote = (message, note) => (note ? `${message}. ${note}` : message);

// Electron forwards only an error's message, so added context needs a new error.
const amend = (e, detail) => new AppError(e.code || 'CONFIG_CHANGE_FAILED', detail);

// --- IPC Handlers ---

ipcMain.handle('get_remotes', async (event, { configPathOpt }) => {
    const configPath = getRcloneConfigPath(configPathOpt);

    if (!fs.existsSync(configPath)) {
        throw new AppError('CONFIG_MISSING', `rclone.conf not found at ${configPath}`);
    }

    const dump = await rcCall(configPath, 'config/dump', {});
    // rcd keeps serving its previous copy when a reload fails; never show that as current.
    await rcloneConfig.assertParsesOnDisk(configPath);
    // A section without a type is not a usable remote (rclone refuses to use it too).
    const parsed = Object.entries(dump || {})
        .filter(([, params]) => params && typeof params.type === 'string' && params.type)
        .map(([name, params]) => ({ name, type: params.type }));

    // Every probe below is isolated: an unreadable mount table, a dead mount or an
    // unavailable crontab degrades that one column, never the whole list.
    const table = await loadMountTable();
    const cron = await crontab.read();
    const cronKnown = cron.status === 'ok' || cron.status === 'empty';

    return Promise.all(parsed.map(async ({ name, type }) => {
        const st = await getMountState(name, table);
        return {
            name,
            type,
            mounted: MOUNT_LABELS[st.state],
            mount_state: st.state,
            mount_note: st.message || '',
            cron: cronKnown ? CRON_LABELS[cronStateOf(cron.content, name)] : 'Unknown',
            cron_state: cronKnown ? cronStateOf(cron.content, name) : 'unknown',
            cron_note: cronKnown ? '' : `auto-mount status unavailable: ${cronProblem(cron)}`,
            mount_point: st.mountPoint
        };
    }));
});

// Helper for execFile (no shell — args passed verbatim) to promise. The child
// process is exposed as `.child` so a caller can cancel it.
function execFilePromise(file, args, options = {}) {
    let child;
    const promise = new Promise((resolve, reject) => {
        child = execFile(file, args, options, (error, stdout, stderr) => {
            if (error) {
                reject({ error, stderr, stdout });
                return;
            }
            resolve({ stdout, stderr });
        });
    });
    promise.child = child;
    return promise;
}

// --- Operation locks ---
// Operations that change state take non-blocking locks on what they touch (the
// remote, the config, the crontab). A conflicting request is refused at once with
// code BUSY instead of racing the running one, whichever window or IPC caller
// it comes from.
const locks = createOperationLocks();

// Each state-changing operation is recorded while it runs, so the next start can
// explain one that was cut short by a crash or kill (see get_health).
const journal = createJournal({
    fsImpl: fs,
    dir: () => path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state'), 'de_rclone', 'journal')
});

// `record(args)` describes the operation for the journal: names and paths only.
function handleLocked(channel, { keys, operation, onBusy = 'result', record = null }, handler) {
    ipcMain.handle(channel, async (event, args) => {
        const outcome = await locks.run(keys(args || {}), operation, async () => {
            const id = record ? journal.begin({ channel, operation, ...record(args || {}) }) : null;
            try {
                return await handler(event, args);
            } finally {
                journal.end(id);
            }
        });
        if (!outcome.busy) return outcome.value;
        const message = busyMessage(outcome);
        if (onBusy === 'throw') throw new AppError('BUSY', message);
        return { success: false, code: 'BUSY', message };
    });
}

const recordRemote = ({ remoteName, configPathOpt }) => ({ remoteName: String(remoteName ?? ''), configPath: getRcloneConfigPath(configPathOpt) });

// Let in-flight changes finish (bounded) before the app exits, so a quit does not
// cut a mount, unmount or config write in half.
let quitInProgress = false;
app.on('before-quit', async (event) => {
    if (quitInProgress || locks.snapshot().length === 0) return;
    event.preventDefault();
    quitInProgress = true;
    const result = await locks.waitIdle(8000);
    if (!result.idle) {
        console.error('Quitting with operations still running:', result.pending.map(p => `${p.key} (${p.operation})`).join(', '));
    }
    app.quit();
});

function validateRemoteName(name) {
    if (!name) throw new AppError('INVALID_NAME', 'remote_name is required');
    // Whitelist: prevents INI corruption ([, ], newlines) and broken shell commands
    if (typeof name !== 'string' || !/^[A-Za-z0-9_.\-]+$/.test(name) || name === '.' || name === '..') {
        throw new AppError('INVALID_NAME', "remote_name may only contain letters, digits, '_', '-', '.'");
    }
}

// --- Mount State ---
// Mount state comes from the kernel's mount table. It is never inferred from the
// exit codes of helper tools, and never from stat() on a mount that may be dead.

const mountProbe = mountinfo.createMountProbe({ fsPromises: fs.promises });
const MOUNT_LABELS = { mounted: 'Yes', unmounted: 'No', stale: 'Stale', foreign: 'Foreign', unknown: 'Unknown' };

async function loadMountTable() {
    try {
        return { entries: mountinfo.parseMountinfo(await mountinfo.readMountinfo(fs.promises)) };
    } catch (e) {
        return { error: e };
    }
}

// Never throws: anything unexpected is the 'unknown' state of that one remote.
async function getMountState(remoteName, table = null) {
    let mountPoint = '';
    try {
        mountPoint = getMountDir(remoteName);
        const { entries, error } = table || await loadMountTable();
        if (error) {
            return { state: 'unknown', message: `Cannot read the system mount table: ${error.message}`, mountPoint };
        }
        const canonical = mountinfo.canonicalizeMountPoint(mountPoint, fs);
        const result = await mountinfo.classifyMount({ entries, mountPoint: canonical, remoteName, probe: mountProbe });
        return { ...result, mountPoint };
    } catch (e) {
        return { state: 'unknown', message: e.message, mountPoint };
    }
}

// Errors for states in which nothing may be mounted, unmounted or deleted.
function refusalFor(remoteName, st) {
    if (st.state === 'stale') {
        return new AppError('MOUNT_STALE', `${remoteName} has a stale mount: its rclone process is gone. Use Recover first.`);
    }
    if (st.state === 'foreign') {
        return new AppError('MOUNT_FOREIGN', `${st.message}. de_rclone does not touch mounts it did not create.`);
    }
    return new AppError('MOUNT_UNKNOWN', `Cannot determine the mount state of ${remoteName}: ${st.message || 'unknown error'}`);
}

async function releaseMount(mountPoint, lazy) {
    const attempts = [
        ['fusermount3', ['-u', mountPoint]],
        ['fusermount', ['-u', mountPoint]],
        ['umount', [mountPoint]]
    ];
    // A lazy unmount is only used to recover a stale mount, whose rclone process
    // is already gone, so nothing can still be writing through it.
    if (lazy) attempts.push(['fusermount3', ['-uz', mountPoint]], ['fusermount', ['-uz', mountPoint]]);

    let firstFailure = null;
    for (const [tool, args] of attempts) {
        try {
            await execFilePromise(tool, args, { timeout: 15000 });
            return;
        } catch (e) {
            if (e.error?.code === 'ENOENT') continue;
            firstFailure = firstFailure || `${tool}: ${String(e.stderr || e.error?.message || 'failed').trim()}`;
        }
    }
    if (firstFailure === null) {
        throw new AppError('MOUNT_TOOL_MISSING', 'fusermount3, fusermount and umount were not found; install fuse3');
    }
    throw new AppError('MOUNT_BUSY', `Could not unmount ${mountPoint}: ${firstFailure}. Close programs using it and retry.`);
}

// Non-recursive, and only ever called once the path is known not to be a mount.
function removeEmptyMountDir(mountPoint) {
    try {
        fs.rmdirSync(mountPoint);
    } catch (e) {
        if (e.code === 'ENOENT') return;
        throw new AppError('MOUNT_DIR_NOT_EMPTY', `Could not remove managed mount directory '${mountPoint}': ${e.message}; check its contents and permissions, then retry`);
    }
}

async function unmountRemote(remoteName, { recover = false } = {}) {
    const st = await getMountState(remoteName);
    if (recover) {
        if (st.state !== 'stale') {
            throw st.state === 'mounted' || st.state === 'unmounted'
                ? new AppError('MOUNT_NOT_STALE', `${remoteName} does not have a stale mount`)
                : refusalFor(remoteName, st);
        }
    } else if (st.state !== 'mounted' && st.state !== 'unmounted') {
        throw refusalFor(remoteName, st);
    }

    const wasMounted = st.state !== 'unmounted';
    if (wasMounted) {
        await releaseMount(st.mountPoint, recover);
        // A tool that exits 0 proves nothing: confirm against the mount table.
        const after = await getMountState(remoteName);
        if (after.state !== 'unmounted') {
            throw new AppError('MOUNT_BUSY', `Unmount of '${remoteName}' did not release ${st.mountPoint}; close programs using it and retry`);
        }
    }
    removeEmptyMountDir(st.mountPoint);
    return wasMounted;
}

function failureFrom(e, fallbackCode = 'OPERATION_FAILED') {
    return { success: false, code: e.code || fallbackCode, message: e.detail || e.message };
}

handleLocked('mount_remote', { keys: ({ remoteName }) => [`remote:${remoteName}`], operation: 'mounting', record: recordRemote }, async (event, { remoteName, configPathOpt }) => {
    const st = await getMountState(remoteName);
    if (st.state === 'mounted') {
        return { success: true, message: `${remoteName} is already mounted at ${st.mountPoint}` };
    }
    if (st.state !== 'unmounted') return failureFrom(refusalFor(remoteName, st));

    const mountPoint = st.mountPoint;
    const createdDir = !fs.existsSync(mountPoint);
    fs.mkdirSync(mountPoint, { recursive: true });

    const configPath = getRcloneConfigPath(configPathOpt);
    // rclone mount remote: /path/to/mount --vfs-cache-mode writes --daemon --config ...
    const args = [
        'mount',
        `${remoteName}:`,
        mountPoint,
        '--vfs-cache-mode', 'writes',
        '--daemon'
    ];
    if (configPathOpt) {
        args.push('--config', configPath);
    }

    const result = await new Promise((resolve) => {
        // --daemon makes rclone fork itself. The parent waits for the mount to be
        // ready (--daemon-wait, 60s) and exits 0, or non-zero with the reason on
        // stderr. That exit status is the authority; the mount table confirms it.
        const child = spawn('rclone', args, { stdio: ['ignore', 'ignore', 'pipe'], detached: true, env: rcloneEnv(configPath) });

        let stderrBuf = '';
        child.stderr.on('data', (d) => {
            stderrBuf += d.toString();
            if (stderrBuf.length > 65536) stderrBuf = stderrBuf.slice(-65536);
        });

        let settled = false;
        const finish = (outcome) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            child.stderr.destroy(); // release pipe; daemon may hold it open
            resolve(outcome);
        };
        const timer = setTimeout(() => {
            finish({ success: false, code: 'MOUNT_TIMEOUT', message: `rclone did not report the mount ready within 65s. Refresh to see whether ${remoteName} mounted later.` });
        }, 65000);

        child.on('error', (err) => {
            finish({ success: false, code: 'RCLONE_MISSING', message: `Failed to start rclone: ${err.message}` });
        });

        child.on('exit', async (code, signal) => {
            if (code !== 0) {
                const detail = stderrBuf.trim();
                finish({ success: false, code: 'MOUNT_FAILED', message: `rclone mount failed: ${detail || `exit code ${code ?? signal}`}` });
                return;
            }
            const deadline = Date.now() + 5000;
            let now = await getMountState(remoteName);
            while (now.state !== 'mounted' && Date.now() < deadline) {
                await new Promise(r => setTimeout(r, 250));
                now = await getMountState(remoteName);
            }
            if (now.state === 'mounted') {
                finish({ success: true, message: `Successfully mounted ${remoteName} at ${mountPoint}` });
            } else {
                finish({ success: false, code: 'MOUNT_NOT_VISIBLE', message: `rclone reported success but ${remoteName} is not mounted (${now.state}${now.message ? `: ${now.message}` : ''})` });
            }
        });

        child.unref();
    });

    if (!result.success && createdDir) {
        // Remove the directory only if we created it and nothing is mounted on it.
        if ((await getMountState(remoteName)).state === 'unmounted') {
            try { fs.rmdirSync(mountPoint); } catch (e) { }
        }
    }
    return result;
});

handleLocked('unmount_remote', { keys: ({ remoteName }) => [`remote:${remoteName}`], operation: 'unmounting', record: recordRemote }, async (event, { remoteName }) => {
    try {
        const wasMounted = await unmountRemote(remoteName);
        return { success: wasMounted, message: wasMounted ? `Successfully unmounted ${remoteName}` : `${remoteName} is not mounted.` };
    } catch (e) {
        return failureFrom(e);
    }
});

handleLocked('recover_mount', { keys: ({ remoteName }) => [`remote:${remoteName}`], operation: 'recovering the mount', record: recordRemote }, async (event, { remoteName }) => {
    try {
        await unmountRemote(remoteName, { recover: true });
        return { success: true, message: `Recovered the stale mount of ${remoteName}` };
    } catch (e) {
        return failureFrom(e);
    }
});

// Only managed mount directories are opened (the Open Folder button).
ipcMain.handle('open_folder', async (event, { path: folderPath }) => {
    const root = path.join(getRuntimeDir(), 'rclone-mounts');
    if (typeof folderPath !== 'string' || path.dirname(path.resolve(folderPath)) !== root) {
        throw new AppError('INVALID_ARGUMENT', 'Only managed mount folders can be opened');
    }
    const error = await shell.openPath(folderPath);
    if (error) {
        throw new AppError('OPERATION_FAILED', error);
    }
    return { success: true, message: `Opened folder: ${folderPath}` };
});

// Links in the UI (About, install instructions) are https only.
ipcMain.handle('open_external', async (event, url) => {
    if (typeof url !== 'string' || !/^https:\/\//.test(url)) throw new AppError('INVALID_ARGUMENT', 'Only https links can be opened');
    await shell.openExternal(url);
});

// Connection tests in flight, so the dialog's Cancel really stops the rclone process.
const inflightTests = new Map();

ipcMain.handle('test_connection', async (event, { remoteName, configPathOpt, requestId }) => {
    const configPath = getRcloneConfigPath(configPathOpt);
    const args = ['lsf', `${remoteName}:`];
    if (configPathOpt) args.push('--config', configPath);

    const run = execFilePromise('rclone', args, { timeout: 12000, killSignal: 'SIGTERM', env: rcloneEnv(configPath) });
    const entry = { child: run.child, cancelled: false };
    if (requestId) inflightTests.set(requestId, entry);
    try {
        await run;
        return { success: true, message: `Connection to ${remoteName} successful` };
    } catch (e) {
        if (entry.cancelled) return { success: false, cancelled: true, message: 'Connection test cancelled' };
        const timedOut = e.error?.killed || e.error?.signal === 'SIGTERM';
        const detail = rcloneFailureText(e.stderr);
        return {
            success: false,
            message: timedOut
                ? 'Connection test timed out after 12s'
                : `Connection test failed: ${detail || e.error?.message || 'unknown error'}`
        };
    } finally {
        if (requestId) inflightTests.delete(requestId);
    }
});

ipcMain.handle('cancel_test', async (event, { requestId }) => {
    const entry = inflightTests.get(requestId);
    if (!entry) return { success: false, message: 'No such connection test is running' };
    entry.cancelled = true;
    if (entry.child) entry.child.kill('SIGTERM');
    return { success: true };
});

// Latency check: wall time of a top-level listing, from spawn to exit. The
// listing itself is discarded (a large root never fills a buffer) and stdin is
// closed, so a remote that would prompt fails instead of hanging. The ceiling
// is generous because a full root listing of a healthy remote (Google Drive
// with paging and a token refresh, S3 under load) routinely takes several
// seconds. rclone's own retries are left at their defaults: capping them turns
// a rate-limited but healthy remote (Google Drive pacer backoff) into an error.
const LATENCY_TIMEOUT_MS = 20000;
const RCLONE_LOG_PREFIX_RE = /^\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}:\d{2} [A-Z]+\s*: /;
const RCLONE_QUIET_LINE_RE = /^\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}:\d{2} (?:NOTICE|INFO|DEBUG)\s*: /;

// The reason in rclone's stderr, as one short line: notices (e.g. the SFTP host-key
// notice, "Failed to lsf with N errors") and response bodies (XML from Azure/S3,
// separator rules) are dropped, timestamps and levels are stripped.
function rcloneFailureText(stderr) {
    const lines = String(stderr || '').split('\n').map(line => line.trim()).filter(Boolean);
    const loud = lines.filter(line => !RCLONE_QUIET_LINE_RE.test(line) && !/^-{5,}$/.test(line) && !line.startsWith('<'));
    // Only notices: the last one is the summary rclone ends with.
    const reason = (loud.length ? loud : lines.slice(-1)).map(line => line.replace(RCLONE_LOG_PREFIX_RE, '')).join(' ');
    return reason.length > 400 ? `${reason.slice(0, 400)}…` : reason;
}
ipcMain.handle('check_latency', async (event, { remoteName, configPathOpt }) => {
    const configPath = getRcloneConfigPath(configPathOpt);
    const args = ['lsf', `${remoteName}:`, '--max-depth', '1'];
    if (configPathOpt) args.push('--config', configPath);

    return new Promise(resolve => {
        const start = Date.now();
        let stderr = '';
        let timedOut = false;
        let child;
        try {
            child = spawn('rclone', args, { stdio: ['ignore', 'ignore', 'pipe'], env: rcloneEnv(configPath) });
        } catch (e) {
            resolve({ success: false, error: e.message });
            return;
        }
        const timer = setTimeout(() => {
            timedOut = true;
            child.kill('SIGKILL');
        }, LATENCY_TIMEOUT_MS);
        child.stderr.on('data', chunk => {
            stderr = (stderr + chunk).slice(-4096);
        });
        child.on('error', e => {
            clearTimeout(timer);
            resolve({ success: false, error: e.message });
        });
        child.on('close', code => {
            clearTimeout(timer);
            if (timedOut) {
                resolve({ success: false, timeout: true, error: `No answer within ${LATENCY_TIMEOUT_MS / 1000}s` });
            } else if (code === 0) {
                resolve({ success: true, latency: Date.now() - start });
            } else {
                const error = rcloneFailureText(stderr) || `rclone exited with status ${code}`;
                resolve({ success: false, timeout: /i\/o timeout|deadline exceeded/.test(error), error });
            }
        });
    });
});

ipcMain.handle('get_app_version', () => {
    return app.getVersion();
});

ipcMain.handle('get_available_plugins', async () => {
    // Search for plugins
    const potentialPaths = [
        path.join(__dirname, 'plugins'),
        path.join(process.cwd(), 'plugins'),
        // Add more if needed depending on packaging
    ];

    const plugins = [];

    for (const p of potentialPaths) {
        if (fs.existsSync(p) && fs.statSync(p).isDirectory()) {
            const dirs = fs.readdirSync(p);
            for (const dir of dirs) {
                const configPath = path.join(p, dir, 'config.json');
                if (fs.existsSync(configPath)) {
                    try {
                        const content = fs.readFileSync(configPath, 'utf8');
                        plugins.push(JSON.parse(content));
                    } catch (err) {
                        console.error("Failed to load plugin", configPath, err);
                    }
                }
            }
            if (plugins.length > 0) break; // Use first found dir
        }
    }
    return plugins;
});

// --- Cron Functions ---

const crontab = createCrontabClient({ execFile });

function cronProblem(state) {
    if (state.status === 'unavailable') {
        if (state.reason === 'denied') return 'crontab access denied (see cron.allow / cron.deny)';
        if (state.reason === 'not-installed') return 'crontab is not installed';
    }
    return state.message || 'crontab could not be read';
}

// The state that made an edit unavailable: the first read, or the re-read when
// the crontab became unavailable in the middle of the edit.
function unavailableState(outcome) {
    return outcome.before && outcome.before.status === 'unavailable'
        ? outcome.before
        : { status: 'unavailable', reason: null, message: outcome.message };
}

function cronUnavailableWarning(state) {
    return `crontab is unavailable (${cronProblem(state)}); any existing auto-mount entries must be removed manually.`;
}

// Typed error for a crontab edit that did not complete.
function cronEditError(outcome, action) {
    switch (outcome.outcome) {
        case 'unavailable':
            return new AppError('CRON_UNAVAILABLE', `Cannot ${action}: ${cronProblem(unavailableState(outcome))}`);
        case 'conflict':
            return new AppError('CRON_CONFLICT', 'The crontab changed while it was being edited; no changes were made. Retry.');
        case 'write-failed':
            return new AppError('CRON_WRITE_FAILED', `Cannot ${action}: ${outcome.message}`);
        default:
            return new AppError('CRON_ERROR', `Cannot ${action}: ${outcome.message}`);
    }
}

// 'managed' = a line this app wrote (marker); 'manual' = the user's own mount
// entry, which is reported but never edited without explicit selection.
const CRON_LABELS = { managed: 'Yes', manual: 'Manual', none: 'No', unknown: 'Unknown' };
function cronStateOf(content, remoteName) {
    const { managed, manual } = findEntries(content, remoteName);
    return managed.length ? 'managed' : manual.length ? 'manual' : 'none';
}

ipcMain.handle('get_cron_entries', async (event, { remoteName }) => {
    const cron = await crontab.read();
    if (cron.status === 'ok' || cron.status === 'empty') {
        const { managed, manual } = findEntries(cron.content, remoteName);
        return { status: 'ok', managed, manual };
    }
    return { status: cron.status, managed: [], manual: [], note: cronProblem(cron) };
});

handleLocked('add_to_cron', { keys: ({ remoteName }) => ['crontab', `remote:${remoteName}`], operation: 'changing auto-mount', record: recordRemote }, async (event, { remoteName, configPathOpt }) => {
    try {
        if (/[\r\n]/.test(String(remoteName))) {
            throw new AppError('INVALID_NAME', 'Remote name contains unsupported characters');
        }
        const mountPoint = getMountDir(remoteName);
        const configPath = getRcloneConfigPath(configPathOpt);
        // cron starts the mount with no way to ask for the password of an encrypted config.
        if (rcloneConfig.isEncrypted(configPath)) {
            throw new AppError('CRON_CONFIG_ENCRYPTED', 'Auto-mount cannot be enabled for an encrypted rclone config: at boot nothing can enter its password. Mount it from the app after unlocking, or set up a --password-command entry yourself.');
        }
        const line = buildManagedLine({ remoteName, mountPoint, configPath });

        // Append the new line verbatim; passing the entry through a shell would
        // expand $(seq ...) and strip its quotes.
        const outcome = await crontab.edit(content => {
            const { managed, manual } = findEntries(content, remoteName);
            if (managed.length) return null;
            if (manual.length) {
                throw new AppError('CRON_MANUAL_EXISTS', `${remoteName} already has a cron entry written by hand, which is left untouched, so no second entry is added: ${manual[0]}`);
            }
            return content + (content && !content.endsWith('\n') ? '\n' : '') + line + '\n';
        });

        if (outcome.outcome === 'unchanged') {
            return { success: true, message: `${remoteName} is already enabled for auto-mount.` };
        }
        if (outcome.outcome !== 'written') throw cronEditError(outcome, 'enable auto-mount');
        if (findEntries(outcome.after.content, remoteName).managed.length === 0) {
            throw new AppError('CRON_VERIFY_FAILED', 'crontab accepted the change but the entry is not present when read back');
        }
        return { success: true, message: `Enabled auto-mount for ${remoteName}.` };
    } catch (e) {
        return failureFrom(e);
    }
});

handleLocked('remove_from_cron', { keys: ({ remoteName }) => ['crontab', `remote:${remoteName}`], operation: 'changing auto-mount', record: recordRemote }, async (event, { remoteName, configPathOpt }) => {
    try {
        // Only entries this app wrote are removed here; hand-written ones are never touched.
        const outcome = await crontab.edit(content => {
            const { content: next, removed } = removeManaged(content, remoteName);
            return removed.length ? next : null;
        });
        if (outcome.outcome === 'unavailable') {
            return { success: true, warning: true, message: cronUnavailableWarning(unavailableState(outcome)) };
        }
        const manual = outcome.before ? findEntries(outcome.before.content, remoteName).manual : [];
        const manualNote = manual.length ? ` A cron entry written by hand was left unchanged: ${manual[0]}` : '';
        if (outcome.outcome === 'unchanged') {
            return {
                success: true,
                ...(manual.length ? { warning: true } : {}),
                message: manual.length
                    ? `${remoteName} has no auto-mount entry managed by de_rclone.${manualNote}`
                    : `${remoteName} is not enabled for auto-mount.`
            };
        }
        if (outcome.outcome !== 'written') throw cronEditError(outcome, 'disable auto-mount');
        if (findEntries(outcome.after.content, remoteName).managed.length > 0) {
            throw new AppError('CRON_VERIFY_FAILED', 'crontab accepted the change but the entry is still present when read back');
        }
        return { success: true, ...(manual.length ? { warning: true } : {}), message: `Disabled auto-mount for ${remoteName}.${manualNote}` };
    } catch (e) {
        return failureFrom(e);
    }
});




// --- Plugin & Config Functions ---

function loadPluginData(pluginName) {
    if (typeof pluginName !== 'string' || !/^[A-Za-z0-9_-]+$/.test(pluginName)) {
        throw new AppError('PLUGIN_NOT_FOUND', `Plugin ${pluginName} not found`);
    }
    const potentialPaths = [
        path.join(__dirname, 'plugins'),
        path.join(process.cwd(), 'plugins'),
    ];
    for (const p of potentialPaths) {
        const pluginDir = path.join(p, pluginName);
        if (fs.existsSync(pluginDir)) {
            const pluginConfigPath = path.join(pluginDir, 'config.json');
            return JSON.parse(fs.readFileSync(pluginConfigPath, 'utf8'));
        }
    }
    throw new AppError('PLUGIN_NOT_FOUND', `Plugin ${pluginName} not found`);
}

function getPluginFields(pluginData) {
    return [...(pluginData.basic_fields || []), ...(pluginData.advanced_fields || [])];
}

// Fields the form never pre-fills: an empty value means "keep the stored one".
function getSecretFieldNames(pluginData) {
    return new Set(
        getPluginFields(pluginData)
            .filter(field => field.type === 'password' || field.obscure === true)
            .map(field => field.name)
    );
}

// Older versions wrote the literal string "undefined" into rclone.conf when an
// optional field was left blank. Treat it as unset so edits clean it up.
function isUnsetValue(value) {
    return value === undefined || value === null ||
        String(value).trim() === '' || String(value).trim() === 'undefined';
}

function assertConfigObject(config) {
    if (!config || typeof config !== 'object' || Array.isArray(config)) {
        throw new AppError('INVALID_ARGUMENT', 'config must be an object of field values');
    }
}

function assertNoNewlines(config) {
    for (const key of Object.keys(config)) {
        if (key === 'remote_name') continue;
        const value = config[key];
        if (value !== undefined && value !== null && /[\r\n]/.test(String(value))) {
            throw new AppError('INVALID_VALUE', `Field '${key}' must not contain newlines`);
        }
    }
}

function assertRequiredFields(fields, values) {
    for (const field of fields) {
        if (field.required && isUnsetValue(values[field.name])) {
            throw new AppError('FIELD_REQUIRED', `Required field '${field.name}' is missing`);
        }
    }
}

// Option names rclone stores obscured for a backend (IsPassword), as rclone reports them.
const passwordOptionCache = new Map();
async function passwordOptions(configPath, type) {
    if (!passwordOptionCache.has(type)) {
        const { providers } = await rcCall(configPath, 'config/providers', {});
        const provider = (providers || []).find(p => p.Prefix === type || p.Name === type);
        if (!provider) throw new AppError('BACKEND_UNKNOWN', `This rclone does not know the backend '${type}'`);
        passwordOptionCache.set(type, new Set((provider.Options || []).filter(o => o.IsPassword).map(o => o.Name)));
    }
    return passwordOptionCache.get(type);
}

// What an edit changes: `set` holds new values as typed (secrets in plain text),
// `clear` the keys to remove. Keys the form does not send (token, shell_type, ...)
// are never touched.
function planEdit(current, config, allFields, secretFields) {
    const set = {};
    const clear = new Set();
    for (const [key, raw] of Object.entries(config)) {
        if (key === 'remote_name' || key === 'type') continue;
        if (isUnsetValue(raw)) {
            if (!secretFields.has(key) && key in current) clear.add(key);
            continue;
        }
        const value = String(raw);
        if (secretFields.has(key) || current[key] !== value) set[key] = value;
    }
    // Keys that older plugin versions wrote under the wrong name, and "undefined" values.
    for (const field of allFields) {
        for (const legacyName of field.legacy_names || []) {
            if (legacyName in current) clear.add(legacyName);
        }
    }
    for (const [key, value] of Object.entries(current)) {
        if (key !== 'type' && value === 'undefined' && !(key in set)) clear.add(key);
    }
    return { set, clear: [...clear] };
}

function sameParams(a, b) {
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length && keys.every(key => Object.prototype.hasOwnProperty.call(b, key) && String(a[key]) === String(b[key]));
}

// rclone has no rename: a remote may only be renamed when nothing outside the
// config still refers to the old name.
async function assertRenameAllowed(remoteName) {
    const st = await getMountState(remoteName);
    if (st.state !== 'unmounted') {
        throw new AppError('RENAME_REFUSED', `Unmount ${remoteName} and disable auto-mount first (mounted: ${MOUNT_LABELS[st.state]}).`);
    }
    const cron = await crontab.read();
    if (cron.status === 'ok' || cron.status === 'empty') {
        const { managed, manual } = findEntries(cron.content, remoteName);
        if (managed.length || manual.length) {
            throw new AppError('RENAME_REFUSED', `Unmount ${remoteName} and disable auto-mount first: its ${managed.length ? 'auto-mount entry' : 'hand-written cron entry'} would still use the old name.`);
        }
    } else if (!(cron.status === 'unavailable' && cron.reason === 'not-installed')) {
        throw new AppError('RENAME_REFUSED', `Cannot rename ${remoteName} while its auto-mount entries cannot be checked: ${cronProblem(cron)}`);
    }
}

handleLocked('add_remote_with_plugin', { keys: ({ config }) => ['config', `remote:${config && config.remote_name}`], operation: 'adding a remote', onBusy: 'throw', record: ({ config, configPathOpt }) => recordRemote({ remoteName: config && config.remote_name, configPathOpt }) }, async (event, { pluginName, config, configPathOpt }) => {
    const pluginData = loadPluginData(pluginName);
    assertConfigObject(config);
    assertRequiredFields(getPluginFields(pluginData), config);
    assertNoNewlines(config);
    const remoteName = config.remote_name;
    validateRemoteName(remoteName);

    const configPath = getRcloneConfigPath(configPathOpt);
    if (remoteExists(await getRemoteParams(configPath, remoteName))) {
        throw new AppError('REMOTE_EXISTS', `Remote '${remoteName}' already exists in the config`);
    }

    // Skip empty optional fields instead of writing bare `key = ` lines.
    const parameters = {};
    for (const [key, value] of Object.entries(config)) {
        if (key === 'remote_name' || key === 'type' || isUnsetValue(value)) continue;
        parameters[key] = String(value);
    }

    const note = await changeConfig(configPath, async () => {
        // obscure: the typed secrets are plain text; rclone obscures its password options.
        const result = await rcCall(configPath, 'config/create', { name: remoteName, type: pluginName, parameters, opt: { obscure: true, nonInteractive: true } });
        try {
            checkConfigResult(result, `create '${remoteName}'`);
            if ((await getRemoteParams(configPath, remoteName)).type !== pluginName) {
                throw new AppError('CONFIG_VERIFY_FAILED', `rclone accepted '${remoteName}' but it is not in the config when read back`);
            }
        } catch (e) {
            // Never leave a half-made remote behind; the remote did not exist before.
            const undone = await rcCall(configPath, 'config/delete', { name: remoteName }).then(() => null, undo => undo);
            if (undone) throw amend(e, `${e.detail || e.message}; removing the incomplete '${remoteName}' also failed: ${undone.message}`);
            throw e;
        }
    });
    createdThisSession.add(remoteName);

    return { success: true, message: withNote(`Successfully added remote '${remoteName}'`, note) };
});

handleLocked('update_remote_with_plugin', { keys: ({ remoteName, config }) => ['config', `remote:${remoteName}`, `remote:${(config && config.remote_name) || remoteName}`], operation: 'editing', onBusy: 'throw', record: ({ remoteName, config, configPathOpt }) => ({ ...recordRemote({ remoteName, configPathOpt }), newName: String((config && config.remote_name) || remoteName || '').trim() }) }, async (event, { remoteName, pluginName, config, configPathOpt }) => {
    const pluginData = loadPluginData(pluginName);
    const allFields = getPluginFields(pluginData);
    const secretFields = getSecretFieldNames(pluginData);
    assertConfigObject(config);
    assertNoNewlines(config);

    const configPath = getRcloneConfigPath(configPathOpt);
    if (!fs.existsSync(configPath)) throw new AppError('CONFIG_MISSING', `rclone.conf not found at ${configPath}`);

    const current = await getRemoteParams(configPath, remoteName);
    if (!remoteExists(current)) throw new AppError('REMOTE_NOT_FOUND', `Remote '${remoteName}' not found in the config`);
    if (current.type !== pluginName) {
        throw new AppError('TYPE_MISMATCH', `'${remoteName}' is a ${current.type} remote and cannot be edited as ${pluginName}`);
    }

    const newName = String(config.remote_name || remoteName).trim();
    const renaming = newName !== remoteName;
    if (renaming) {
        validateRemoteName(newName);
        if (remoteExists(await getRemoteParams(configPath, newName))) {
            throw new AppError('REMOTE_EXISTS', `Remote '${newName}' already exists in the config`);
        }
        await assertRenameAllowed(remoteName);
    }

    const { set, clear } = planEdit(current, config, allFields, secretFields);
    const final = { ...current, ...set };
    for (const key of clear) delete final[key];
    assertRequiredFields(allFields, final);

    if (!renaming && clear.length === 0 && Object.keys(set).length === 0) {
        return { success: true, message: `No changes to save for '${remoteName}'` };
    }

    const note = await changeConfig(configPath, async (backup) => {
        if (!renaming && clear.length === 0) {
            // Only the changed keys go to rclone, so a token refreshed meanwhile by a
            // running mount is kept.
            checkConfigResult(await rcCall(configPath, 'config/update', { name: remoteName, parameters: set, opt: { obscure: true, nonInteractive: true } }), `update '${remoteName}'`);
            const after = await getRemoteParams(configPath, remoteName);
            for (const [key, value] of Object.entries(set)) {
                if (!(key in after) || (!secretFields.has(key) && after[key] !== value)) {
                    throw new AppError('CONFIG_VERIFY_FAILED', `rclone accepted the change but '${key}' does not hold the new value when read back`);
                }
            }
            return;
        }

        // Removing keys or renaming needs the complete parameter set in one save.
        // Values are stored verbatim (noObscure): stored secrets are already obscured,
        // new ones are obscured by rclone first when rclone keeps that option obscured.
        const passwords = await passwordOptions(configPath, pluginName);
        const parameters = { ...final };
        delete parameters.type;
        for (const [key, value] of Object.entries(set)) {
            if (passwords.has(key)) parameters[key] = (await rcCall(configPath, 'core/obscure', { clear: value })).obscured;
        }
        const expected = { type: pluginName, ...parameters };
        const undo = async (cause) => {
            // Renaming: drop the new copy. Editing in place: put the old parameters back.
            const step = renaming
                ? rcCall(configPath, 'config/delete', { name: newName })
                : rcCall(configPath, 'config/create', { name: remoteName, type: current.type, parameters: Object.fromEntries(Object.entries(current).filter(([key]) => key !== 'type')), opt: { noObscure: true, nonInteractive: true } });
            const failed = await step.then(() => null, e => e);
            if (failed) {
                throw amend(cause, `${cause.detail || cause.message}; undoing it also failed (${failed.message}). Check '${remoteName}'${renaming ? ` and '${newName}'` : ''} in the config${backup ? `; a copy from before the change is in ${backup}` : ''}`);
            }
            throw cause;
        };

        try {
            checkConfigResult(await rcCall(configPath, 'config/create', { name: newName, type: pluginName, parameters, opt: { noObscure: true, nonInteractive: true } }), `save '${newName}'`);
            if (!sameParams(await getRemoteParams(configPath, newName), expected)) {
                throw new AppError('CONFIG_VERIFY_FAILED', `rclone accepted '${newName}' but its settings differ when read back`);
            }
        } catch (e) {
            await undo(e);
        }
        if (renaming) {
            try {
                await rcCall(configPath, 'config/delete', { name: remoteName });
                if (remoteExists(await getRemoteParams(configPath, remoteName))) {
                    throw new AppError('CONFIG_VERIFY_FAILED', `'${remoteName}' is still in the config after deleting it`);
                }
            } catch (e) {
                // Deleting the new copy is only safe while the old one is certainly
                // there. Gone: the rename completed. Unknown: keep both and say so.
                const old = await getRemoteParams(configPath, remoteName).then(p => (remoteExists(p) ? 'present' : 'gone'), () => 'unknown');
                if (old === 'present') await undo(amend(e, `Rename failed, '${remoteName}' is kept: ${e.detail || e.message}`));
                if (old === 'unknown') {
                    throw new AppError('RENAME_UNCERTAIN', `'${newName}' was saved, but whether '${remoteName}' was removed could not be checked (${e.detail || e.message}). Nothing else was deleted; refresh and remove the copy you do not want.${backup ? ` A copy from before the change is in ${backup}.` : ''}`);
                }
            }
        }
    });
    if (renaming && createdThisSession.delete(remoteName)) createdThisSession.add(newName);

    return { success: true, message: withNote(`Remote '${newName}' updated successfully`, note) };
});

handleLocked('delete_remote', { keys: ({ remoteName }) => ['config', 'crontab', `remote:${remoteName}`], operation: 'deleting', record: ({ remoteName, configPathOpt, rollback }) => ({ ...recordRemote({ remoteName, configPathOpt }), rollback: Boolean(rollback) }) }, async (event, { remoteName, configPathOpt, rollback = false, removeManualCron = [] }) => {
    const configPath = getRcloneConfigPath(configPathOpt);
    if (!fs.existsSync(configPath)) {
        return { success: false, code: 'CONFIG_MISSING', message: 'Config file not found' };
    }

    try {
        if (!Array.isArray(removeManualCron) || removeManualCron.some(line => typeof line !== 'string')) {
            throw new AppError('INVALID_ARGUMENT', 'removeManualCron must be a list of cron lines');
        }
        if (rollback && !createdThisSession.has(remoteName)) {
            throw new AppError('ROLLBACK_NOT_ALLOWED', `'${remoteName}' was not created in this session, so it is not removed automatically`);
        }
        getMountDir(remoteName);
        if (!remoteExists(await getRemoteParams(configPath, remoteName))) {
            throw new AppError('REMOTE_NOT_FOUND', `Remote '${remoteName}' not found in the config`);
        }

        // Pre-flight: check every precondition before changing anything, so a
        // failure leaves the mount, the crontab and the config untouched.
        await rcloneConfig.assertParsesOnDisk(configPath);
        const st = await getMountState(remoteName);
        if (rollback) {
            if (st.state !== 'unmounted') {
                throw new AppError('ROLLBACK_NOT_ALLOWED', `'${remoteName}' is not unmounted (${st.state}), so it is not removed automatically`);
            }
        } else {
            if (st.state !== 'mounted' && st.state !== 'unmounted') throw refusalFor(remoteName, st);
            const cronNow = await crontab.read();
            if (cronNow.status === 'error') throw new AppError('CRON_ERROR', cronNow.message);
            if (removeManualCron.length) {
                // Only lines that are currently hand-written entries of this remote may be removed.
                const manual = cronNow.status === 'ok' ? findEntries(cronNow.content, remoteName).manual : [];
                if (removeManualCron.some(line => !manual.includes(line))) {
                    throw new AppError('CRON_LINE_NOT_ELIGIBLE', 'A selected cron line is no longer a hand-written entry for this remote; nothing was changed. Reopen the dialog and retry.');
                }
            }
        }

        let warning = '';
        if (!rollback) {
            await unmountRemote(remoteName);
            // Managed entries go automatically; hand-written ones only if explicitly selected.
            const outcome = await crontab.edit(content => {
                const { managed, manual } = findEntries(content, remoteName);
                const doomed = [...managed, ...removeManualCron.filter(line => manual.includes(line))];
                return doomed.length ? removeLines(content, doomed) : null;
            });
            if (outcome.outcome === 'unavailable') {
                warning = cronUnavailableWarning(unavailableState(outcome));
            } else if (outcome.outcome === 'written' || outcome.outcome === 'unchanged') {
                if (outcome.outcome === 'written') {
                    const after = findEntries(outcome.after.content, remoteName);
                    if (after.managed.length > 0 || removeManualCron.some(line => after.manual.includes(line))) {
                        throw new AppError('CRON_VERIFY_FAILED', 'crontab accepted the change but an entry is still present when read back');
                    }
                }
                const kept = findEntries(outcome.before.content, remoteName).manual.filter(line => !removeManualCron.includes(line));
                if (kept.length) {
                    warning = `cron entries written by hand were left in place (${kept.length}): ${kept.join(' | ')}`;
                }
            } else {
                throw cronEditError(outcome, 'remove the auto-mount entry');
            }
        }

        const note = await changeConfig(configPath, async () => {
            await rcCall(configPath, 'config/delete', { name: remoteName });
            if (remoteExists(await getRemoteParams(configPath, remoteName))) {
                throw new AppError('CONFIG_VERIFY_FAILED', `rclone accepted the delete but '${remoteName}' is still in the config`);
            }
        });
        createdThisSession.delete(remoteName);
        return { success: true, message: withNote(`Deleted remote ${remoteName}${warning ? `. Warning: ${warning}` : ''}`, note) };
    } catch (e) {
        return { success: false, code: e.code || 'DELETE_FAILED', message: `Failed to delete remote: ${e.detail || e.message}` };
    }
});

ipcMain.handle('open_file_dialog', async () => {
    const { filePaths } = await dialog.showOpenDialog({
        properties: ['openFile'],
        filters: [{ name: 'Config Files', extensions: ['conf'] }]
    });
    return filePaths.length > 0 ? filePaths[0] : null;
});

ipcMain.handle('select_file', async () => {
    const { canceled, filePaths } = await dialog.showOpenDialog({
        properties: ['openFile'],
        title: 'Select File'
    });
    return canceled || filePaths.length === 0 ? null : filePaths[0];
});

ipcMain.handle('get_remote_config', async (event, { remoteName, configPathOpt }) => {
    const configPath = getRcloneConfigPath(configPathOpt);
    if (!fs.existsSync(configPath)) throw new AppError('CONFIG_MISSING', `rclone.conf not found at ${configPath}`);

    const params = await getRemoteParams(configPath, remoteName);
    if (!remoteExists(params)) throw new AppError('REMOTE_NOT_FOUND', `Remote '${remoteName}' not found in config`);
    // Only the fields the form shows go to the renderer, and never a stored secret:
    // password fields stay empty in the form, meaning "keep".
    const pluginData = loadPluginData(params.type);
    const secret = getSecretFieldNames(pluginData);
    const shown = new Set(getPluginFields(pluginData).flatMap(field => [field.name, ...(field.legacy_names || [])]));
    const result = {};
    for (const [key, value] of Object.entries(params)) {
        if (key === 'type' || (shown.has(key) && !secret.has(key) && value !== 'undefined')) result[key] = value;
    }
    return result;
});

// Unlocks an encrypted config for this session. The password reaches rclone only
// through the environment of its processes; it is never written anywhere.
handleLocked('unlock_config', { keys: () => ['config'], operation: 'unlocking the config' }, async (event, { configPathOpt, password }) => {
    try {
        await rcloneConfig.unlock(getRcloneConfigPath(configPathOpt), password);
        return { success: true, message: 'Config unlocked for this session' };
    } catch (e) {
        return failureFrom(e);
    }
});

// --- Legacy Mount and Cron Handlers ---
// Old versions mounted under ~/mnt and did not always write the marker comment,
// so identify legacy entries by the old mount path instead of the marker.
function getLegacyDir() {
    return path.join(os.homedir(), 'mnt');
}

function isLegacyCronLine(line) {
    if (/^\s*#/.test(line)) return false; // a comment is never an entry
    const legacyDir = getLegacyDir();
    return line.includes('rclone mount') && (
        line.includes(legacyDir + path.sep) ||
        line.includes('~/mnt/') ||
        line.includes('$HOME/mnt/')
    );
}

// Legacy mounts are rclone FUSE mounts directly under ~/mnt, taken from the mount
// table. Other mounts the user keeps there (sshfs, NFS, ...) are never listed.
function legacyRcloneMounts(entries) {
    const dirs = new Set([getLegacyDir()]);
    try { dirs.add(fs.realpathSync(getLegacyDir())); } catch (e) { }
    return [...dirs]
        .flatMap(dir => mountinfo.mountsDirectlyUnder(entries, dir))
        .filter(entry => entry.fsType === 'fuse.rclone');
}

ipcMain.handle('check_legacy_state', () => legacyState());

async function legacyState() {
    // Mounts and crontab are checked independently: one failing never hides the other.
    let mounts = [];
    let mountDetails = [];
    let mountsError = '';
    const table = await loadMountTable();
    if (table.error) {
        mountsError = table.error.message;
    } else {
        const found = legacyRcloneMounts(table.entries);
        mounts = found.map(entry => entry.mountPoint);
        mountDetails = found.map(entry => ({ path: entry.mountPoint, source: entry.source }));
    }

    let legacyCrons = [];
    let cronNote = '';
    const cron = await crontab.read();
    if (cron.status === 'ok') {
        legacyCrons = cron.content.split('\n').filter(isLegacyCronLine);
    } else if (cron.status !== 'empty') {
        cronNote = cronProblem(cron);
    }

    return { mounts, mountDetails, legacyCrons, mountsError, cronNote };
}

// Removes only the exact lines the user ticked in the dialog, and only if they are
// still legacy entries. Nothing is removed that was not individually selected.
handleLocked('remove_legacy_crons', { keys: () => ['crontab'], operation: 'cleaning up legacy entries' }, async (event, lines) => {
    if (!Array.isArray(lines) || lines.some(line => typeof line !== 'string')) {
        return { success: false, count: 0, error: 'expected the list of selected cron lines' };
    }
    if (lines.length === 0) return { success: true, count: 0 };

    let removed = 0;
    const outcome = await crontab.edit(content => {
        const pending = [...lines];
        const kept = [];
        removed = 0;
        for (const line of content.split('\n')) {
            const at = pending.indexOf(line);
            if (at !== -1 && isLegacyCronLine(line)) {
                pending.splice(at, 1);
                removed++;
            } else {
                kept.push(line);
            }
        }
        return removed === 0 ? null : kept.join('\n');
    });
    if (outcome.outcome === 'unchanged') {
        return { success: false, count: 0, error: 'the selected entries are no longer in the crontab' };
    }
    if (outcome.outcome === 'unavailable') {
        return { success: false, count: 0, error: cronUnavailableWarning(unavailableState(outcome)) };
    }
    if (outcome.outcome === 'written') {
        return { success: removed === lines.length, count: removed, ...(removed === lines.length ? {} : { error: `${lines.length - removed} selected entries were no longer in the crontab` }) };
    }
    return { success: false, count: 0, error: cronEditError(outcome, 'remove legacy auto-mount entries').detail };
});

handleLocked('unmount_legacy_mounts', { keys: () => ['legacy-mounts'], operation: 'cleaning up legacy mounts' }, async (event, paths) => {
    if (!Array.isArray(paths)) {
        return { success: false, count: 0, results: [], error: 'expected a list of mount paths' };
    }
    const table = await loadMountTable();
    if (table.error) return { success: false, count: 0, results: [], error: table.error.message };

    // Only paths that the mount table currently reports as legacy rclone mounts.
    const allowed = new Set(legacyRcloneMounts(table.entries).map(entry => entry.mountPoint));
    const results = [];
    for (const mountPoint of paths) {
        if (!allowed.has(mountPoint)) {
            results.push({ path: mountPoint, ok: false, error: 'not a legacy rclone mount; left untouched' });
            continue;
        }
        try {
            await releaseMount(mountPoint, false);
            const after = await loadMountTable();
            if (after.error || legacyRcloneMounts(after.entries).some(entry => entry.mountPoint === mountPoint)) {
                throw new Error('the mount was not released; close programs using it and retry');
            }
            try { fs.rmdirSync(mountPoint); } catch (e) { }
            results.push({ path: mountPoint, ok: true });
        } catch (e) {
            results.push({ path: mountPoint, ok: false, error: e.detail || e.message });
        }
    }
    const count = results.filter(r => r.ok).length;
    return { success: count === paths.length, count, results };
});

// --- Health check and reconciliation (issue #10) ---
// Every check is read-only and isolated: one that fails is reported as unknown and
// never hides the others. Each fix is a separate, confirmed action that re-checks
// its preconditions and only touches the exact items the user selected.

function managedRoot() {
    return path.join(getRuntimeDir(), 'rclone-mounts');
}

function findOnPath(tool) {
    return (process.env.PATH || '').split(path.delimiter).some(dir => {
        if (!dir) return false;
        try {
            fs.accessSync(path.join(dir, tool), fs.constants.X_OK);
            return true;
        } catch {
            return false; // not in this directory
        }
    });
}

// Remote names in the config, or null with the reason when they are unknown. A
// missing config counts as unknown too: it may be a typo or an unmounted disk, and
// "no remotes" would make every auto-mount line look like an orphan.
async function readRemoteNames(configPath) {
    if (!fs.existsSync(configPath)) return { names: null, state: 'missing', message: `${configPath} does not exist` };
    try {
        const dump = await rcCall(configPath, 'config/dump', {});
        await rcloneConfig.assertParsesOnDisk(configPath);
        return { names: Object.keys(dump || {}), state: 'ok' };
    } catch (e) {
        const locked = e.code === 'CONFIG_ENCRYPTED' || e.code === 'CONFIG_LOCKED';
        const state = locked ? 'locked' : e.code === 'CONFIG_INVALID' ? 'invalid' : 'error';
        return { names: null, state, message: e.detail || e.message };
    }
}

// Directories directly under the managed root that belong to no remote.
function findOrphanDirs(remotes, table) {
    const root = managedRoot();
    let entries;
    try {
        entries = fs.readdirSync(root, { withFileTypes: true });
    } catch (e) {
        if (e.code === 'ENOENT') return { empty: [], nonEmpty: [] };
        return { error: `Cannot read ${root}: ${e.message}` };
    }
    const mounted = new Set((table.entries || []).map(entry => entry.mountPoint));
    const empty = [];
    const nonEmpty = [];
    for (const entry of entries) {
        if (!entry.isDirectory() || remotes.includes(entry.name)) continue;
        const full = path.join(root, entry.name);
        if (mounted.has(mountinfo.canonicalizeMountPoint(full, fs))) {
            nonEmpty.push(`${full} (something is mounted here)`);
            continue;
        }
        try {
            (fs.readdirSync(full).length ? nonEmpty : empty).push(full);
        } catch (e) {
            nonEmpty.push(`${full} (${e.message})`);
        }
    }
    return { empty, nonEmpty };
}

// Whether a managed line mounts from the config that is selected now. Lines of
// another config file are never offered for removal.
function lineUsesConfig(line, configPath) {
    const lineConfig = managedConfigOf(line);
    if (lineConfig === undefined) return false;
    if (lineConfig === null) return configPath === getRcloneConfigPath(null);
    return getRcloneConfigPath(lineConfig) === configPath;
}

function isOrphanManagedLine(line, remotes, configPath) {
    const remote = managedRemoteOf(line);
    return remote !== null && lineUsesConfig(line, configPath) && !remotes.includes(remote);
}

function cronFacts(cron, remotes, configPath) {
    if (cron.status === 'unavailable') return { status: 'unavailable', problem: cronProblem(cron) };
    if (cron.status !== 'ok' && cron.status !== 'empty') return { status: 'error', problem: cronProblem(cron) };
    if (remotes === null) return { status: 'ok', orphanManaged: [], otherConfig: [], unattributed: [] };
    const lines = (cron.content || '').split('\n');
    return {
        status: 'ok',
        orphanManaged: lines.filter(line => isOrphanManagedLine(line, remotes, configPath)).map(line => ({ line, remote: managedRemoteOf(line) })),
        otherConfig: lines.filter(line => managedRemoteOf(line) !== null && !lineUsesConfig(line, configPath)),
        unattributed: lines.filter(line => managedRemoteOf(line) === null && looksLikeRcloneMount(line) && !isLegacyCronLine(line) &&
            !remotes.some(remote => classifyCronLine(line, remote) === 'manual'))
    };
}

// The present state of what an interrupted operation touched.
async function interruptedNow(entry, configPath, remotes, cron) {
    if (entry.corrupt) return {};
    if (entry.configPath && entry.configPath !== configPath) {
        return { error: `recorded for another config file (${entry.configPath})` };
    }
    const now = {};
    const names = [entry.remoteName, entry.newName].filter((name, i, all) => name && all.indexOf(name) === i);
    if (remotes !== null && /remote_with_plugin|delete_remote/.test(entry.channel)) {
        now.inConfig = Object.fromEntries(names.map(name => [name, remotes.includes(name)]));
    }
    if (entry.remoteName && remotes !== null && remotes.includes(entry.remoteName)) {
        now.mount = MOUNT_LABELS[(await getMountState(entry.remoteName)).state];
        if (cron.status === 'ok' || cron.status === 'empty') now.cron = CRON_LABELS[cronStateOf(cron.content, entry.remoteName)];
    }
    if (entry.channel === 'update_remote_with_plugin' && entry.newName && entry.newName !== entry.remoteName &&
        remotes !== null && remotes.includes(entry.remoteName) && remotes.includes(entry.newName)) {
        const [oldParams, newParams] = await Promise.all([getRemoteParams(configPath, entry.remoteName), getRemoteParams(configPath, entry.newName)]);
        now.renamePending = sameParams(oldParams, newParams);
    }
    return now;
}

async function healthFacts(configPath) {
    const facts = { unknown: [], leftovers: startupLeftovers };
    const isolated = async (id, title, fn) => {
        try {
            return await fn();
        } catch (e) {
            facts.unknown.push({ id, title, message: e.detail || e.message });
            return undefined;
        }
    };

    facts.rclone = await rcloneConfig.checkVersion().then(
        version => ({ status: 'ok', version }),
        e => ({ status: 'error', code: e.code, message: e.detail || e.message })
    );
    facts.mountTools = { found: ['fusermount3', 'fusermount'].filter(findOnPath) };

    const config = { path: configPath, permissions: null };
    try {
        const st = fs.statSync(configPath);
        config.permissions = { mode: st.mode, owned: st.uid === os.userInfo().uid };
    } catch (e) {
        if (e.code !== 'ENOENT') facts.unknown.push({ id: 'config-stat', title: 'Config permissions unknown', message: e.message });
    }
    let remotes = null;
    if (facts.rclone.status === 'ok') {
        const read = await readRemoteNames(configPath);
        remotes = read.names;
        config.state = read.state;
        config.message = read.message;
    }
    config.plainBackup = await isolated('backup', 'The config backup could not be checked', () => plainBackupBesideEncrypted(configPath)) || null;
    facts.config = config;

    const table = await loadMountTable();
    if (remotes !== null) {
        facts.mounts = table.error
            ? { error: `Cannot read the system mount table: ${table.error.message}` }
            : await Promise.all(remotes.map(async remote => ({ remote, ...(await getMountState(remote, table)) })));
        facts.orphanDirs = table.error ? { error: `Cannot read the system mount table: ${table.error.message}` } : findOrphanDirs(remotes, table);
    }

    const cron = await crontab.read();
    facts.cron = cronFacts(cron, remotes, configPath);
    facts.legacy = await isolated('legacy', 'Legacy setup could not be checked', async () => {
        const state = await legacyState();
        return { mounts: state.mounts, crons: state.legacyCrons };
    });
    facts.interrupted = (await isolated('interrupted', 'Interrupted operations could not be checked', async () => {
        const found = journal.interrupted();
        return Promise.all(found.map(async entry => ({ entry, now: await interruptedNow(entry, configPath, remotes, cron).catch(e => ({ error: e.message })) })));
    })) || [];
    return facts;
}

// The backup path when the config is encrypted but its backup copy is not (it was
// taken before the user encrypted the config), else null.
function plainBackupBesideEncrypted(configPath) {
    if (!rcloneConfig.isEncrypted(configPath)) return null;
    const backup = fs.realpathSync(configPath) + BACKUP_SUFFIX;
    let content;
    try {
        content = fs.readFileSync(backup, 'utf8');
    } catch (e) {
        if (e.code === 'ENOENT') return null;
        throw e;
    }
    return detectConfigFormat(content) === 'plain' ? backup : null;
}

handleLocked('delete_config_backup', { keys: () => ['config'], operation: 'deleting the config backup' }, async (event, { configPathOpt } = {}) => {
    try {
        const backup = plainBackupBesideEncrypted(getRcloneConfigPath(configPathOpt));
        if (!backup) throw new AppError('NOT_FOUND', 'There is no unencrypted backup beside an encrypted config any more');
        fs.unlinkSync(backup);
        return { success: true, message: `Deleted ${backup}` };
    } catch (e) {
        return failureFrom(e);
    }
});

ipcMain.handle('get_health', async (event, { configPathOpt } = {}) => buildHealthReport(await healthFacts(getRcloneConfigPath(configPathOpt))));

// Removes only empty directories directly under the managed root that belong to no
// remote and have nothing mounted on them, re-checked one by one.
handleLocked('remove_orphan_dirs', { keys: () => ['config', 'mount-dirs'], operation: 'removing empty mount directories' }, async (event, { paths, configPathOpt } = {}) => {
    if (!Array.isArray(paths) || paths.length === 0 || paths.some(p => typeof p !== 'string')) {
        return { success: false, code: 'INVALID_ARGUMENT', message: 'Select the directories to remove', results: [] };
    }
    const { names, message } = await readRemoteNames(getRcloneConfigPath(configPathOpt));
    if (names === null) return { success: false, code: 'CONFIG_UNREADABLE', message: `The remotes are unknown, so nothing was removed: ${message}`, results: [] };
    const table = await loadMountTable();
    if (table.error) return { success: false, code: 'MOUNT_UNKNOWN', message: `Cannot read the system mount table: ${table.error.message}`, results: [] };
    const mounted = new Set(table.entries.map(entry => entry.mountPoint));
    const results = paths.map(p => {
        const name = path.basename(p);
        if (path.dirname(p) !== managedRoot() || !name || name === '.' || name === '..') return { path: p, ok: false, error: 'not directly under the managed mount directory' };
        if (names.includes(name)) return { path: p, ok: false, error: `belongs to the remote ${name}` };
        if (mounted.has(mountinfo.canonicalizeMountPoint(p, fs))) return { path: p, ok: false, error: 'something is mounted here' };
        try {
            fs.rmdirSync(p); // non-recursive: a directory with content stays
            return { path: p, ok: true };
        } catch (e) {
            return { path: p, ok: false, error: e.code === 'ENOENT' ? 'already gone' : e.message };
        }
    });
    return { success: results.every(r => r.ok), results, message: `${results.filter(r => r.ok).length} of ${results.length} directories removed` };
});

// Removes the selected de_rclone auto-mount lines of remotes that no longer exist.
handleLocked('remove_orphan_cron', { keys: () => ['crontab', 'config'], operation: 'removing auto-mount entries' }, async (event, { lines, configPathOpt } = {}) => {
    try {
        if (!Array.isArray(lines) || lines.length === 0 || lines.some(line => typeof line !== 'string')) {
            throw new AppError('INVALID_ARGUMENT', 'Select the entries to remove');
        }
        const configPath = getRcloneConfigPath(configPathOpt);
        const { names, message } = await readRemoteNames(configPath);
        if (names === null) throw new AppError('CONFIG_UNREADABLE', `The remotes are unknown, so nothing was removed: ${message}`);
        const outcome = await crontab.edit(content => {
            const present = content.split('\n');
            if (lines.some(line => !present.includes(line) || !isOrphanManagedLine(line, names, configPath))) {
                throw new AppError('CRON_LINE_NOT_ELIGIBLE', 'A selected line is no longer an auto-mount entry of a missing remote; nothing was changed. Refresh and retry.');
            }
            return removeLines(content, lines);
        });
        if (outcome.outcome !== 'written') throw cronEditError(outcome, 'remove the auto-mount entries');
        const after = outcome.after.content.split('\n');
        if (lines.some(line => after.includes(line))) {
            throw new AppError('CRON_VERIFY_FAILED', 'crontab accepted the change but an entry is still present when read back');
        }
        return { success: true, count: lines.length, message: `Removed ${lines.length} auto-mount entr${lines.length === 1 ? 'y' : 'ies'}` };
    } catch (e) {
        return failureFrom(e);
    }
});

handleLocked('fix_config_permissions', { keys: () => ['config'], operation: 'changing config permissions' }, async (event, { configPathOpt } = {}) => {
    const result = restrictPermissions(getRcloneConfigPath(configPathOpt), fs, os.userInfo().uid);
    if (result.changed) return { success: true, message: result.message };
    if (result.warning) return { success: false, code: 'CONFIG_PERMISSIONS', message: result.warning };
    return { success: true, message: 'The config is already readable only by you.' };
});

function interruptedEntryKeys({ id }) {
    const entry = journal.interrupted().find(e => e.id === id);
    return ['config', 'crontab', 'journal', ...(entry ? [entry.remoteName, entry.newName].filter(Boolean).map(name => `remote:${name}`) : [])];
}

// Settles an interrupted operation: forget it, or finish/undo an interrupted rename
// when both names still exist with identical settings.
handleLocked('resolve_interrupted', { keys: interruptedEntryKeys, operation: 'settling an interrupted operation' }, async (event, { id, action, configPathOpt } = {}) => {
    try {
        const entry = journal.interrupted().find(e => e.id === id);
        if (!entry) throw new AppError('NOT_FOUND', 'That interrupted operation is no longer pending');
        if (action === 'dismiss') {
            journal.dismiss(id);
            return { success: true, message: 'Dismissed' };
        }
        if (action !== 'finish_rename' && action !== 'undo_rename') throw new AppError('INVALID_ARGUMENT', `Unknown action ${action}`);
        const configPath = getRcloneConfigPath(configPathOpt);
        if (entry.channel !== 'update_remote_with_plugin' || !entry.newName || entry.newName === entry.remoteName || entry.configPath !== configPath) {
            throw new AppError('INVALID_ARGUMENT', 'This interrupted operation is not a rename in the current config');
        }
        const [oldParams, newParams] = await Promise.all([getRemoteParams(configPath, entry.remoteName), getRemoteParams(configPath, entry.newName)]);
        if (!remoteExists(oldParams) || !remoteExists(newParams) || !sameParams(oldParams, newParams)) {
            throw new AppError('RENAME_STATE_CHANGED', `${entry.remoteName} and ${entry.newName} no longer both exist with the same settings; nothing was changed.`);
        }
        const doomed = action === 'finish_rename' ? entry.remoteName : entry.newName;
        await assertRenameAllowed(doomed);
        const note = await changeConfig(configPath, async () => {
            await rcCall(configPath, 'config/delete', { name: doomed });
            if (remoteExists(await getRemoteParams(configPath, doomed))) {
                throw new AppError('CONFIG_VERIFY_FAILED', `rclone accepted the delete but '${doomed}' is still in the config`);
            }
        });
        journal.dismiss(id);
        const kept = action === 'finish_rename' ? entry.newName : entry.remoteName;
        return { success: true, message: withNote(`Kept ${kept} and removed the duplicate ${doomed}`, note) };
    } catch (e) {
        return failureFrom(e);
    }
});
