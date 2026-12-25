const { contextBridge, ipcRenderer } = require('electron');

// 悬浮窗桥：宠物页只拿到缩放和全局光标，不接触 Node
contextBridge.exposeInMainWorld('aipetsOverlay', {
  setSize(size) {
    ipcRenderer.send('pet:size', String(size));
  },
  onCursor(callback) {
    if (typeof callback !== 'function') return;
    ipcRenderer.on('pet:cursor', (_event, point) => callback(point));
  },
  onDrag(callback) {
    if (typeof callback !== 'function') return;
    ipcRenderer.on('pet:drag', (_event, info) => callback(info));
  }
});
