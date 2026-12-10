'use strict';
/* 只在雲端檔案總管自己的網頁提供電腦功能，登入用的 Google／Microsoft 等網頁拿不到 */
const { contextBridge, ipcRenderer } = require('electron');
const SITE_ORIGIN = 'https://5478game-create.github.io';
const ok = location.origin === SITE_ORIGIN || (location.protocol === 'file:' && decodeURIComponent(location.pathname).replace(/\\/g, '/').endsWith('/app/index.html'));
if (ok) {
  contextBridge.exposeInMainWorld('native', {
    desktop: true,
    platform: process.platform,
    call: (op, args) => ipcRenderer.invoke('native', op, args).catch(e => { throw new Error(String(e && e.message || e).replace(/^Error invoking remote method 'native': (Error: )?/, '')); }),
  });
}
