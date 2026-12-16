import fs from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import { tileIdFromZxy } from '../lib/pmtiles.mjs';

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(bytes) {
  let c = -1;
  for (const byte of bytes) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function chunk(type, data) {
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const length = Buffer.allocUnsafe(4);
  length.writeUInt32BE(data.length);
  const crc = Buffer.allocUnsafe(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}

// PNG только для тестовой подложки: Node не читает AVIF, а Chromium без внешних зависимостей рисует PNG.
export function solidPng(size, [red, green, blue]) {
  const row = Buffer.alloc(1 + size * 4);
  for (let x = 0; x < size; x += 1) { row[1 + x * 4] = red; row[2 + x * 4] = green; row[3 + x * 4] = blue; row[4 + x * 4] = 255; }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(Buffer.concat(Array.from({ length: size }, () => row)))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function varint(value) {
  const bytes = [];
  do { const byte = value % 128; value = Math.floor(value / 128); bytes.push(value ? byte | 0x80 : byte); } while (value);
  return Buffer.from(bytes);
}

function encodeDirectory(entries) {
  const ids = [];
  let last = 0, previousEnd = 0;
  for (const entry of entries) { ids.push(varint(entry.tileId - last)); last = entry.tileId; }
  const offsets = entries.map((entry, index) => {
    const value = index > 0 && entry.offset === previousEnd ? 0 : entry.offset + 1;
    previousEnd = entry.offset + entry.length;
    return varint(value);
  });
  return Buffer.concat([
    varint(entries.length),
    ...ids,
    ...entries.map(entry => varint(entry.run)),
    ...entries.map(entry => varint(entry.length)),
    ...offsets,
  ]);
}

const GZIP = 2, NONE = 1, PNG = 2;

// leafSize > 0 прячет часть каталога в листья — именно так устроен настоящий архив FICSIT Atlas.
export function buildPmtiles({ tiles, zoom, metadata, leafSize = 0 }) {
  const entries = [], blobs = [];
  let end = 0;
  for (const tile of tiles) {
    entries.push({ tileId: tileIdFromZxy(zoom, tile.x, tile.y), offset: end, length: tile.data.length, run: 1 });
    blobs.push(tile.data);
    end += tile.data.length;
  }
  entries.sort((a, b) => a.tileId - b.tileId);
  const meta = zlib.gzipSync(Buffer.from(JSON.stringify(metadata), 'utf8'));
  const groups = [];
  for (let index = 0; index < entries.length; index += Math.max(1, leafSize || entries.length)) groups.push(entries.slice(index, index + Math.max(1, leafSize || entries.length)));
  const leaves = leafSize > 0 ? groups.map(group => zlib.gzipSync(encodeDirectory(group))) : [];
  let leafOffset = 0;
  const rootEntries = leafSize > 0
    ? leaves.map((leaf, index) => { const entry = { tileId: groups[index][0].tileId, offset: leafOffset, length: leaf.length, run: 0 }; leafOffset += leaf.length; return entry; })
    : entries;
  const root = zlib.gzipSync(encodeDirectory(rootEntries));
  const leafSection = 127 + root.length + meta.length;
  const dataOffset = leafSection + leafOffset;
  const header = Buffer.alloc(127);
  Buffer.from('PMTiles').copy(header, 0);
  header[7] = 3;
  header.writeBigUInt64LE(127n, 8);
  header.writeBigUInt64LE(BigInt(root.length), 16);
  header.writeBigUInt64LE(BigInt(127 + root.length), 24);
  header.writeBigUInt64LE(BigInt(meta.length), 32);
  header.writeBigUInt64LE(BigInt(leafSize > 0 ? leafSection : 0), 40);
  header.writeBigUInt64LE(BigInt(leafOffset), 48);
  header.writeBigUInt64LE(BigInt(dataOffset), 56);
  header.writeBigUInt64LE(BigInt(end), 64);
  header.writeBigUInt64LE(BigInt(tiles.length), 72);
  header.writeBigUInt64LE(BigInt(entries.length), 80);
  header.writeBigUInt64LE(BigInt(tiles.length), 88);
  header[96] = 1;
  header[97] = GZIP;
  header[98] = NONE;
  header[99] = PNG;
  header[100] = zoom;
  header[101] = zoom;
  return Buffer.concat([header, root, meta, ...leaves, ...blobs]);
}

// Сетка 4×4 тайла по 256 пикселей, шаг тайла — 65 536 см: уровень 2 даёт 256 см/пиксель при 1024 см/пиксель на нулевом.
export const fixture = { zoom: 2, tilePx: 256, cmPerPxZ0: 1024, origin: { x: 0, y: 0 }, span: 65536 };
// Вид редактора без построек — квадрат 100 000 см с центром в нуле: подложка с шагом 25 000 см вписывается в него целиком.
export const viewport = { zoom: 2, tilePx: 250, cmPerPxZ0: 400, origin: { x: -50000, y: -50000 }, span: 25000 };
export const fixtureColor = (x, y) => [x * 60 + 11, y * 60 + 17, 128];

export function fixtureTiles(grid = fixture) {
  const tiles = [], across = 2 ** grid.zoom;
  for (let x = 0; x < across; x += 1) for (let y = 0; y < across; y += 1) {
    // Последний тайл остаётся пустым: по нему проверяется, что отсутствие тайла не притягивает соседний.
    if (x === across - 1 && y === across - 1) continue;
    tiles.push({ x, y, data: solidPng(grid.tilePx, fixtureColor(x, y)) });
  }
  return tiles;
}

export function fixtureMetadata(grid = fixture) {
  const { zoom, tilePx, cmPerPxZ0, origin } = grid;
  const side = 2 ** zoom * tilePx * (cmPerPxZ0 / 2 ** zoom);
  return {
    name: 'Тестовая подложка',
    attribution: 'Map rendered by FICSIT Atlas (https://ficsit-atlas.com)',
    version: '1.0.0',
    type: 'baselayer',
    grid: {
      tile_px: tilePx,
      grid_origin_cm: [origin.x, origin.y],
      cm_per_px_z0: cmPerPxZ0,
      coordinate_system: 'Satisfactory world coordinates in centimetres',
      border_cm: [origin.x, origin.y, origin.x + side, origin.y + side],
      levels: { [zoom]: { cm_per_px: cmPerPxZ0 / 2 ** zoom, grid_tiles_across: 2 ** zoom } },
    },
  };
}

export async function writeFixturePmtiles(target, { grid = fixture, leafSize = 0 } = {}) {
  const buffer = buildPmtiles({ tiles: fixtureTiles(grid), zoom: grid.zoom, metadata: fixtureMetadata(grid), leafSize });
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, buffer);
  return { path: target, buffer, bytes: buffer.length };
}
