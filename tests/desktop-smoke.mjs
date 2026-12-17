import { app, BrowserWindow, ipcMain } from 'electron';
import fs from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createService } from '../lib/service.mjs';
import { updateSteps } from '../lib/server.mjs';
import { fixtureColor, viewport, writeFixturePmtiles } from './pmtiles-fixture.mjs';
import { filterLevels, filterPoints, heightBands, NO_LEVEL } from '../src/map-filters.js';

const root = path.resolve('.');
const output = path.join(root, 'test-output');
const mapFixture = process.argv.includes('--map-fixture');
const mapSelection = process.argv.includes('--map-selection');
const mapPan = process.argv.includes('--map-pan');
const mapInput = process.argv.includes('--map-input');
const mapWheel = process.argv.includes('--map-wheel');
const mapLayers = process.argv.includes('--map-layers');
const mapLevels = process.argv.includes('--map-levels');
const serverClock = process.argv.includes('--server-clock');
const serverPoll = process.argv.includes('--server-poll');
const serverUpdate = process.argv.includes('--server-update');
const mapBasemap = process.argv.includes('--map-basemap');
// Режим с настоящим архивом FICSIT Atlas: путь к скачанному .pmtiles передаётся аргументом, как ресурсы в packaged-save-smoke.
const atlasArgument = process.argv.indexOf('--map-atlas');
const mapAtlas = atlasArgument >= 0;
const atlasArchive = mapAtlas ? path.resolve(process.argv[atlasArgument + 1] || '') : '';
let selectionPhase = 'overlap', selectionMarkers = [], partial = null;
const original = path.join(root, 'saved-games-origin/ShowYourKungfu_131226-010429.sav');
const basemapArchive = path.join(output, 'basemap-viewport.pmtiles');
let basemapSiteOpened = 0, storedBasemap = '', basemapDiscover = false, basemapDialogs = 0;
// Обновление сервера подменяется на этой стороне: команды не отправляются, а прогресс приходит тем же каналом, что и в настоящем сервисе.
// Каталог берётся из профиля по умолчанию, поэтому план в интерфейсе и последовательность событий совпадают с настоящим.
const updateDirectory = '/home/user/satisfactory';
const updatePlan = updateSteps({ directory: updateDirectory });
let updateFailureAt = null;
const updateEvents = [];
let containerInfoCalls = 0;
const manifestInfo = { container: 'factory-satisfactory-server-1', file: `${updateDirectory}/docker-compose.yml`, service: 'satisfactory-server', project: 'factory' };
let layersObjects = null, layersSynthetic = false;
// Четыре разнесённых маркера: классы переключаются по одному, поэтому каждый должен влиять только на свою клетку.
const layerClasses = ['wall', 'roof', 'floor'];
const layerPatterns = [/Build_Wall_8x4_01/, /Build_Roof_/, /Build_Foundation_8x2_01/, /Build_ConstructorMk1/];
const layerSpots = [[-12000, -12000], [-12000, 12000], [12000, -12000], [12000, 12000]];
let levelsObjects = null, levelsSynthetic = false;
// Три маркера на разных высотах плюс четвёртый без отметки: шаг 6 м даёт три уровня, а «без уровня» скрытию не подлежит.
const levelPatterns = [/Build_Wall_8x4_01/, /Build_Roof_/, /Build_Foundation_8x2_01/, /Build_ConstructorMk1/];
const levelZ = [0, 1200, 2400, -100000];
// Счёт бирюзовых пикселей вокруг маркера: общий для веток слоёв и уровней высот.
const boxesScript = spots => `(()=>{const canvas=document.querySelector('.world-map.large canvas'),rect=canvas.getBoundingClientRect(),view=canvas.dataset.view.split(' ').map(Number),scale=Math.min(rect.width/view[2],rect.height/view[3]),ox=(rect.width-view[2]*scale)/2,oy=(rect.height-view[3]*scale)/2,ratio=canvas.width/rect.width,data=canvas.getContext('2d').getImageData(0,0,canvas.width,canvas.height).data;const teal=(px,py)=>{const i=(py*canvas.width+px)*4;return data[i+3]>0&&data[i+1]>=data[i+2];};return ${JSON.stringify(spots)}.map(([wx,wy])=>{const cx=Math.round(((wx-view[0])*scale+ox)*ratio),cy=Math.round(((wy-view[1])*scale+oy)*ratio);let painted=0;for(let dy=-16;dy<=16;dy+=1)for(let dx=-16;dx<=16;dx+=1){const px=cx+dx,py=cy+dy;if(px<0||py<0||px>=canvas.width||py>=canvas.height)continue;if(teal(px,py))painted++;}return {cx,cy,painted,centre:teal(cx,cy)};});})()`;
// Ответ SSH-опроса подставляется целиком: ветка проверяет перевод времени сервера в пояс пользователя, а не работу ssh2.
const clockEpoch = 1765000000123;
let clockAnswer = 'ok';
const fakeStatus = () => ({
  state: { Running: true, Status: 'running' },
  containerName: manifestInfo.container, containerSource: 'manifest', composeFile: manifestInfo.file, composeService: manifestInfo.service,
  container: { CPUPerc: '12.5%', MemUsage: '2 GiB / 8 GiB' },
  host: { memoryTotal: 8e9, memoryUsed: 4e9, memoryAvailable: 3e9, diskTotal: 1e11, diskUsed: 4e10, load: 'up 3 days, 4:12' },
  serverTime: clockAnswer === 'ok' ? { epochMs: clockEpoch, zone: 'UTC' } : null,
  checkedAt: new Date(clockEpoch + (clockAnswer === 'ok' ? 900 : 0)).toISOString(),
});
// Автоопрос идёт по часам страницы: период минимальный (15 с), а первый SSH-ответ удерживается дольше интервала,
// чтобы проверка увидела пропуск наложившегося цикла. Ответ ошибочный — сбой не должен превращаться в уведомление.
let pollCalls = 0, pollInFlight = 0, pollMaxInFlight = 0, pollFail = true;
let pollRelease;
const pollHold = new Promise(resolve => { pollRelease = resolve; });
const pollStatus = async () => {
  pollCalls += 1; pollInFlight += 1; pollMaxInFlight = Math.max(pollInFlight, pollMaxInFlight);
  if (pollCalls === 1) await pollHold; else await new Promise(resolve => setTimeout(resolve, 30));
  pollInFlight -= 1;
  if (pollFail) throw new Error('синтетический сбой SSH');
  return fakeStatus();
};
const hash = buffer => crypto.createHash('sha256').update(buffer).digest('hex');
const profileDirectory = path.join(output, mapAtlas ? 'map-atlas-profile' : mapBasemap ? 'map-basemap-profile' : serverUpdate ? 'server-update-profile' : mapLayers ? 'map-layers-profile' : mapLevels ? 'map-levels-profile' : serverPoll ? 'server-poll-profile' : serverClock ? 'server-clock-profile' : mapSelection ? 'map-selection-profile' : mapPan ? 'map-pan-profile' : mapInput ? 'map-input-profile' : mapWheel ? 'map-wheel-profile' : mapFixture ? 'map-fixture-profile' : 'desktop-profile');
await fs.mkdir(profileDirectory, { recursive: true });
app.setPath('userData', profileDirectory);
// Окно теста перекрывается другими, а скрытое окно Chromium перестаёт выдавать кадры — пиксельные проверки повисают на устаревшем рисунке.
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
app.commandLine.appendSwitch('disable-renderer-backgrounding');
const before = hash(await fs.readFile(original));
if (mapBasemap) await writeFixturePmtiles(basemapArchive, { grid: viewport });
if (mapAtlas) assert.ok(await fs.stat(atlasArchive).then(stat => stat.isFile()).catch(() => false), 'Передайте путь к скачанному архиву: --map-atlas <файл .pmtiles>');
await fs.writeFile(path.join(output, 'runtime-start.json'), JSON.stringify({ electron: process.versions.electron, argv: process.argv, resources: process.resourcesPath }));
app.whenReady().then(async () => {
await fs.writeFile(path.join(output, 'runtime-ready.json'), JSON.stringify({ ready: app.isReady() }));
let window;
// Обновление подменяется здесь: SSH не вызывается, а прогресс приходит тем же каналом control:progress, что и в настоящем сервисе.
async function emitUpdateSequence() {
  for (const [index, step] of updatePlan.entries()) {
    const start = { step: index, command: step.command, status: 'running', output: '' };
    updateEvents.push(start); window.webContents.send('control:progress', start);
    await new Promise(resolve => setTimeout(resolve, 200));
    const failed = updateFailureAt === index;
    const done = { ...start, status: failed ? 'failed' : 'complete', output: failed ? 'sudo: a password is required' : 'Image is up to date' };
    updateEvents.push(done); window.webContents.send('control:progress', done);
    if (failed) throw new Error(`Обновление остановлено на шаге ${index + 1}: команда вернула ненулевой код выхода.`);
  }
  return { ok: true };
}
// Тайлы подложки идут бинарным ответом IPC, поэтому ветка поднимает сервис как десктоп: настройки и диалоги подставлены, SSH не вызывается.
const buildService = () => createService({
  root, preview: !(mapBasemap || mapAtlas || serverPoll || serverUpdate), outputDirectory: output,
  readSettings: async () => mapBasemap || mapAtlas ? { host: 'basemap.test', readOnly: true } : serverPoll ? { host: 'poll.test', pollEnabled: true, pollSeconds: 15, readOnly: true } : serverUpdate ? { host: 'update.test', directory: updateDirectory, readOnly: true } : serverClock ? { host: 'clock.test', readOnly: true } : null, storeSettings: async () => {},
  chooseOpen: async () => original, chooseExport: async name => path.join(output, name),
  chooseBasemap: async () => { basemapDialogs += 1; return mapAtlas ? atlasArchive : basemapArchive; }, readBasemap: async () => storedBasemap, storeBasemap: async file => { storedBasemap = file; },
  findBasemap: async () => basemapDiscover ? basemapArchive : '',
  openBasemapSite: () => { basemapSiteOpened += 1; },
  notify: value => window?.webContents.send('control:progress', value),
});
let service = buildService();
ipcMain.handle('control:invoke', async (event, method, args) => {
  if (event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame) throw new Error('Invalid IPC source');
  if (serverClock && method === 'status') return fakeStatus();
  if (serverPoll && method === 'status') return pollStatus();
  if ((serverClock || serverPoll) && method === 'game') return { serverGameState: { numConnectedPlayers: 2, playerLimit: 4, averageTickRate: 60.1, isGamePaused: false } };
  if (serverUpdate && method === 'updateServer') return emitUpdateSequence();
  // Манифест Compose читается по SSH: ветка подставляет результат, не касаясь сервера.
  if (serverUpdate && method === 'containerInfo') { containerInfoCalls += 1; return manifestInfo; }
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
  if (mapLevels && method === 'loadSample') {
    if (levelsSynthetic) {
      const found = levelPatterns.map(pattern => result.mapObjects.find(item => pattern.test(item.typePath) && item.position));
      assert.equal(found.filter(Boolean).length, levelPatterns.length, 'the sample save must contain a wall, a roof, a foundation and a machine');
      levelsObjects = found.map((item, index) => ({ ...item, position: { ...item.position, x: layerSpots[index][0], y: layerSpots[index][1], z: levelZ[index] } }));
    } else {
      levelsObjects = result.mapObjects.filter(item => item.position);
    }
    return { ...result, mapObjects: levelsObjects, power: { ...result.power, edges: [] } };
  }
  if (mapLayers && method === 'loadSample') {
    if (layersSynthetic) {
      const found = layerPatterns.map(pattern => result.mapObjects.find(item => pattern.test(item.typePath) && item.position));
      assert.equal(found.filter(Boolean).length, layerPatterns.length, 'the sample save must contain a wall, a roof, a foundation and a machine');
      layersObjects = found.map((item, index) => ({ ...item, position: { ...item.position, x: layerSpots[index][0], y: layerSpots[index][1] } }));
    } else {
      layersObjects = result.mapObjects.filter(item => item.position);
    }
    return { ...result, mapObjects: layersObjects, power: { ...result.power, edges: [] } };
  }
  if (mapBasemap && method === 'loadSample') {
    // Пустой слой даёт детерминированный вид: границы карты становятся квадратом 100 000 см вокруг нуля.
    return { ...result, mapObjects: [], power: { ...result.power, edges: [] } };
  }
  if (mapFixture && method === 'loadSample') {
    const markers = result.mapObjects.filter(item => /Build_ConstructorMk1/.test(item.typePath)).slice(0, 3);
    assert.equal(markers.length, 3);
    return { ...result, mapObjects: markers, power: { ...result.power, edges: [] } };
  }
  return result;
});
// Кадр рисуется по requestAnimationFrame: в скрытом окне Chromium их не выдаёт. Окно видимое, но вынесено за экран.
window = new BrowserWindow({ show: true, x: -8000, y: -8000, width: 1440, height: 1040, backgroundColor: '#17242b', webPreferences: { preload: path.join(root, 'electron/preload.cjs'), sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
const errors = [];
window.webContents.on('console-message', event => { if (event.level === 'error') { errors.push(event.message); console.error('PAGE ERROR: ' + event.message); } });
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
    const keep = () => evaluate(`(()=>{const canvas=document.querySelector('.world-map.large canvas');window.__panBase=canvas.getContext('2d').getImageData(0,0,canvas.width,canvas.height);window.__panBaseView={view:canvas.dataset.view,size:[canvas.width,canvas.height],selected:document.querySelector('.inspector .path-text')?.textContent??null};return true;})()`);
    const drift = () => evaluate(`(()=>{const canvas=document.querySelector('.world-map.large canvas'),data=canvas.getContext('2d').getImageData(0,0,canvas.width,canvas.height).data,base=window.__panBase.data;let changed=0;for(let i=0;i<data.length;i+=4){if(data[i]!==base[i]||data[i+1]!==base[i+1]||data[i+2]!==base[i+2])changed++;}return {changed,total:data.length/4,view:canvas.dataset.view,base:window.__panBaseView};})()`);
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
      const painted = () => evaluate(`(()=>{const canvas=document.querySelector('.world-map.large canvas'),data=canvas.getContext('2d').getImageData(0,0,canvas.width,canvas.height).data;let lit=0;for(let i=3;i<data.length;i+=4)if(data[i])lit++;return lit;})()`);
      let previous = null;
      for (let attempt = 0; attempt < 20; attempt += 1) {
        const current = await fingerprint();
        // Пустой холст тоже «не меняется»: без непустого кадра базовый снимок ничего не проверяет.
        if (previous === current && (await painted()) > 1000) return true;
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
    // Кадры рисуются по requestAnimationFrame: если окно перекрыто, Chromium их не выдаёт, и пиксельная проверка сравнивает устаревший рисунок.
    const frames = await evaluate('new Promise(resolve=>{let count=0;const timer=setTimeout(()=>resolve(count),300);const step=()=>{count+=1;requestAnimationFrame(step);};requestAnimationFrame(step);})');
    assert.ok(frames > 3, `The window produced only ${frames} animation frames in 300 ms, so pixel comparisons are meaningless`);
    const residual = await drift();
    assert.ok(residual.changed < residual.total * .01, `The round trip leaves ${residual.changed} of ${residual.total} pixels different: ${JSON.stringify(residual)}`);
    await screenshot('map-pan.png');
    assert.equal(hash(await fs.readFile(original)), before);
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ electron: process.versions.electron, mapTools: tools.labels, anchorObject: anchor, offListObject: away, clickSuppressedWhilePanning: clickSuppressed, dragPixels: '120x-80', pixelsChangedWithoutDragging: idle.changed, pixelsChangedByDrag: moved.changed, pixelsDifferentAfterReverseDrag: residual.changed, canvasPixels: residual.total }));
    window.destroy(); app.exit(0); return;
  }
  if (mapWheel) {
    const report = {};
    partial = report;
    await click('nav [aria-label="Редактор карты"]');
    await wait("()=>!!document.querySelector('.world-map.large canvas')?.dataset.view", 'map editor opened');
    if (!window.webContents.debugger.isAttached()) window.webContents.debugger.attach('1.3');
    const cdp = (method, params) => window.webContents.debugger.sendCommand(method, params);
    const settled = () => evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>setTimeout(resolve,20))))');
    // dataset.view хранит мировые сантиметры: x, y, ширина, высота видимого прямоугольника.
    const readView = async () => ({
      view: (await evaluate(`document.querySelector('.world-map.large canvas').dataset.view`)).split(' ').map(Number),
      innerWidth: await evaluate('innerWidth'),
      box: await evaluate(`(()=>{const rect=document.querySelector('.world-map.large canvas').getBoundingClientRect();return [rect.left,rect.top,rect.width,rect.height];})()`),
    });
    const toWorld = ([vx, vy, vw, vh], [left, top, width, height], x, y) => { const scale = Math.min(width / vw, height / vh); return [vx + (x - left - (width - vw * scale) / 2) / scale, vy + (y - top - (height - vh * scale) / 2) / scale]; };
    const toScreen = ([vx, vy, vw, vh], [left, top, width, height], wx, wy) => { const scale = Math.min(width / vw, height / vh); return [left + (wx - vx) * scale + (width - vw * scale) / 2, top + (wy - vy) * scale + (height - vh * scale) / 2]; };
    const anchor = await evaluate(`(()=>{const canvas=document.querySelector('.world-map.large canvas'),rect=canvas.getBoundingClientRect();for(const spot of [[.5,.5],[.5,.35],[.35,.5],[.65,.5],[.5,.65],[.3,.3]]){const x=Math.round(rect.left+rect.width*spot[0]),y=Math.round(rect.top+rect.height*spot[1]);if(document.elementFromPoint(x,y)===canvas)return {x,y};}return {};})()`);
    assert.ok(anchor.x, 'No part of the canvas is free for wheel events: ' + JSON.stringify(anchor));
    report.wheelTarget = anchor;
    await evaluate(`(()=>{window.__wheel=[];window.addEventListener('wheel',event=>window.__wheel.push([event.target.tagName.toLowerCase(),event.ctrlKey,event.shiftKey,event.cancelable,event.defaultPrevented]),false);return true;})()`);
    const wheel = async (deltaY, modifiers) => { await cdp('Input.dispatchMouseEvent', { type: 'mouseWheel', x: anchor.x, y: anchor.y, deltaX: 0, deltaY, modifiers, clickCount: 0 }); await settled(); };
    const start = await readView();
    const world = toWorld(start.view, start.box, anchor.x, anchor.y);
    await wheel(-120, 0);
    const zoomedIn = await readView();
    report.zoomIn = { before: start.view, after: zoomedIn.view };
    assert.ok(zoomedIn.view[2] < start.view[2], 'plain wheel scroll down did not narrow the map extent');
    assert.ok(Math.abs(zoomedIn.view[2] * Math.exp(120 * .002) / start.view[2] - 1) < .01, `wheel step does not match the zoom curve: ${zoomedIn.view[2] / start.view[2]}`);
    const drift = toScreen(zoomedIn.view, zoomedIn.box, world[0], world[1]).map((value, index) => Math.abs(value - [anchor.x, anchor.y][index]));
    report.anchorDriftPx = drift.map(value => Math.round(value * 100) / 100);
    assert.ok(Math.max(...drift) <= 1.5, `the point under the cursor moved while zooming: ${JSON.stringify(report.anchorDriftPx)} px`);
    await wheel(120, 0);
    const roundTrip = await readView();
    report.roundTripRatio = Math.abs(roundTrip.view[2] / start.view[2] - 1);
    assert.ok(report.roundTripRatio < .01, `zoom out did not undo zoom in: ${report.roundTripRatio}`);
    // Якорь проверяется и вдали от центра: там ошибка пересчёта pan видна сильнее всего.
    const corner = await evaluate(`(()=>{const canvas=document.querySelector('.world-map.large canvas'),rect=canvas.getBoundingClientRect();for(const spot of [[.28,.3],[.72,.3],[.28,.7],[.72,.7]]){const x=Math.round(rect.left+rect.width*spot[0]),y=Math.round(rect.top+rect.height*spot[1]);if(document.elementFromPoint(x,y)===canvas)return {x,y};}return {};})()`);
    assert.ok(corner.x, 'No off-centre canvas area for the anchor check');
    const base = await readView();
    const cornerWorld = toWorld(base.view, base.box, corner.x, corner.y);
    await cdp('Input.dispatchMouseEvent', { type: 'mouseWheel', x: corner.x, y: corner.y, deltaX: 0, deltaY: -200, modifiers: 0, clickCount: 0 });
    await settled();
    const cornerNow = await readView();
    const cornerDrift = toScreen(cornerNow.view, cornerNow.box, cornerWorld[0], cornerWorld[1]).map((value, index) => Math.abs(value - [corner.x, corner.y][index]));
    report.offCentreAnchor = { point: [corner.x, corner.y], driftPx: cornerDrift.map(value => Math.round(value * 100) / 100) };
    assert.ok(Math.max(...cornerDrift) <= 1.5, `the point under the cursor moved while zooming off-centre: ${JSON.stringify(report.offCentreAnchor.driftPx)} px`);
    await wheel(200, 0);
    const beforeCtrl = await readView();
    await wheel(240, 2);
    const ctrl = await readView();
    const screenScale = ([, , vw, vh], [, , width, height]) => Math.min(width / vw, height / vh);
    report.ctrlWheel = { before: beforeCtrl.view, after: ctrl.view, shiftPx: Math.round((ctrl.view[1] - beforeCtrl.view[1]) * screenScale(beforeCtrl.view, beforeCtrl.box)) };
    assert.equal(ctrl.view[0], beforeCtrl.view[0], 'Ctrl+wheel must not move the map horizontally');
    assert.equal(ctrl.view[2], beforeCtrl.view[2], 'Ctrl+wheel must not change the map scale');
    assert.equal(ctrl.view[3], beforeCtrl.view[3], 'Ctrl+wheel must not change the map scale');
    assert.ok(ctrl.view[1] > beforeCtrl.view[1], 'Ctrl+wheel scroll down must move the view downwards');
    assert.ok(Math.abs(report.ctrlWheel.shiftPx - 240) <= 2, `Ctrl+wheel moved the view by ${report.ctrlWheel.shiftPx} screen px instead of the wheel delta`);
    assert.equal(ctrl.innerWidth, beforeCtrl.innerWidth, 'Ctrl+wheel zoomed the whole Electron page');
    await wheel(-240, 2);
    const back = await readView();
    report.ctrlReturnDrift = Math.abs(back.view[1] - beforeCtrl.view[1]);
    assert.ok(report.ctrlReturnDrift < 1, `Ctrl+wheel did not return to the original vertical position: ${report.ctrlReturnDrift} cm`);
    await wheel(300, 8);
    const shifted = await readView();
    report.shiftWheel = { before: back.view, after: shifted.view, shiftPx: Math.round((shifted.view[0] - back.view[0]) * screenScale(back.view, back.box)) };
    assert.equal(shifted.view[1], back.view[1], 'Shift+wheel must not move the map vertically');
    assert.equal(shifted.view[2], back.view[2], 'Shift+wheel must not change the map scale');
    assert.ok(shifted.view[0] > back.view[0], 'Shift+wheel must move the view to the right');
    assert.ok(Math.abs(report.shiftWheel.shiftPx - 300) <= 2, `Shift+wheel moved the view by ${report.shiftWheel.shiftPx} screen px instead of the wheel delta`);
    await wheel(-300, 8);
    const beforeSide = await readView();
    await cdp('Input.dispatchMouseEvent', { type: 'mouseWheel', x: anchor.x, y: anchor.y, deltaX: 150, deltaY: 0, modifiers: 0, clickCount: 0 });
    await settled();
    const side = await readView();
    report.sideScroll = { before: beforeSide.view, after: side.view, shiftPx: Math.round((side.view[0] - beforeSide.view[0]) * screenScale(beforeSide.view, beforeSide.box)) };
    assert.equal(side.view[1], beforeSide.view[1], 'a horizontal gesture without deltaY must not move the map vertically');
    assert.equal(side.view[2], beforeSide.view[2], 'a horizontal gesture without deltaY must not change the map scale');
    assert.ok(Math.abs(report.sideScroll.shiftPx - 150) <= 2, `a horizontal gesture moved the view by ${report.sideScroll.shiftPx} screen px instead of its delta`);
    await cdp('Input.dispatchMouseEvent', { type: 'mouseWheel', x: anchor.x, y: anchor.y, deltaX: -150, deltaY: 0, modifiers: 0, clickCount: 0 });
    await settled();
    await wheel(-100, 0);
    report.wheelEvents = await evaluate('window.__wheel');
    report.pageZoomAfterCtrlWheel = window.webContents.getZoomFactor();
    assert.ok(report.wheelEvents.length >= 6, `only ${report.wheelEvents.length} wheel events reached the canvas`);
    // Синтетическое колесо CDP бывает не cancelable, тогда preventDefault не оставляет следа — поэтому сверяемся ещё и с масштабом страницы.
    assert.equal(report.wheelEvents.every(event => event[0] === 'canvas' && (event[4] || !event[3])), true, 'a wheel event skipped the canvas handler: ' + JSON.stringify(report.wheelEvents));
    assert.equal(report.pageZoomAfterCtrlWheel, 1, 'Ctrl+wheel changed the Electron page zoom factor');
    const timings = [];
    for (let step = 0; step < 10; step += 1) { const started = Date.now(); await wheel(-60, 0); timings.push(Date.now() - started); }
    report.wheelStepMs = timings;
    report.viewAfterWheel = await evaluate(`document.querySelector('.world-map.large canvas').dataset.view`);
    const header = await evaluate(`(()=>{const rect=document.querySelector('.map-caption').getBoundingClientRect();return [Math.round(rect.left+rect.width/2),Math.round(rect.top+rect.height/2)];})()`);
    await cdp('Input.dispatchMouseEvent', { type: 'mouseWheel', x: header[0], y: header[1], deltaX: 0, deltaY: 240, modifiers: 2, clickCount: 0 });
    await new Promise(resolve => setTimeout(resolve, 300));
    report.controlZoomFactorOutsideCanvas = window.webContents.getZoomFactor();
    window.webContents.setZoomFactor(1);
    console.log(JSON.stringify(report));
    await screenshot('map-wheel.png');
    assert.deepEqual(errors, []);
    window.destroy(); app.exit(0); return;
  }
  if (mapInput) {
    const report = {};
    partial = report;
    await click('nav [aria-label="Редактор карты"]');
    await wait("()=>!!document.querySelector('.world-map.large')", 'map editor opened');
    report.layout = await evaluate(`(()=>{const canvas=document.querySelector('.world-map.large canvas'),rect=canvas.getBoundingClientRect(),cx=Math.round(rect.left+rect.width/2),cy=Math.round(rect.top+rect.height/2),name=el=>el?el.tagName.toLowerCase()+'.'+String(el.className||'').split(' ')[0]:'none';return {rect:[rect.left,rect.top,rect.width,rect.height].map(Math.round),canvasAtCentre:name(document.elementFromPoint(cx,cy)),pointerEvents:getComputedStyle(canvas).pointerEvents,touchAction:getComputedStyle(canvas).touchAction,userSelect:getComputedStyle(canvas).userSelect,covers:[...document.querySelectorAll('.world-map.large *')].filter(el=>{const b=el.getBoundingClientRect();return b.left<cx&&b.right>cx&&b.top<cy&&b.bottom>cy;}).map(name)}})()`);
    const debuggerAttached = window.webContents.debugger.isAttached();
    if (!debuggerAttached) window.webContents.debugger.attach('1.3');
    const cdp = (method, params) => window.webContents.debugger.sendCommand(method, params);
    const mouse = (type, x, y, button, buttons, clickCount) => cdp('Input.dispatchMouseEvent', { type, x, y, button, buttons, clickCount });
    const [left, top, width, height] = report.layout.rect;
    const cx = Math.round(left + width / 2), cy = Math.round(top + height / 2);
    report.windowVisible = { isVisible: window.isVisible(), isLoading: window.webContents.isLoading() };
    const realId = () => evaluate(`document.querySelector('.inspector .path-text')?.textContent??null`);
    await mouse('mouseMoved', cx, cy, 'none', 0, 0);
    await mouse('mousePressed', cx, cy, 'left', 1, 1);
    await mouse('mouseReleased', cx, cy, 'left', 0, 1);
    await new Promise(resolve => setTimeout(resolve, 400));
    report.cdpClickSelected = await realId();
    const tools = await evaluate(`(()=>{const button=document.querySelector('[aria-label="Перемещать карту мышью"]'),rect=button.getBoundingClientRect();return [Math.round(rect.left+rect.width/2),Math.round(rect.top+rect.height/2)];})()`);
    await mouse('mouseMoved', tools[0], tools[1], 'none', 0, 0);
    await mouse('mousePressed', tools[0], tools[1], 'left', 1, 1);
    await mouse('mouseReleased', tools[0], tools[1], 'left', 0, 1);
    await new Promise(resolve => setTimeout(resolve, 400));
    report.cdpToggleTurnedOn = await evaluate("(()=>!!document.querySelector('.world-map.large.panning'))()");
    report.cdpTogglePressed = await evaluate(`document.querySelector('[aria-label="Перемещать карту мышью"]').getAttribute('aria-pressed')`);
    report.cdpCursor = await evaluate(`getComputedStyle(document.querySelector('.world-map.large')).cursor`);
    report.cdpActiveElementAtDragStart = await evaluate(`(()=>{const el=document.elementFromPoint(${cx},${cy});return el?el.tagName.toLowerCase()+'.'+String(el.className||'').split(' ')[0]:'none';})()`);
    await evaluate(`(()=>{const canvas=document.querySelector('.world-map.large canvas');window.__inputBase=canvas.getContext('2d').getImageData(0,0,canvas.width,canvas.height);return true;})()`);
    await evaluate(`(()=>{const canvas=document.querySelector('.world-map.large canvas');window.__trace=[];for(const type of ['pointerdown','pointermove','pointerup','lostpointercapture','click','mousedown']){canvas.addEventListener(type,event=>window.__trace.push([type,event.isPrimary,event.button,event.buttons]),true);}window.__hostTrace=[];document.addEventListener('pointerdown',event=>window.__hostTrace.push(event.target.tagName.toLowerCase()+'.'+String(event.target.className||'').split(' ')[0]),true);return true;})()`);
    await mouse('mousePressed', cx, cy, 'left', 1, 1);
    const frameMs = [];
    for (let step = 1; step <= 8; step += 1) {
      const started = Date.now();
      await mouse('mouseMoved', cx + Math.round(120 * step / 8), cy - Math.round(80 * step / 8), 'left', 1, 1);
      await evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
      frameMs.push(Date.now() - started);
      await new Promise(resolve => setTimeout(resolve, 40));
    }
    report.cdpPointerTrace = await evaluate('window.__trace');
    report.cdpDownTargets = await evaluate('window.__hostTrace');
    report.cdpDragFrameMs = frameMs;
    const duringDrag = await evaluate(`(()=>{const canvas=document.querySelector('.world-map.large canvas'),data=canvas.getContext('2d').getImageData(0,0,canvas.width,canvas.height).data,base=window.__inputBase.data;let changed=0;for(let i=0;i<data.length;i+=4){if(data[i]!==base[i]||data[i+1]!==base[i+1]||data[i+2]!==base[i+2])changed++;}return changed;})()`);
    await mouse('mouseReleased', cx + 120, cy - 80, 'left', 0, 0);
    await new Promise(resolve => setTimeout(resolve, 400));
    report.cdpDragChangedPixels = duringDrag;
    report.cdpDragChangedPixelsAfterRelease = await evaluate(`(()=>{const canvas=document.querySelector('.world-map.large canvas'),data=canvas.getContext('2d').getImageData(0,0,canvas.width,canvas.height).data,base=window.__inputBase.data;let changed=0;for(let i=0;i<data.length;i+=4){if(data[i]!==base[i]||data[i+1]!==base[i+1]||data[i+2]!==base[i+2])changed++;}return changed;})()`);
    report.canvasPixels = await evaluate(`(()=>{const canvas=document.querySelector('.world-map.large canvas');return canvas.width*canvas.height;})()`);
    report.selectionAfterDrag = await realId();
    report.performance = await evaluate(`(async()=>{const invoke=window.desktop.invoke,mark=async(label,action)=>{const t0=performance.now();await action();return [label,Math.round(performance.now()-t0)];};const out=[];await invoke('listObjects',{search:'Build',page:0});out.push(await mark('listObjects first',()=>invoke('listObjects',{search:'Build',page:0})));out.push(await mark('listObjects warm',async()=>{for(let i=0;i<5;i+=1)await invoke('listObjects',{search:'Build',page:0});}));out[1][1]=Math.round(out[1][1]/5);out.push(await mark('getObject',()=>invoke('getObject',{id:document.querySelector('.map-object-fallback .object-row')?.dataset.objectId})));const target=await invoke('getObject',{id:document.querySelector('.map-object-fallback .object-row')?.dataset.objectId});const redraw=()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>setTimeout(resolve,30))));let editReplyMs=null,editFrameMs=null;if(target?.position){const shift=async delta=>{const t=performance.now();const reply=await invoke('editObject',{id:target.id,position:{x:target.position.x+delta,y:target.position.y,z:target.position.z}});const kb=Math.round(JSON.stringify(reply).length/1024);return [Math.round(performance.now()-t),kb];};const applied=await shift(1000);out.push(['editObject ms/kb',applied[0]+' / '+applied[1]]);const t3=performance.now();await redraw();editFrameMs=Math.round(performance.now()-t3);await shift(-1000);const t4=performance.now();await redraw();out.push(['edit repaint ms',Math.round(performance.now()-t4)]);}const canvas=document.querySelector('.world-map.large canvas');const frames=[];document.querySelector('[aria-label="Увеличить карту"]').click();const t0=performance.now();await redraw();frames.push(Math.round(performance.now()-t0));document.querySelector('[aria-label="Уменьшить карту"]').click();const t1=performance.now();await redraw();frames.push(Math.round(performance.now()-t1));const direct=[];for(let round=0;round<3;round+=1){const t2=performance.now();document.querySelector('[aria-label=\"Перемещать карту мышью\"]').click();await redraw();direct.push(Math.round(performance.now()-t2));}return {calls:out,editFrameMs,mapFrameMs:frames,paintFrameMs:direct};})()`);
    console.log(JSON.stringify(report));
    await screenshot('map-input.png');
    window.destroy(); app.exit(0); return;
  }
  if (serverClock) {
    const report = {}; partial = report;
    const localTime = new Date(clockEpoch).toLocaleTimeString('ru-RU');
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const strip = () => evaluate(`(()=>[...document.querySelectorAll('.last-check')].map(block=>({title:block.querySelector('span')?.textContent??null,clock:block.querySelector('strong')?.textContent??null,note:block.querySelector('small')?.textContent??null})))()`);
    await wait("()=>!document.querySelector('.busy-bar')", 'the boot work finished');
    await click('.heading-actions button.primary');
    await wait("()=>document.querySelectorAll('.last-check').length===2", 'the server clock appeared');
    report.strip = await strip();
    assert.equal(report.strip[0].title, 'Последний запрос');
    assert.equal(report.strip[1].title, 'Время сервера у вас');
    assert.equal(report.strip[1].clock, localTime, `the server clock must be rendered in the local zone ${zone}`);
    assert.ok(report.strip[1].note.includes(zone), `the note must name the user zone: ${report.strip[1].note}`);
    assert.match(report.strip[1].note, /на сервере UTC/);
    assert.match(report.strip[1].note, /разница \+1 c/);
    await screenshot('server-clock.png');
    clockAnswer = 'missing';
    await wait("()=>!document.querySelector('.busy-bar')", 'the second poll finished');
    await click('.heading-actions button.primary');
    await wait("()=>document.querySelectorAll('.last-check').length===1", 'the clock block disappears without server data');
    report.withoutClock = await strip();
    assert.equal(report.withoutClock[0].note, null, 'the request time block must stay as it was');
    assert.deepEqual(errors, []);
    console.log(JSON.stringify(report));
    await fs.writeFile(path.join(output, 'server-clock.json'), JSON.stringify(report, null, 2));
    window.destroy(); app.exit(0); return;
  }
  if (serverPoll) {
    const report = {}; partial = report;
    const auto = () => evaluate(`(()=>{const block=[...document.querySelectorAll('.last-check')].find(item=>item.querySelector('span')?.textContent==='Автоопрос');return block?{state:block.querySelector('strong')?.textContent??null,note:block.querySelector('small')?.textContent??null}:null})()`);
    await wait("()=>!document.querySelector('.busy-bar')", 'the boot work finished');
    report.bootToast = await evaluate("(()=>document.querySelector('.toast')?.textContent??null)()");
    report.boot = await auto();
    assert.deepEqual([report.boot.state, report.boot.note], ['каждые 15 с', 'первый цикл уже идёт'], 'the strip must announce the configured period before the first cycle');
    // Автоопрос не ждёт полного периода: как только профиль загружен, запрос уже летит.
    const immediateDeadline = Date.now() + 5000;
    while (!pollCalls && Date.now() < immediateDeadline) await new Promise(resolve => setTimeout(resolve, 50));
    report.immediate = { calls: pollCalls, active: pollInFlight };
    assert.deepEqual(report.immediate, { calls: 1, active: 1 }, 'the first automatic request must start as soon as the profile is ready');
    // Держим первый ответ дольше интервала: тик на 15-й секунде обязан пропуститься, а не поставить запрос в очередь.
    await new Promise(resolve => setTimeout(resolve, 17000));
    report.inFlight = { calls: pollCalls, active: pollInFlight };
    assert.deepEqual(report.inFlight, { calls: 1, active: 1 }, 'a period tick during an in-flight request must be skipped');
    await new Promise(resolve => setTimeout(resolve, 14000));
    pollRelease();
    await wait("()=>[...document.querySelectorAll('.last-check strong')].some(node=>node.textContent==='сбой связи')", 'the failed cycle reached the strip');
    report.afterFailure = await auto();
    report.journal = await evaluate(`(()=>[...document.querySelectorAll('.log-list span')].map(node=>node.textContent).filter(text=>text.startsWith('Автоопрос')))()`);
    assert.equal(pollCalls, 1, `the tick during the in-flight request must be skipped, calls=${pollCalls}`);
    assert.equal(pollMaxInFlight, 1, 'two automatic polls ran at the same time');
    assert.match(report.afterFailure.note, /синтетический сбой SSH/, 'the strip must say what failed');
    assert.equal(await evaluate("(()=>document.querySelector('.toast')?.textContent??null)()"), report.bootToast, 'an automatic failure must not replace the notification');
    assert.equal(await evaluate("(()=>!!document.querySelector('.toast.error'))()"), false, 'an automatic failure must not raise an error notification');
    assert.equal(await evaluate("(()=>!!document.querySelector('.busy-bar'))()"), false, 'the automatic poll must not occupy the manual busy bar');
    assert.ok(report.journal.some(text => text.includes('синтетический сбой SSH')), `the failure must reach the journal: ${JSON.stringify(report.journal)}`);
    // Ручная кнопка работает рядом с автоопросом и приносит данные, которых не было после сбоя.
    pollFail = false;
    await click('.heading-actions button.primary');
    await wait("()=>document.querySelectorAll('.last-check').length===3", 'the manual poll added the server clock');
    report.gameAfterManual = await evaluate(`(()=>[...document.querySelectorAll('.metric-value')].map(node=>node.textContent))()`);
    assert.ok(report.gameAfterManual.includes('2 / 4'), `the game metric must refresh: ${JSON.stringify(report.gameAfterManual)}`);
    await screenshot('server-poll.png');
    await click('nav [aria-label="Подключение"]');
    await wait("()=>!!document.querySelector('.poll-seconds')");
    report.fields = await evaluate(`(()=>({poll:document.querySelector('[aria-label="Опрашивать сервер автоматически"]')?.checked,seconds:document.querySelector('[aria-label="Период автоопроса в секундах"]')?.value,unit:document.querySelector('[aria-label="Период автоопроса в секундах"]')?.getAttribute('min')+'/'+document.querySelector('[aria-label="Период автоопроса в секундах"]')?.getAttribute('max')}))()`);
    assert.deepEqual(report.fields, { poll: true, seconds: '15', unit: '15/3600' });
    await screenshot('server-poll-settings.png');
    // Поле с min/max не пропускает короткое значение через форму, поэтому граница проверяется прямым вызовом сервиса.
    await assert.rejects(service.invoke('saveSettings', { profile: { pollSeconds: 5 } }), /Период опроса — целое число от 15 до 3600/, 'the desktop service must refuse a period below the SSH budget');
    assert.equal((await service.invoke('getSettings')).pollSeconds, 15, 'a rejected save must not change the stored period');
    // Выключенный автоопрос снимает таймер и строку в полосе состояния: включение обязано дать цикл сразу, без ожидания периода.
    await click('[aria-label="Опрашивать сервер автоматически"]');
    await click('nav [aria-label="Пульт сервера"]');
    await wait("()=>!!document.querySelector('.metrics')", 'the overview rendered');
    report.offBlock = await auto();
    assert.equal(report.offBlock, null, 'disabling polling must remove the auto-poll block');
    await click('nav [aria-label="Подключение"]');
    await wait("()=>!!document.querySelector('.poll-seconds')");
    const beforeEnable = pollCalls;
    await click('[aria-label="Опрашивать сервер автоматически"]');
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.equal(pollCalls, beforeEnable + 1, 'turning polling on must start a cycle without waiting for the period');
    // Длинный период нужен, чтобы тик интервала не попал в окно замеров ниже.
    // Отсчёт ведём до клика: цикл стартует сразу после ответа сервиса, ещё до того, как тост появится в DOM.
    const beforeSave = pollCalls;
    await change('[aria-label="Период автоопроса в секундах"]', 3600);
    await click('.settings-form .primary');
    await wait("()=>document.querySelector('.toast')?.textContent.includes('Подключение сохранено')", 'the long period was accepted');
    await new Promise(resolve => setTimeout(resolve, 300));
    report.saveCalls = pollCalls - beforeSave;
    assert.equal(report.saveCalls, 1, 'saving the connection must run an automatic cycle right away');
    await click('nav [aria-label="Пульт сервера"]');
    await wait("()=>[...document.querySelectorAll('.last-check strong')].some(node=>node.textContent==='каждые 3600 с')", 'the strip follows the saved period');
    report.restart = await auto();
    assert.match(report.restart.note, /последний цикл/, 'the saved cycle must fill the strip instead of clearing it');
    // Правка поля без сохранения перезапускает только таймер: запросы к серверу идут по кнопке «Сохранить подключение».
    await click('nav [aria-label="Подключение"]');
    await wait("()=>!!document.querySelector('.poll-seconds')");
    await change('[aria-label="Период автоопроса в секундах"]', 120);
    await new Promise(resolve => setTimeout(resolve, 500));
    report.editCalls = pollCalls - beforeSave - report.saveCalls;
    assert.equal(report.editCalls, 0, 'editing the period without saving must not add requests');
    await click('.settings-form .primary');
    await wait("()=>document.querySelector('.toast')?.textContent.includes('Подключение сохранено')", 'the second period was accepted');
    await new Promise(resolve => setTimeout(resolve, 300));
    report.secondSaveCalls = pollCalls - beforeSave - report.saveCalls - report.editCalls;
    assert.equal(report.secondSaveCalls, 1, 'the second save must cycle again');
    report.callsAtExit = pollCalls;
    assert.deepEqual(errors, []);
    console.log(JSON.stringify(report));
    await fs.writeFile(path.join(output, 'server-poll.json'), JSON.stringify(report, null, 2));
    window.destroy(); app.exit(0); return;
  }
  if (serverUpdate) {
    const report = {}; partial = report;
    // Статус шага читается из классов: именно они видны пользователю в момент, когда приходит событие прогресса.
    const steps = () => evaluate(`(()=>[...document.querySelectorAll('.command-step')].map(row=>({command:row.querySelector('code').textContent,status:row.classList.contains('running')?'running':row.classList.contains('complete')?'complete':row.classList.contains('failed')?'failed':'',note:row.querySelector('small')?.textContent??''})))()`);
    const modal = () => evaluate("(()=>({title:document.querySelector('#confirm-title')?.textContent??null,message:document.querySelector('.modal p')?.textContent??null,buttons:[...document.querySelectorAll('.modal button')].map(button=>button.textContent)}))()");
    await wait("()=>!document.querySelector('.busy-bar')", 'the boot work finished');
    await click('nav [aria-label="Подключение"]');
    await wait("()=>!!document.querySelector('.update-run')", 'the update section opened');
    report.plan = await steps();
    assert.deepEqual(report.plan.map(step => step.command), updatePlan.map(step => step.command), 'the settings section must show the exact documented sequence');
    assert.ok(report.plan.every(step => step.command.startsWith(`cd ${updateDirectory} && sudo docker compose `)), `every compose command must run from the manifest directory: ${JSON.stringify(report.plan.map(step => step.command))}`);
    assert.deepEqual(report.plan.map(step => step.status), ['', '', ''], 'no step may look finished before the update starts');
    // Имя контейнера приходит из манифеста, а не из поля настроек: устаревшее значение должно быть перезаписано.
    await click('.manifest-read');
    await wait("()=>document.querySelector('.toast')?.textContent.includes('docker-compose.yml')", 'the manifest answer must be confirmed in the toast');
    report.container = await evaluate("(()=>({value:document.querySelector('[aria-label=\"Контейнер Docker\"]')?.value??null,toast:document.querySelector('.toast')?.textContent??null}))()");
    assert.equal(report.container.value, manifestInfo.container, 'the manifest container name must land in the settings field');
    assert.match(report.container.toast, /Сохраните подключение/);
    assert.equal(containerInfoCalls, 1, 'the button must read the manifest exactly once');
    await screenshot('server-update-manifest.png');
    report.locked = await evaluate("(()=>({text:document.querySelector('.update-run').textContent,disabled:document.querySelector('.update-run').disabled}))()");
    assert.deepEqual(report.locked, { text: 'Обновление заблокировано режимом только чтения', disabled: true }, 'read-only mode must keep the update button unavailable');
    await screenshot('server-update-locked.png');
    // Переключатель в шапке меняет режим без формы: в сервис уходит одно поле readOnly, остальной профиль остаётся сохранённым.
    report.switchBefore = await evaluate("(()=>{const badge=document.querySelector('.safe-badge');return {checked:badge.getAttribute('aria-checked'),text:badge.textContent,disabled:badge.disabled}})()");
    assert.deepEqual(report.switchBefore, { checked: 'false', text: 'Только чтение сервера', disabled: false }, 'the header switch must show the read-only state');
    await click('.safe-badge');
    await wait("()=>document.querySelector('.toast')?.textContent.includes('Запись на сервере разрешена')", 'the switch unlocked server writes');
    report.switchAfter = await evaluate("(()=>{const badge=document.querySelector('.safe-badge');return {checked:badge.getAttribute('aria-checked'),text:badge.textContent,unlocked:badge.classList.contains('unlocked'),checkbox:document.querySelector('[aria-label=\"Только чтение сервера\"]')?.checked}})()");
    assert.deepEqual(report.switchAfter, { checked: 'true', text: 'Сервер: запись разрешена', unlocked: true, checkbox: false }, 'the switch, the badge and the settings checkbox must agree');
    await wait("()=>document.querySelector('.update-run').disabled===false", 'the update button unlocked with the switch');
    await screenshot('server-update-switch.png');
    // Обратный ход тоже работает: блокировка видна и на кнопке, и в форме.
    await click('.safe-badge');
    await wait("()=>document.querySelector('.toast')?.textContent.includes('Только чтение включено')", 'the switch locked server writes again');
    report.switchBack = await evaluate("(()=>({disabled:document.querySelector('.update-run').disabled,checkbox:document.querySelector('[aria-label=\"Только чтение сервера\"]')?.checked}))()");
    assert.deepEqual(report.switchBack, { disabled: true, checkbox: true }, 'locking from the header must reach the button and the form');
    await click('[aria-label="Только чтение сервера"]');
    await click('.settings-form .primary');
    await wait("()=>document.querySelector('.toast')?.textContent.includes('Подключение сохранено')", 'the settings were saved');
    report.planAfterSave = await steps();
    assert.deepEqual(report.planAfterSave.map(step => step.command), updatePlan.map(step => step.command), 'saving the connection must reload the plan for the stored directory');
    await wait("()=>document.querySelector('.update-run').disabled===false", 'the update button unlocked with the settings');
    await click('.update-run');
    await wait("()=>!!document.querySelector('.modal')", 'the confirmation opened');
    report.confirm = await modal();
    assert.equal(report.confirm.title, 'Обновить сервер?');
    assert.match(report.confirm.message, /следующая не стартует, пока предыдущая не завершилась/);
    await click('.modal .danger-button');
    await wait("()=>!!document.querySelector('.command-step.running')", 'the first step started');
    report.started = await steps();
    assert.deepEqual(report.started.map(step => step.status), ['running', '', ''], 'the next step must not start while the previous one runs');
    await wait("()=>document.querySelectorAll('.command-step.complete').length===3", 'every step reported completion');
    report.done = await steps();
    assert.deepEqual(report.done.map(step => step.status), ['complete', 'complete', 'complete'], 'the finished sequence must stay visible');
    assert.deepEqual(updateEvents.map(event => `${event.step}:${event.status}`), [0, 1, 2].flatMap(step => [`${step}:running`, `${step}:complete`]), 'progress events must arrive strictly one step at a time');
    assert.match(report.done[2].note, /Image is up to date/, 'the last step must show its own output');
    await wait("()=>document.querySelector('.toast')?.textContent.includes('Сервер обновлён')", 'the success notification appeared');
    await screenshot('server-update-done.png');
    // Сбой на втором шаге: третий не запускается, а список очищается перед новой попыткой.
    updateFailureAt = 1;
    await click('.update-run');
    await wait("()=>!!document.querySelector('.modal')", 'the second confirmation opened');
    await click('.modal .danger-button');
    await wait("()=>!!document.querySelector('.command-step.failed')", 'the failure reached the step list');
    report.failed = await steps();
    assert.deepEqual(report.failed.map(step => step.status), ['complete', 'failed', ''], 'a failed step must stop the sequence before the next command');
    assert.match(report.failed[1].note, /sudo: a password is required/);
    assert.equal(updateEvents.at(-1).step, 1, `no event may arrive after the failure: ${JSON.stringify(updateEvents.at(-1))}`);
    report.failedToast = await evaluate("(()=>({error:!!document.querySelector('.toast.error'),text:document.querySelector('.toast')?.textContent??null}))()");
    assert.equal(report.failedToast.error, true, 'the failure must be reported as an error');
    assert.match(report.failedToast.text, /^Обновление остановлено на шаге 2/, `the toast must carry the service text, not the IPC wrapper: ${report.failedToast.text}`);
    report.lockedAgain = await evaluate("(()=>document.querySelector('.update-run').disabled)()");
    assert.equal(report.lockedAgain, false, 'a failed update must leave the controls usable');
    await screenshot('server-update-failed.png');
    await click('nav [aria-label="Пульт сервера"]');
    await wait("()=>!!document.querySelector('.log-list')", 'the journal opened');
    report.journalLines = await evaluate(`(()=>[...document.querySelectorAll('.log-list span')].map(node=>node.textContent).filter(text=>text.includes('docker')))()`);
    assert.ok(report.journalLines.length >= 4, `every step transition must reach the journal: ${JSON.stringify(report.journalLines)}`);
    assert.equal(await evaluate("(()=>document.querySelector('.update-operation').disabled)()"), false, 'the overview entry point unlocks with the same settings');
    assert.deepEqual(errors, []);
    console.log(JSON.stringify(report));
    await fs.writeFile(path.join(output, 'server-update.json'), JSON.stringify(report, null, 2));
    window.destroy(); app.exit(0); return;
  }
  if (mapLayers) {
    const report = {}; partial = report;
    const settle = () => evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, 150))))');
    const caption = () => evaluate(`(()=>{const text=document.querySelector('.map-count').textContent;return {shown:+text.split(' ')[0].split('').filter(ch=>ch>='0'&&ch<='9').join(''),text};})()`);
    const label = key => `Скрыть ${key === 'wall' ? 'стены' : key === 'roof' ? 'крыши' : 'пол'}`;
    // Считаем непустые пиксели вокруг каждого маркера: у фильтра нет права трогать чужой символ.
    // Строим только бирюзовые (зелёный канал не холоднее синего): сетка вида #36515c остаётся за кадром, и её линии не мешают сравнению.
    // Центр маркера проверяется поточечно: он нечувствителен к сдвигу вёрстки на пиксель, который меняет число пикселей по краям символа.
    const boxes = () => evaluate(boxesScript(layerSpots));
    await click('nav [aria-label="Редактор карты"]');
    await wait("()=>!!document.querySelector('.world-map.large canvas')?.dataset.view && !!document.querySelector('.map-count')", 'map editor opened');
    report.real = { total: layersObjects.length, all: await caption(), toggles: [] };
    assert.equal(report.real.all.shown, layersObjects.length, 'the caption must count the same objects the map draws');
    const hidden = { wall: false, roof: false, floor: false };
    for (const key of ['wall', 'roof', 'floor']) {
      hidden[key] = true;
      await click(`.map-layers [aria-label="${label(key)}"]`);
      await settle();
      const state = await caption();
      report.real.toggles.push({ key, ...state, expected: filterPoints(layersObjects, hidden).length });
      assert.equal(state.shown, report.real.toggles.at(-1).expected, `hiding ${key} must leave ${report.real.toggles.at(-1).expected} objects, caption says ${state.shown}`);
    }
    layersSynthetic = true;
    await new Promise(resolve => { window.webContents.once('did-finish-load', resolve); window.webContents.reload(); });
    await wait("()=>document.querySelector('.save-caption strong')?.textContent==='ShowYourKungfu'", 'the app reloaded with four markers');
    await click('nav [aria-label="Редактор карты"]');
    await wait("()=>!!document.querySelector('.world-map.large canvas')?.dataset.view", 'the isolated markers opened');
    await settle();
    report.synthetic = await evaluate(`(()=>({caption:document.querySelector('.map-count')?.textContent??null,tabs:[...document.querySelectorAll('nav button')].map(button=>button.textContent+(button.className.includes('active')?'*':'')),toast:document.querySelector('.toast')?.textContent??null}))()`);
    assert.match(report.synthetic.caption, /^4 /, 'the isolated markers must reach the map');
    // Кадр попадает на экран позже, чем меняется DOM: сравниваем только состояния, снятые после прокрутки кадров.
    const settledBoxes = async () => { await settle(); return boxes(); };
    // Сдвиг вёрстки на пиксель меняет число пикселей по краю символа, но не его состояние: сравниваем с допуском.
    const layerDrift = 20;
    const unchanged = (cells, base) => cells.every((cell, i) => cell.centre === base[i].centre && Math.abs(cell.painted - base[i].painted) <= layerDrift);
    await new Promise(resolve => setTimeout(resolve, 1200));
    report.counts = await settledBoxes();
    assert.ok(unchanged(await settledBoxes(), report.counts), 'the untouched canvas changed between two settled frames');
    const quiet = [];
    report.quiet = quiet;
    assert.ok(report.counts.every(cell => cell.centre && cell.painted > 20), `isolated markers painted almost nothing: ${JSON.stringify(report.counts)}`);
    for (let index = 0; index < layerClasses.length; index += 1) {
      await click(`.map-layers [aria-label="${label(layerClasses[index])}"]`);
      const after = await settledBoxes(), state = await caption();
      quiet.push({ key: layerClasses[index], shown: state.shown, expected: filterPoints(layersObjects, { [layerClasses[index]]: true }).length, markerBefore: report.counts[index].painted, markerAfter: after[index].painted, neighbours: after.map((cell, i) => i === index ? null : cell.painted - report.counts[i].painted) });
      assert.equal(quiet.at(-1).shown, quiet.at(-1).expected, `the caption disagrees with the filter for ${layerClasses[index]}`);
      assert.equal(after[index].centre, false, `hiding ${layerClasses[index]} left its marker centre painted`);
      assert.ok(after[index].painted < report.counts[index].painted - 10, `hiding ${layerClasses[index]} barely changed its marker: ${JSON.stringify([report.counts[index], after[index]])}`);
      for (let other = 0; other < after.length; other += 1) {
        if (other === index) continue;
        assert.equal(after[other].centre, true, `hiding ${layerClasses[index]} erased marker ${other}`);
        assert.ok(Math.abs(after[other].painted - report.counts[other].painted) <= layerDrift, `hiding ${layerClasses[index]} moved marker ${other} by ${after[other].painted - report.counts[other].painted} pixels`);
      }
      await click(`.map-layers [aria-label="${label(layerClasses[index])}"]`);
      const back = await settledBoxes();
      assert.ok(unchanged(back, report.counts), `returning ${layerClasses[index]} did not restore the frame: ${JSON.stringify(back)}`);
    }
    await click('.map-layers [aria-label="Скрыть стены"]');
    await click('.map-layers [aria-label="Скрыть крыши"]');
    await click('.map-layers [aria-label="Скрыть пол"]');
    const empty = await caption();
    report.allHidden = { shown: empty.shown, cells: await settledBoxes() };
    assert.equal(report.allHidden.shown, 1, 'only the machine must survive all three toggles');
    assert.ok(report.allHidden.cells.slice(0, 3).every(cell => !cell.centre && cell.painted === 0), `a hidden class is still visible: ${JSON.stringify(report.allHidden.cells)}`);
    assert.ok(report.allHidden.cells[3].painted > report.counts[3].painted - layerDrift, 'the machine disappeared with the layers hidden');
    await screenshot('map-layers.png');
    assert.deepEqual(errors, []);
    report.quiet = quiet;
    console.log(JSON.stringify(report));
    await fs.writeFile(path.join(output, 'layers-result.json'), JSON.stringify(report, null, 2));
    window.destroy(); app.exit(0); return;
  }
  if (mapLevels) {
    const report = {}; partial = report;
    const settle = () => evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, 150))))');
    const caption = () => evaluate(`(()=>{const text=document.querySelector('.map-count').textContent;return {shown:+text.split(' ')[0].split('').filter(ch=>ch>='0'&&ch<='9').join(''),text};})()`);
    const chips = () => evaluate(`(()=>[...document.querySelectorAll('.level-chip')].map(chip=>({text:chip.textContent,off:chip.classList.contains('off')})))()`);
    const clickChip = index => evaluate(`(()=>{document.querySelectorAll('.level-chip')[${index}].click();return true})()`);
    const selectOption = (selector, value) => evaluate(`(()=>{const el=document.querySelector(${JSON.stringify(selector)});Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,'value').set.call(el,${JSON.stringify(String(value))});el.dispatchEvent(new Event('change',{bubbles:true}));})()`);
    await click('nav [aria-label="Редактор карты"]');
    await wait("()=>!!document.querySelector('.world-map.large canvas')?.dataset.view && !!document.querySelector('.map-count')", 'map editor opened');
    // Фильтры обязаны стоять под холстом, а не лежать поверх него: сверяем геометрию, а не только наличие панели.
    report.stack = await evaluate(`(()=>{const canvas=document.querySelector('.world-map.large canvas').getBoundingClientRect(),bar=document.querySelector('.map-controls').getBoundingClientRect();return {canvasBottom:Math.round(canvas.bottom),barTop:Math.round(bar.top),labels:[...document.querySelectorAll('.map-controls [aria-label]')].map(node=>node.getAttribute('aria-label'))};})()`);
    assert.ok(report.stack.barTop >= report.stack.canvasBottom - 1, `the filter panel overlaps the map canvas: ${JSON.stringify(report.stack)}`);
    assert.deepEqual(report.stack.labels, ['Слой карты', 'Скрыть стены', 'Скрыть крыши', 'Скрыть пол', 'Показывать постройки по уровням'], `every filter must live in the panel below the map: ${JSON.stringify(report.stack.labels)}`);
    await click('[aria-label="Показывать постройки по уровням"]');
    await wait("()=>document.querySelectorAll('.level-chip').length", 'the level chips appeared');
    report.real = { total: levelsObjects.length, chips: await chips(), note: await evaluate("(()=>document.querySelector('.map-levels-note')?.textContent??null)()") };
    assert.ok(report.real.chips.length >= 3 && report.real.chips.length <= 24, `the whole map must offer a usable level list: ${report.real.chips.length}`);
    if (report.real.chips.length === 24) assert.match(report.real.note, /показаны 24 самых населённых уровня из (\d+)/, `the cap must be explained: ${report.real.note}`);
    // Провал между «сколько показал чип» и «сколько исчезло с карты» — это ровно та ошибка, которую фильтр делает незаметной.
    const before = await caption();
    await clickChip(0);
    await settle();
    const after = await caption();
    report.firstLevel = { chip: report.real.chips[0], before: before.text, after: after.text, hidden: before.shown - after.shown };
    assert.equal(report.firstLevel.hidden, +report.real.chips[0].text.match(/· ([\d\s\u00a0\u202f]+)$/)[1].replace(/\D/g, ''), 'the chip count must equal what the map dropped');
    await screenshot('map-levels-real.png');
    await clickChip(0);
    await settle();
    assert.equal((await caption()).shown, before.shown, 'returning the level must restore the caption');
    // «Скрыть все» прячет все пояса кадра, а не только показанные чипы: сверяем с лестницей, собранной здесь же.
    const frame = await evaluate("(()=>document.querySelector('.world-map.large canvas').dataset.view)()");
    const [fx, fy, fw, fh] = frame.split(' ').map(value => Math.round(Number(value) / 2000) * 2000);
    const expectedHidden = heightBands(levelsObjects.filter(point => point.position), { x: fx, y: fy, w: fw, h: fh }, 600).reduce((sum, band) => sum + band.count, 0);
    await click('.map-levels-hide');
    await settle();
    const off = await caption();
    report.hideAll = { expected: expectedHidden, hidden: before.shown - off.shown, text: off.text };
    assert.equal(report.hideAll.hidden, expectedHidden, 'the hide-all button must drop exactly the levels the ladder counts');
    assert.equal(await evaluate("(()=>[...document.querySelectorAll('.level-chip')].every(chip=>chip.classList.contains('off')))()"), true, 'hide-all left a chip marked as shown');
    report.hideState = await evaluate("(()=>({hide:document.querySelector('.map-levels-hide').disabled,show:document.querySelector('.map-levels-reset').disabled}))()");
    assert.deepEqual(report.hideState, { hide: true, show: false }, 'with every level hidden only show-all may stay enabled');
    await click('.map-levels-reset');
    await settle();
    report.shownAgain = (await caption()).text;
    assert.equal((await caption()).shown, before.shown, 'the show-all button must return every level');
    report.showState = await evaluate("(()=>({hide:document.querySelector('.map-levels-hide').disabled,show:document.querySelector('.map-levels-reset').disabled}))()");
    assert.deepEqual(report.showState, { hide: false, show: true }, 'and with everything shown only hide-all may stay enabled');
    levelsSynthetic = true;
    await new Promise(resolve => { window.webContents.once('did-finish-load', resolve); window.webContents.reload(); });
    await wait("()=>document.querySelector('.save-caption strong')?.textContent==='ShowYourKungfu'", 'the app reloaded with four markers');
    await click('nav [aria-label="Редактор карты"]');
    await wait("()=>!!document.querySelector('.world-map.large canvas')?.dataset.view", 'the isolated markers opened');
    await click('[aria-label="Показывать постройки по уровням"]');
    await wait("()=>document.querySelectorAll('.level-chip').length===3", 'three levels in the isolated view');
    await settle();
    report.levels = await chips();
    assert.deepEqual(report.levels.map(chip => chip.text), ['24–30 м · 1', '12–18 м · 1', '0–6 м · 1'], 'the chips must list the three heights top down');
    const boxes = () => evaluate(boxesScript(layerSpots));
    const settledBoxes = async () => { await settle(); return boxes(); };
    const levelDrift = 20;
    await new Promise(resolve => setTimeout(resolve, 1200));
    report.counts = await settledBoxes();
    assert.ok(report.counts.every(cell => cell.centre && cell.painted > 20), `isolated markers painted almost nothing: ${JSON.stringify(report.counts)}`);
    await clickChip(1);
    report.hiddenMiddle = { cells: await settledBoxes(), caption: (await caption()).text };
    assert.equal(report.hiddenMiddle.cells[1].centre, false, 'hiding the middle level left its marker painted');
    assert.ok(report.hiddenMiddle.cells[1].painted < report.counts[1].painted - 10, 'hiding the middle level barely changed its marker');
    assert.equal(report.hiddenMiddle.caption, '3 объекта · скрыто 1', `the caption must follow the level filter: ${report.hiddenMiddle.caption}`);
    for (const other of [0, 2, 3]) {
      assert.equal(report.hiddenMiddle.cells[other].centre, true, `hiding the middle level erased marker ${other}`);
      assert.ok(Math.abs(report.hiddenMiddle.cells[other].painted - report.counts[other].painted) <= levelDrift, `hiding the middle level moved marker ${other}`);
    }
    await clickChip(1);
    assert.ok((await settledBoxes()).every((cell, i) => cell.centre === report.counts[i].centre && Math.abs(cell.painted - report.counts[i].painted) <= levelDrift), 'returning the level did not restore the frame');
    await selectOption('[aria-label="Шаг уровня"]', 300);
    await wait("()=>[...document.querySelectorAll('.level-chip')].some(chip=>chip.textContent==='24–27 м · 1')", 'the step re-bucketed the levels');
    report.step300 = await chips();
    assert.deepEqual(report.step300.map(chip => chip.text), ['24–27 м · 1', '12–15 м · 1', '0–3 м · 1'], 'a finer step must split the same heights differently');
    // Отметка «высота не задана» не принадлежит ни одному уровню: её нельзя спрятать ни одним чипом.
    const sentinel = levelsObjects.findIndex(point => point.position.z < NO_LEVEL);
    report.sentinel = { index: sentinel, z: levelsObjects[sentinel].position.z };
    await clickChip(0);
    await clickChip(1);
    await clickChip(2);
    await settle();
    report.allHidden = { cells: await settledBoxes(), caption: (await caption()).text, chips: await chips() };
    assert.ok(report.allHidden.cells.filter((cell, i) => i !== sentinel).every(cell => !cell.centre && cell.painted === 0), `hidden levels are still visible: ${JSON.stringify(report.allHidden.cells)}`);
    assert.equal(report.allHidden.cells[sentinel].centre, true, 'the marker without a height must survive every level');
    assert.equal(report.allHidden.caption, '1 объект · скрыто 3', `the caption must count the survivor: ${report.allHidden.caption}`);
    await click('.map-levels-reset');
    await settle();
    report.restored = { caption: (await caption()).text, cells: await settledBoxes() };
    assert.ok(report.restored.cells.every((cell, i) => cell.centre === report.counts[i].centre), 'showing all levels did not restore the markers');
    await screenshot('map-levels.png');
    assert.deepEqual(errors, []);
    console.log(JSON.stringify(report));
    await fs.writeFile(path.join(output, 'map-levels.json'), JSON.stringify(report, null, 2));
    window.destroy(); app.exit(0); return;
  }
  if (mapAtlas) {
    const report = {}; partial = report;
    // Подложка рисуется с альфой 0.85 (217), а сетка, символы и провода поверх неё — либо непрозрачные (255),
    // либо заметно слабее (119 и 51). Полоса 180–240 отделяет пиксели рельефа от всего остального.
    const coverage = border => evaluate(`(()=>{const canvas=document.querySelector('.world-map.large canvas'),rect=canvas.getBoundingClientRect(),view=canvas.dataset.view.split(' ').map(Number),scale=Math.min(rect.width/view[2],rect.height/view[3]),ox=(rect.width-view[2]*scale)/2,oy=(rect.height-view[3]*scale)/2,ratio=canvas.width/rect.width,data=canvas.getContext('2d').getImageData(0,0,canvas.width,canvas.height).data,border=${JSON.stringify(border)};let painted=0,sampled=0,overlapPainted=0,overlapSampled=0,west=1e12,north=1e12,east=-1e12,south=-1e12;const colors=new Set();for(let py=0;py<canvas.height;py+=2)for(let px=0;px<canvas.width;px+=2){const wx=view[0]+(px/ratio-ox)/scale,wy=view[1]+(py/ratio-oy)/scale,inside=wx>=border.west&&wx<=border.east&&wy>=border.north&&wy<=border.south;sampled++;if(inside)overlapSampled++;const i=(py*canvas.width+px)*4,a=data[i+3];if(a<180||a>240)continue;painted++;if(inside)overlapPainted++;if(wx<west)west=wx;if(wx>east)east=wx;if(wy<north)north=wy;if(wy>south)south=wy;if(colors.size<4000)colors.add(data[i]+','+data[i+1]+','+data[i+2]);}return {painted,sampled,overlapPainted,overlapSampled,bbox:[west,north,east,south],colors:colors.size,view,size:[canvas.width,canvas.height]};})()`);
    const settle = async border => {
      let cells = null, previous = -1;
      for (let attempt = 0; attempt < 80; attempt += 1) {
        cells = await coverage(border);
        if (cells.painted === previous && cells.painted > cells.sampled * .2) break;
        previous = cells.painted;
        await new Promise(resolve => setTimeout(resolve, 300));
      }
      return cells;
    };
    await click('nav [aria-label="Редактор карты"]');
    await wait("()=>!!document.querySelector('.world-map.large canvas')?.dataset.view", 'map editor opened');
    // Именно «Указать файл…»: ветка работает с архивом, переданным аргументом, а поиск по типовым папкам его не знает.
    await click('.map-status button.basemap-attach');
    await wait("()=>document.querySelector('.toast')?.textContent.includes('Подложка ')", 'the real archive was attached');
    report.state = await service.invoke('basemapState');
    assert.equal(report.state.file, atlasArchive);
    assert.equal(report.state.info.format, 'avif', 'the real archive stores AVIF tiles');
    const level = report.state.grid.levels.at(-1), border = report.state.grid.border, span = level.span;
    report.grid = { zoom: level.zoom, span, across: level.across, origin: report.state.grid.origin, border };
    // Обзорный холст собирается в фоне из всех тайлов архива: строка прогресса исчезает, когда мир собран целиком.
    const overviewBuilt = async () => {
      const started = Date.now();
      while (await evaluate("!!document.querySelector('.basemap-progress')")) {
        assert.ok(Date.now() - started < 180000, 'the overview canvas did not finish building in three minutes');
        await new Promise(resolve => setTimeout(resolve, 500));
      }
      return Date.now() - started;
    };
    report.overviewBuildMs = await overviewBuilt();
    const cells = await settle(border);
    report.coverage = cells;
    assert.ok(cells.painted > cells.sampled * .2, `the relief covers too little of the frame: ${JSON.stringify(cells)}`);
    assert.ok(cells.colors > 200, `AVIF tiles did not decode into real imagery: ${cells.colors} distinct colors`);
    const [west, north, east, south] = cells.bbox;
    // Тайл, пересекающий границу архива, красит свой квадрат целиком — допуск в один тайл, не больше.
    assert.ok(west >= border.west - span && east <= border.east + span && north >= border.north - span && south <= border.south + span, `the painted relief escapes the archive border: ${JSON.stringify(cells.bbox)} vs ${JSON.stringify(border)}`);
    const overlap = { west: Math.max(cells.view[0], border.west), north: Math.max(cells.view[1], border.north), east: Math.min(cells.view[0] + cells.view[2], border.east), south: Math.min(cells.view[1] + cells.view[3], border.south) };
    report.overlap = overlap;
    assert.ok((east - west) * (south - north) >= (overlap.east - overlap.west) * (overlap.south - overlap.north) * .9, `the relief does not span the visible part of the archive: ${JSON.stringify(cells.bbox)}`);
    assert.ok(cells.overlapPainted > cells.overlapSampled * .8, `too few relief pixels inside the archive border: ${JSON.stringify(cells)}`);
    report.atlasZoomFrameMs = [];
    for (let step = 0; step < 6; step += 1) report.atlasZoomFrameMs.push(await evaluate('new Promise(resolve=>{const t=performance.now();document.querySelector(\'[aria-label="Увеличить карту"]\').click();requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(Math.round(performance.now()-t))));})'));
    assert.ok(Math.max(...report.atlasZoomFrameMs) < 400, `a zoom step over the real archive took ${JSON.stringify(report.atlasZoomFrameMs)} ms`);
    await click('[aria-label="Подложка FICSIT Atlas"]');
    await wait("()=>document.querySelector('[aria-label=\"Подложка FICSIT Atlas\"]').getAttribute('aria-pressed')==='false'", 'the basemap layer turned off');
    await new Promise(resolve => setTimeout(resolve, 300));
    report.offPainted = (await coverage(border)).painted;
    // Сглаженные края символов и сетки дают единичные пиксели в той же полосе альфы, поэтому ноль здесь недостижим:
    // исчезнуть должна вся подложка, а не шум от рисованных поверх неё значков.
    assert.ok(report.offPainted < cells.painted * .01, `${report.offPainted} relief pixels remain with the layer off`);
    await new Promise(resolve => { window.webContents.once('did-finish-load', resolve); window.webContents.reload(); });
    await wait("()=>document.querySelector('.save-caption strong')?.textContent==='ShowYourKungfu'", 'the app reloaded');
    await click('nav [aria-label="Редактор карты"]');
    await wait("()=>!!document.querySelector('.world-map.large canvas')?.dataset.view", 'map editor reopened');
    report.restored = await evaluate(`(()=>({attach:!!document.querySelector('.map-status button:not(.basemap-site)'),disabled:document.querySelector('[aria-label="Подложка FICSIT Atlas"]').disabled}))()`);
    assert.deepEqual(report.restored, { attach: false, disabled: false }, 'the real archive must be reused after a reload');
    report.restoredOverviewMs = await overviewBuilt();
    report.restoredCoverage = await settle(border);
    assert.ok(report.restoredCoverage.painted > report.restoredCoverage.sampled * .2, 'the relief did not come back after a reload');
    await screenshot('map-atlas.png');
    assert.equal(hash(await fs.readFile(original)), before, 'the original save must stay untouched');
    assert.deepEqual(errors, []);
    await fs.writeFile(path.join(output, 'atlas-result.json'), JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report));
    window.destroy(); app.exit(0); return;
  }
  if (mapBasemap) {
    const report = {}; partial = report;
    const across = 2 ** viewport.zoom;
    // Отступ 0.3 тайла нужен, чтобы точка замера не попала на линию сетки: она кратна view/16, а центр тайла — нет.
    const probes = [];
    for (let x = 0; x < across; x += 1) for (let y = 0; y < across; y += 1) probes.push({ x, y, color: fixtureColor(x, y), hole: x === across - 1 && y === across - 1, world: [viewport.origin.x + (x + .3) * viewport.span, viewport.origin.y + (y + .3) * viewport.span] });
    const readPixels = () => evaluate(`(()=>{const canvas=document.querySelector('.world-map.large canvas'),rect=canvas.getBoundingClientRect(),view=canvas.dataset.view.split(' ').map(Number),scale=Math.min(rect.width/view[2],rect.height/view[3]),ox=(rect.width-view[2]*scale)/2,oy=(rect.height-view[3]*scale)/2,ratio=canvas.width/rect.width,data=canvas.getContext('2d').getImageData(0,0,canvas.width,canvas.height).data;return ${JSON.stringify(probes)}.map(probe=>{const px=Math.round(((probe.world[0]-view[0])*scale+ox)*ratio),py=Math.round(((probe.world[1]-view[1])*scale+oy)*ratio),i=(py*canvas.width+px)*4;return {x:probe.x,y:probe.y,hole:probe.hole,color:probe.color,px,py,pixel:[data[i],data[i+1],data[i+2],data[i+3]]};});})()`);
    // Канвас хранит цвет в premultiplied виде: при альфе 0.85 обратное деление даёт погрешность в единицу на канал.
    const matches = cell => cell.pixel.slice(0, 3).every((value, i) => Math.abs(value - cell.color[i]) <= 1);
    await click('nav [aria-label="Редактор карты"]');
    await wait("()=>!!document.querySelector('.world-map.large canvas')?.dataset.view", 'map editor opened');
    report.beforeAttach = await evaluate(`(()=>({buttons:[...document.querySelectorAll('.map-status button')].map(button=>button.textContent),toggle:document.querySelector('[aria-label="Подложка FICSIT Atlas"]')?.getAttribute('aria-pressed'),disabled:document.querySelector('[aria-label="Подложка FICSIT Atlas"]')?.disabled}))()`);
    assert.deepEqual(report.beforeAttach.buttons, ['Найти подложку FICSIT Atlas', 'Указать файл…'], 'the map must offer an automatic search next to the manual file choice');
    assert.equal(report.beforeAttach.disabled, true, 'the basemap layer must stay disabled until an archive is chosen');
    const empty = await readPixels();
    assert.equal(empty.every(cell => cell.pixel[3] === 0), true, 'tiles were painted before an archive was attached');
    // Пустой поиск не должен срываться в окно выбора: пользователь читает подсказку, а не второй диалог.
    await click('.basemap-find');
    await wait("()=>document.querySelector('.toast')?.textContent.includes('Скачайте map_16cm.pmtiles')", 'the failed search explains where to get the archive');
    assert.equal(basemapDialogs, 0, 'a failed search must not open the file dialog');
    const manualDialogs = basemapDialogs;
    await click('.basemap-attach');
    await wait("()=>document.querySelector('.toast')?.textContent.includes('Подложка ')", 'the basemap was attached');
    assert.equal(basemapDialogs, manualDialogs + 1, 'the manual button must open the file dialog once');
    report.afterAttach = await evaluate(`(()=>({disabled:document.querySelector('[aria-label="Подложка FICSIT Atlas"]').disabled,attribution:document.querySelector('.basemap-site')?.textContent??null}))()`);
    assert.equal(report.afterAttach.disabled, false);
    assert.match(report.afterAttach.attribution, /FICSIT Atlas/);
    assert.match(report.afterAttach.attribution, /ficsit-atlas\.com/);
    let cells = empty;
    for (let attempt = 0; attempt < 40; attempt += 1) {
      cells = await readPixels();
      report.paintedTiles = cells.filter(cell => !cell.hole && matches(cell)).length;
      if (report.paintedTiles === cells.length - 1) break;
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    report.pixels = cells.map(cell => `${cell.x}/${cell.y}:${cell.pixel.join(',')}`);
    for (const cell of cells) {
      if (cell.hole) { assert.equal(cell.pixel[3], 0, `Tile ${cell.x}/${cell.y} is missing from the archive but still painted: ${JSON.stringify(cell)}`); continue; }
      assert.ok(matches(cell), `Tile ${cell.x}/${cell.y} at ${cell.px},${cell.py} shows ${cell.pixel}, expected ${cell.color} ±1`);
      assert.ok(cell.pixel[3] >= 210 && cell.pixel[3] <= 225, `Tile ${cell.x}/${cell.y} is not dimmed to background alpha: ${JSON.stringify(cell.pixel)}`);
    }
    report.state = await service.invoke('basemapState');
    assert.equal(report.state.file, basemapArchive);
    assert.equal(report.state.grid.levels.length, 1);
    // Слой существует ради плавности: кадр с подложкой не должен превращаться в перекачку архива.
    report.basemapZoomFrameMs = [];
    for (let step = 0; step < 6; step += 1) report.basemapZoomFrameMs.push(await evaluate('new Promise(resolve=>{const t=performance.now();document.querySelector(\'[aria-label="Увеличить карту"]\').click();requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(Math.round(performance.now()-t))));})'));
    assert.ok(Math.max(...report.basemapZoomFrameMs) < 400, `a zoom step with the basemap attached took ${JSON.stringify(report.basemapZoomFrameMs)} ms`);
    await click('[aria-label="Показать всю карту"]');
    await wait("()=>document.querySelector('.world-map.large canvas').dataset.view.startsWith('-50000 -50000 100000 100000')", 'the view returned to the whole map');
    const openedSite = basemapSiteOpened;
    await click('.basemap-site');
    await new Promise(resolve => setTimeout(resolve, 250));
    assert.equal(basemapSiteOpened, openedSite + 1, 'the attribution line must open the FICSIT Atlas site');
    await click('[aria-label="Подложка FICSIT Atlas"]');
    await wait("()=>document.querySelector('[aria-label=\"Подложка FICSIT Atlas\"]').getAttribute('aria-pressed')==='false'", 'the basemap layer turned off');
    await new Promise(resolve => setTimeout(resolve, 250));
    const off = await readPixels();
    report.offPixels = off.filter(cell => cell.pixel[3] > 0).length;
    assert.equal(off.every(cell => cell.pixel[3] === 0), true, `${report.offPixels} probe points still show basemap pixels with the layer off`);
    await new Promise(resolve => { window.webContents.once('did-finish-load', resolve); window.webContents.reload(); });
    await wait("()=>document.querySelector('.save-caption strong')?.textContent==='ShowYourKungfu'", 'the app reloaded');
    await click('nav [aria-label="Редактор карты"]');
    await wait("()=>!!document.querySelector('.world-map.large canvas')?.dataset.view", 'map editor reopened');
    // Привязка поднимается в фоне стартового сеанса: без ожидания слой мог остаться выключенным на пару секунд.
    await wait("()=>!document.querySelector('.map-status button:not(.basemap-site)')&&document.querySelector('[aria-label=\"Подложка FICSIT Atlas\"]')?.disabled===false", 'the remembered archive finished attaching');
    report.restored = await evaluate(`(()=>({attach:!!document.querySelector('.map-status button:not(.basemap-site)'),disabled:document.querySelector('[aria-label="Подложка FICSIT Atlas"]').disabled,attribution:document.querySelector('.basemap-site')?.textContent??null}))()`);
    assert.deepEqual({ attach: report.restored.attach, disabled: report.restored.disabled }, { attach: false, disabled: false }, 'the chosen archive must be reused after a reload without asking again');
    // Новый сеанс без сохранённой привязки: архив лежит в типовом каталоге — подложка находится сама, окно выбора не открывается.
    storedBasemap = ''; basemapDialogs = 0; basemapDiscover = true; service = buildService();
    await new Promise(resolve => { window.webContents.once('did-finish-load', resolve); window.webContents.reload(); });
    await wait("()=>document.querySelector('.save-caption strong')?.textContent==='ShowYourKungfu'", 'the app reloaded for the discovery phase');
    await click('nav [aria-label="Редактор карты"]');
    await wait("()=>!!document.querySelector('.world-map.large canvas')?.dataset.view", 'map editor reopened after discovery');
    await wait("()=>!document.querySelector('.map-status button:not(.basemap-site)')&&document.querySelector('[aria-label=\"Подложка FICSIT Atlas\"]')?.disabled===false", 'the discovered archive finished attaching');
    report.discovered = await evaluate(`(()=>({attach:!!document.querySelector('.map-status button:not(.basemap-site)'),disabled:document.querySelector('[aria-label="Подложка FICSIT Atlas"]').disabled,attribution:document.querySelector('.basemap-site')?.textContent??null}))()`);
    report.discovered.stored = storedBasemap;
    assert.deepEqual({ attach: report.discovered.attach, disabled: report.discovered.disabled, dialogs: basemapDialogs }, { attach: false, disabled: false, dialogs: 0 }, 'a fresh session must find the archive in the standard folders without a dialog');
    // Тайлы приходят бинарным ответом IPC и рисуются не в первом кадре: как и при ручном выборе, ждём отрисовки.
    let discovered = [];
    for (let attempt = 0; attempt < 30; attempt += 1) {
      discovered = await readPixels();
      report.discoveredPainted = discovered.filter(cell => !cell.hole && matches(cell)).length;
      if (report.discoveredPainted === discovered.length - 1) break;
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    assert.equal(report.discoveredPainted, discovered.length - 1, 'the discovered archive paints no tiles');
    assert.ok(storedBasemap, 'the discovered path must be remembered for the next session');
    await screenshot('map-basemap.png');
    assert.equal(hash(await fs.readFile(original)), before, 'the original save must stay untouched');
    assert.deepEqual(errors, []);
    report.tiles = across * across - 1;
    await fs.writeFile(path.join(output, 'basemap-result.json'), JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report));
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
  const zoomView = await evaluate(`(()=>document.querySelector('.world-map.large canvas').dataset.view)()`);
  await click('[aria-label="Увеличить карту"]');
  await wait(`()=>{const view=document.querySelector('.world-map.large canvas').dataset.view;if(view===${JSON.stringify(zoomView)})return false;const before=${JSON.stringify(zoomView)}.split(' ').map(Number),after=view.split(' ').map(Number);return after[2]<before[2]&&after[3]<before[3];}`, 'the zoom button narrows the visible map extent');
  const zoomedView = await evaluate(`(()=>document.querySelector('.world-map.large canvas').dataset.view)()`);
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
  const result = { electron: process.versions.electron, zoom: { before: zoomView, after: zoomedView }, checks: ['real save load', 'desktop layout', 'read-only action locks', 'object search and selection', 'coordinate edit', 'SAV copy export', 'map zoom', '30 power circuits', 'settings validation', '980px layout', 'original SHA256 unchanged', 'no renderer console errors'] };
  await fs.writeFile(path.join(output, 'desktop-result.json'), JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result));
  window.destroy(); app.exit(0);
} catch (error) { console.error(error); if (partial) console.log('PARTIAL ' + JSON.stringify(partial)); await screenshot('failure.png').catch(() => {}); window.destroy(); app.exit(1); }
});
