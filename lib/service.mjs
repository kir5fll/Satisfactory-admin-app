import fs from 'node:fs/promises';
import path from 'node:path';
import { ServerClient, updateSteps, validateProfile } from './server.mjs';
import { SaveWorkspace } from './save-client.mjs';
import { AtlasBasemap } from './atlas.mjs';

const defaults = { host: '', sshPort: 22, apiPort: 7777, username: 'user', container: 'satisfactory-server', directory: '/home/user/satisfactory', gameIni: '', fingerprint: '', readOnly: true, allowSelfSigned: false, pollEnabled: false, pollSeconds: 60, password: '', adminPassword: '' };
const POLL_MIN = 15, POLL_MAX = 3600;
const fields = Object.keys(defaults);
export function publicProfile(profile) {
  const { password, adminPassword, ...rest } = profile;
  return { ...rest, hasPassword: !!password, hasAdminPassword: !!adminPassword };
}
export function createService({ root, preview = false, development = false, outputDirectory = root, readSettings, storeSettings, chooseOpen, chooseExport, chooseBasemap, findBasemap, readBasemap, storeBasemap, openBasemapSite, notify } = {}) {
  let profile = { ...defaults }, document = null, basemap = null, basemapFile = '';
  const server = new ServerClient(() => profile, { allowMutation: !preview && !development });
  const initialize = (async () => {
    try { profile = { ...defaults, ...JSON.parse(await fs.readFile(path.join(root, 'server-profile.json'), 'utf8')), readOnly: true }; }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (!preview) {
      basemapFile = await readBasemap?.() || '';
      const saved = await readSettings?.();
      if (saved) { profile = { ...defaults, ...saved, readOnly: true }; return; }
      try {
        const lines = (await fs.readFile(path.join(root, 'artefacts/vps/serverum-login.md'), 'utf8')).split(/\r?\n/);
        const address = lines.find(line => /(?:\d{1,3}\.){3}\d{1,3}/.test(line))?.match(/(?:\d{1,3}\.){3}\d{1,3}/)?.[0];
        if (address) { profile.host = address; profile.username = lines[0].trim(); profile.password = lines[1].trim(); }
      } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
  })();
  function loaded() { if (!document) throw new Error('Сначала откройте сохранение .sav.'); return document; }
  async function open(file) {
    const size = (await fs.stat(file)).size;
    if (path.extname(file).toLowerCase() !== '.sav') throw new Error('Выберите файл .sav.');
    if (size > 128 * 1024 * 1024) throw new Error('Сохранение превышает ограничение 128 МБ.');
    const next = await SaveWorkspace.load(await fs.readFile(file), path.basename(file));
    next.sourcePath = path.resolve(file); document?.dispose(); document = next;
    return document.summary();
  }
  async function validateDestination(target, extension, sourcePath) {
    if (path.extname(target).toLowerCase() !== `.${extension}`) throw new Error(`Выберите имя с расширением .${extension}.`);
    const resolved = path.join(await fs.realpath(path.dirname(path.resolve(target))), path.basename(target));
    const origin = await fs.realpath(path.join(root, 'saved-games-origin'));
    const relative = path.relative(origin, resolved);
    const inside = relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
    const source = sourcePath ? await fs.realpath(sourcePath) : null;
    if (inside || (source && resolved.toLowerCase() === source.toLowerCase())) throw new Error('Нельзя записывать поверх исходного сохранения или в saved-games-origin.');
    return resolved;
  }
  async function exportNew(extension, kind) {
    const doc = loaded();
    const stem = path.parse(doc.name).name;
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const name = `${stem}-${kind}-${stamp}.${extension}`;
    const target = chooseExport ? await chooseExport(name, extension) : path.join(outputDirectory, name);
    if (!target) return null;
    const targetPath = await validateDestination(target, extension, doc.sourcePath);
    const data = kind === 'edited' ? await doc.serialize() : JSON.stringify(kind === 'power' ? await doc.powerReport() : await doc.json(), null, 2);
    try { await fs.writeFile(targetPath, data, { flag: 'wx' }); }
    catch (error) { if (error.code === 'EEXIST') throw new Error('Файл уже существует. Выберите новое имя; перезапись запрещена.'); throw error; }
    return { name: path.basename(targetPath), path: targetPath };
  }
  // Привязка хранится в файле, тайлы — бинарным ответом: браузерный предпросмотр передаёт только JSON.
  function requireDesktop() { if (preview) throw new Error('Подложка FICSIT Atlas доступна в десктопном приложении.'); }
  function describeBasemap(archive) {
    const { grid, info } = archive;
    return {
      file: grid.path, bytes: grid.bytes, info,
      grid: { origin: grid.origin, tilePx: grid.tilePx, border: grid.border, levels: grid.levels.map(zoom => ({ zoom, span: archive.tileSpan(zoom), across: 1 << zoom })) },
    };
  }
  async function openBasemap(file) {
    const next = await AtlasBasemap.open(file);
    await basemap?.close();
    basemap = next;
    basemapFile = next.grid.path;
    await storeBasemap?.(basemapFile);
    return describeBasemap(next);
  }
  // Рельеф ищется сам: сохранённый путь мог переехать, а окно выбора — лишний шаг перед тем, как увидеть подложку.
  async function discoverBasemap() {
    const file = await findBasemap?.();
    if (!file) return false;
    try { await openBasemap(file); return true; }
    catch { return false; }
  }
  const handlers = {
    getSettings: () => ({ ...publicProfile(profile), mutationsBlocked: preview || development }),
    saveSettings: async ({ profile: input }) => {
      if (!input || typeof input !== 'object') throw new Error('Неверные настройки.');
      const next = { ...profile };
      for (const key of fields) {
        if (!(key in input)) continue;
        if (['password', 'adminPassword'].includes(key)) { if (input[key]) next[key] = String(input[key]); }
        else if (['readOnly', 'allowSelfSigned', 'pollEnabled'].includes(key)) { if (typeof input[key] !== 'boolean') throw new Error(`Настройка ${key} должна быть boolean.`); next[key] = input[key]; }
        else if (key === 'pollSeconds') {
          const seconds = Number(input[key]);
          if (!Number.isInteger(seconds) || seconds < POLL_MIN || seconds > POLL_MAX) throw new Error(`Период опроса — целое число от ${POLL_MIN} до ${POLL_MAX} секунд.`);
          next[key] = seconds;
        }
        else if (['sshPort', 'apiPort'].includes(key)) next[key] = Number(input[key]);
        else next[key] = String(input[key]).trim();
      }
      validateProfile(next);
      if (preview) { next.readOnly = true; next.pollEnabled = false; next.password = ''; next.adminPassword = ''; }
      else await storeSettings?.(next);
      profile = next; server.resetAuthentication();
      return { ...publicProfile(profile), mutationsBlocked: preview || development };
    },
    loadSample: async () => {
      const directory = path.join(root, 'saved-games-origin');
      const files = (await fs.readdir(directory)).filter(name => name.toLowerCase().endsWith('.sav')).sort();
      if (!files.length) throw new Error('В saved-games-origin нет сохранений .sav.');
      return open(path.join(directory, files[0]));
    },
    openSave: async () => { if (!chooseOpen) throw new Error('Выбор произвольного файла доступен в десктопном приложении.'); const file = await chooseOpen(); return file ? open(file) : null; },
    listObjects: args => loaded().list(args),
    getObject: ({ id }) => loaded().inspect(id),
    editObject: async args => loaded().edit(args),
    exportSave: () => exportNew('sav', 'edited'),
    exportJson: () => exportNew('json', 'objects'),
    exportPower: () => exportNew('json', 'power'),
    status: () => { if (preview) throw new Error('Предпросмотр работает только с локальным сохранением. SSH доступен в десктопном приложении.'); return server.status(); },
    game: () => { if (preview) throw new Error('API сервера доступен в десктопном приложении.'); return server.game(); },
    sessions: () => { if (preview) throw new Error('API сервера доступен в десктопном приложении.'); return server.sessions(); },
    fingerprint: async ({ profile: input }) => { if (preview) throw new Error('Проверка SSH доступна в десктопном приложении.'); const client = new ServerClient(() => ({ ...profile, host: String(input.host), sshPort: Number(input.sshPort), username: String(input.username) })); return client.fingerprint(); },
    updateServer: ({ confirmation }) => server.update(confirmation, notify),
    // Список шагов живёт на стороне сервиса: интерфейс показывает ровно ту последовательность, которая выполнится.
    updatePlan: () => ({ steps: updateSteps(profile).map(({ command }) => ({ command, status: '', output: '' })), blocked: preview, directory: profile.directory }),
    // Имя контейнера приходит с сервера: настройки могут отстать от манифеста Compose.
    containerInfo: async () => {
      if (preview) throw new Error('Манифест Compose читается по SSH и доступен в десктопном приложении.');
      const manifest = await server.composeManifest({ refresh: true });
      if (!manifest.container) throw new Error(`В ${manifest.file} ${manifest.services.length > 1 ? `несколько сервисов: ${manifest.services.map(service => service.name).join(', ')} — ни один не назван по-сatisfactoryски` : 'нет описания сервисов'}. Укажите имя контейнера в настройках.`);
      return { container: manifest.container, file: manifest.file, service: manifest.service, project: manifest.project };
    },
    basemapState: async () => {
      if (preview) return { available: false };
      if (!basemap) {
        if (basemapFile) {
          try { await openBasemap(basemapFile); }
          catch { basemap = null; basemapFile = ''; await storeBasemap?.(''); }
        }
        if (!basemap) await discoverBasemap();
      }
      return { available: true, ...(basemap ? describeBasemap(basemap) : null) };
    },
    basemapFind: async () => {
      requireDesktop();
      if (basemap) return { available: true, ...describeBasemap(basemap) };
      if (await discoverBasemap()) return { available: true, ...describeBasemap(basemap) };
      return { available: true, found: false };
    },
    basemapAttach: async () => {
      requireDesktop();
      if (!chooseBasemap) throw new Error('Выбор файла подложки доступен в десктопном приложении.');
      const file = await chooseBasemap();
      if (!file) return null;
      return { available: true, ...(await openBasemap(file)) };
    },
    basemapTile: async ({ zoom, x, y }) => {
      requireDesktop();
      if (!basemap) throw new Error('Подложка не выбрана.');
      if (!Number.isInteger(zoom) || !Number.isInteger(x) || !Number.isInteger(y)) return null;
      return await basemap.tile(zoom, x, y);
    },
    basemapSite: () => { requireDesktop(); return openBasemapSite?.(); },
    setPlayerLimit: ({ limit, confirmation }) => server.setPlayerLimit(limit, confirmation),
    downloadSave: async ({ name }) => {
      if (preview) throw new Error('Скачивание с сервера доступно в десктопном приложении.');
      const buffer = await server.download(name);
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const fileName = `${name.replace(/[^\p{L}\p{N}_.-]/gu, '_').replace(/\.sav$/i, '')}-${stamp}.sav`;
      const target = chooseExport ? await chooseExport(fileName, 'sav') : path.join(outputDirectory, fileName);
      if (!target) return null;
      const targetPath = await validateDestination(target, 'sav');
      const next = await SaveWorkspace.load(buffer, path.basename(targetPath));
      try { await fs.writeFile(targetPath, buffer, { flag: 'wx' }); }
      catch (error) { next.dispose(); if (error.code === 'EEXIST') throw new Error('Выберите новое имя файла — перезапись запрещена.'); throw error; }
      next.sourcePath = targetPath; document?.dispose(); document = next; return document.summary();
    },
  };
  return { async invoke(method, args = {}) {
    await initialize;
    if (typeof method !== 'string' || !Object.hasOwn(handlers, method)) throw new Error('Неизвестная операция приложения.');
    if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Неверные аргументы.');
    return handlers[method](args);
  } };
}
