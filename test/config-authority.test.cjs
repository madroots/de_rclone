'use strict';

// Issue #6 acceptance: rclone is the only reader and writer of rclone.conf.
// The real main.js handlers run against a REAL rclone rcd (helpers/app-harness);
// every assertion about the config reads it back through real rclone.

const baseTest = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createApp, rcloneSkip } = require('./helpers/app-harness.cjs');
const { detectConfigFormat } = require('../lib/configfile');

const test = (name, fn) => baseTest(name, { skip: rcloneSkip, timeout: 60000 }, fn);

// Values from the app's vm realm, made comparable with deepStrictEqual.
const plain = (value) => JSON.parse(JSON.stringify(value));
const injected = (what) => Object.assign(new Error(`injected failure: ${what}`), { code: 'EINJECTED' });
const fooCron = "@reboot rclone mount 'foo:' '/managed/foo' --daemon # Added by de_rclone: foo\n";

// Encrypts the test config with real rclone; null when this rclone cannot.
function encrypt(app, password) {
    try {
        app.runRclone(['--config', app.configPath, 'config', 'encryption', 'set', '--password-command', `echo ${password}`], { stdio: 'pipe' });
    } catch (e) {
        return `this rclone cannot encrypt a config: ${String(e.stderr || e.message).split('\n')[0]}`;
    }
    return detectConfigFormat(app.readConfig()) === 'encrypted' ? null : 'rclone did not encrypt the config';
}

// ---------------------------------------------------------------- secrets never in argv

test('plain-text secrets never reach a command line: add, edit and rename all pass them in the rc body', async t => {
    const app = createApp(t, { config: null });
    const secrets = ['p@ss "w0rd" $(rm -rf ~) `x`', 'second-Sécret', 'third secret', 'keyfile-pass-1'];
    assert.equal((await app.invoke('add_remote_with_plugin', {
        pluginName: 'sftp', config: { remote_name: 'foo', host: 'h.example', user: 'u', pass: secrets[0], key_file_pass: secrets[3] }
    })).success, true);
    assert.equal((await app.invoke('update_remote_with_plugin', { remoteName: 'foo', pluginName: 'sftp', config: { pass: secrets[1] } })).success, true);
    // A rename (or a cleared field) writes the full set, obscuring the new secret through core/obscure.
    assert.equal((await app.invoke('update_remote_with_plugin', { remoteName: 'foo', pluginName: 'sftp', config: { remote_name: 'bar', pass: secrets[2] } })).success, true);

    for (const argv of app.allCalls()) {
        for (const secret of secrets) assert.ok(!argv.some(arg => arg.includes(secret)), `secret in argv: ${argv.join(' ')}`);
    }
    const stored = app.dumpConfig().bar;
    assert.equal(app.runRclone(['reveal', '--', stored.pass]).trim(), secrets[2]);
    assert.equal(app.runRclone(['reveal', '--', stored.key_file_pass]).trim(), secrets[3]);
    assert.ok(app.state.rcCalls.some(c => c.method === 'core/obscure'), 'the rename path obscured through rclone');
});

// ---------------------------------------------------------------- edits keep what the form does not show

const RICH = [
    '[foo]',
    'type = sftp',
    'host = old.example',
    'user = alice',
    'port = 2222',
    'pass = KmEWjFjrj8ZbA8LW3UuJRBDc0Q7r', // already obscured
    'token = {"access_token":"tok","expiry":"2030-01-01T00:00:00Z"}',
    'shell_type = unix',
    'md5sum_command = md5sum',
    ''
].join('\n');

test('editing never changes keys the form does not show (token, shell_type, ...), nor a secret left empty', async t => {
    const app = createApp(t, { config: RICH });
    const before = app.dumpConfig().foo;
    const result = await app.invoke('update_remote_with_plugin', { remoteName: 'foo', pluginName: 'sftp', config: { host: 'new.example', pass: '' } });
    assert.equal(result.success, true, result.message);
    assert.deepEqual(app.dumpConfig().foo, { ...before, host: 'new.example' });
    const update = app.state.rcCalls.find(c => c.method === 'config/update');
    assert.deepEqual(update.params.parameters, { host: 'new.example' }, 'only the changed key is sent');
});

test('clearing a field removes just that key; everything else, including the token, is byte-identical', async t => {
    const app = createApp(t, { config: RICH });
    const before = app.dumpConfig().foo;
    const result = await app.invoke('update_remote_with_plugin', { remoteName: 'foo', pluginName: 'sftp', config: { port: '' } });
    assert.equal(result.success, true, result.message);
    const { port, ...rest } = before;
    assert.equal(port, '2222');
    assert.deepEqual(app.dumpConfig().foo, rest);
});

