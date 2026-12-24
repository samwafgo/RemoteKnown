const path = require('path');

// 倒计时由守护进程负责；窗口负责提示，并支持立即开启或取消当前这一次自动开启。
function createPrivacyPrompt({ BrowserWindow, ipcMain, post, onStatus }) {
    let promptWindow = null;
    let current = null;
    let dismissedRequestID = null;
    let pendingAction = false;
    let expireTimer = null;

    function clearExpireTimer() {
        if (expireTimer) {
            clearTimeout(expireTimer);
            expireTimer = null;
        }
    }

    function scheduleExpire(deadline) {
        clearExpireTimer();
        const ms = Date.parse(deadline);
        if (!Number.isFinite(ms)) return;
        // 后端倒计时到期后由状态同步关闭；加本地兜底超时，防止轮询中断时窗口残留挡住屏幕中央。
        const delay = Math.max(0, ms - Date.now()) + 3000;
        expireTimer = setTimeout(() => {
            expireTimer = null;
            close();
        }, delay);
        if (expireTimer.unref) expireTimer.unref();
    }

    function close() {
        clearExpireTimer();
        current = null;
        const win = promptWindow;
        promptWindow = null;
        if (win && !win.isDestroyed()) win.destroy();
    }

    function publish() {
        if (promptWindow && !promptWindow.isDestroyed()) {
            promptWindow.webContents.send('privacyAutoUpdate', current);
        }
    }

    async function performAction(action) {
        const request = current;
        if (!request) return { success: false, error: '本次倒计时已结束' };
        if (pendingAction) return { success: false, error: '操作处理中，请稍候' };
        pendingAction = true;
        try {
            const result = await post('/api/privacy/auto', { request_id: request.request_id, action });
            dismissedRequestID = request.request_id;
            if (current === request) close();
            if (onStatus && result && result.status) onStatus(result.status);
            return { success: true };
        } catch (e) {
            return { success: false, error: e.message };
        } finally {
            pendingAction = false;
        }
    }

    const cancel = () => performAction('cancel');
    const confirm = () => performAction('confirm');

    const isPrompt = event => promptWindow && !promptWindow.isDestroyed() &&
        event.sender === promptWindow.webContents;
    ipcMain.handle('privacyAutoGetState', event => isPrompt(event) ? current : null);
    ipcMain.handle('privacyAutoConfirm', event => {
        if (!isPrompt(event)) return { success: false, error: '请求来源无效' };
        return confirm();
    });
    ipcMain.handle('privacyAutoCancel', event => {
        if (!isPrompt(event)) return { success: false, error: '请求来源无效' };
        return cancel();
    });

    function sync(status) {
        if (!status || status.active || !status.auto_pending || !status.auto_request_id) {
            close();
            return;
        }
        if (status.auto_request_id === dismissedRequestID) return;
        const request = {
            request_id: status.auto_request_id,
            deadline: status.auto_deadline
        };
        if (current && current.request_id === request.request_id) {
            // 一轮旧的状态请求可能晚于 shown 响应到达，不把倒计时拨回去。
            if (Date.parse(request.deadline) > Date.parse(current.deadline)) {
                current.deadline = request.deadline;
                scheduleExpire(current.deadline);
                publish();
            }
            return;
        }
        close();
        current = request;
        scheduleExpire(request.deadline);
        const win = new BrowserWindow({
            width: 440,
            height: 360,
            frame: false,
            resizable: false,
            minimizable: false,
            maximizable: false,
            fullscreenable: false,
            alwaysOnTop: true,
            skipTaskbar: false,
            show: false,
            backgroundColor: '#fbfbfc',
            webPreferences: {
                nodeIntegration: false,
                contextIsolation: true,
                preload: path.join(__dirname, 'preload.js')
            }
        });
        promptWindow = win;
        win.setAlwaysOnTop(true, 'screen-saver');
        win.once('ready-to-show', async () => {
            if (promptWindow !== win || !current) return;
            win.show();
            win.moveTop();
            win.focus();
            publish();
            try {
                // 从实际展示时给用户完整的十秒，只能由后端延长一次。
                const result = await post('/api/privacy/auto', {
                    request_id: request.request_id, action: 'shown'
                });
                if (promptWindow === win && result && result.status) sync(result.status);
            } catch (e) {
                // 可能已到期或会话已结束；明确过期时立刻收掉，避免窗口残留。
                console.error('隐私屏倒计时展示确认失败:', e.message);
                if (promptWindow === win && /过期|失效/.test(e.message || '')) close();
            }
        });
        win.on('close', event => {
            event.preventDefault();
            cancel().then(result => {
                if (!result.success && promptWindow === win) {
                    win.webContents.send('privacyAutoError', result.error);
                }
            });
        });
        win.on('closed', () => {
            if (promptWindow === win) {
                clearExpireTimer();
                promptWindow = null;
                current = null;
            }
        });
        win.loadFile(path.join(__dirname, 'privacy-prompt.html'));
    }

    return { sync, close };
}

module.exports = { createPrivacyPrompt };
