'use strict';
/* 雲端檔案總管 電腦版 — Electron 主程式 */
const { app, BrowserWindow, ipcMain, shell, dialog, safeStorage, Menu } = require('electron');
const path = require('path');
const createNative = require('./native');

const SITE = 'https://5478game-create.github.io/drive/';
const SITE_ORIGIN = new URL(SITE).origin;
const LOCAL = 'file://' + path.join(__dirname, 'app', 'index.html').replace(/\\/g, '/');
/* 只有這些網址能使用電腦功能（本機檔案、網路位置、分享伺服器） */
const trusted = url => { try { const u = new URL(url); return u.origin === SITE_ORIGIN || (u.protocol === 'file:' && decodeURIComponent(u.pathname).replace(/\\/g, '/').endsWith('/app/index.html')); } catch { return false; } };
/* 登入時允許在視窗內前往的網站 */
const AUTH_HOSTS = ['accounts.google.com', 'www.dropbox.com', 'login.microsoftonline.com', 'login.live.com', 'account.live.com', 'account.box.com', 'app.box.com'];

if (!app.requestSingleInstanceLock()) app.quit();
let win = null, native = null;

function createWindow() {
  win = new BrowserWindow({
    width: 1320, height: 860, minWidth: 720, minHeight: 520, title: '雲端檔案總管', autoHideMenuBar: true, backgroundColor: '#ffffff',
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true, spellcheck: false },
  });
  win.loadURL(SITE);
  /* 沒有網路時改用內建的版本（本機與網路位置仍可使用） */
  win.webContents.on('did-fail-load', (e, code, desc, url, isMain) => { if (isMain && url.startsWith(SITE_ORIGIN) && code !== -3) win.loadURL(LOCAL); });
  win.webContents.setWindowOpenHandler(({ url }) => { if (/^https?:/i.test(url)) shell.openExternal(url); return { action: 'deny' }; });
  win.webContents.on('will-navigate', (e, url) => {
    try { const u = new URL(url); if (trusted(url) || AUTH_HOSTS.includes(u.hostname) || u.hostname.endsWith('.google.com') || u.hostname.endsWith('.microsoftonline.com') || u.hostname.endsWith('.live.com') || u.hostname.endsWith('.dropbox.com') || u.hostname.endsWith('.box.com')) return; } catch {}
    e.preventDefault(); if (/^https?:/i.test(url)) shell.openExternal(url);
  });
  win.on('closed', () => { win = null; });
}

app.whenReady().then(() => {
  native = createNative({
    version: app.getVersion(),
    dataDir: path.join(app.getPath('userData'), 'data'),
    trashItem: p => shell.trashItem(p),
    openPath: p => shell.openPath(p),
    showItem: p => shell.showItemInFolder(p),
    pickFolder: async () => { const r = await dialog.showOpenDialog(win, { properties: ['openDirectory', 'createDirectory'], title: '選擇要分享的資料夾' }); return r.canceled ? null : r.filePaths[0]; },
    getPath: n => app.getPath(n),
    encrypt: s => safeStorage.isEncryptionAvailable() ? safeStorage.encryptString(s).toString('base64') : 'p:' + Buffer.from(s).toString('base64'),
    decrypt: s => s.startsWith('p:') ? Buffer.from(s.slice(2), 'base64').toString() : safeStorage.decryptString(Buffer.from(s, 'base64')),
  });
  ipcMain.handle('native', async (e, op, args) => {
    const url = e.senderFrame && e.senderFrame.url;
    if (!trusted(url)) throw new Error('這個網頁不能使用電腦功能');
    return native.call(op, args);
  });
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    ...(process.platform === 'darwin' ? [{ role: 'appMenu' }] : []),
    { label: '檔案', submenu: [{ label: '重新載入', accelerator: 'CmdOrCtrl+R', click: () => win && win.reload() }, { label: '離線版本', click: () => win && win.loadURL(LOCAL) }, { type: 'separator' }, { role: 'quit', label: '結束' }] },
    { label: '編輯', submenu: [{ role: 'undo', label: '復原' }, { role: 'redo', label: '重做' }, { type: 'separator' }, { role: 'cut', label: '剪下' }, { role: 'copy', label: '複製' }, { role: 'paste', label: '貼上' }, { role: 'selectAll', label: '全選' }] },
    { label: '檢視', submenu: [{ role: 'zoomIn', label: '放大' }, { role: 'zoomOut', label: '縮小' }, { role: 'resetZoom', label: '實際大小' }, { role: 'togglefullscreen', label: '全螢幕' }, { type: 'separator' }, { role: 'toggleDevTools', label: '開發人員工具' }] },
  ]));
  createWindow();
  app.on('activate', () => { if (!BrowserWindow.getAllWindows().length) createWindow(); });
});
app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });
app.on('window-all-closed', async () => { if (native) await native.stopAll(); if (process.platform !== 'darwin') app.quit(); });
