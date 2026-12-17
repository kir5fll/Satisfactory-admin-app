import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { changePlayerLimit, parseServerTime, parseCompose, ServerClient, updateSteps, quote, validateProfile } from '../lib/server.mjs';

test('stale authentication results cannot transfer a token to a new server', async () => {
  let current = { ...profile, adminPassword: 'synthetic' }, resolve;
  const client = new ServerClient(() => current);
  client.apiRequest = () => new Promise(done => { resolve = done; });
  const login = client.login();
  current = { ...current, host: 'other.test' }; client.resetAuthentication();
  resolve({ authenticationToken: 'synthetic-token-server-a' });
  await assert.rejects(login, /Подключение изменилось/);
  assert.equal(client.token, null);
});

const profile = { host: '127.0.0.1', sshPort: 22, apiPort: 7777, username: 'tester', container: 'satisfactory-server', directory: '/srv/satisfactory', readOnly: true };
test('Game.ini changes only GameSession MaxPlayers, preserving unrelated sections', () => {
  const input = '[Other]\r\nMaxPlayers=999\r\n[/Script/Engine.GameSession]\r\nMaxPlayers=4\r\nOther=true\r\n[Next]\r\nValue=1\r\n';
  const result = changePlayerLimit(input, 12);
  assert.equal(result, input.replace('MaxPlayers=4', 'MaxPlayers=12'));
});
test('Game.ini inserts missing section and removes duplicate keys only in target section', () => {
  assert.match(changePlayerLimit('[Other]\nSetting=42\n', 8), /\[\/Script\/Engine.GameSession\]\nMaxPlayers=8\n$/);
  assert.equal(changePlayerLimit('[/Script/Engine.GameSession]\nMaxPlayers=4\nMaxPlayers=6\n', 8).match(/MaxPlayers=/g).length, 1);
});
test('invalid limits and command injection inputs are rejected', () => {
  for (const limit of [0, 101, 2.5, NaN, '4']) assert.throws(() => changePlayerLimit('', limit));
  assert.throws(() => validateProfile({ ...profile, container: 'server;reboot' }));
  assert.throws(() => validateProfile({ ...profile, host: 'host;reboot' }));
  assert.equal(quote("/some/path's file"), "'/some/path'\\''s file'");
});
test('read-only and preview prevent all mutations before any SSH call', async () => {
  const readonly = new ServerClient(() => profile);
  readonly.withSSH = () => { throw new Error('SSH must never be called'); };
  await assert.rejects(readonly.update('CONFIRM'), /только чтения/);
  await assert.rejects(readonly.setPlayerLimit(8, 'CONFIRM'), /только чтения/);
  const preview = new ServerClient(() => ({ ...profile, readOnly: false }), { allowMutation: false });
  await assert.rejects(preview.update('CONFIRM'), /только чтения/);
  assert.throws(() => new ServerClient(() => ({ ...profile, readOnly: false })).ensureWritable(), /подтверждения/);
});
const manifestText = 'services:\n  satisfactory-server:\n    image: wolveix/satisfactory-server:latest\n    container_name: satisfactory-server\n';
test('update runs the compose sequence from the manifest directory, mocked SSH only', async () => {
  const client = new ServerClient(() => ({ ...profile, readOnly: false, container: 'любое-имя' }));
  const commands = [], progress = [];
  client.withSSH = fn => fn({});
  client.exec = async (_ssh, command) => { commands.push(command); return command.startsWith('cat ') ? manifestText : 'ok'; };
  const result = await client.update('CONFIRM', event => progress.push(event));
  assert.equal(commands[0], "cat '/srv/satisfactory/docker-compose.yml'", 'the manifest is read before the first command');
  assert.deepEqual(commands.slice(1), updateSteps(profile).map(step => step.run));
  assert.deepEqual(commands.slice(1), [
    "cd '/srv/satisfactory' && sudo -n docker compose stop",
    "cd '/srv/satisfactory' && sudo -n docker compose pull",
    "cd '/srv/satisfactory' && sudo -n docker compose up -d",
  ]);
  assert.deepEqual(progress.map(event => event.status), ['running', 'complete', 'running', 'complete', 'running', 'complete']);
  assert.deepEqual(progress.filter(event => event.status === 'complete').map(event => event.command), updateSteps(profile).map(step => step.command), 'every event names the command the user sees in the plan');
  assert.equal(result.container, 'satisfactory-server', 'the container name comes from the manifest');
  assert.equal(result.containerSource, 'manifest');
});
test('failed update stops sequence without retries, mocked SSH only', async () => {
  const client = new ServerClient(() => ({ ...profile, readOnly: false }));
  let calls = 0; client.withSSH = fn => fn({});
  client.exec = async (_ssh, command) => { if (command.startsWith('cat ')) return manifestText; if (++calls === 2) throw new Error('pull failed'); return 'ok'; };
  await assert.rejects(client.update('CONFIRM'), /шаге 2/);
  assert.equal(calls, 2, 'the third command must not start');
});
test('update refuses before any command when the directory has no manifest', async () => {
  const client = new ServerClient(() => ({ ...profile, readOnly: false }));
  const commands = []; client.withSSH = fn => fn({});
  client.exec = async (_ssh, command) => { commands.push(command); throw new Error('No such file'); };
  await assert.rejects(client.update('CONFIRM'), /не найден манифест Compose/);
  assert.ok(commands.every(command => command.startsWith('cat ')), 'only manifest probes may run without a manifest');
});
test('the manifest decides the container name, with settings only as a fallback', () => {
  assert.equal(parseCompose(manifestText, { directory: '/srv/satisfactory' }).container, 'satisfactory-server');
  assert.equal(parseCompose('name: factory\nservices:\n  game:\n    image: wolveix/satisfactory-server\n', { directory: '/srv/satisfactory' }).container, 'factory-game-1', 'compose names containers <project>-<service>-1');
  assert.equal(parseCompose('services:\n  satisfactory:\n    image: x\n', { directory: '/srv/factory/' }).container, 'factory-satisfactory-1', 'the directory name is the default project');
  const many = parseCompose('services:\n  db:\n    image: postgres\n  proxy:\n    image: nginx\n', { directory: '/srv/x' });
  assert.deepEqual([many.container, many.ambiguous], ['', true], 'an unidentifiable service must not invent a name');
  assert.deepEqual(many.services.map(service => service.name), ['db', 'proxy']);
  const tricky = parseCompose('# манифест\nversion: \"3\"\nservices:\n  satisfactory-server:\n    environment:\n      - IMAGE=не-образ\n    image: \"wolveix/satisfactory-server:latest\" # образ\n    ports:\n      - 7777:7777\nvolumes:\n  data:\n    image: не-сервис\n', { directory: '/srv/x' });
  assert.deepEqual([tricky.services.length, tricky.services[0].image], [1, 'wolveix/satisfactory-server:latest']);
  assert.equal(tricky.container, 'x-satisfactory-server-1');
});
test('status queries the container named by the manifest, mocked SSH only', async () => {
  const commands = [];
  const client = new ServerClient(() => ({ ...profile, container: 'устарело-в-настройках' }));
  client.withSSH = fn => fn({});
  client.exec = async (_ssh, command) => { commands.push(command); if (command.startsWith('cat ')) return manifestText; return hostAnswer(command); };
  const status = await client.status();
  assert.deepEqual([status.containerName, status.containerSource], ['satisfactory-server', 'manifest']);
  assert.equal(status.composeFile, '/srv/satisfactory/docker-compose.yml');
  assert.ok(commands.filter(command => command.startsWith('sudo -n docker')).every(command => command.includes("'satisfactory-server'")));
  assert.ok(!commands.some(command => command.includes('устарело')), 'the stale settings value must not be queried');
  const again = await client.status();
  assert.equal(again.containerName, 'satisfactory-server');
  assert.equal(commands.filter(command => command.startsWith('cat ')).length, 1, 'the manifest is read once per cache window');
  const broken = new ServerClient(() => profile);
  broken.withSSH = fn => fn({});
  broken.exec = async (_ssh, command) => { if (command.startsWith('cat ')) throw new Error('нет доступа'); return hostAnswer(command); };
  const fallback = await broken.status();
  assert.deepEqual([fallback.containerName, fallback.containerSource], ['satisfactory-server', 'settings'], 'an unreadable manifest falls back to the settings');
});
test('SSH command stream errors reject the operation without waiting for timeout', async () => {
  const client = new ServerClient(() => profile);
  const stream = new EventEmitter(); stream.stderr = new EventEmitter();
  const ssh = { exec(_command, callback) { callback(null, stream); queueMicrotask(() => stream.emit('error', new Error('synthetic channel error'))); } };
  await assert.rejects(client.exec(ssh, 'synthetic command'), /synthetic channel error/);
});
const hostAnswer = command => {
  if (command.startsWith('sudo -n docker inspect')) return JSON.stringify({ Running: true, Status: 'running' });
  if (command.startsWith('sudo -n docker stats')) return JSON.stringify({ CPUPerc: '1.0%', MemUsage: '1GiB / 2GiB' });
  if (command.startsWith('LC_ALL=C free')) return 'Mem: 8000 4000 3000 100 1000 3500';
  if (command.startsWith('LC_ALL=C df')) return 'Filesystem 1B-blocks Used Available Use% Mounted\n/dev/sda1 100000 40000 60000 40% /';
  if (command.startsWith('LC_ALL=C uptime')) return 'up 1 day, 2:03';
  if (command === 'date -u +%s%3N; date +%Z') return '1765000000123\nUTC';
  throw new Error(`unexpected command: ${command}`);
};
test('server clock is parsed from the date command and never breaks the rest of status', async () => {
  const commands = [];
  const client = new ServerClient(() => profile);
  client.withSSH = fn => fn({});
  client.exec = async (_ssh, command) => { commands.push(command); return hostAnswer(command); };
  const status = await client.status();
  assert.deepEqual(status.serverTime, { epochMs: 1765000000123, zone: 'UTC' });
  assert.ok(commands.includes('date -u +%s%3N; date +%Z'), 'the clock command must be part of the single SSH session');
  assert.equal(status.host.memoryAvailable, 3500);
  const broken = new ServerClient(() => profile);
  broken.withSSH = fn => fn({});
  broken.exec = async (_ssh, command) => { if (command.startsWith('date')) throw new Error('нет команды date'); return hostAnswer(command); };
  assert.equal((await broken.status()).serverTime, null, 'a failing clock command must not fail the whole status');
});
test('server clock parser rejects anything that is not an epoch', () => {
  assert.deepEqual(parseServerTime('1765000000123\nEurope/Moscow'), { epochMs: 1765000000123, zone: 'Europe/Moscow' });
  assert.equal(parseServerTime('%3N\nUTC'), null, 'busybox date prints the directive literally');
  assert.equal(parseServerTime(''), null);
  assert.equal(parseServerTime(undefined), null);
  assert.equal(parseServerTime('1765000000123').zone, null);
  assert.equal(parseServerTime('1765000000.123\nUTC'), null, 'seconds with a fraction are not milliseconds');
  assert.deepEqual(parseServerTime('0\nUTC'), { epochMs: 0, zone: 'UTC' });
  assert.deepEqual(parseServerTime('1765000000123\n../../etc'), { epochMs: 1765000000123, zone: null }, 'the zone label is display text only');
});