test('the edit form never receives stored secrets or tokens', async t => {
    const app = createApp(t, { config: RICH });
    const form = await app.invoke('get_remote_config', { remoteName: 'foo' });
    assert.equal('pass' in form, false);
    assert.equal('token' in form, false);
    assert.equal(form.host, 'old.example');
    assert.equal('shell_type' in form, false, 'keys the form does not render are not sent either');
});

test('keys older versions wrote under a wrong name, and literal "undefined" values, are cleaned up on edit', async t => {
    const app = createApp(t, { config: '[f]\ntype = ftp\nhost = h\nuser = u\nconcurreny = 4\nport = undefined\n' });
    const result = await app.invoke('update_remote_with_plugin', { remoteName: 'f', pluginName: 'ftp', config: { concurrency: '4' } });
    assert.equal(result.success, true, result.message);
    assert.deepEqual(app.dumpConfig().f, { type: 'ftp', host: 'h', user: 'u', concurrency: '4' });
});

test('an edit with nothing to change writes nothing', async t => {
    const app = createApp(t, { config: RICH });
    const bytes = app.readConfig();
    const result = await app.invoke('update_remote_with_plugin', { remoteName: 'foo', pluginName: 'sftp', config: { host: 'old.example', user: 'alice' } });
    assert.match(result.message, /No changes/);
    assert.equal(app.readConfig(), bytes);
    assert.equal(app.state.rcCalls.some(c => /^config\/(create|update|delete)$/.test(c.method)), false);
});

test('add refuses an existing name and a remote of another type cannot be edited as this one', async t => {
    const app = createApp(t);
    await assert.rejects(app.invoke('add_remote_with_plugin', { pluginName: 'sftp', config: { remote_name: 'foo', host: 'h', user: 'u' } }), /REMOTE_EXISTS/);
    await assert.rejects(app.invoke('update_remote_with_plugin', { remoteName: 'foo', pluginName: 'ftp', config: { host: 'x' } }), /TYPE_MISMATCH/);
    await assert.rejects(app.invoke('add_remote_with_plugin', { pluginName: '../sftp', config: { remote_name: 'x' } }), /PLUGIN_NOT_FOUND/);
});

// ---------------------------------------------------------------- rename

test('rename moves every parameter to the new name and removes the old one', async t => {
    const app = createApp(t, { config: RICH });
    const before = app.dumpConfig().foo;
    const result = await app.invoke('update_remote_with_plugin', { remoteName: 'foo', pluginName: 'sftp', config: { remote_name: 'bar' } });
    assert.equal(result.success, true, result.message);
    assert.deepEqual(app.dumpConfig(), { bar: before });
});

for (const [label, setup, pattern] of [
    ['mounted', (app) => app.mount('foo'), /Unmount foo and disable auto-mount first/],
    ['enabled for auto-mount', (app) => { app.state.cron = fooCron; }, /auto-mount entry would still use the old name/],
    ['in a hand-written cron line', (app) => { app.state.cron = "@reboot rclone mount foo: /mnt/x --daemon\n"; }, /hand-written cron entry/],
    ['with an unreadable crontab', (app) => { app.state.cronMode = 'denied'; }, /cannot be checked/]
]) {
    test(`rename is refused while the remote is ${label}, and nothing changes`, async t => {
        const app = createApp(t);
        setup(app);
        const bytes = app.readConfig();
        await assert.rejects(app.invoke('update_remote_with_plugin', { remoteName: 'foo', pluginName: 'sftp', config: { remote_name: 'bar', host: 'h2' } }), (e) => /RENAME_REFUSED/.test(e.message) && pattern.test(e.message));
        assert.equal(app.readConfig(), bytes);
    });
}

test('rename works without crontab installed (nothing can refer to the old name)', async t => {
    const app = createApp(t);
    app.state.cronMode = 'missing';
    const result = await app.invoke('update_remote_with_plugin', { remoteName: 'foo', pluginName: 'sftp', config: { remote_name: 'bar', user: 'u' } });
    assert.equal(result.success, true, result.message);
    assert.deepEqual(Object.keys(app.dumpConfig()).sort(), ['bar', 'prefixfoo']);
});

