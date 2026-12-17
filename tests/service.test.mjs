import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createService } from '../lib/service.mjs';
import { updateSteps } from '../lib/server.mjs';
import { writeFixturePmtiles } from './pmtiles-fixture.mjs';

async function service(options = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'spb-poll-'));
  const stored = [];
  const instance = createService({ root, outputDirectory: root, storeSettings: async profile => stored.push(profile), ...options });
  return { instance, stored, root, cleanup: () => fs.rm(root, { recursive: true, force: true }) };
}

test('polling settings round-trip through getSettings and are stored', async () => {
  const { instance, stored, cleanup } = await service({ readSettings: async () => ({ host: 'poll.test' }) });
  try {
    const boot = await instance.invoke('getSettings');
    assert.equal(boot.pollEnabled, false);
    assert.equal(boot.pollSeconds, 60);
    const saved = await instance.invoke('saveSettings', { profile: { host: 'poll.test', pollEnabled: true, pollSeconds: 45 } });
    assert.equal(saved.pollEnabled, true);
    assert.equal(saved.pollSeconds, 45);
    assert.equal(stored.at(-1).pollSeconds, 45);
    assert.equal((await instance.invoke('getSettings')).pollEnabled, true);
    // Частичное обновление не сбрасывает период и не трогает остальные поля.
    const toggled = await instance.invoke('saveSettings', { profile: { pollEnabled: false } });
    assert.equal(toggled.pollEnabled, false);
    assert.equal(toggled.pollSeconds, 45);
    assert.equal(toggled.host, 'poll.test');
  } finally { await cleanup(); }
});

test('the polling period accepts whole seconds inside 15..3600 only', async () => {
  const { instance, cleanup } = await service({ readSettings: async () => ({ host: 'poll.test' }) });
  try {
    for (const seconds of [15, 60, 3600]) assert.equal((await instance.invoke('saveSettings', { profile: { pollSeconds: seconds } })).pollSeconds, seconds);
    for (const seconds of [14, 3601, 45.5, 0, -60, 'минута', '']) {
      await assert.rejects(instance.invoke('saveSettings', { profile: { pollSeconds: seconds } }), /Период опроса — целое число от 15 до 3600/, `rejected ${JSON.stringify(seconds)}`);
    }
    await assert.rejects(instance.invoke('saveSettings', { profile: { pollEnabled: 'yes' } }), /pollEnabled должна быть boolean/);
    assert.equal((await instance.invoke('getSettings')).pollSeconds, 3600, 'a rejected save must not change the stored profile');
  } finally { await cleanup(); }
});

test('browser preview keeps polling off because SSH is unavailable there', async () => {
  const { instance, stored, cleanup } = await service({ preview: true });
  try {
    const saved = await instance.invoke('saveSettings', { profile: { host: 'poll.test', pollEnabled: true, pollSeconds: 20 } });
    assert.equal(saved.pollEnabled, false);
    assert.equal(stored.length, 0, 'the preview must not persist settings');
  } finally { await cleanup(); }
});

// Рельеф подкладывается без окна выбора: сервис сам ищет архив и запоминает найденный путь.
test('basemap discovery attaches the archive without a file dialog', async () => {
  const saved = [];
  let archive = '', searches = 0;
  const { instance, root, cleanup } = await service({ findBasemap: async () => { searches += 1; return archive; }, storeBasemap: async file => saved.push(file) });
  try {
    assert.deepEqual(await instance.invoke('basemapState'), { available: true }, 'an empty search must leave the map without an archive');
    assert.deepEqual(await instance.invoke('basemapFind'), { available: true, found: false }, 'nothing found must be reported as such');
    assert.equal(searches, 2, 'every search attempt must be counted');
    archive = (await writeFixturePmtiles(path.join(root, 'map_16cm.pmtiles'))).path;
    const found = await instance.invoke('basemapFind');
    assert.equal(found.file, archive);
    assert.equal(found.grid.levels.at(-1).zoom, 2);
    assert.equal(saved.at(-1), archive, 'the discovered path must be remembered for the next session');
    searches = 0;
    assert.equal((await instance.invoke('basemapState')).file, archive);
    assert.equal((await instance.invoke('basemapFind')).file, archive);
    assert.equal(searches, 0, 'an attached archive must not be searched again');
    // Срезанный архив не должен оставлять висящую привязку.
    const broken = await service({ readBasemap: async () => path.join(root, 'missing.pmtiles'), findBasemap: async () => archive, storeBasemap: async file => saved.push(file) });
    try {
      const state = await broken.instance.invoke('basemapState');
      assert.equal(state.file, archive, 'a stale path must fall back to the search');
      assert.deepEqual(saved.slice(-2), ['', archive]);
    } finally { await broken.cleanup(); }
  } finally { await cleanup(); }
});

