const path = require('path');

const BADGE_WIDTH = 320;
const BADGE_HEIGHT = 64;
const BADGE_MARGIN = 14;
const VALID_POSITIONS = new Set([
    'top-left', 'top-center', 'top-right',
    'bottom-left', 'bottom-center', 'bottom-right'
]);

const UNCOVERED_CLASS_LABELS = {
    TaskManagerWindow: '任务管理器',
    RegEdit_RegEdit: '注册表编辑器',
    MMCMainFrame: '系统管理控制台',
    ConsoleWindowClass: '管理员命令行',
    CASCADIA_HOSTING_WINDOW_CLASS: '管理员终端'
};

function formatUncoveredName(cls) {
    return UNCOVERED_CLASS_LABELS[cls] || cls;
}

function normalizeBadgePos(pos) {
    const value = String(pos || '').trim().toLowerCase();
    return VALID_POSITIONS.has(value) ? value : 'bottom-right';
}

// derivePrivacyBadgeState 根据隐私屏与远程状态推导角落状态角标展示内容；返回 null 表示隐藏。
// 仅在 status_badge 显式为 false 时关闭；若旧版守护进程未返回该字段（undefined），按默认开启处理。
function derivePrivacyBadgeState(privacyStatus, remoteStatus) {
    if (!privacyStatus || privacyStatus.status_badge === false) return null;
    const remoteActive = !!(remoteStatus && remoteStatus.remote_active);
    const position = normalizeBadgePos(privacyStatus.status_badge_pos);

    if (privacyStatus.active) {
        if (privacyStatus.desktop_locked) {
            return {
                visible: true,
                tone: 'warn',
                title: '隐私屏暂停',
                detail: '当前处于锁屏或安全桌面',
                position
            };
        }
        if (Array.isArray(privacyStatus.uncovered) && privacyStatus.uncovered.length > 0) {
            const labels = [...new Set(privacyStatus.uncovered.map(formatUncoveredName))];
            return {
                visible: true,
                tone: 'warn',
                title: '隐私屏部分未遮盖',
                detail: '高权限窗口：' + labels.join('、') + '（关闭或最小化即可）',
                position
            };
        }
        return {
            visible: true,
            tone: 'ok',
            title: '隐私屏正常生效',
            detail: '本机物理屏幕保护中',
            position
        };
    }

    if (privacyStatus.last_error) {
        return {
            visible: true,
            tone: 'error',
            title: '隐私屏异常',
            detail: privacyStatus.last_error,
            position
        };
    }

    if (privacyStatus.auto_pending) {
        return {
            visible: true,
            tone: 'warn',
            title: '即将开启隐私屏',
            detail: '倒计时确认中',
            position
        };
    }

    if (remoteActive && privacyStatus.trigger && privacyStatus.trigger !== 'off') {
        if (privacyStatus.supported === false) {
            return {
                visible: true,
                tone: 'error',
                title: '隐私屏不可用',
                detail: privacyStatus.reason || '当前系统版本不支持',
                position
            };
        }
        return {
            visible: true,
            tone: 'off',
            title: '隐私屏未开启',
            detail: '本机屏幕当前可见',
            position
        };
    }

    return null;
}

// computeBadgeBounds 按工作区（自动避开任务栏）和角落位置计算窗口坐标。
function computeBadgeBounds(workArea, position, width = BADGE_WIDTH, height = BADGE_HEIGHT, margin = BADGE_MARGIN) {
    const area = workArea || { x: 0, y: 0, width: 1280, height: 720 };
    const pos = normalizeBadgePos(position);
    let x;
    if (pos.endsWith('-left')) {
        x = area.x + margin;
    } else if (pos.endsWith('-center')) {
        x = area.x + Math.round((area.width - width) / 2);
    } else {
        x = area.x + area.width - width - margin;
    }
    let y;
    if (pos.startsWith('top-')) {
        y = area.y + margin;
    } else {
        y = area.y + area.height - height - margin;
    }
    return {
        x: Math.max(area.x, x),
        y: Math.max(area.y, y),
        width,
        height
    };
}