for (const [step, failWhen] of [
    ['creating the new name', (m, p) => m === 'config/create' && p.name === 'bar'],
    ['verifying the new name', (m, p, n) => m === 'config/get' && p.name === 'bar' && n.created],
    ['deleting the old name', (m, p) => m === 'config/delete' && p.name === 'foo']
]) {
    test(`a rename that fails while ${step} leaves exactly the original remote`, async t => {
        const app = createApp(t, { config: RICH });
        const before = app.dumpConfig();
        const seen = { created: false };
        app.state.onRc = (method, params) => {
            if (method === 'config/create' && params.name === 'bar') {
                const fail = failWhen(method, params, seen);
                seen.created = true;
                if (fail) throw injected(step);
                return;
            }
            if (failWhen(method, params, seen)) throw injected(step);
        };
        await assert.rejects(app.invoke('update_remote_with_plugin', { remoteName: 'foo', pluginName: 'sftp', config: { remote_name: 'bar' } }), /injected failure/);
        app.state.onRc = null;
        assert.deepEqual(app.dumpConfig(), before);
    });
}

test('when undoing a failed rename also fails, the error names both remotes and the backup', async t => {
    const app = createApp(t, { config: RICH });
    app.state.onRc = (method) => {
        if (method === 'config/delete') throw injected('delete');
    };
    await assert.rejects(
        app.invoke('update_remote_with_plugin', { remoteName: 'foo', pluginName: 'sftp', config: { remote_name: 'bar' } }),
        (e) => /'foo' and 'bar'/.test(e.message) && /rclone\.conf\.de_rclone\.bak/.test(e.message)
    );
});

test('an in-place edit whose read-back fails puts the previous parameters back', async t => {
    const app = createApp(t, { config: RICH });
    const before = app.dumpConfig();
    let creates = 0;
    app.state.onRc = (method, params) => {
        if (method === 'config/create') creates++;
        if (method === 'config/get' && params.name === 'foo' && creates === 1) throw injected('read-back');
    };
    await assert.rejects(app.invoke('update_remote_with_plugin', { remoteName: 'foo', pluginName: 'sftp', config: { port: '' } }), /injected failure/);
    app.state.onRc = null;
    assert.equal(creates, 2, 'the change and its undo');
    assert.deepEqual(app.dumpConfig(), before);
});

test('a failed add leaves no half-made remote behind', async t => {
    const app = createApp(t);
    const before = app.dumpConfig();
    app.state.onRc = (method, params) => {
        if (method === 'config/get' && params.name === 'newone' && app.state.rcCalls.some(c => c.method === 'config/create')) throw injected('read-back');
    };
    await assert.rejects(app.invoke('add_remote_with_plugin', { pluginName: 'sftp', config: { remote_name: 'newone', host: 'h', user: 'u' } }), /injected failure/);
    app.state.onRc = null;
    assert.deepEqual(app.dumpConfig(), before);
});

// ---------------------------------------------------------------- crashes

test('killing rclone in the middle of changes leaves either the old or the new config, never a partial one', async t => {
    const app = createApp(t);
    await app.invoke('get_remotes');
    let expected = 'foo.example';
    for (let i = 0; i < 12; i++) {
        const next = `host-${i}.example`;
        const change = app.invoke('update_remote_with_plugin', { remoteName: 'foo', pluginName: 'sftp', config: { host: next, user: 'u' } });
        await new Promise(r => setTimeout(r, (i * 7) % 25));
        for (const child of app.rcdProcesses()) if (child.exitCode === null) child.kill('SIGKILL');
        const result = await change.then(r => r, e => ({ success: false, message: e.message }));
        const now = app.dumpConfig(); // real rclone must parse it
        assert.ok([expected, next].includes(now.foo.host), `iteration ${i}: host ${now.foo.host} (${result.message})`);
        assert.deepEqual(Object.keys(now).sort(), ['foo', 'prefixfoo'], `iteration ${i}: other remotes intact`);
        expected = now.foo.host;
    }
    assert.equal((await app.invoke('get_remotes')).length, 2, 'the app recovers by starting a new rcd');
});

// ---------------------------------------------------------------- encrypted configs

