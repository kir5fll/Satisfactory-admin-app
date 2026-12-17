const { contextBridge, ipcRenderer } = require('electron');
// Electron оборачивает отказ обработчика в английскую служебную фразу — пользователю показывается только текст операции.
const unwrap = message => String(message).replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, '');
contextBridge.exposeInMainWorld('desktop', {
  invoke: async (method, args) => {
    try { return await ipcRenderer.invoke('control:invoke', method, args); }
    catch (error) { throw new Error(unwrap(error.message)); }
  },
  onProgress: callback => {
    const listener = (_event, value) => callback(value);
    ipcRenderer.on('control:progress', listener);
    return () => ipcRenderer.removeListener('control:progress', listener);
  },
});
