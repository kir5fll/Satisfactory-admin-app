import { app, BrowserWindow, ipcMain, dialog, safeStorage, shell } from 'electron';
import path from 'node:path';
import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createService } from '../lib/service.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const development = process.argv.includes('--dev');
let window;
app.whenReady().then(() => {
  const settingsPath = path.join(app.getPath('userData'), 'connection.bin');
  async function readSettings() {
    try {
      const buffer = await fs.readFile(settingsPath);
      return JSON.parse(safeStorage.decryptString(buffer));
    } catch (error) { if (error.code === 'ENOENT') return null; throw new Error('Не удалось прочитать защищённые настройки подключения.'); }
  }
  async function storeSettings(settings) {
    if (!safeStorage.isEncryptionAvailable()) throw new Error('Защищённое хранилище Windows недоступно. Пароли не сохранены.');
    await fs.writeFile(settingsPath, safeStorage.encryptString(JSON.stringify(settings)));
  }
  // Ссылка на подложку — не секрет: путь лежит рядом с шифрованными настройками подключения в обычном JSON.
  const basemapPath = path.join(app.getPath('userData'), 'basemap.json');
  async function readBasemap() {
    try { return JSON.parse(await fs.readFile(basemapPath, 'utf8')).file || ''; }
    catch (error) { if (error.code === 'ENOENT') return ''; throw new Error('Не удалось прочитать путь к подложке.'); }
  }
  async function storeBasemap(file) { await fs.writeFile(basemapPath, JSON.stringify({ file })); }
  const appRoot = app.isPackaged ? process.resourcesPath : path.resolve(here, '..');
  // Подложка ищется в типовых местах: в каталоге проекта, в загрузках и в документах. Берётся самый свежий архив —
  // именно его пользователь скачал последним, а старые версии остаются лежать рядом.
  const basemapDirectories = [path.join(appRoot, 'artefacts', 'map'), app.getPath('downloads'), app.getPath('documents')];
  async function findBasemap() {
    const found = [];
    for (const directory of basemapDirectories) {
      let names;
      try { names = await fs.readdir(directory); }
      catch (error) { if (error.code === 'ENOENT') continue; throw error; }
      for (const name of names) {
        if (path.extname(name).toLowerCase() !== '.pmtiles') continue;
        const file = path.join(directory, name);
        try {
          const stat = await fs.stat(file);
          if (stat.isFile()) found.push({ file, mtimeMs: stat.mtimeMs });
        } catch { continue; }
      }
    }
    found.sort((a, b) => b.mtimeMs - a.mtimeMs);
    return found[0]?.file || '';
  }
  const service = createService({
    root: appRoot,
    development, outputDirectory: app.getPath('documents'), readSettings, storeSettings, readBasemap, storeBasemap, findBasemap,
    chooseBasemap: async () => { const result = await dialog.showOpenDialog(window, { title: 'Подложка FICSIT Atlas', filters: [{ name: 'FICSIT Atlas PMTiles', extensions: ['pmtiles'] }], properties: ['openFile'] }); return result.canceled ? null : result.filePaths[0]; },
    openBasemapSite: () => shell.openExternal('https://ficsit-atlas.com'),
    chooseOpen: async () => { const result = await dialog.showOpenDialog(window, { filters: [{ name: 'Satisfactory save', extensions: ['sav'] }], properties: ['openFile'] }); return result.canceled ? null : result.filePaths[0]; },
    chooseExport: async (name, extension) => { const result = await dialog.showSaveDialog(window, { defaultPath: path.join(app.getPath('documents'), name), filters: [{ name: extension.toUpperCase(), extensions: [extension] }] }); return result.canceled ? null : result.filePath; },
    notify: value => window?.webContents.send('control:progress', value),
  });
  ipcMain.handle('control:invoke', async (event, method, args) => {
    if (event.sender !== window?.webContents || event.senderFrame !== window.webContents.mainFrame) throw new Error('Недопустимый источник IPC.');
    return service.invoke(method, args);
  });
  function createWindow() {
    window = new BrowserWindow({ width: 1440, height: 960, minWidth: 980, minHeight: 700, backgroundColor: '#17242b', title: 'Satisfactory — Control Room', webPreferences: { preload: path.join(here, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true } });
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    window.webContents.on('will-navigate', event => event.preventDefault());
    window.webContents.session.webRequest.onHeadersReceived((details, callback) => callback({ responseHeaders: { ...details.responseHeaders, 'Content-Security-Policy': [development ? "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' ws://127.0.0.1:5173" : "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'none'; object-src 'none'; base-uri 'none'; frame-src 'none'"] } }));
    if (development) window.loadURL('http://127.0.0.1:5173'); else window.loadFile(path.resolve(here, '../dist/index.html'));
  }
  createWindow();
  app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});