test('an encrypted config can be unlocked, listed, added to, edited and deleted from, and stays encrypted', async t => {
    const app = createApp(t);
    const skip = encrypt(app, 'unlock-me');
    if (skip) return t.skip(skip);

    await assert.rejects(app.invoke('get_remotes'), /CONFIG_ENCRYPTED/);
    const wrong = await app.invoke('unlock_config', { password: 'nope' });
    assert.deepEqual([wrong.success, wrong.code], [false, 'CONFIG_WRONG_PASSWORD']);
    await assert.rejects(app.invoke('get_remotes'), /CONFIG_ENCRYPTED/, 'a wrong password keeps it locked');
    assert.equal((await app.invoke('unlock_config', { password: 'unlock-me' })).success, true);

    assert.deepEqual(plain((await app.invoke('get_remotes')).map(r => r.name).sort()), ['foo', 'prefixfoo']);
    assert.equal((await app.invoke('add_remote_with_plugin', { pluginName: 'sftp', config: { remote_name: 'newone', host: 'n', user: 'u', pass: 'pw' } })).success, true);
    assert.equal((await app.invoke('update_remote_with_plugin', { remoteName: 'foo', pluginName: 'sftp', config: { host: 'edited.example', user: 'u' } })).success, true);
    assert.equal((await app.invoke('delete_remote', { remoteName: 'prefixfoo' })).success, true);

    assert.equal(detectConfigFormat(app.readConfig()), 'encrypted', 'still encrypted on disk');
    assert.deepEqual(app.runRclone(['--config', app.configPath, '--password-command', 'echo unlock-me', 'listremotes']).trim().split('\n').sort(), ['foo:', 'newone:']);
    assert.equal(app.dumpConfig({ password: 'unlock-me' }).foo.host, 'edited.example');

    // Mounting passes the password in the environment only; auto-mount is refused.
    assert.equal((await app.invoke('mount_remote', { remoteName: 'foo' })).success, true);
    assert.equal(app.state.spawnEnvs.at(-1).RCLONE_CONFIG_PASS, 'unlock-me');
    for (const argv of app.allCalls()) assert.ok(!argv.some(arg => arg.includes('unlock-me')), `password in argv: ${argv.join(' ')}`);
    const cron = await app.invoke('add_to_cron', { remoteName: 'newone' });
    assert.deepEqual([cron.success, cron.code], [false, 'CRON_CONFIG_ENCRYPTED']);
    assert.equal(app.cronWrites().length, 0);
});

// ---------------------------------------------------------------- files and permissions

test('a group-readable config of ours is restricted to 0600 after a change, and the user is told', async t => {
    const app = createApp(t);
    fs.chmodSync(app.configPath, 0o640);
    const result = await app.invoke('update_remote_with_plugin', { remoteName: 'foo', pluginName: 'sftp', config: { host: 'h2', user: 'u' } });
    assert.equal(result.success, true);
    assert.match(result.message, /0640.*0600/);
    assert.equal(fs.statSync(app.configPath).mode & 0o777, 0o600);
});

