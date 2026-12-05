'use strict';

// Issue #9: every error code the backend can return has an accurate title and hint
// in the renderer's table, and the renderer extracts the code from both shapes the
// backend uses (result.code and the "CODE: " prefix of a thrown error).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const load = () => import(path.join(root, 'renderer', 'errors.js'));

// Codes as the backend writes them: AppError('X', ...), code: 'X', `|| 'X'` fallbacks.
function backendCodes() {
    const files = ['main.js', ...fs.readdirSync(path.join(root, 'lib')).map(f => path.join('lib', f))];
    const codes = new Set();
    for (const file of files) {
        const text = fs.readFileSync(path.join(root, file), 'utf8');
        for (const re of [/AppError\('([A-Z][A-Z_]+)'/g, /code: '([A-Z][A-Z_]+)'/g, /\|\| '([A-Z][A-Z_]+)'/g, /fallbackCode = '([A-Z][A-Z_]+)'/g]) {
            for (const m of text.matchAll(re)) codes.add(m[1]);
        }
    }
    return [...codes].sort();
}

test('every backend error code has a title and a hint entry in the renderer table', async () => {
    const { ERROR_CODES } = await load();
    const codes = backendCodes();
    assert.ok(codes.length > 40, `found only ${codes.length} codes; is the scan broken?`);
    const missing = codes.filter(code => !ERROR_CODES[code]);
    assert.deepEqual(missing, [], `codes without a renderer entry: ${missing.join(', ')}`);
    for (const [code, entry] of Object.entries(ERROR_CODES)) {
        assert.equal(typeof entry.title, 'string', code);
        assert.ok(entry.title.length > 0, `${code} has no title`);
        assert.equal(typeof entry.hint, 'string', code);
    }
});

test('the table has no entries for codes the backend no longer returns', async () => {
    const { ERROR_CODES } = await load();
    const codes = new Set(backendCodes());
    const stale = Object.keys(ERROR_CODES).filter(code => !codes.has(code));
    assert.deepEqual(stale, []);
});

test('codeOf and explain read the code from a result, a thrown IPC error, and plain text', async () => {
    const { codeOf, explain } = await load();
    assert.equal(codeOf({ success: false, code: 'MOUNT_BUSY', message: 'x' }), 'MOUNT_BUSY');
    const thrown = new Error("Error invoking remote method 'update_remote_with_plugin': AppError: RENAME_REFUSED: Unmount foo and disable auto-mount first.");
    assert.equal(codeOf(thrown), 'RENAME_REFUSED');
    assert.deepEqual(explain(thrown), {
        code: 'RENAME_REFUSED',
        title: 'Cannot rename now',
        message: 'Unmount foo and disable auto-mount first.',
        hint: 'Unmount the remote and disable auto-mount, then rename it.'
    });
    assert.equal(codeOf(new Error("Error invoking remote method 'x': Error: plain failure")), null);
    assert.deepEqual(explain(new Error("Error invoking remote method 'x': Error: plain failure"), 'Edit failed'), {
        code: null, title: 'Edit failed', message: 'plain failure', hint: ''
    });
    assert.equal(codeOf('CONFIG_ENCRYPTED: locked'), 'CONFIG_ENCRYPTED');
    assert.equal(codeOf(null), null);
});

test('every message the backend builds for a code keeps the code as a prefix the renderer can read', async () => {
    const { codeOf } = await load();
    const { AppError } = require('../lib/errors');
    for (const code of backendCodes()) {
        assert.equal(codeOf(new AppError(code, 'detail: with a colon')), code);
        assert.equal(codeOf(new Error(`Error invoking remote method 'm': AppError: ${new AppError(code, 'd').message}`)), code);
    }
});
