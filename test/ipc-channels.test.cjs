'use strict';

// The preload allowlist, the main-process handlers and the channels the renderer
// calls must agree: a handler missing from the allowlist is a broken button, an
// allowlisted channel without a handler is dead surface.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');

test('preload allowlist == main handlers (except open_external, exposed separately) ⊇ renderer calls', () => {
    const preload = read('preload.js');
    const allow = new Set([...preload.slice(preload.indexOf('new Set(['), preload.indexOf(']);')).matchAll(/'([a-z_]+)'/g)].map(m => m[1]));
    const handlers = new Set([...read('main.js').matchAll(/(?:ipcMain\.handle|handleLocked)\('([a-z_]+)'/g)].map(m => m[1]));
    handlers.delete('open_external');
    assert.deepEqual([...allow].sort(), [...handlers].sort());

    const app = read('renderer/app.js');
    const called = new Set([...app.matchAll(/invoke\('([a-z_]+)'/g)].map(m => m[1]));
    for (const name of ['recover_mount', 'unmount_remote', 'add_to_cron', 'remove_from_cron']) called.add(name); // chosen at runtime
    const missing = [...called].filter(name => !allow.has(name));
    assert.deepEqual(missing, []);
});
