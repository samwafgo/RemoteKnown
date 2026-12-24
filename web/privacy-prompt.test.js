const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createPrivacyPrompt } = require('./privacy-prompt');

function setup(post = async () => ({ success: true })) {
    const windows = [];
    const handlers = new Map();
    class Window extends EventEmitter {
        constructor() {
            super();
            this.dead = false;
            this.messages = [];
            this.webContents = { send: (name, value) => this.messages.push([name, value]) };
            windows.push(this);
        }
        isDestroyed() { return this.dead; }
        destroy() { this.dead = true; this.emit('closed'); }
        setAlwaysOnTop() {}
        show() { this.shown = true; }
        moveTop() {}
        focus() {}
        loadFile() {}
    }
    const prompt = createPrivacyPrompt({
        BrowserWindow: Window,
        ipcMain: { handle: (name, handler) => handlers.set(name, handler) },
        post
    });
    const status = (id = 'session-1', seconds = 10) => ({
        auto_pending: true,
        auto_request_id: id,
        auto_deadline: new Date(Date.now() + seconds * 1000).toISOString()
    });
    const invoke = (name, sender = windows.at(-1).webContents) => handlers.get(name)({ sender });
    return { prompt, windows, status, invoke };
}

test('one window per request and shown response extends the visible deadline', async () => {
    const calls = [];
    const env = setup(async (endpoint, body) => {
        calls.push([endpoint, body]);
        return { status: env.status('session-1', 12) };
    });
    const old = env.status('session-1', 8);
    env.prompt.sync(old);
    env.prompt.sync(old);
    assert.equal(env.windows.length, 1);
    env.windows[0].emit('ready-to-show');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(env.windows[0].shown, true);
    assert.deepEqual(calls[0], ['/api/privacy/auto', { request_id: 'session-1', action: 'shown' }]);
    const extended = env.invoke('privacyAutoGetState').deadline;
    env.prompt.sync(old);
    assert.equal(env.invoke('privacyAutoGetState').deadline, extended);
    env.prompt.close();
});

test('cancel only this request; stale poll cannot reopen it and next session can prompt', async () => {
    const calls = [];
    const env = setup(async (endpoint, body) => { calls.push(body); });
    const old = env.status();
    env.prompt.sync(old);
    assert.equal((await env.invoke('privacyAutoCancel')).success, true);
    assert.deepEqual(calls, [{ request_id: 'session-1', action: 'cancel' }]);
    assert.equal(env.windows[0].dead, true);
    env.prompt.sync(old);
    assert.equal(env.windows.length, 1);
    env.prompt.sync(env.status('session-2'));
    assert.equal(env.windows.length, 2);
    env.prompt.close();
});

test('reject IPC from other windows and retain prompt on cancellation failure', async () => {
    const env = setup(async () => { throw new Error('本次倒计时已结束'); });
    env.prompt.sync(env.status());
    assert.equal((await env.invoke('privacyAutoCancel', {})).success, false);
    assert.equal(env.invoke('privacyAutoGetState', {}), null);
    const result = await env.invoke('privacyAutoCancel');
    assert.equal(result.error, '本次倒计时已结束');
    assert.equal(env.windows[0].dead, false);
    env.prompt.sync({ auto_pending: false, active: true });
    assert.equal(env.windows[0].dead, true);
});

test('closing prompt cancels while session end dismisses it without cancellation', async () => {
    const calls = [];
    const env = setup(async (endpoint, body) => { calls.push(body); });
    env.prompt.sync(env.status());
    let prevented = false;
    env.windows[0].emit('close', { preventDefault: () => { prevented = true; } });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(prevented, true);
    assert.equal(calls[0].action, 'cancel');
    env.prompt.sync(env.status('session-2'));
    env.prompt.sync({ auto_pending: false });
    assert.equal(calls.length, 1);
    assert.equal(env.windows[1].dead, true);
});

