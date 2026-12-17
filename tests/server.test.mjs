import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { changePlayerLimit, parseServerTime, ServerClient, UPDATE_STEPS, quote, validateProfile } from '../lib/server.mjs';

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
test('update executes exact documented order with non-interactive sudo, mocked SSH only', async () => {
  const client = new ServerClient(() => ({ ...profile, readOnly: false }));
  const commands = [], progress = [];
  client.withSSH = fn => fn({});
  client.exec = async (_ssh, command) => { commands.push(command); return 'ok'; };
  await client.update('CONFIRM', event => progress.push(event));
  assert.deepEqual(commands, UPDATE_STEPS.map(command => `cd '/srv/satisfactory' && ${command.replace('sudo docker', 'sudo -n docker')}`));
  assert.deepEqual(progress.map(event => event.status), ['running', 'complete', 'running', 'complete', 'running', 'complete']);
});
test('failed update stops sequence without retries, mocked SSH only', async () => {
  const client = new ServerClient(() => ({ ...profile, readOnly: false }));
  let calls = 0; client.withSSH = fn => fn({});
  client.exec = async () => { if (++calls === 2) throw new Error('pull failed'); return 'ok'; };
  await assert.rejects(client.update('CONFIRM'), /шаге 2/);
  assert.equal(calls, 2);
});
test('SSH command stream errors reject the operation without waiting for timeout', async () => {
  const client = new ServerClient(() => profile);
  const stream = new EventEmitter(); stream.stderr = new EventEmitter();
  const ssh = { exec(_command, callback) { callback(null, stream); queueMicrotask(() => stream.emit('error', new Error('synthetic channel error'))); } };
  await assert.rejects(client.exec(ssh, 'synthetic command'), /synthetic channel error/);
});
test('server clock is parsed from the date command and never breaks the rest of status', async () => {
  const answer = command => {
    if (command.startsWith('sudo -n docker inspect')) return JSON.stringify({ Running: true, Status: 'running' });
    if (command.startsWith('sudo -n docker stats')) return JSON.stringify({ CPUPerc: '1.0%', MemUsage: '1GiB / 2GiB' });
    if (command.startsWith('LC_ALL=C free')) return 'Mem: 8000 4000 3000 100 1000 3500';
    if (command.startsWith('LC_ALL=C df')) return 'Filesystem 1B-blocks Used Available Use% Mounted\n/dev/sda1 100000 40000 60000 40% /';
    if (command.startsWith('LC_ALL=C uptime')) return 'up 1 day, 2:03';
    if (command === 'date -u +%s%3N; date +%Z') return '1765000000123\nUTC';
    throw new Error(`unexpected command: ${command}`);
  };
  const commands = [];
  const client = new ServerClient(() => profile);
  client.withSSH = fn => fn({});
  client.exec = async (_ssh, command) => { commands.push(command); return answer(command); };
  const status = await client.status();
  assert.deepEqual(status.serverTime, { epochMs: 1765000000123, zone: 'UTC' });
  assert.ok(commands.includes('date -u +%s%3N; date +%Z'), 'the clock command must be part of the single SSH session');
  assert.equal(status.host.memoryAvailable, 3500);
  const broken = new ServerClient(() => profile);
  broken.withSSH = fn => fn({});
  broken.exec = async (_ssh, command) => { if (command.startsWith('date')) throw new Error('нет команды date'); return answer(command); };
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
