'use strict';

// Every remote type de_rclone can add, end to end against a real server of that
// type (test/remotes/compose.yml): the real main.js handlers with real rclone (via
// helpers/real-app), the config fields exactly as the Add Remote form sends them.
//
// Per type: add -> stored by rclone (secrets obscured where rclone obscures them)
// -> listed -> connection test and latency check succeed -> a file round-trips
// through the configured remote -> a wrong secret makes the connection test fail
// and the right one restores it -> mount and read the file (when FUSE is
// available) -> rename -> delete.
//
//   docker compose -f test/remotes/compose.yml up -d
//   DE_RCLONE_REMOTES=1 [DE_RCLONE_REAL_FUSE=1] node --test test/remotes/*.test.cjs

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const childProcess = require('node:child_process');
const { createRealApp, fuseUnavailableReason, sleep } = require('../helpers/real-app.cjs');

const root = path.resolve(__dirname, '..', '..');
const skip = process.env.DE_RCLONE_REMOTES === '1' ? false : 'DE_RCLONE_REMOTES=1 is not set (start test/remotes/compose.yml first)';
const fuseSkip = fuseUnavailableReason();

// Azurite's well-known development account key (public, documented by Microsoft).
const AZURITE_KEY = 'Eby8vdM02xNOcqFlqUwJPLlmEtlCDXJ1OUzFT50uSRZ6IFsuFq2UVErCz4I6tq/K1SZFPTOtr/KBHBeksoGMGw==';

// What the user types into the Add Remote form for each type, the path inside the
// remote where the test may write, and a wrong value for the secret field.
const REMOTES = [
    { type: 'sftp', form: { host: '127.0.0.1', port: '39022', user: 'tester', pass: 'secret' }, dir: 'upload', secret: 'pass', wrong: 'not-the-password', obscured: true },
    { type: 'ftp', form: { host: '127.0.0.1', port: '39021', user: 'tester', pass: 'secret' }, dir: '', secret: 'pass', wrong: 'not-the-password', obscured: true },
    { type: 'webdav', form: { url: 'http://127.0.0.1:39080/', vendor: 'other', user: 'tester', pass: 'secret' }, dir: '', secret: 'pass', wrong: 'not-the-password', obscured: true },
    { type: 's3', form: { provider: 'Other', access_key_id: 'tester', secret_access_key: 'secret-key-for-tests', endpoint: 'http://127.0.0.1:39070' }, dir: 'de-rclone-bucket', makeDir: true, secret: 'secret_access_key', wrong: 'not-the-secret-key', obscured: false },
    { type: 'smb', form: { host: '127.0.0.1', port: '39445', user: 'tester', pass: 'secret' }, dir: 'share', secret: 'pass', wrong: 'not-the-password', obscured: true },
    { type: 'azureblob', form: { account: 'devstoreaccount1', key: AZURITE_KEY, endpoint: 'http://127.0.0.1:39000/devstoreaccount1' }, dir: 'de-rclone-container', makeDir: true, secret: 'key', wrong: Buffer.alloc(64, 1).toString('base64'), obscured: false }
];

// The config object renderer/app.js builds in the Add Remote dialog: every field of
// the plugin, the typed value or the field's default; checkboxes as 'true'/'false';
// empty fields left out.
function formConfig(plugin, typed) {
    const config = {};
    for (const field of [...(plugin.basic_fields || []), ...(plugin.advanced_fields || [])]) {
        const value = typed[field.name];
        if (field.type === 'checkbox') {
            config[field.name] = String(value ?? field.default ?? 'false') === 'true' ? 'true' : 'false';
            continue;
        }
        const chosen = value || field.default;
        if (chosen !== undefined && chosen !== null && chosen !== '') config[field.name] = String(chosen);
    }
    return config;
}

const loadPlugin = (type) => JSON.parse(fs.readFileSync(path.join(root, 'plugins', type, 'config.json'), 'utf8'));
const plain = (value) => JSON.parse(JSON.stringify(value));

test('every plugin has a server in this suite', () => {
    const plugins = fs.readdirSync(path.join(root, 'plugins')).filter(name => fs.existsSync(path.join(root, 'plugins', name, 'config.json'))).sort();
    assert.deepEqual(plugins, REMOTES.map(r => r.type).sort());
});

// The servers start in a few seconds; wait until each one answers rclone.
test.before(async () => {
    if (skip) return;
    const app = { configPath: '/dev/null' };
    const deadline = Date.now() + 90000;
    for (const r of REMOTES) {
        const plugin = loadPlugin(r.type);
        const config = formConfig(plugin, r.form);
        const flags = Object.entries(config).map(([k, v]) => `${k}='${r.obscured && k === r.secret ? childProcess.execFileSync('rclone', ['obscure', v], { encoding: 'utf8' }).trim() : v}'`);
        const remote = `:${r.type},${flags.join(',')}:`;
        for (;;) {
            try {
                childProcess.execFileSync('rclone', ['--config', app.configPath, 'lsf', '--max-depth', '1', remote], { stdio: 'pipe', timeout: 15000 });
                break;
            } catch (e) {
                if (Date.now() > deadline) throw new Error(`${r.type} server not ready: ${String(e.stderr || e.message).trim().split('\n').pop()}`);
                await sleep(1000);
            }
        }
    }
});

