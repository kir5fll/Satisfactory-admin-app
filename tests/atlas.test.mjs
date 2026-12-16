import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs/promises';
import zlib from 'node:zlib';
import { PmtilesArchive, fileSource, tileIdFromZxy, zxyFromTileId } from '../lib/pmtiles.mjs';
import { AtlasBasemap } from '../lib/atlas.mjs';
import { buildPmtiles, fixture, fixtureTiles, writeFixturePmtiles } from './pmtiles-fixture.mjs';

const output = path.join(import.meta.dirname, '..', 'test-output');

test('TileID соответствует таблице из спецификации PMTiles', () => {
  assert.deepEqual([tileIdFromZxy(0, 0, 0), tileIdFromZxy(1, 0, 0), tileIdFromZxy(1, 0, 1), tileIdFromZxy(1, 1, 1), tileIdFromZxy(1, 1, 0), tileIdFromZxy(2, 0, 0), tileIdFromZxy(12, 3423, 1763)], [0, 1, 2, 3, 4, 5, 19078479]);
});

test('обратное преобразование TileID восстанавливает все тайлы пирамиды', () => {
  for (let z = 0; z <= 4; z += 1) for (let x = 0; x < 2 ** z; x += 1) for (let y = 0; y < 2 ** z; y += 1) {
    assert.deepEqual(zxyFromTileId(tileIdFromZxy(z, x, y)), { z, x, y }, `z${z}/${x}/${y}`);
  }
});

test('читатель находит тайлы и в плоском каталоге, и в листьях', async () => {
  for (const leafSize of [0, 3]) {
    const { path: file } = await writeFixturePmtiles(path.join(output, `pmtiles-leaves-${leafSize}.pmtiles`), { leafSize });
    const archive = await AtlasBasemap.open(file);
    const tiles = [];
    for (let x = 0; x < 4; x += 1) for (let y = 0; y < 4; y += 1) tiles.push([x, y, await archive.tile(fixture.zoom, x, y)]);
    const expected = fixtureTiles();
    for (const [x, y, bytes] of tiles) {
      const source = expected.find(tile => tile.x === x && tile.y === y);
      assert.deepEqual(Buffer.from(bytes || Buffer.alloc(0)), source?.data || Buffer.alloc(0), `лист ${leafSize}: тайл ${x}/${y}`);
    }
    await archive.close();
  }
});

test('подложка читает привязку из метаданных архива', async () => {
  const { path: file } = await writeFixturePmtiles(path.join(output, 'pmtiles-basemap.pmtiles'));
  const basemap = await AtlasBasemap.open(file);
  assert.equal(basemap.info.name, 'Тестовая подложка');
  assert.equal(basemap.info.format, 'png');
  assert.deepEqual(basemap.grid.levels, [2]);
  assert.equal(basemap.tileSpan(2), fixture.span);
  assert.deepEqual(basemap.tileOf(fixture.origin.x + fixture.span * 1.5, fixture.origin.y + fixture.span * 3.5, 2), { x: 1, y: 3 });
  assert.deepEqual(basemap.tileRect(2, 2, 1), { west: fixture.span * 2, north: fixture.span, east: fixture.span * 3, south: fixture.span * 2 });
  await basemap.close();
});

test('план загрузки удерживает число тайлов в бюджете', async () => {
  const { path: file } = await writeFixturePmtiles(path.join(output, 'pmtiles-plan.pmtiles'));
  const basemap = await AtlasBasemap.open(file);
  const whole = { west: 0, north: 0, east: fixture.span * 4, south: fixture.span * 4 };
  assert.deepEqual(basemap.plan(whole, 64), { zoom: 2, stride: 1, needed: 16, exact: true, columns: 4, rows: 4 });
  const sampled = basemap.plan(whole, 4);
  assert.equal(sampled.stride, 2);
  assert.equal(sampled.exact, false);
  assert.deepEqual(basemap.plan({ west: -1e6, north: -1e6, east: -9e5, south: -9e5 }, 64).needed, 0);
  await basemap.close();
});

test('файл без описания привязки отклоняется понятной ошибкой', async () => {
  const file = path.join(output, 'pmtiles-nogrid.pmtiles');
  await fs.writeFile(file, buildPmtiles({ tiles: fixtureTiles(), zoom: fixture.zoom, metadata: { name: 'Без сетки' } }));
  await assert.rejects(AtlasBasemap.open(file), /нет описания привязки/i);
  await assert.rejects(AtlasBasemap.open(path.join(output, 'pmtiles-missing.pmtiles')), /не найден/i);
  await assert.rejects(AtlasBasemap.open(path.join(output, 'pmtiles-missing.png')), /расширением .pmtiles/);
});

test('чужой формат не принимается за PMTiles', async () => {
  const file = path.join(output, 'pmtiles-not-an-archive.bin');
  await fs.writeFile(file, zlib.gzipSync(Buffer.from('это не PMTiles')));
  await assert.rejects(PmtilesArchive.forFile(file).open(), /не PMTiles/);
});

test('читатель открывает архив с листями там же, где и без них', async () => {
  const flat = path.join(output, 'pmtiles-summary-flat.pmtiles');
  const leaves = path.join(output, 'pmtiles-summary-leaves.pmtiles');
  await writeFixturePmtiles(flat);
  await writeFixturePmtiles(leaves, { leafSize: 3 });
  const plain = new PmtilesArchive(fileSource(flat));
  const split = new PmtilesArchive(fileSource(leaves));
  await plain.open(); await split.open();
  for (const tile of fixtureTiles()) {
    const expected = Buffer.from(await plain.getTile(fixture.zoom, tile.x, tile.y));
    assert.deepEqual(Buffer.from(await split.getTile(fixture.zoom, tile.x, tile.y)), expected, `тайл ${tile.x}/${tile.y}`);
  }
  assert.equal(split.maxZoom, fixture.zoom);
});
