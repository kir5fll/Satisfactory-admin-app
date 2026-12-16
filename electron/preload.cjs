const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('desktop', {
  invoke: (method, args) => ipcRenderer.invoke('control:invoke', method, args),
  onProgress: callback => {
    const listener = (_event, value) => callback(value);
    ipcRenderer.on('control:progress', listener);
    return () => ipcRenderer.removeListener('control:progress', listener);
  },
});
