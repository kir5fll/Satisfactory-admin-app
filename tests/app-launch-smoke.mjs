import { app, BrowserWindow, safeStorage } from 'electron';
import fs from 'node:fs/promises';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { ServerClient } from '../lib/server.mjs';

const output = path.resolve('test-output');
await fs.mkdir(path.join(output, 'app-launch-profile'), { recursive: true });
app.setPath('userData', path.join(output, 'app-launch-profile'));
const serverCalls = [];
for (const method of ['withSSH', 'apiRequest', 'fingerprint']) {
  ServerClient.prototype[method] = async () => { serverCalls.push(method); throw new Error('Live server access forbidden by test'); };
}
app.whenReady().then(() => {
  const settings = { host: '127.0.0.1', username: 'synthetic-user', password: 'synthetic-ssh', adminPassword: 'synthetic-api', readOnly: false };
  writeFileSync(path.join(output, 'app-launch-profile/connection.bin'), safeStorage.encryptString(JSON.stringify(settings)));
});
await import('../electron/main.mjs');
app.whenReady().then(async () => {
  const window = BrowserWindow.getAllWindows()[0];
  try {
    assert.ok(window);
    window.showInactive();
    const errors = [];
    window.webContents.on('console-message', event => { if (event.level === 'error') errors.push(event.message); });
    if (window.webContents.isLoadingMainFrame()) await new Promise(resolve => window.webContents.once('did-finish-load', resolve));
    await window.webContents.executeJavaScript(`new Promise((resolve, reject) => {
      const check = () => { if (document.querySelector('.save-caption strong')?.textContent === 'ShowYourKungfu') { observer.disconnect(); clearTimeout(timer); resolve(true); } };
      const observer = new MutationObserver(check);
      observer.observe(document.body, { subtree: true, childList: true, characterData: true });
      const timer = setTimeout(() => { observer.disconnect(); reject(new Error('Application startup timeout')); }, 25000);
      check();
    })`);
    assert.equal(await window.webContents.executeJavaScript('document.querySelector(".update-operation").disabled'), false);
    const settings = await window.webContents.executeJavaScript("window.desktop.invoke('getSettings')");
    assert.equal(settings.host, '127.0.0.1');
    assert.equal(settings.readOnly, false);
    assert.equal(settings.hasPassword, true);
    assert.equal(settings.hasAdminPassword, true);
    assert.equal(settings.password, undefined);
    assert.equal(settings.adminPassword, undefined);
    assert.deepEqual(serverCalls, []);
    assert.deepEqual(errors, []);
    const image = await window.webContents.capturePage();
    await fs.writeFile(path.join(output, 'application-launch.png'), image.toPNG());
    const result = { actualEntryPoint: true, electron: process.versions.electron, realSaveLoaded: true, writeModeFromProfile: true, serverCalls: 0, rendererErrors: 0 };
    await fs.writeFile(path.join(output, 'app-launch-result.json'), JSON.stringify(result, null, 2));
    console.log(JSON.stringify(result));
    app.exit(0);
  } catch (error) { console.error(error); app.exit(1); }
});
