const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const {
    BADGE_WIDTH,
    BADGE_HEIGHT,
    BADGE_MARGIN,
    derivePrivacyBadgeState,
    computeBadgeBounds,
    createPrivacyBadge
} = require('./privacy-badge');

test('derivePrivacyBadgeState covers normal, warning, error, remote-unprotected, and hidden states', () => {
    const base = { status_badge: true, status_badge_pos: 'top-right', trigger: 'auto', supported: true };

    assert.equal(derivePrivacyBadgeState({ ...base, status_badge: false, active: true }, { remote_active: true }), null);
    assert.equal(derivePrivacyBadgeState(base, { remote_active: false }), null);
    assert.equal(derivePrivacyBadgeState({ ...base, trigger: 'off' }, { remote_active: true }), null);

    const ok = derivePrivacyBadgeState({ ...base, active: true }, { remote_active: true });
    assert.equal(ok.tone, 'ok');
    assert.equal(ok.title, '隐私屏正常生效');
    assert.equal(ok.position, 'top-right');

    const locked = derivePrivacyBadgeState({ ...base, active: true, desktop_locked: true }, { remote_active: true });
    assert.equal(locked.tone, 'warn');
    assert.equal(locked.title, '隐私屏暂停');

    const uncovered = derivePrivacyBadgeState({ ...base, active: true, uncovered: ['TaskManagerWindow'] }, { remote_active: true });
    assert.equal(uncovered.tone, 'warn');
    assert.match(uncovered.detail, /任务管理器/);
    assert.match(uncovered.detail, /关闭或最小化/);

    const err = derivePrivacyBadgeState({ ...base, active: false, last_error: '排除标志在运行中丢失' }, { remote_active: true });
    assert.equal(err.tone, 'error');
    assert.equal(err.title, '隐私屏异常');
    assert.match(err.detail, /排除标志/);

    const countdown = derivePrivacyBadgeState({ ...base, auto_pending: true }, { remote_active: true });
    assert.equal(countdown.tone, 'warn');
    assert.equal(countdown.title, '即将开启隐私屏');

    const unprotected = derivePrivacyBadgeState({ ...base, active: false }, { remote_active: true });
    assert.equal(unprotected.tone, 'off');
    assert.equal(unprotected.title, '隐私屏未开启');

    const unsupported = derivePrivacyBadgeState({ ...base, supported: false, reason: '需要 build 19041' }, { remote_active: true });
    assert.equal(unsupported.tone, 'error');
    assert.equal(unsupported.title, '隐私屏不可用');

    // Old daemon omitting status_badge (undefined) still defaults to showing the badge
    const legacy = derivePrivacyBadgeState({ active: true }, { remote_active: false });
    assert.equal(legacy.tone, 'ok');
    assert.equal(legacy.title, '隐私屏正常生效');
    assert.equal(legacy.position, 'bottom-right');
});

test('computeBadgeBounds positions badge in all 6 slots respecting workArea and fallback', () => {
    const workArea = { x: 100, y: 50, width: 1920, height: 1040 };
    assert.deepEqual(computeBadgeBounds(workArea, 'top-left'), {
        x: 100 + BADGE_MARGIN,
        y: 50 + BADGE_MARGIN,
        width: BADGE_WIDTH,
        height: BADGE_HEIGHT
    });
    assert.deepEqual(computeBadgeBounds(workArea, 'top-center'), {
        x: 100 + Math.round((1920 - BADGE_WIDTH) / 2),
        y: 50 + BADGE_MARGIN,
        width: BADGE_WIDTH,
        height: BADGE_HEIGHT
    });
    assert.deepEqual(computeBadgeBounds(workArea, 'top-right'), {
        x: 100 + 1920 - BADGE_WIDTH - BADGE_MARGIN,
        y: 50 + BADGE_MARGIN,
        width: BADGE_WIDTH,
        height: BADGE_HEIGHT
    });
    assert.deepEqual(computeBadgeBounds(workArea, 'bottom-left'), {
        x: 100 + BADGE_MARGIN,
        y: 50 + 1040 - BADGE_HEIGHT - BADGE_MARGIN,
        width: BADGE_WIDTH,
        height: BADGE_HEIGHT
    });
    assert.deepEqual(computeBadgeBounds(workArea, 'bottom-center'), {
        x: 100 + Math.round((1920 - BADGE_WIDTH) / 2),
        y: 50 + 1040 - BADGE_HEIGHT - BADGE_MARGIN,
        width: BADGE_WIDTH,
        height: BADGE_HEIGHT
    });
    assert.deepEqual(computeBadgeBounds(workArea, 'invalid-pos'), {
        x: 100 + 1920 - BADGE_WIDTH - BADGE_MARGIN,
        y: 50 + 1040 - BADGE_HEIGHT - BADGE_MARGIN,
        width: BADGE_WIDTH,
        height: BADGE_HEIGHT
    });
});

