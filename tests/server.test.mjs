import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { changePlayerLimit, ServerClient, UPDATE_STEPS, quote, validateProfile } from '../lib/server.mjs';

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