test('confirm enables immediately, notifies onStatus, rejects other windows, and blocks stale reopen', async () => {
    const calls = [];
    const pushed = [];
    const windows = [];
    const handlers = new Map();
    class Window extends EventEmitter {
        constructor() {
            super();
            this.dead = false;
            this.webContents = { send: () => {} };
            windows.push(this);
        }
        isDestroyed() { return this.dead; }
        destroy() { this.dead = true; this.emit('closed'); }
        setAlwaysOnTop() {}
        show() {}
        moveTop() {}
        focus() {}
        loadFile() {}
    }
    const prompt = createPrivacyPrompt({
        BrowserWindow: Window,
        ipcMain: { handle: (name, handler) => handlers.set(name, handler) },
        post: async (endpoint, body) => {
            calls.push([endpoint, body]);
            return { success: true, status: { active: true, auto_pending: false } };
        },
        onStatus: (st) => pushed.push(st)
    });
    const st = {
        auto_pending: true,
        auto_request_id: 'session-confirm',
        auto_deadline: new Date(Date.now() + 10000).toISOString()
    };
    prompt.sync(st);
    assert.equal((await handlers.get('privacyAutoConfirm')({ sender: {} })).success, false);
    const result = await handlers.get('privacyAutoConfirm')({ sender: windows[0].webContents });
    assert.equal(result.success, true);
    assert.deepEqual(calls, [['/api/privacy/auto', { request_id: 'session-confirm', action: 'confirm' }]]);
    assert.deepEqual(pushed, [{ active: true, auto_pending: false }]);
    assert.equal(windows[0].dead, true);
    prompt.sync(st);
    assert.equal(windows.length, 1);
});

test('confirm retains prompt on failure and prevents concurrent duplicate actions', async () => {
    let release;
    const calls = [];
    const env = setup(async (endpoint, body) => {
        calls.push(body);
        await new Promise(resolve => { release = resolve; });
        throw new Error('当前处于锁屏或安全桌面');
    });
    env.prompt.sync(env.status('session-fail'));
    const first = env.invoke('privacyAutoConfirm');
    const second = await env.invoke('privacyAutoCancel');
    assert.equal(second.success, false);
    assert.equal(second.error, '操作处理中，请稍候');
    release();
    const res = await first;
    assert.equal(res.success, false);
    assert.equal(res.error, '当前处于锁屏或安全桌面');
    assert.equal(calls.length, 1);
    assert.equal(env.windows[0].dead, false);
    env.prompt.close();
});

test('tray menu includes immediate privacy enable without password gating and handles success/error', async () => {
    const fs = require('node:fs');
    const vm = require('node:vm');
    const source = fs.readFileSync(require.resolve('./main.js'), 'utf8');
    const fnSrc = source.slice(source.indexOf('async function enablePrivacyFromTray()'), source.indexOf('function createTray()'));
    assert.match(source, /label:\s*'立即开启隐私屏'/);

    const sent = [];
    const synced = [];
    const dialogs = [];
    let shouldFail = false;
    const context = vm.createContext({
        mainWindow: {
            isDestroyed: () => false,
            isVisible: () => false,
            webContents: { send: (ch, data) => sent.push([ch, data]) }
        },
        privacyPrompt: { sync: (st) => synced.push(st) },
        fetchAPIPost: async (endpoint) => {
            if (shouldFail) throw new Error('隐私屏触发方式为「关闭」，请先在设置里启用');
            assert.equal(endpoint, '/api/privacy/enable');
            return { success: true, status: { active: true, auto_pending: false } };
        },
        dialog: { showMessageBox: (...args) => dialogs.push(args) },
        console: { error: () => {} }
    });
    vm.runInContext(fnSrc, context);

    await context.enablePrivacyFromTray();
    assert.deepEqual(sent, [['privacyUpdate', { active: true, auto_pending: false }]]);
    assert.deepEqual(synced, [{ active: true, auto_pending: false }]);
    assert.equal(dialogs.length, 0);

    shouldFail = true;
    await context.enablePrivacyFromTray();
    assert.equal(dialogs.length, 1);
    assert.equal(dialogs[0].length, 1);
    assert.equal(dialogs[0][0].title, '无法开启隐私屏');
    assert.match(dialogs[0][0].message, /隐私屏触发方式为「关闭」/);
});