test('createPrivacyBadge enforces screen-saver topmost without focusable:false, reveals via did-finish-load fallback, and self-heals visibility', () => {
    const windows = [];
    const handlers = new Map();
    const screen = new EventEmitter();
    let workArea = { x: 0, y: 0, width: 1920, height: 1040 };
    screen.getPrimaryDisplay = () => ({ workArea });

    class Window extends EventEmitter {
        constructor(opts) {
            super();
            this.opts = opts;
            this.dead = false;
            this.visible = false;
            this.positionHistory = [];
            this.boundsHistory = [];
            this.messages = [];
            this.ignoreMouseCalls = [];
            this.alwaysOnTopCalls = [];
            this.moveTopCalls = 0;
            this.showCalls = 0;
            this.webContents = Object.assign(new EventEmitter(), {
                send: (ch, data) => this.messages.push([ch, data])
            });
            windows.push(this);
        }
        isDestroyed() { return this.dead; }
        isVisible() { return this.visible; }
        destroy() { this.dead = true; this.visible = false; this.emit('closed'); }
        setIgnoreMouseEvents(...args) { this.ignoreMouseCalls.push(args); }
        setAlwaysOnTop(...args) { this.alwaysOnTopCalls.push(args); }
        moveTop() { this.moveTopCalls++; }
        setPosition(x, y) { this.positionHistory.push({ x, y }); }
        setBounds(b) { this.boundsHistory.push(b); }
        showInactive() { this.visible = true; this.showCalls++; }
        loadFile(p, opts) { this.loaded = { p, opts }; }
    }

    const badge = createPrivacyBadge({
        BrowserWindow: Window,
        ipcMain: { handle: (name, fn) => handlers.set(name, fn) },
        screen
    });

    const activeStatus = { status_badge: true, status_badge_pos: 'bottom-right', active: true };
    badge.sync(activeStatus, { remote_active: true });
    assert.equal(windows.length, 1);
    const win = windows[0];
    assert.equal(win.opts.transparent, true);
    assert.equal(win.opts.focusable, undefined);
    assert.equal(win.opts.alwaysOnTop, true);
    assert.equal(win.opts.skipTaskbar, true);
    assert.equal(win.loaded.opts.query.tone, 'ok');
    assert.equal(win.loaded.opts.query.title, '隐私屏正常生效');

    // Even if ready-to-show never fires, did-finish-load reveals and reapplies topmost/click-through
    win.webContents.emit('did-finish-load');
    assert.equal(win.showCalls, 1);
    assert.equal(win.visible, true);
    assert.deepEqual(win.ignoreMouseCalls.at(-1), [true]);
    assert.deepEqual(win.alwaysOnTopCalls.slice(-2), [[false], [true, 'screen-saver']]);
    assert.ok(win.moveTopCalls >= 2);
    assert.equal(win.messages.length, 1);

    // Reject IPC from unrelated windows; accept from badge window
    assert.equal(handlers.get('privacyBadgeGetState')({ sender: {} }), null);
    assert.equal(handlers.get('privacyBadgeGetState')({ sender: win.webContents }).tone, 'ok');

    // Duplicate poll with identical state while visible should not resend IPC or reposition
    const posBefore = win.positionHistory.length;
    badge.sync(activeStatus, { remote_active: true });
    assert.equal(win.messages.length, 1);
    assert.equal(win.positionHistory.length, posBefore);

    // If OS hides the window, next sync self-heals by re-revealing it
    win.visible = false;
    badge.sync(activeStatus, { remote_active: true });
    assert.equal(win.showCalls, 2);
    assert.equal(win.visible, true);

    // Changing position repositions immediately via setPosition and publishes updated position
    const posBeforeMove = win.positionHistory.length;
    badge.sync({ ...activeStatus, status_badge_pos: 'top-left' }, { remote_active: true });
    assert.equal(win.positionHistory.length, posBeforeMove + 1);
    assert.equal(win.positionHistory.at(-1).x, BADGE_MARGIN);
    assert.equal(win.positionHistory.at(-1).y, BADGE_MARGIN);
    assert.equal(win.messages.at(-1)[1].position, 'top-left');

    // Display metrics change triggers reposition
    const posBeforeDisplay = win.positionHistory.length;
    workArea = { x: 0, y: 0, width: 1280, height: 720 };
    screen.emit('display-metrics-changed');
    assert.equal(win.positionHistory.length, posBeforeDisplay + 1);

    // Turning off badge closes window cleanly (and clears kickTimer)
    badge.sync({ ...activeStatus, status_badge: false }, { remote_active: true });
    assert.equal(win.dead, true);

    badge.destroy();
});