for (const r of REMOTES) {
    test(`${r.type}: add, connect, transfer, wrong secret, mount, rename and delete through the app`, { skip, timeout: 180000 }, async (t) => {
        const app = createRealApp(t, { config: null });
        const plugin = loadPlugin(r.type);
        const name = `test-${r.type}`;
        const rclone = (args, options = {}) => app.run('rclone', ['--config', app.configPath, ...args], { stdio: 'pipe', timeout: 60000, ...options });
        const dump = () => JSON.parse(rclone(['config', 'dump']));
        const target = (remote) => `${remote}:${r.dir ? `${r.dir}/` : ''}de_rclone-${process.pid}`;

        // 1. Add exactly what the form would send.
        const config = { remote_name: name, ...formConfig(plugin, r.form) };
        const added = await app.invoke('add_remote_with_plugin', { pluginName: r.type, config });
        assert.equal(added.success, true, added.message);

        // 2. rclone stored it: the type, every field, the secret obscured where rclone obscures it.
        const stored = dump()[name];
        assert.equal(stored.type, r.type);
        for (const [key, value] of Object.entries(config)) {
            if (key === 'remote_name') continue;
            if (key === r.secret && r.obscured) {
                assert.notEqual(stored[key], value, `${key} must not be stored in plain text`);
                assert.equal(app.run('rclone', ['reveal', '--', stored[key]]).trim(), value);
            } else {
                assert.equal(stored[key], value, `field ${key}`);
            }
        }
        assert.deepEqual(plain((await app.invoke('get_remotes')).map(x => [x.name, x.type])), [[name, r.type]]);
        const form = await app.invoke('get_remote_config', { remoteName: name });
        assert.equal(r.secret in form, false, 'the secret never goes back to the form');

        // 3. The app's own connection test and latency check.
        const tested = await app.invoke('test_connection', { remoteName: name });
        assert.equal(tested.success, true, tested.message);
        const latency = await app.invoke('check_latency', { remoteName: name });
        assert.equal(latency.success, true, latency.error);
        assert.ok(latency.latency >= 0);

        // 4. A file round-trips through the configured remote.
        if (r.makeDir) rclone(['mkdir', `${name}:${r.dir}`]);
        const content = `hello from de_rclone ${r.type} ${Date.now()}\n`;
        rclone(['rcat', `${target(name)}/hello.txt`], { input: content });
        assert.equal(rclone(['cat', `${target(name)}/hello.txt`]), content);

        // 5. A wrong secret fails the connection test with the server's reason; the right one restores it.
        assert.equal((await app.invoke('update_remote_with_plugin', { remoteName: name, pluginName: r.type, config: { remote_name: name, [r.secret]: r.wrong } })).success, true);
        const failed = await app.invoke('test_connection', { remoteName: name });
        assert.equal(failed.success, false, 'a wrong secret must not pass the connection test');
        assert.match(failed.message, /Connection test failed: \S/);
        assert.doesNotMatch(failed.message, /\d{4}\/\d\d\/\d\d \d\d:\d\d|NOTICE|<\?xml|<Error>/, 'one readable line, no log noise');
        t.diagnostic(`wrong ${r.secret}: ${failed.message}`);
        assert.equal((await app.invoke('check_latency', { remoteName: name })).success, false);
        assert.equal((await app.invoke('update_remote_with_plugin', { remoteName: name, pluginName: r.type, config: { remote_name: name, [r.secret]: r.form[r.secret] } })).success, true);
        assert.equal((await app.invoke('test_connection', { remoteName: name })).success, true);
        // An empty secret field keeps the stored one.
        assert.equal((await app.invoke('update_remote_with_plugin', { remoteName: name, pluginName: r.type, config: { remote_name: name, [r.secret]: '' } })).success, true);
        assert.equal((await app.invoke('test_connection', { remoteName: name })).success, true);

        // 6. Mount it and read the file through the kernel.
        if (!fuseSkip) {
            const mounted = await app.invoke('mount_remote', { remoteName: name });
            assert.equal(mounted.success, true, mounted.message);
            const viaMount = path.join(app.mountDir(name), r.dir, `de_rclone-${process.pid}`, 'hello.txt');
            assert.equal(fs.readFileSync(viaMount, 'utf8'), content);
            const unmounted = await app.invoke('unmount_remote', { remoteName: name });
            assert.equal(unmounted.success, true, unmounted.message);
        } else {
            t.diagnostic(`mount step skipped: ${fuseSkip}`);
        }

        // 7. Rename keeps it working; delete removes it from the config (the server's data stays).
        const renamed = `${name}-renamed`;
        assert.equal((await app.invoke('update_remote_with_plugin', { remoteName: name, pluginName: r.type, config: { remote_name: renamed } })).success, true);
        assert.equal((await app.invoke('test_connection', { remoteName: renamed })).success, true);
        assert.equal(rclone(['cat', `${target(renamed)}/hello.txt`]), content);
        rclone(['purge', target(renamed)]);
        const deleted = await app.invoke('delete_remote', { remoteName: renamed });
        assert.equal(deleted.success, true, deleted.message);
        assert.deepEqual(dump(), {});
    });
}
