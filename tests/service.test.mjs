import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createService } from '../lib/service.mjs';

async function service(options = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'spb-poll-'));
  const stored = [];
  const instance = createService({ root, outputDirectory: root, storeSettings: async profile => stored.push(profile), ...options });
  return { instance, stored, cleanup: () => fs.rm(root, { recursive: true, force: true }) };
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