test('a config whose mode cannot be changed keeps working, with a warning shown once', async t => {
    const app = createApp(t);
    fs.chmodSync(app.configPath, 0o644);
    // Only restrictPermissions changes a mode through a descriptor (fchmod).
    app.state.fsFault = (name) => (name === 'fchmodSync' ? Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' }) : null);
    const first = await app.invoke('update_remote_with_plugin', { remoteName: 'foo', pluginName: 'sftp', config: { host: 'h2', user: 'u' } });
    assert.equal(first.success, true);
    assert.match(first.message, /could not be restricted/);
    const second = await app.invoke('update_remote_with_plugin', { remoteName: 'foo', pluginName: 'sftp', config: { host: 'h3', user: 'u' } });
    assert.equal(second.success, true);
    assert.doesNotMatch(second.message, /restricted/, 'warned once per session');
    assert.equal(app.dumpConfig().foo.host, 'h3');
});

test('a symlinked config stays a symlink; the file it points to is changed', async t => {
    const app = createApp(t);
    const real = path.join(app.dir, 'elsewhere.conf');
    fs.renameSync(app.configPath, real);
    fs.symlinkSync(real, app.configPath);
    const result = await app.invoke('delete_remote', { remoteName: 'prefixfoo' });
    assert.equal(result.success, true, result.message);
    assert.ok(fs.lstatSync(app.configPath).isSymbolicLink());
    assert.deepEqual(Object.keys(app.dumpConfig()), ['foo']);
    assert.ok(fs.existsSync(`${real}.de_rclone.bak`), 'backup beside the real file');
});

test('a backup that cannot be written stops the change before rclone touches the config', async t => {
    const app = createApp(t);
    fs.mkdirSync(`${app.configPath}.de_rclone.bak`);
    const bytes = app.readConfig();
    const result = await app.invoke('delete_remote', { remoteName: 'prefixfoo' });
    assert.deepEqual([result.success, result.code], [false, 'CONFIG_BACKUP_FAILED']);
    assert.equal(app.readConfig(), bytes);
});

test('the first remote creates the config (and its directory) with mode 0600', async t => {
    const app = createApp(t, { config: null });
    fs.rmSync(path.dirname(app.configPath), { recursive: true });
    const result = await app.invoke('add_remote_with_plugin', { pluginName: 'sftp', config: { remote_name: 'first', host: 'h', user: 'u' } });
    assert.equal(result.success, true, result.message);
    assert.equal(fs.statSync(app.configPath).mode & 0o777, 0o600);
    assert.deepEqual(Object.keys(app.dumpConfig()), ['first']);
});

test('remotes the app has no plugin for are listed but not opened for editing', async t => {
    const app = createApp(t, { config: '[x]\ntype = alias\nremote = /tmp\n' });
    assert.deepEqual(plain((await app.invoke('get_remotes')).map(r => [r.name, r.type])), [['x', 'alias']]);
    await assert.rejects(app.invoke('get_remote_config', { remoteName: 'x' }), /PLUGIN_NOT_FOUND/);
});

test('a remote cannot be added while rclone cannot parse the file on disk (its in-memory copy would overwrite it)', async t => {
    const app = createApp(t);
    await app.invoke('get_remotes'); // the daemon now holds the good copy in memory
    fs.appendFileSync(app.configPath, '[late]\ntype = alias\nnot a key value line\n');
    const bytes = app.readConfig();
    await assert.rejects(app.invoke('add_remote_with_plugin', { pluginName: 'sftp', config: { remote_name: 'newone', host: 'h', user: 'u' } }), /CONFIG_INVALID/);
    assert.equal(app.readConfig(), bytes);
});

test('a rename whose delete reported an error although the old name is gone is complete, not undone', async t => {
    const app = createApp(t, { config: RICH });
    const before = app.dumpConfig().foo;
    app.state.onRc = (method, params) => {
        if (method === 'config/delete' && params.name === 'foo') {
            // The delete happened, but its answer never arrived.
            app.runRclone(['--config', app.configPath, 'config', 'delete', 'foo']);
            throw injected('lost answer');
        }
    };
    const result = await app.invoke('update_remote_with_plugin', { remoteName: 'foo', pluginName: 'sftp', config: { remote_name: 'bar' } });
    assert.equal(result.success, true, result.message);
    app.state.onRc = null;
    assert.deepEqual(app.dumpConfig(), { bar: before }, 'the only copy is kept');
});

test('a config deleted while the app runs is not resurrected from rclone\'s memory by the next add', async t => {
    const app = createApp(t);
    await app.invoke('get_remotes'); // rcd now holds foo and prefixfoo in memory
    fs.unlinkSync(app.configPath);
    const result = await app.invoke('add_remote_with_plugin', { pluginName: 'sftp', config: { remote_name: 'fresh', host: 'h', user: 'u' } });
    assert.equal(result.success, true, result.message);
    assert.deepEqual(Object.keys(app.dumpConfig()), ['fresh']);
});

test('a rename whose outcome cannot be checked keeps both copies and says so', async t => {
    const app = createApp(t, { config: RICH });
    let deleted = false;
    app.state.onRc = (method, params) => {
        if (method === 'config/delete' && params.name === 'foo') deleted = true;
        else if (deleted && method === 'config/get' && params.name === 'foo') throw injected('cannot read back');
    };
    await assert.rejects(
        app.invoke('update_remote_with_plugin', { remoteName: 'foo', pluginName: 'sftp', config: { remote_name: 'bar' } }),
        (e) => /RENAME_UNCERTAIN/.test(e.message) && /de_rclone\.bak/.test(e.message)
    );
    app.state.onRc = null;
    assert.ok(app.dumpConfig().bar, 'the new copy is never deleted when the old one cannot be confirmed');
});

test('the edit form only receives the plugin\'s own non-secret fields', async t => {
    const app = createApp(t, { config: '[az]\ntype = azureblob\naccount = acct\nkey = k3y\nsas_url = https://x/?sig=SECRET\nclient_secret = CS\n\n[s]\ntype = sftp\nhost = h\nuser = u\nkey_pem = -----BEGIN KEY-----\n' });
    assert.deepEqual(plain(await app.invoke('get_remote_config', { remoteName: 'az' })), { type: 'azureblob', account: 'acct' });
    assert.deepEqual(plain(await app.invoke('get_remote_config', { remoteName: 's' })), { type: 'sftp', host: 'h', user: 'u' });
});
