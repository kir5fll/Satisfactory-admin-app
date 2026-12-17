import https from 'node:https';
import { Client } from 'ssh2';
import path from 'node:path';

export const quote = value => `'${String(value).replaceAll("'", "'\\''")}'`;
// Команды compose обращаются к манифесту из текущей директории, поэтому каждая начинается с cd.
export const COMPOSE_COMMANDS = ['sudo docker compose stop', 'sudo docker compose pull', 'sudo docker compose up -d'];
export function updateSteps(profile) {
  const directory = String(profile.directory || '');
  return COMPOSE_COMMANDS.map(command => ({ command: `cd ${directory} && ${command}`, run: `cd ${quote(directory)} && ${command.replace('sudo ', 'sudo -n ')}` }));
}
export const COMPOSE_FILES = ['docker-compose.yml', 'compose.yml', 'docker-compose.yaml', 'compose.yaml'];
export const MANIFEST_TTL = 300000;
const scalar = value => String(value || '').replace(/\s+#.*$/, '').trim().replace(/^["']|["']$/g, '');
// Разбор по отступам, без полноценного YAML: нужны только имя проекта, имена сервисов, image и container_name.
export function parseCompose(text, { file = '', directory = '' } = {}) {
  const services = [];
  let section = '', project = '', depth = -1, current = null;
  for (const row of String(text || '').split(/\r?\n/)) {
    if (!row.trim() || row.trim().startsWith('#')) continue;
    const indent = row.length - row.trimStart().length;
    const entry = /^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/.exec(row.trim());
    if (!entry) continue;
    if (!indent) {
      section = entry[1];
      if (section === 'name') project = scalar(entry[2]);
      depth = -1; current = null;
      continue;
    }
    if (section !== 'services') continue;
    if (depth < 0 || indent === depth) {
      depth = indent;
      current = entry[2] ? null : { name: entry[1], image: '', containerName: '' };
      if (current) services.push(current);
      continue;
    }
    if (!current || indent < depth) continue;
    if (entry[1] === 'image') current.image = scalar(entry[2]);
    if (entry[1] === 'container_name') current.containerName = scalar(entry[2]);
  }
  const matched = services.filter(service => /satisfactory/i.test(`${service.containerName} ${service.name} ${service.image}`));
  const chosen = matched.length === 1 ? matched[0] : services.length === 1 ? services[0] : null;
  const projectName = project || path.posix.basename(String(directory || '').replace(/\/+$/, ''));
  return {
    file, project: projectName, services,
    service: chosen?.name || '',
    container: chosen?.containerName || (chosen && projectName ? `${projectName}-${chosen.name}-1` : ''),
    ambiguous: !chosen && services.length > 1,
  };
}
export function validateProfile(profile) {
  if (!/^[a-zA-Z0-9.-]+$/.test(profile.host)) throw new Error('Укажите IP-адрес или имя сервера.');
  if (!Number.isInteger(Number(profile.sshPort)) || Number(profile.sshPort) < 1 || Number(profile.sshPort) > 65535) throw new Error('Неверный SSH-порт.');
  if (!/^[a-zA-Z0-9_-]+$/.test(profile.container)) throw new Error('Неверное имя контейнера.');
  if (!profile.directory.startsWith('/') || /[\r\n\0]/.test(profile.directory)) throw new Error('Укажите абсолютный каталог Compose.');
  if (!Number.isInteger(Number(profile.apiPort)) || Number(profile.apiPort) < 1 || Number(profile.apiPort) > 65535) throw new Error('Неверный порт API.');
}
// Разбор вывода «date -u +%s%3N; date +%Z»: миллисекунды эпохи и собственная зона хоста.
// Пояс пользователя применяется уже в интерфейсе — серверное смещение здесь только справочное.
export function parseServerTime(output) {
  const [epoch, zone] = String(output || '').split('\n').map(line => line.trim());
  const epochMs = Number(epoch);
  if (!/^\d+$/.test(epoch) || !Number.isSafeInteger(epochMs) || epochMs < 0) return null;
  return { epochMs, zone: /^[A-Za-z][A-Za-z0-9+/_-]{0,31}$/.test(zone || '') ? zone : null };
}
export function changePlayerLimit(content, limit) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error('Лимит игроков должен быть целым числом от 1 до 100.');
  const newline = content.includes('\r\n') ? '\r\n' : '\n';
  const lines = content.split(/\r?\n/);
  const section = '[/Script/Engine.GameSession]';
  let start = lines.findIndex(line => line.trim().toLowerCase() === section.toLowerCase());
  if (start < 0) return content.trimEnd() + newline + newline + section + newline + `MaxPlayers=${limit}` + newline;
  let end = lines.findIndex((line, i) => i > start && /^\s*\[/.test(line));
  if (end < 0) end = lines.length;
  const indices = lines.map((line, i) => i > start && i < end && /^\s*MaxPlayers\s*=/i.test(line) ? i : -1).filter(i => i >= 0);
  if (indices.length) {
    lines[indices[0]] = `MaxPlayers=${limit}`;
    for (const index of indices.slice(1).reverse()) lines.splice(index, 1);
  } else lines.splice(end, 0, `MaxPlayers=${limit}`);
  return lines.join(newline);
}

export class ServerClient {
  constructor(getProfile, { allowMutation = true } = {}) { this.getProfile = getProfile; this.allowMutation = allowMutation; this.token = null; this.authRevision = 0; this.manifest = null; }
  resetAuthentication() { this.token = null; this.authRevision++; this.manifest = null; }
  ensureWritable(confirmation) {
    const profile = this.getProfile();
    if (!this.allowMutation || profile.readOnly !== false) throw new Error('Включён режим только чтения. Изменения сервера запрещены.');
    if (confirmation !== 'CONFIRM') throw new Error('Операция требует явного подтверждения.');
  }
  async fingerprint() {
    const profile = this.getProfile(); validateProfile(profile);
    return new Promise((resolve, reject) => {
      const ssh = new Client(); let settled = false;
      const finish = (error, hash) => { if (settled) return; settled = true; clearTimeout(timer); if (error) reject(error); else resolve(hash); ssh.end(); };
      const timer = setTimeout(() => finish(new Error('Сервер SSH не предоставил ключ за 10 секунд.')), 10000);
      ssh.on('error', error => finish(new Error(`Не удалось получить ключ SSH: ${error.message}`)));
      ssh.on('close', () => finish(new Error('SSH закрыт до получения ключа.')));
      ssh.on('end', () => finish(new Error('SSH отключился до получения ключа.')));
      try { ssh.connect({ host: profile.host, port: Number(profile.sshPort), username: profile.username, readyTimeout: 10000, hostHash: 'sha256', hostVerifier: hash => { finish(null, hash); return false; } }); }
      catch (error) { finish(error); }
    });
  }
  async withSSH(action) {
    const profile = this.getProfile(); validateProfile(profile);
    if (!/^[a-f0-9]{64}$/i.test(profile.fingerprint || '')) throw new Error('Сначала получите и подтвердите отпечаток SSH в настройках.');
    return new Promise((resolve, reject) => {
      const ssh = new Client(); let settled = false;
      const finish = (error, result) => { if (settled) return; settled = true; if (error) reject(error); else resolve(result); ssh.end(); };
      ssh.on('error', error => finish(error));
      ssh.on('close', () => finish(new Error('Соединение SSH закрыто до завершения операции.')));
      ssh.on('end', () => finish(new Error('Сервер SSH отключился до завершения операции.')));
      ssh.once('ready', async () => { try { finish(null, await action(ssh)); } catch (error) { finish(error); } });
      try { ssh.connect({ host: profile.host, port: Number(profile.sshPort), username: profile.username, password: profile.password, readyTimeout: 15000, keepaliveInterval: 10000, keepaliveCountMax: 3, hostHash: 'sha256', hostVerifier: hash => hash.toLowerCase() === profile.fingerprint.toLowerCase() }); }
      catch (error) { finish(error); }
    });
  }
  exec(ssh, command) {
    return new Promise((resolve, reject) => {
      ssh.exec(command, (error, stream) => {
        if (error) return reject(error);
        let stdout = '', stderr = ''; const timer = setTimeout(() => { stream.close(); reject(new Error('Превышено время выполнения SSH-команды.')); }, 300000);
        stream.on('error', error => { clearTimeout(timer); reject(error); });
        stream.on('data', data => { if (stdout.length < 1024 * 1024) stdout += data; });
        stream.stderr.on('data', data => { if (stderr.length < 1024 * 1024) stderr += data; });
        stream.on('close', code => { clearTimeout(timer); if (code !== 0) reject(new Error(stderr.trim() || `Команда завершилась с кодом ${code}.`)); else resolve(stdout.trim()); });
      });
    });
  }
  // Манифест Compose — источник имени контейнера: настройки приложения могут отстать от сервера.
  async composeManifest({ refresh = false } = {}) {
    const profile = this.getProfile();
    const key = `${profile.host}:${profile.directory}`;
    if (!refresh && this.manifest?.key === key && Date.now() - this.manifest.at < MANIFEST_TTL) return this.manifest.value;
    const value = await this.withSSH(async ssh => {
      for (const name of COMPOSE_FILES) {
        const file = path.posix.join(profile.directory, name);
        let text;
        try { text = await this.exec(ssh, `cat ${quote(file)}`); }
        catch { continue; }
        const parsed = parseCompose(text, { file, directory: profile.directory });
        if (parsed.services.length) return parsed;
      }
      return null;
    });
    if (!value) throw new Error(`В ${profile.directory} не найден манифест Compose: нет ни одного из ${COMPOSE_FILES.join(', ')} с описанием сервисов.`);
    this.manifest = { key, at: Date.now(), value };
    return value;
  }
  async containerTarget() {
    const profile = this.getProfile();
    const manifest = await this.composeManifest().catch(() => null);
    return { container: manifest?.container || profile.container, source: manifest?.container ? 'manifest' : 'settings', manifest };
  }
  async status() {
    const profile = this.getProfile();
    const target = await this.containerTarget();
    return this.withSSH(async ssh => {
      const [inspect, stats, memory, disk, load, clock] = await Promise.all([
        this.exec(ssh, `sudo -n docker inspect --format '{{json .State}}' ${quote(target.container)}`),
        this.exec(ssh, `sudo -n docker stats --no-stream --format '{{json .}}' ${quote(target.container)}`),
        this.exec(ssh, 'LC_ALL=C free -b'), this.exec(ssh, 'LC_ALL=C df -B1 /'), this.exec(ssh, 'LC_ALL=C uptime'),
        // Сбой команды времени не должен обесценивать остальное состояние хоста.
        this.exec(ssh, 'date -u +%s%3N; date +%Z').catch(() => ''),
      ]);
      const mem = memory.split('\n').find(line => line.startsWith('Mem:'))?.trim().split(/\s+/) || [];
      const diskValues = disk.split('\n').at(-1).trim().split(/\s+/);
      return { state: JSON.parse(inspect), container: stats ? JSON.parse(stats) : null, host: { memoryTotal: Number(mem[1]), memoryUsed: Number(mem[2]), memoryAvailable: Number(mem[6]), diskTotal: Number(diskValues[1]), diskUsed: Number(diskValues[2]), load }, serverTime: parseServerTime(clock), checkedAt: new Date().toISOString(), containerName: target.container, containerSource: target.source, composeFile: target.manifest?.file || '', composeService: target.manifest?.service || '' };
    });
  }
  async apiRequest(functionName, data = {}, { binary = false, token = this.token } = {}) {
    const profile = this.getProfile(); validateProfile(profile);
    const body = JSON.stringify({ function: functionName, data });
    return new Promise((resolve, reject) => {
      const request = https.request({ hostname: profile.host, port: Number(profile.apiPort), path: '/api/v1', method: 'POST', rejectUnauthorized: profile.allowSelfSigned !== true, headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), ...(token ? { Authorization: `Bearer ${token}` } : {}) }, timeout: 20000 }, response => {
        const chunks = []; let size = 0;
        response.on('data', chunk => { size += chunk.length; if (size > 128 * 1024 * 1024) { response.destroy(); reject(new Error('Ответ API превышает 128 МБ.')); } else chunks.push(chunk); });
        response.on('error', reject);
        response.on('end', () => {
          const buffer = Buffer.concat(chunks);
          if (binary && response.statusCode === 200 && !String(response.headers['content-type']).includes('json')) return resolve(buffer);
          try {
            const result = JSON.parse(buffer.toString());
            if (response.statusCode >= 400 || result.error) reject(new Error(result.error?.errorMessage || result.error?.message || `API: HTTP ${response.statusCode}`));
            else if (binary) reject(new Error('API не вернул файл сохранения.'));
            else resolve(result.data || {});
          } catch { reject(new Error(`API вернул неожиданный ответ (HTTP ${response.statusCode}).`)); }
        });
      });
      request.on('timeout', () => request.destroy(new Error('Сервер API не ответил за 20 секунд.')));
      request.on('error', reject); request.end(body);
    });
  }
  async login() {
    const profile = this.getProfile();
    const revision = this.authRevision;
    const result = await this.apiRequest('PasswordLogin', { minimumPrivilegeLevel: 'Administrator', password: profile.adminPassword }, { token: null });
    if (revision !== this.authRevision) throw new Error('Подключение изменилось во время авторизации. Запросите сервер заново.');
    this.token = result.authenticationToken;
    if (!this.token) throw new Error('API не вернул токен администратора.');
    return { authenticated: true };
  }
  async game() { if (!this.token) await this.login(); return this.apiRequest('QueryServerState'); }
  async sessions() { if (!this.token) await this.login(); return this.apiRequest('EnumerateSessions'); }
  async download(saveName) {
    if (typeof saveName !== 'string' || !saveName || saveName.length > 200) throw new Error('Неверное имя сохранения.');
    if (!this.token) await this.login();
    return this.apiRequest('DownloadSaveGame', { saveName }, { binary: true });
  }
  async update(confirmation, notify = () => {}) {
    this.ensureWritable(confirmation);
    const profile = this.getProfile();
    const steps = updateSteps(profile);
    // Манифест проверяется до первой команды: без него compose не знает, что обновлять.
    const manifest = await this.composeManifest({ refresh: true });
    return this.withSSH(async ssh => {
      const log = [];
      for (const [index, step] of steps.entries()) {
        notify({ step: index, status: 'running', command: step.command });
        try {
          const output = await this.exec(ssh, step.run);
          log.push({ command: step.command, output }); notify({ step: index, status: 'complete', command: step.command, output });
        } catch (error) { notify({ step: index, status: 'failed', command: step.command, output: error.message }); throw new Error(`Обновление остановлено на шаге ${index + 1}: ${error.message} Проверьте ${manifest.file}; автоматический повтор не выполняется.`); }
      }
      return { log, container: manifest.container || profile.container, containerSource: manifest.container ? 'manifest' : 'settings', file: manifest.file };
    });
  }
  async setPlayerLimit(limit, confirmation) {
    this.ensureWritable(confirmation);
    const profile = this.getProfile();
    if (!profile.gameIni?.startsWith('/') || /[\r\n\0]/.test(profile.gameIni)) throw new Error('Укажите проверенный путь к Game.ini на сервере.');
    changePlayerLimit('', limit);
    return this.withSSH(async ssh => {
      const sftp = await new Promise((resolve, reject) => ssh.sftp((error, value) => error ? reject(error) : resolve(value)));
      const call = (method, ...args) => new Promise((resolve, reject) => sftp[method](...args, (error, result) => error ? reject(error) : resolve(result)));
      const original = await call('readFile', profile.gameIni);
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const backup = `${profile.gameIni}.backup-${stamp}`;
      const temporary = `${profile.gameIni}.new-${stamp}`;
      const stat = await call('stat', profile.gameIni);
      await call('writeFile', backup, original, { flag: 'wx', mode: stat.mode & 0o777 });
      await call('writeFile', temporary, changePlayerLimit(original.toString(), limit), { flag: 'wx', mode: stat.mode & 0o777 });
      await call('ext_openssh_rename', temporary, profile.gameIni);
      return { limit, backup: path.posix.basename(backup), requiresRestart: true };
    });
  }
}
