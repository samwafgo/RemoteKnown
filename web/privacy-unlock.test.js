const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');

function unlockContext() {
    const source = fs.readFileSync(require.resolve('./main.js'), 'utf8');
    const requireUnlock = source.slice(source.indexOf('async function requireUnlock(action)'), source.indexOf('// privacyDisable'));
    const handleRequest = source.slice(source.indexOf('let privacyUnlocking = false;'), source.indexOf('// finishUnlock'));
    const finishUnlock = source.slice(source.indexOf('function finishUnlock(ok, token)'), source.indexOf('function createWindow()'));
    const syncPrivacy = source.slice(source.indexOf('function syncPrivacyStatus(pv)'), source.indexOf('// selectTrayIconFile'));
    const windows = [];
    const calls = [];
    class Window extends EventEmitter {
        constructor(opts = {}) {
            super();
            this.opts = opts;
            this.dead = false;
            this.contentProtected = false;
            windows.push(this);
        }
        isDestroyed() { return this.dead; }
        destroy() { this.dead = true; this.emit('closed'); }
        setContentProtection(val) { this.contentProtected = !!val; }
        setAlwaysOnTop() {}
        loadFile(file, opts) { this.loaded = { file, opts }; }
    }
    const context = vm.createContext({
        BrowserWindow: Window,
        UNLOCK_WINDOW_WIDTH: 340,
        path: require('node:path'),
        __dirname,
        securityState: { enabled: true, lock_tray: false },
        securityStateLoaded: true,
        unlockWindow: null,
        unlockPending: null,
        lastUnlockToken: null,
        lastPrivacyStatus: null,
        mainWindow: null,
        privacyPrompt: null,
        isGated: () => false,
        refreshSecurityState: async () => {},
        activateUnlockWindow: () => {},
        updateTray: () => {},
        privacyDisable: async () => { calls.push('disable'); },
        fetchAPIPost: async endpoint => { calls.push(endpoint); },
        dialog: { showErrorBox: (...args) => calls.push(args) },
        console
    });
    vm.runInContext(requireUnlock + '\n' + handleRequest + '\n' + finishUnlock + '\n' + syncPrivacy, context);
    return { context, windows, calls };
}

test('privacy password is required even when tray password gating is disabled', async () => {
    const { context, windows } = unlockContext();
    const pending = context.requireUnlock('privacy');
    assert.equal(windows.length, 1);
    assert.equal(windows[0].contentProtected, true);
    assert.equal(windows[0].opts.skipTaskbar, true);
    context.unlockPending.resolve(true);
    assert.equal(await pending, true);
});

test('show/status/quit/privacy_tray unlock dialogs stay visible to remote capture', async () => {
    const { context, windows } = unlockContext();
    context.isGated = () => true;
    for (const action of ['show', 'status', 'quit', 'privacy_tray']) {
        const pending = context.requireUnlock(action);
        const win = windows.at(-1);
        assert.equal(win.contentProtected, false, `${action} should not hide password prompt from remote view`);
        assert.equal(win.opts.skipTaskbar, false, `${action} should appear in taskbar`);
        assert.equal(win.loaded.opts.query.action, action);
        context.finishUnlock(true, 'tok');
        assert.equal(await pending, true);
    }
});

test('switching from protected privacy unlock to remote show unlock replaces stale invisible window', async () => {
    const { context, windows } = unlockContext();
    context.isGated = () => true;
    const privacyPending = context.requireUnlock('privacy');
    assert.equal(windows.length, 1);
    assert.equal(windows[0].contentProtected, true);

    const showPending = context.requireUnlock('show');
    assert.equal(await privacyPending, false);
    assert.equal(windows[0].dead, true);
    assert.equal(windows.length, 2);
    assert.equal(windows[1].contentProtected, false);
    context.finishUnlock(true, 'tok');
    assert.equal(await showPending, true);
});

test('syncPrivacyStatus closes orphaned protected privacy unlock window when privacy screen ends', async () => {
    const { context, windows } = unlockContext();
    const pending = context.requireUnlock('privacy');
    assert.equal(windows[0].dead, false);
    context.syncPrivacyStatus({ active: false });
    assert.equal(windows[0].dead, true);
    assert.equal(await pending, false);

    // Non-protected show dialog should NOT be closed when privacy status reports inactive
    context.isGated = () => true;
    const showPending = context.requireUnlock('show');
    context.syncPrivacyStatus({ active: false });
    assert.equal(windows[1].dead, false);
    context.finishUnlock(false, null);
    assert.equal(await showPending, false);
});

test('existing unlock dialog is awaited and does not acknowledge cancellation early', async () => {
    const { context, windows, calls } = unlockContext();
    const original = context.requireUnlock('privacy');
    const request = context.handlePrivacyUnlockRequest({ require_password: true });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(windows.length, 1);
    assert.deepEqual(calls, []);
    context.unlockPending.resolve(true);
    await original;
    await request;
    assert.deepEqual(calls, ['disable']);
});

test('canceling unlock dialog acknowledges pending request to restore input blocking', async () => {
    const { context, calls } = unlockContext();
    const request = context.handlePrivacyUnlockRequest({ require_password: true });
    await new Promise(resolve => setImmediate(resolve));
    context.unlockPending.resolve(false);
    await request;
    assert.deepEqual(calls, ['/api/privacy/unlock-ack']);
});
