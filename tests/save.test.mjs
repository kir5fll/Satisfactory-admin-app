import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { SaveDocument, property } from '../lib/save.mjs';
import { SaveWorkspace } from '../lib/save-client.mjs';
import { createService, publicProfile } from '../lib/service.mjs';

const root = path.resolve('.');
const source = path.join(root, 'saved-games-origin/ShowYourKungfu_131226-010429.sav');
const hash = buffer => crypto.createHash('sha256').update(buffer).digest('hex');
let original, document;
test.before(async () => { original = await fs.readFile(source); document = await SaveDocument.load(original, path.basename(source)); });
test('provided real save parses strictly, preserving header and all actors', () => {
  assert.equal(document.save.header.saveVersion, 60);
  assert.equal(document.objects.length, 73649);
  assert.equal(document.lightweight.size, 40987);
  const mapped = document.summary().mapObjects;
  assert.equal(mapped.length, 58269);
  assert.equal(mapped.filter(item => item.category === 'building').length, 57226);
  assert.ok(mapped.every(item => Number.isFinite(item.heading)));
  assert.ok(mapped.every(item => document.index.get(item.id)?.specialProperties?.type !== 'PowerLineSpecialProperties'));
  const constructor = mapped.find(item => /Build_ConstructorMk1/.test(item.typePath));
  const foundation = mapped.find(item => document.lightweight.has(item.id) && item.heading !== 0);
  assert.ok(constructor && foundation);
  assert.notEqual(constructor.heading, 0);
  assert.notEqual(foundation.heading, 0);
});
test('map markers retain ordinary and lightweight building rotations', () => {
  const transform = angle => ({ translation: { x: 100, y: 200, z: 300 }, rotation: { x: 0, y: 0, z: Math.sin(angle / 2), w: Math.cos(angle / 2) } });
  const ordinary = { instanceName: 'ordinary', typePath: '/Game/Build_Test.Build_Test_C', transform: transform(Math.PI / 4) };
  const subsystem = { instanceName: 'subsystem', typePath: '/Script/FactoryGame.FGBuildableSubsystem', specialProperties: { type: 'BuildableSubsystemSpecialProperties', buildables: [{ typeReference: { pathName: '/Game/Build_Foundation.Build_Foundation_C' }, instances: [{ transform: transform(Math.PI / 2) }] }] } };
  const fixture = new SaveDocument({ levels: { persistent: { objects: [ordinary, subsystem] } } }, 'synthetic.sav', 0);
  assert.ok(Math.abs(fixture.inspect('ordinary').heading - Math.PI / 4) < 1e-12);
  assert.ok(Math.abs(fixture.inspect('lightweight:subsystem:0:0').heading - Math.PI / 2) < 1e-12);
});
test('unchanged real save serializes byte for byte without altering source', async () => {
  const output = await document.serialize();
  assert.equal(hash(output), hash(original));
  assert.equal(hash(await fs.readFile(source)), hash(original));
});
test('real energy circuits and power info use only saved data', () => {
  const report = document.powerReport();
  assert.equal(report.circuits.length, 30);
  assert.ok(report.powerInfoCount >= 1331);
  assert.ok(report.wireCount > 0);
  assert.ok(report.edges.length > 0);
  assert.ok(report.circuits.some(circuit => circuit.savedTargetConsumption?.sum > 0));
  assert.ok(report.circuits.every(circuit => circuit.fuseTriggered === null));
  assert.ok(!report.allPowerInfo.some(info => info.fields.some(field => field.name === 'mActualConsumption')));
});
test('map position and scalar changes survive SAV write and strict reparse', async () => {
  const object = document.objects.find(object => object.transform && property(object, 'mCurrentPotential')?.type === 'FloatProperty');
  assert.ok(object);
  const position = { ...object.transform.translation, x: object.transform.translation.x + 100 };
  document.edit({ id: object.instanceName, position, properties: { mCurrentPotential: 1.5 } });
  const reparsed = await SaveDocument.load(await document.serialize(), 'edited.sav');
  const edited = reparsed.index.get(object.instanceName);
  assert.equal(edited.transform.translation.x, Math.fround(position.x));
  assert.equal(property(edited, 'mCurrentPotential').value, 1.5);
  assert.equal(hash(await fs.readFile(source)), hash(original));
});
test('invalid edits fail atomically and cannot change references', () => {
  const object = document.objects.find(object => object.transform && property(object, 'mCurrentPotential'));
  const x = object.transform.translation.x;
  assert.throws(() => document.edit({ id: object.instanceName, position: { x: x + 200, y: 0, z: 0 }, properties: { nonexistent: 1 } }));
  assert.equal(object.transform.translation.x, x);
  assert.throws(() => document.edit({ id: object.instanceName, position: { x: NaN, y: 0, z: 0 } }));
  assert.throws(() => document.edit({ id: object.instanceName, properties: { mCurrentPotential: '' } }));
});
test('lightweight map objects can be moved and retain original format', async () => {
  const [id, entry] = document.lightweight.entries().next().value;
  const position = { ...entry.instance.transform.translation, z: entry.instance.transform.translation.z + 100 };
  document.edit({ id, position });
  const parsed = await SaveDocument.load(await document.serialize(), 'lightweight.sav');
  assert.equal(parsed.lightweight.get(id).instance.transform.translation.z, position.z);
});
test('closed workers reject requests immediately', async () => {
  const workspace = new SaveWorkspace('closed.sav'); workspace.dispose();
  await assert.rejects(workspace.list({}), /закрыто/);
});