test('tray icon badge, tooltip, and context menu distinguish privacy screen active state', () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const vm = require('node:vm');
    const source = fs.readFileSync(require.resolve('./main.js'), 'utf8');
    const helpers = source.slice(source.indexOf('function selectTrayIconFile('), source.indexOf('// enablePrivacyFromTray'));
    const menuFn = source.slice(source.indexOf('function buildTrayContextMenu('), source.indexOf('function createTray()'));
    const updateFn = source.slice(source.indexOf('function updateTray('), source.indexOf('function setupIPC()'));

    const imagesSet = [];
    const tooltipsSet = [];
    const menusSet = [];
    const context = vm.createContext({
        fs,
        path,
        __dirname,
        tray: {
            setImage: img => imagesSet.push(img),
            setToolTip: tip => tooltipsSet.push(tip),
            setContextMenu: menu => menusSet.push(menu)
        },
        nativeImage: {
            createFromPath: p => ({
                path: p,
                isEmpty: () => false,
                resize: () => ({ file: path.basename(p) })
            })
        },
        Menu: { buildFromTemplate: tpl => tpl },
        lastRemoteStatusData: null,
        lastPrivacyStatus: null,
        lastTrayIconFile: null,
        lastTrayMenuPrivacyActive: null,
        mainWindow: null,
        requireUnlock: async () => true,
        enablePrivacyFromTray: async () => {},
        disablePrivacyFromTray: async () => {},
        fetchAPI: async () => ({}),
        showConfirmDialog: async () => false,
        dialog: { showMessageBox: () => {} },
        app: { quit: () => {} },
        console: { error: () => {} }
    });
    vm.runInContext(helpers + '\n' + menuFn + '\n' + updateFn, context);

    // Verify all 4 tray icon assets exist (legacy base icons are JPEG bytes; new privacy icons are true PNG)
    for (const [remote, privacy, expected] of [
        [false, false, 'tray-icon.png'],
        [false, true, 'tray-icon-privacy.png'],
        [true, false, 'tray-active.png'],
        [true, true, 'tray-active-privacy.png']
    ]) {
        assert.equal(context.selectTrayIconFile(remote, privacy), expected);
        const buf = fs.readFileSync(path.join(__dirname, 'assets', expected));
        const head = buf.subarray(0, 8).toString('hex');
        if (privacy) {
            assert.equal(head, '89504e470d0a1a0a', `${expected} must be valid PNG`);
        } else {
            assert.ok(head === '89504e470d0a1a0a' || head.startsWith('ffd8ff'), `${expected} must be valid image`);
        }
    }

    // State transitions update icon only on change, reflect privacy in tooltip and menu
    context.updateTray({ remote_active: true, start_time: '', duration: '00:01:00' }, { active: false });
    assert.equal(imagesSet.at(-1).file, 'tray-active.png');
    assert.doesNotMatch(tooltipsSet.at(-1), /隐私屏：已开启/);
    assert.ok(menusSet.at(-1).some(item => item.label === '立即开启隐私屏'));

    context.updateTray(null, { active: true });
    assert.equal(imagesSet.at(-1).file, 'tray-active-privacy.png');
    assert.match(tooltipsSet.at(-1), /隐私屏：已开启/);
    assert.ok(menusSet.at(-1).some(item => item.label === '撤除隐私屏（已开启）'));

    // Repeating same state does not call setImage again
    const countBefore = imagesSet.length;
    context.updateTray({ remote_active: true, start_time: '', duration: '00:01:02' });
    assert.equal(imagesSet.length, countBefore);

    // Remote ends while privacy still active -> green shield with privacy badge
    context.updateTray({ remote_active: false });
    assert.equal(imagesSet.at(-1).file, 'tray-icon-privacy.png');
    assert.match(tooltipsSet.at(-1), /隐私屏：已开启/);
});

test('prompt closes immediately if privacy is already active or shown reports expired', async () => {
    const env = setup(async () => { throw new Error('自动隐私屏请求已过期或失效'); });
    const st = env.status('session-exp');
    env.prompt.sync(st);
    assert.equal(env.windows[0].dead, false);
    env.windows[0].emit('ready-to-show');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(env.windows[0].dead, true);

    env.prompt.sync(env.status('session-active'));
    assert.equal(env.windows[1].dead, false);
    env.prompt.sync({ active: true, auto_pending: true, auto_request_id: 'session-active' });
    assert.equal(env.windows[1].dead, true);
});
