'use strict';

// Started by test/health.test.cjs: runs the app (helpers/app-harness) on an existing
// test directory, starts one operation, holds it at a chosen point, prints READY and
// waits to be killed with SIGKILL, like an app that crashes mid-operation.
//
//   node crash-child.cjs <dir> <rename|delete|edit|mount>

const { createApp } = require('./app-harness.cjs');

const [dir, scenario] = process.argv.slice(2);
const app = createApp({ after() {} }, { dir, config: null });
const ready = () => process.stdout.write('READY\n');
const hang = () => new Promise(() => {});

async function main() {
    switch (scenario) {
        case 'rename':
            // After the new name was written, before the old one is deleted.
            app.state.onRc = (method, params) => {
                if (method === 'config/delete' && params.name === 'foo') { ready(); return hang(); }
            };
            app.invoke('update_remote_with_plugin', { remoteName: 'foo', pluginName: 'sftp', config: { remote_name: 'bar', user: 'u' } });
            break;
        case 'delete':
            // After unmount and cron cleanup, before the config change.
            app.state.onRc = (method, params) => {
                if (method === 'config/delete' && params.name === 'foo') { ready(); return hang(); }
            };
            app.invoke('delete_remote', { remoteName: 'foo' });
            break;
        case 'edit':
            app.state.onRc = (method) => {
                if (method === 'config/update') { ready(); return hang(); }
            };
            app.invoke('update_remote_with_plugin', { remoteName: 'foo', pluginName: 'sftp', config: { host: 'edited.example', user: 'u' } });
            break;
        case 'mount':
            app.state.mountGate = hang();
            app.invoke('mount_remote', { remoteName: 'foo' });
            while (!app.calls('rclone').some(call => call[1] === 'mount')) await new Promise(r => setTimeout(r, 10));
            ready();
            break;
        default:
            throw new Error(`unknown scenario ${scenario}`);
    }
}

main().catch((e) => {
    process.stderr.write(`${e.stack}\n`);
    process.exit(1);
});