test('invalid save is rejected instead of partially interpreted', async () => {
  await assert.rejects(SaveDocument.load(Buffer.from('not a save'), 'bad.sav'));
});
test('only the browser preview blocks writes; the desktop app keeps the saved mode but still needs a pinned key', async () => {
  const desktop = createService({ root, readSettings: async () => ({ host: '127.0.0.1', readOnly: false }), storeSettings: async () => {} });
  const profile = await desktop.invoke('getSettings');
  assert.deepEqual([profile.readOnly, profile.mutationsBlocked], [false, false], 'the saved write mode survives startup');
  await assert.rejects(desktop.invoke('updateServer', { confirmation: 'CONFIRM' }), /отпечаток/);
  await assert.rejects(desktop.invoke('setPlayerLimit', { limit: 8, confirmation: 'CONFIRM' }), /Game.ini/);
  await assert.rejects(desktop.invoke('saveSettings', { profile: { ...profile, allowSelfSigned: 'false' } }), /boolean/);
  await assert.rejects(desktop.invoke('saveSettings', { profile: { ...profile, readOnly: 0 } }), /boolean/);
  const preview = createService({ root, preview: true, readSettings: async () => ({ host: '127.0.0.1', readOnly: false }) });
  assert.equal((await preview.invoke('getSettings')).mutationsBlocked, true);
  await assert.rejects(preview.invoke('updateServer', { confirmation: 'CONFIRM' }), /только чтения/);
  await assert.rejects(preview.invoke('setPlayerLimit', { limit: 8, confirmation: 'CONFIRM' }), /только чтения/);
});

test('public settings never expose credentials', () => {
  const settings = publicProfile({ host: '127.0.0.1', password: 'test-only', adminPassword: 'synthetic-only' });
  assert.equal(settings.hasPassword, true); assert.equal(settings.hasAdminPassword, true);
  assert.equal(settings.password, undefined); assert.equal(settings.adminPassword, undefined);
});
test('service worker loads real save, exports unique copy and blocks dangerous preview actions', async () => {
  const outputDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'satisfactory-test-'));
  const service = createService({ root, preview: true, outputDirectory });
  const summary = await service.invoke('loadSample');
  assert.equal(summary.objectCount, 73649);
  const result = await service.invoke('listObjects', { search: 'Miner', page: 0 });
  assert.ok(result.total > 0);
  await assert.rejects(service.invoke('updateServer', { confirmation: 'CONFIRM' }), /только чтения/);
  await assert.rejects(service.invoke('setPlayerLimit', { limit: 12, confirmation: 'CONFIRM' }), /только чтения/);
  await assert.rejects(service.invoke('status'), /локальным сохранением/);
  await assert.rejects(service.invoke('constructor'), /Неизвестная/);
  const exported = await service.invoke('exportSave');
  const buffer = await fs.readFile(exported.path);
  assert.equal(hash(buffer), hash(original));
  const powerExport = await service.invoke('exportPower');
  assert.equal(JSON.parse(await fs.readFile(powerExport.path, 'utf8')).circuits.length, 30);
  await fs.rm(outputDirectory, { recursive: true });
});
test('service refuses exporting over originals and existing files', async () => {
  const service = createService({ root, preview: true, chooseExport: async () => source });
  await service.invoke('loadSample');
  await assert.rejects(service.invoke('exportSave'), /исходного сохранения/);
  assert.equal(hash(await fs.readFile(source)), hash(original));
});
