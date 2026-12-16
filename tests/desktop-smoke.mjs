import { app, BrowserWindow, ipcMain } from 'electron';
import fs from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createService } from '../lib/service.mjs';

const root = path.resolve('.');
const output = path.join(root, 'test-output');
const mapFixture = process.argv.includes('--map-fixture');
const mapSelection = process.argv.includes('--map-selection');
const mapPan = process.argv.includes('--map-pan');
let selectionPhase = 'overlap', selectionMarkers = [];
const original = path.join(root, 'saved-games-origin/ShowYourKungfu_131226-010429.sav');
const hash = buffer => crypto.createHash('sha256').update(buffer).digest('hex');
const profileDirectory = path.join(output, mapSelection ? 'map-selection-profile' : mapPan ? 'map-pan-profile' : mapFixture ? 'map-fixture-profile' : 'desktop-profile');
await fs.mkdir(profileDirectory, { recursive: true });
app.setPath('userData', profileDirectory);
const before = hash(await fs.readFile(original));
await fs.writeFile(path.join(output, 'runtime-start.json'), JSON.stringify({ electron: process.versions.electron, argv: process.argv, resources: process.resourcesPath }));
app.whenReady().then(async () => {
await fs.writeFile(path.join(output, 'runtime-ready.json'), JSON.stringify({ ready: app.isReady() }));
let window;
const service = createService({ root, preview: true, outputDirectory: output, chooseOpen: async () => original, chooseExport: async name => path.join(output, name) });
ipcMain.handle('control:invoke', async (event, method, args) => {
  if (event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame) throw new Error('Invalid IPC source');
  const result = await service.invoke(method, args);
  if (mapSelection && method === 'loadSample') {
    if (selectionPhase.startsWith('overlap')) {
      const track = result.mapObjects.find(item => /RailroadTrack/.test(item.typePath) && item.id.endsWith('2144360149'));
      const control = result.mapObjects.find(item => /Switch/.test(item.typePath) && item.id.endsWith('2144360148'));
      assert.ok(track && control);
      assert.equal(track.position.x, control.position.x);
      assert.equal(track.position.y, control.position.y);
      selectionMarkers = selectionPhase === 'overlap' ? [track, control] : [control, track];
    } else {
      selectionMarkers = [result.mapObjects.find(item => /Build_ConstructorMk1/.test(item.typePath) && Math.abs(Math.sin(2 * item.heading)) > .75)];
      assert.ok(selectionMarkers[0]);
    }
    return { ...result, mapObjects: selectionMarkers, power: { ...result.power, edges: [] } };
  }
  if (mapFixture && method === 'loadSample') {
    const markers = result.mapObjects.filter(item => /Build_ConstructorMk1/.test(item.typePath)).slice(0, 3);
    assert.equal(markers.length, 3);
    return { ...result, mapObjects: markers, power: { ...result.power, edges: [] } };
  }
  return result;
});
window = new BrowserWindow({ show: false, width: 1440, height: 1040, backgroundColor: '#17242b', webPreferences: { preload: path.join(root, 'electron/preload.cjs'), sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
const errors = [];
window.webContents.on('console-message', event => { if (event.level === 'error') errors.push(event.message); });
const evaluate = code => window.webContents.executeJavaScript(code).catch(error => { console.error('Failed UI script:', code); throw error; });
const wait = (predicate, label) => evaluate(`new Promise((resolve,reject)=>{ const check=()=>{if((${predicate})()){observer.disconnect();clearTimeout(timer);resolve(true)}};const observer=new MutationObserver(check);observer.observe(document.body,{subtree:true,childList:true,attributes:true,characterData:true});const timer=setTimeout(()=>{observer.disconnect();reject(new Error('UI wait timed out${label ? ': ' + label : ''}'))},25000);check();})`);
const click = selector => evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
async function screenshot(name) { await evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))'); const image = await window.webContents.capturePage(); await fs.writeFile(path.join(output, name), image.toPNG()); }
const change = (selector, value) => evaluate(`(()=>{const input=document.querySelector(${JSON.stringify(selector)});Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,${JSON.stringify(String(value))});input.dispatchEvent(new Event('input',{bubbles:true}));})()`);
try {
  if (process.argv.includes('--web')) await window.loadURL('http://127.0.0.1:5173');
  else await window.loadFile(path.join(root, 'dist/index.html'));
  await wait("()=>document.querySelector('.save-caption strong')?.textContent==='ShowYourKungfu'");
  if (mapSelection) {
    async function selectMarker(point, corner = false) {
      await evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
      const hit = await evaluate(`(()=>{
        const points=${JSON.stringify(selectionMarkers)}, point=${JSON.stringify(point)}, corner=${corner};
        const xs=points.map(item=>item.position.x), ys=points.map(item=>item.position.y);
        const x=Math.min(...xs), y=Math.min(...ys), w=Math.max(10000,Math.max(...xs)-x), h=Math.max(10000,Math.max(...ys)-y), extent=Math.max(w,h)*1.16;
        const vx=x+w/2-extent/2, vy=y+h/2-extent/2;
        const canvas=document.querySelector('.world-map.large canvas'), rect=canvas.getBoundingClientRect(), scale=Math.min(rect.width/extent,rect.height/extent);
        const size=Math.max(7,Math.min(22,1000*scale)), local=corner?size/2-.5:0, angle=point.heading||0;
        const dx=local*Math.cos(angle)-local*Math.sin(angle), dy=local*Math.sin(angle)+local*Math.cos(angle);
        const px=(point.position.x-vx)*scale+(rect.width-extent*scale)/2+dx, py=(point.position.y-vy)*scale+(rect.height-extent*scale)/2+dy;
        canvas.dispatchEvent(new MouseEvent('click',{bubbles:true,clientX:rect.left+px,clientY:rect.top+py}));
        return {distance:Math.hypot(dx,dy),outsideUnrotated:Math.max(Math.abs(dx),Math.abs(dy))>size/2+2,inside:px>=0&&py>=0&&px<rect.width&&py<rect.height};
      })()`);
      assert.equal(hit.inside, true);
      if (corner) {
        assert.ok(hit.distance > 10, 'Corner must lie outside the old point-selection radius');
        assert.equal(hit.outsideUnrotated, true, 'Corner must require inverse rotation even with hit padding');
      }
      await wait(`()=>document.querySelector('.inspector .path-text')?.textContent===${JSON.stringify(point.id)}`);
    }
    async function openMap(reload = false) {
      if (reload) {
        await new Promise(resolve => { window.webContents.once('did-finish-load', resolve); window.webContents.reload(); });
        await wait("()=>document.querySelector('.save-caption strong')?.textContent==='ShowYourKungfu'");
      }
      await click('nav [aria-label="Редактор карты"]');
      await wait("()=>!!document.querySelector('.world-map.large')");
    }
    await openMap();
    await selectMarker(selectionMarkers.find(point => point.id.endsWith('2144360148')));
    selectionPhase = 'overlap-reversed';
    await openMap(true);
    await selectMarker(selectionMarkers.find(point => point.id.endsWith('2144360148')));
    selectionPhase = 'corner';
    await openMap(true);
    await selectMarker(selectionMarkers[0], true);
    await screenshot('map-selection.png');
    assert.equal(hash(await fs.readFile(original)), before);
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ topmostSelection: true, rotatedSymbolCornerSelection: true, originalUnchanged: true, rendererErrors: 0 }));
    window.destroy(); app.exit(0); return;
  }
  if (mapPan) {
    await click('nav [aria-label="Редактор карты"]');
    await wait("()=>!!document.querySelector('.world-map.large')", 'map editor opened');
    const tools = await evaluate(`(()=>{const buttons=[...document.querySelectorAll('.map-tools button')];return {labels:buttons.map(button=>button.getAttribute('aria-label')),pressed:document.querySelector('[aria-label="Перемещать карту мышью"]').getAttribute('aria-pressed')};})()`);
    assert.deepEqual(tools.labels, ['Увеличить карту', 'Уменьшить карту', 'Показать всю карту', 'Перемещать карту мышью']);
    assert.equal(tools.pressed, 'false');
    const keep = () => evaluate(`(()=>{const canvas=document.querySelector('.world-map.large canvas');window.__panBase=canvas.getContext('2d').getImageData(0,0,canvas.width,canvas.height);return true;})()`);
    const drift = () => evaluate(`(()=>{const canvas=document.querySelector('.world-map.large canvas'),data=canvas.getContext('2d').getImageData(0,0,canvas.width,canvas.height).data,base=window.__panBase.data;let changed=0;for(let i=0;i<data.length;i+=4){if(data[i]!==base[i]||data[i+1]!==base[i+1]||data[i+2]!==base[i+2])changed++;}return {changed,total:data.length/4};})()`);
    const dragBy = (dx, dy) => evaluate(`(async()=>{const canvas=document.querySelector('.world-map.large canvas'),rect=canvas.getBoundingClientRect(),sx=Math.round(rect.left+rect.width/2),sy=Math.round(rect.top+rect.height/2);const send=(type,x,y,button)=>canvas.dispatchEvent(new PointerEvent(type,{bubbles:true,cancelable:true,pointerId:7,pointerType:'mouse',isPrimary:true,button,buttons:type==='pointerup'?0:1,clientX:x,clientY:y}));send('pointerdown',sx,sy,0);for(let step=1;step<=6;step++){send('pointermove',sx+Math.round(${dx}*step/6),sy+Math.round(${dy}*step/6),-1);await new Promise(resolve=>setTimeout(resolve,40));}send('pointerup',sx+${dx},sy+${dy},0);await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>setTimeout(resolve,150))));})()`);
    const clickAt = (dx, dy) => evaluate(`(()=>{const canvas=document.querySelector('.world-map.large canvas'),rect=canvas.getBoundingClientRect();canvas.dispatchEvent(new MouseEvent('click',{bubbles:true,clientX:Math.round(rect.left+rect.width/2+${dx}),clientY:Math.round(rect.top+rect.height/2+${dy})}));})()`);
    const settle = () => new Promise(resolve => setTimeout(resolve, 220));
    const selectedId = () => evaluate(`document.querySelector('.inspector .path-text')?.textContent??null`);
    const listId = () => evaluate(`document.querySelector('.map-object-fallback .object-row')?.dataset.objectId??null`);
    const openList = () => evaluate(`(()=>{const box=document.querySelector('.map-object-fallback');if(!box.open)box.querySelector('summary').click();return box.open;})()`);
    async function selectFromList(exclude) {
      assert.ok(await openList(), 'The fallback object list never opens');
      const id = await evaluate(`(()=>{const row=[...document.querySelectorAll('.map-object-fallback .object-row')].find(item=>item.dataset.objectId!==${JSON.stringify(exclude)});if(!row)throw new Error('The object list has no entry other than the anchor');row.click();return row.dataset.objectId;})()`);
      await wait(`()=>document.querySelector('.inspector .path-text')?.textContent===${JSON.stringify(id)}`, 'selection came from the object list');
      return id;
    }
    const setPan = async on => {
      await click('[aria-label="Перемещать карту мышью"]');
      await wait(on ? "()=>!!document.querySelector('.world-map.large.panning')" : "()=>!document.querySelector('.world-map.large.panning')", `pan mode turned ${on ? 'on' : 'off'}`);
    };
    // Слой энергосети приходит асинхронно: кадр должен перестать меняться до того, как станет базовым.
    async function settled() {
      const fingerprint = () => evaluate(`(()=>{const canvas=document.querySelector('.world-map.large canvas'),data=canvas.getContext('2d').getImageData(0,0,Math.min(400,canvas.width),Math.min(300,canvas.height)).data;let hash=0;for(let i=0;i<data.length;i+=7)hash=(hash*31+data[i])>>>0;return hash;})()`);
      let previous = null;
      for (let attempt = 0; attempt < 20; attempt += 1) {
        const current = await fingerprint();
        if (previous === current) return true;
        previous = current;
        await new Promise(resolve => setTimeout(resolve, 300));
      }
      return false;
    }
    assert.ok(await settled(), 'The map canvas keeps repainting before any interaction');
    await clickAt(0, 0);
    await wait("()=>!!document.querySelector('.inspector .path-text')", 'an object was selected at the map centre');
    const anchor = await selectedId();
    assert.ok(await settled(), 'The map canvas stopped settling after the first selection');
    await keep();
    const idle = await drift();
    assert.equal(idle.changed, 0, `An untouched canvas differs from its own baseline by ${idle.changed} pixels: ${JSON.stringify(idle)}`);
    await selectFromList(anchor);
    await clickAt(0, 0);
    await wait(`()=>document.querySelector('.inspector .path-text')?.textContent===${JSON.stringify(anchor)}`, 'a centre click selects the anchor while panning is off');
    const away = await selectFromList(anchor);
    await setPan(true);
    const active = await evaluate(`(()=>({pressed:document.querySelector('[aria-label="Перемещать карту мышью"]').getAttribute('aria-pressed'),caption:document.querySelector('.world-map.large .map-bottom > span:last-child').textContent,cursor:getComputedStyle(document.querySelector('.world-map.large canvas')).cursor}))()`);
    assert.deepEqual(active, { pressed: 'true', caption: 'Перемещение · удерживайте левую кнопку мыши', cursor: 'grab' });
    await clickAt(0, 0);
    await settle();
    const clickSuppressed = (await selectedId()) === away;
    assert.ok(clickSuppressed, `A centre click at the same coordinates selected ${await selectedId()} while panning was enabled, so the selection is not suppressed`);
    await dragBy(120, -80);
    assert.equal(await selectedId(), away, 'Dragging must not change the selection');
    const moved = await drift();
    assert.ok(moved.changed > moved.total * .05, `Only ${moved.changed} of ${moved.total} pixels changed: ${JSON.stringify(moved)}`);
    await setPan(false);
    await selectFromList(anchor);
    await clickAt(120, -80);
    await wait(`()=>document.querySelector('.inspector .path-text')?.textContent===${JSON.stringify(anchor)}`, 'the anchor sits under the point shifted by the drag distance');
    await selectFromList(anchor);
    await clickAt(0, 0);
    await settle();
    assert.notEqual(await selectedId(), anchor, 'The anchor must not stay at its original screen point after the drag');
    await setPan(true);
    await dragBy(-120, 80);
    await setPan(false);
    await selectFromList(anchor);
    await clickAt(0, 0);
    await wait(`()=>document.querySelector('.inspector .path-text')?.textContent===${JSON.stringify(anchor)}`, 'the anchor is back at its original screen point');
    assert.ok(await settled(), 'The map canvas is still repainting after the reverse drag');
    const residual = await drift();
    assert.ok(residual.changed < residual.total * .01, `The round trip leaves ${residual.changed} of ${residual.total} pixels different: ${JSON.stringify(residual)}`);
    await screenshot('map-pan.png');
    assert.equal(hash(await fs.readFile(original)), before);
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ electron: process.versions.electron, mapTools: tools.labels, anchorObject: anchor, offListObject: away, clickSuppressedWhilePanning: clickSuppressed, dragPixels: '120x-80', pixelsChangedWithoutDragging: idle.changed, pixelsChangedByDrag: moved.changed, pixelsDifferentAfterReverseDrag: residual.changed, canvasPixels: residual.total }));
    window.destroy(); app.exit(0); return;
  }
  if (mapFixture) {
    await click('nav [aria-label="Редактор карты"]');
    await wait("()=>!!document.querySelector('.world-map.large')");
    await evaluate(`(()=>{const select=document.querySelector('.map-filter select');select.value='buildings';select.dispatchEvent(new Event('change',{bubbles:true}));})()`);
    await screenshot('building-markers.png');
    const pixels = await evaluate(`(()=>{const canvas=document.querySelector('.world-map canvas');const data=canvas.getContext('2d').getImageData(0,0,canvas.width,canvas.height).data;let buildings=0,power=0;for(let i=0;i<data.length;i+=4){if(data[i]===132&&data[i+1]===182&&data[i+2]===181)buildings++;if(data[i]===245&&data[i+1]===179&&data[i+2]===94)power++;}const ratio=window.devicePixelRatio||1;return {buildings:buildings/(ratio*ratio),power:power/(ratio*ratio)};})()`);
    assert.ok(pixels.buildings >= 30, `Three building markers are not visibly rendered: ${JSON.stringify(pixels)}`);
    assert.equal(pixels.power, 0);
    assert.equal(hash(await fs.readFile(original)), before);
    console.log(JSON.stringify({ visibleBuildingMarkers: true, pixels, originalUnchanged: true }));
    window.destroy(); app.exit(0); return;
  }
  assert.equal(await evaluate('document.documentElement.scrollWidth<=innerWidth'), true);
  assert.ok(await evaluate('document.querySelector("canvas").width>500'));
  assert.equal(await evaluate('document.querySelector(".update-operation").disabled'), true);
  await screenshot('overview.png');
  await click('nav [aria-label="Сохранения"]');
  await wait("()=>!!document.querySelector('[aria-label=\"Поиск объектов\"]')");
  await change('[aria-label="Поиск объектов"]', 'Miner');
  const list = await service.invoke('listObjects', { search: 'Miner', page: 0 });
  const item = list.items.find(item => item.position);
  assert.ok(item);
  await wait(`()=>[...document.querySelectorAll('.object-row')].some(element=>element.dataset.objectId===${JSON.stringify(item.id)})`);
  await evaluate(`[...document.querySelectorAll('.object-row')].find(element=>element.dataset.objectId===${JSON.stringify(item.id)}).click()`);
  await wait(`()=>document.querySelector('.inspector .path-text')?.textContent===${JSON.stringify(item.id)}`);
  const x = await evaluate(`Number(document.querySelector(${JSON.stringify('[aria-label="Координата X"]')}).value)`);
  await change('[aria-label="Координата X"]', x + 100);
  await click('.inspector .primary');
  await wait("()=>document.querySelector('.toast')?.textContent.includes('Изменения внесены')");
  assert.equal((await service.invoke('getObject', { id: item.id })).position.x, x + 100);
  await screenshot('save-editor.png');
  await click('.heading-actions .primary');
  await wait("()=>document.querySelector('.toast')?.textContent.includes('Новый файл записан')");
  await click('nav [aria-label="Редактор карты"]');
  await wait("()=>!!document.querySelector('.world-map.large')");
  await click('[aria-label="Увеличить карту"]');
  await screenshot('map-editor.png');
  await click('nav [aria-label="Энергосеть"]');
  await wait("()=>document.querySelector('table tbody')?.rows.length===30");
  assert.equal(await evaluate('document.querySelector("table tbody").rows.length'), 30);
  await screenshot('power-grid.png');
  await click('nav [aria-label="Подключение"]');
  await wait("()=>!!document.querySelector('.settings-form')");
  await change('[aria-label="Адрес сервера"]', 'bad;host');
  await click('.settings-form .primary');
  await wait("()=>document.querySelector('.toast.error')?.textContent.includes('IP-адрес')");
  await screenshot('settings-validation.png');
  await window.setSize(980, 780);
  assert.equal(await evaluate('document.documentElement.scrollWidth<=innerWidth'), true);
  assert.equal(hash(await fs.readFile(original)), before);
  assert.deepEqual(errors, []);
  const result = { electron: process.versions.electron, checks: ['real save load', 'desktop layout', 'read-only action locks', 'object search and selection', 'coordinate edit', 'SAV copy export', 'map zoom', '30 power circuits', 'settings validation', '980px layout', 'original SHA256 unchanged', 'no renderer console errors'] };
  await fs.writeFile(path.join(output, 'desktop-result.json'), JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result));
  window.destroy(); app.exit(0);
} catch (error) { console.error(error); await screenshot('failure.png').catch(() => {}); window.destroy(); app.exit(1); }
});