test('basemap discovery refuses an unreadable archive and keeps the map usable', async () => {
  const { instance, root, cleanup } = await service({ findBasemap: async () => path.join(root, 'broken.pmtiles') });
  try {
    await fs.writeFile(path.join(root, 'broken.pmtiles'), 'this is not a PMTiles archive');
    assert.deepEqual(await instance.invoke('basemapFind'), { available: true, found: false }, 'an unreadable archive must not be reported as attached');
    assert.deepEqual(await instance.invoke('basemapState'), { available: true }, 'the map must stay usable without an archive');
  } finally { await cleanup(); }
});

// План обновления показывается тот же, что реально выполнится, и берёт каталог из настроек.
test('the update plan mirrors the compose sequence of the configured directory', async () => {
  const { instance, cleanup } = await service({ readSettings: async () => ({ host: 'srv.test', directory: '/opt/satisfactory' }) });
  try {
    const plan = await instance.invoke('updatePlan');
    assert.deepEqual(plan.steps.map(step => step.command), updateSteps({ directory: '/opt/satisfactory' }).map(step => step.command));
    assert.deepEqual(plan.steps.map(step => [step.status, step.output]), [['', ''], ['', ''], ['', '']]);
    assert.deepEqual([plan.blocked, plan.directory], [false, '/opt/satisfactory']);
    assert.ok(plan.steps.every(step => step.command.startsWith('cd /opt/satisfactory && sudo docker compose ')), 'every command runs from the compose directory');
  } finally { await cleanup(); }
  const preview = await service({ preview: true });
  try { assert.equal((await preview.instance.invoke('updatePlan')).blocked, true); } finally { await preview.cleanup(); }
});

// Право менять сервер — настройка пользователя: режим разработки его не переопределяет.
test('a partial save from the header switch flips only the write mode', async () => {
  const { instance, stored, cleanup } = await service({ readSettings: async () => ({ host: 'srv.test', directory: '/srv/satisfactory', container: 'spb-server', pollEnabled: true, pollSeconds: 45 }) });
  try {
    await assert.rejects(instance.invoke('updateServer', { confirmation: 'CONFIRM' }), /только чтения/, 'a fresh profile stays read-only');
    const unlocked = await instance.invoke('saveSettings', { profile: { readOnly: false } });
    assert.deepEqual([unlocked.host, unlocked.directory, unlocked.container, unlocked.pollEnabled, unlocked.pollSeconds], ['srv.test', '/srv/satisfactory', 'spb-server', true, 45], 'flipping the write mode must not rewrite the other fields');
    assert.equal(stored.at(-1).readOnly, false, 'the switch must reach the stored profile');
    await assert.rejects(instance.invoke('updateServer', { confirmation: 'как-нибудь' }), /подтверждения/, 'the refusal must move from the mode to the confirmation');
    const locked = await instance.invoke('saveSettings', { profile: { readOnly: true } });
    assert.equal(locked.readOnly, true);
    await assert.rejects(instance.invoke('updateServer', { confirmation: 'CONFIRM' }), /только чтения/, 'locking from the header blocks server writes again');
  } finally { await cleanup(); }
});

test('the desktop service keeps the saved write mode and only the preview blocks mutations', async () => {
  const desktop = await service({ readSettings: async () => ({ host: 'srv.test', readOnly: false }) });
  try {
    const settings = await desktop.instance.invoke('getSettings');
    assert.deepEqual([settings.readOnly, settings.mutationsBlocked], [false, false]);
    assert.equal((await desktop.instance.invoke('updatePlan')).blocked, false);
    await assert.rejects(desktop.instance.invoke('updateServer', { confirmation: 'как-нибудь' }), /подтверждения/);
  } finally { await desktop.cleanup(); }
  const fresh = await service({});
  try { assert.equal((await fresh.instance.invoke('getSettings')).readOnly, true, 'a first run starts read-only'); } finally { await fresh.cleanup(); }
  const preview = await service({ preview: true });
  try {
    assert.equal((await preview.instance.invoke('getSettings')).mutationsBlocked, true);
    await assert.rejects(preview.instance.invoke('containerInfo'), /десктопном приложении/);
  } finally { await preview.cleanup(); }
});
