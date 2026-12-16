import { app } from 'electron';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import assert from 'node:assert/strict';
app.whenReady().then(async () => {
try {
  const resources = process.argv[2];
  if (!resources) throw new Error('Pass packaged resources directory');
  const { createService } = await import(pathToFileURL(path.join(resources, 'app.asar/lib/service.mjs')).href);
  const service = createService({ root: resources, preview: true });
  const summary = await service.invoke('loadSample');
  assert.equal(summary.header.saveVersion, 60);
  assert.equal(summary.objectCount, 73649);
  assert.equal(summary.power.circuits.length, 30);
  assert.equal(summary.mapObjects.length, 58269);
  assert.ok(summary.mapObjects.every(item => Number.isFinite(item.heading)));
  await assert.rejects(service.invoke('updateServer', { confirmation: 'CONFIRM' }), /только чтения/);
  const target = summary.mapObjects.find(item => item.position);
  const shifted = { x: target.position.x + 1000, y: target.position.y, z: target.position.z };
  const change = await service.invoke('editObject', { id: target.id, position: shifted });
  assert.equal(change.dirty, true);
  assert.equal(change.item.id, target.id);
  assert.equal(change.item.position.x, shifted.x);
  assert.ok(Array.isArray(change.power.circuits));
  assert.equal((await service.invoke('getObject', { id: target.id })).position.x, shifted.x);
  const payloadKb = Math.round(JSON.stringify(change).length / 1024);
  assert.ok(payloadKb < 2048, `one edit returns ${payloadKb} KB`);
  console.log(JSON.stringify({ packagedWorker: true, electron: process.versions.electron, objects: summary.objectCount, circuits: summary.power.circuits.length, mutationsBlocked: true, editPayloadKb: payloadKb }));
  app.exit(0);
} catch (error) { console.error(error); app.exit(1); }
});