// createPrivacyBadge 管理屏幕角落的隐私屏状态角标。
// 特点：
//   1. 不启用 setContentProtection，因此远端画面可见，物理屏幕在遮罩生效时被全屏遮罩盖住；
//   2. setIgnoreMouseEvents(true) + showInactive() + skipTaskbar:true，鼠标完全穿透、不抢焦点、不占任务栏；
//   3. 不传 focusable:false（Windows Electron 下会导致 WS_EX_TOPMOST 丢失沉到 z=1121 底层），
//      并在显示后通过 false -> true('screen-saver') 强制刷新 HWND_TOPMOST；
//      物理遮罩的 topKeeper 会在 1 帧内压到角标之上（同权限层级，不会触发未遮盖告警）。
function createPrivacyBadge({ BrowserWindow, ipcMain, screen }) {
    let badgeWindow = null;
    let currentState = null;
    let lastSignature = '';
    let lastPos = '';
    let winShown = false;
    let kickTimer = null;

    const isBadge = event => badgeWindow && !badgeWindow.isDestroyed() &&
        event.sender === badgeWindow.webContents;

    ipcMain.handle('privacyBadgeGetState', event => isBadge(event) ? currentState : null);

    function getBounds(position) {
        const display = screen && typeof screen.getPrimaryDisplay === 'function'
            ? screen.getPrimaryDisplay()
            : null;
        return computeBadgeBounds(display && display.workArea, position);
    }

    function clearKickTimer() {
        if (kickTimer) {
            clearTimeout(kickTimer);
            kickTimer = null;
        }
    }

    function reposition() {
        if (!badgeWindow || badgeWindow.isDestroyed() || !currentState) return;
        const bounds = getBounds(currentState.position);
        try {
            if (typeof badgeWindow.setPosition === 'function') {
                badgeWindow.setPosition(bounds.x, bounds.y);
            } else {
                badgeWindow.setBounds(bounds);
            }
        } catch (e) { /* 窗口关闭竞态，忽略 */ }
    }

    function publish() {
        if (badgeWindow && !badgeWindow.isDestroyed() && currentState) {
            badgeWindow.webContents.send('privacyBadgeUpdate', currentState);
        }
    }

    function applyWindowFlags(win) {
        try {
            win.setIgnoreMouseEvents(true);
            // 先 false 再 true('screen-saver') 强制触发 Win32 SetWindowPos(HWND_TOPMOST)，
            // 确保扩展样式带上 WS_EX_TOPMOST (0x8)，绝不沉到普通应用后面。
            win.setAlwaysOnTop(false);
            win.setAlwaysOnTop(true, 'screen-saver');
            if (typeof win.moveTop === 'function') win.moveTop();
        } catch (e) {
            console.error('隐私屏状态角标窗口配置失败:', e);
        }
    }

    function reveal(win) {
        if (badgeWindow !== win || win.isDestroyed() || !currentState) return;
        winShown = true;
        reposition();
        if (typeof win.showInactive === 'function') {
            win.showInactive();
        } else if (typeof win.show === 'function') {
            win.show();
        }
        applyWindowFlags(win);
        clearKickTimer();
        // 托盘菜单刚关闭时 Windows 可能会重排一次顶层顺序，150ms 后补一枪确保 WS_EX_TOPMOST 稳住。
        kickTimer = setTimeout(() => {
            kickTimer = null;
            if (badgeWindow === win && !win.isDestroyed() && currentState) {
                applyWindowFlags(win);
            }
        }, 150);
        if (kickTimer.unref) kickTimer.unref();
        publish();
    }

    function close() {
        clearKickTimer();
        currentState = null;
        lastSignature = '';
        lastPos = '';
        winShown = false;
        const win = badgeWindow;
        badgeWindow = null;
        if (win && !win.isDestroyed()) win.destroy();
    }

    function sync(privacyStatus, remoteStatus) {
        const next = derivePrivacyBadgeState(privacyStatus, remoteStatus);
        if (!next) {
            close();
            return;
        }
        const signature = JSON.stringify(next);
        const posChanged = next.position !== lastPos;
        currentState = next;
        lastPos = next.position;

        if (badgeWindow && !badgeWindow.isDestroyed()) {
            if (posChanged) reposition();
            if (winShown && typeof badgeWindow.isVisible === 'function' && !badgeWindow.isVisible()) {
                reveal(badgeWindow);
                lastSignature = signature;
                return;
            }
            if (signature !== lastSignature) {
                lastSignature = signature;
                if (winShown) applyWindowFlags(badgeWindow);
                publish();
            }
            return;
        }

        lastSignature = signature;
        winShown = false;
        const bounds = getBounds(next.position);
        const win = new BrowserWindow({
            width: bounds.width,
            height: bounds.height,
            x: bounds.x,
            y: bounds.y,
            frame: false,
            transparent: true,
            hasShadow: false,
            resizable: false,
            movable: false,
            minimizable: false,
            maximizable: false,
            fullscreenable: false,
            alwaysOnTop: true,
            skipTaskbar: true,
            show: false,
            webPreferences: {
                nodeIntegration: false,
                contextIsolation: true,
                preload: path.join(__dirname, 'preload.js')
            }
        });
        badgeWindow = win;
        applyWindowFlags(win);

        const onReady = () => {
            if (!winShown) reveal(win);
            else publish();
        };
        win.once('ready-to-show', onReady);
        if (win.webContents && typeof win.webContents.once === 'function') {
            win.webContents.once('did-finish-load', onReady);
        }
        win.on('closed', () => {
            if (badgeWindow === win) {
                clearKickTimer();
                badgeWindow = null;
                currentState = null;
                lastSignature = '';
                lastPos = '';
                winShown = false;
            }
        });
        win.loadFile(path.join(__dirname, 'privacy-badge.html'), {
            query: {
                tone: next.tone,
                title: next.title,
                detail: next.detail || '',
                position: next.position
            }
        });
    }

    const displayEvents = ['display-metrics-changed', 'display-added', 'display-removed'];
    if (screen && typeof screen.on === 'function') {
        for (const ev of displayEvents) screen.on(ev, reposition);
    }

    function destroy() {
        if (screen && typeof screen.removeListener === 'function') {
            for (const ev of displayEvents) screen.removeListener(ev, reposition);
        }
        close();
    }

    return { sync, close, destroy, reposition };
}

module.exports = {
    BADGE_WIDTH,
    BADGE_HEIGHT,
    BADGE_MARGIN,
    normalizeBadgePos,
    derivePrivacyBadgeState,
    computeBadgeBounds,
    createPrivacyBadge
};
