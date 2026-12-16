import fs from 'node:fs/promises';
import zlib from 'node:zlib';

// PMTiles v3: https://github.com/protomaps/PMTiles/blob/main/spec/v3/spec.md
const MAGIC = 'PMTiles';
const COMPRESSIONS = { 0: 'unknown', 1: 'none', 2: 'gzip', 3: 'brotli', 4: 'zstd' };
const TILE_TYPES = { 0: 'unknown', 1: 'mvt', 2: 'png', 3: 'jpeg', 4: 'webp', 5: 'avif', 6: 'mvt-proto' };
// Корневой каталог по спецификации умещается вместе с заголовком в 16384 байта.
const INITIAL_BYTES = 16384;

function decompress(bytes, code) {
  const name = COMPRESSIONS[code];
  if (name === 'none') return bytes;
  if (name === 'gzip') return new Uint8Array(zlib.gunzipSync(bytes));
  if (name === 'brotli') return new Uint8Array(zlib.brotliDecompressSync(bytes));
  throw new Error(`PMTiles: сжатие ${name} не поддерживается.`);
}

function readVarint(view, position) {
  let value = 0, scale = 1, offset = position, byte;
  do {
    if (offset >= view.byteLength) throw new Error('PMTiles: каталог оборван.');
    byte = view.getUint8(offset); offset += 1;
    value += (byte & 0x7f) * scale; scale *= 128;
  } while (byte & 0x80);
  return { value, position: offset };
}

// TileID — сквозной нумератор пирамиды: уровень z занимает 4^z идентов, внутри уровня точка (x, y) кодиется кривой Гильберта.
function hilbertIndex(side, x, y) {
  let d = 0;
  for (let s = side >> 1; s > 0; s >>= 1) {
    const rx = (x & s) > 0 ? 1 : 0, ry = (y & s) > 0 ? 1 : 0;
    d += s * s * ((3 * rx) ^ ry);
    if (!ry) { if (rx) { x = side - 1 - x; y = side - 1 - y; } const swap = x; x = y; y = swap; }
  }
  return d;
}

function hilbertPoint(side, d) {
  let x = 0, y = 0;
  for (let s = 1; s < side; s <<= 1) {
    const rx = (d & 2) > 0 ? 1 : 0, ry = ((d & 1) ^ rx) > 0 ? 1 : 0;
    if (!ry) { if (rx) { x = s - 1 - x; y = s - 1 - y; } const swap = x; x = y; y = swap; }
    x += s * rx; y += s * ry; d = Math.floor(d / 4);
  }
  return { x, y };
}

export function tileIdFromZxy(z, x, y) {
  const side = 1 << z;
  if (!Number.isInteger(z) || z < 0 || z > 15) throw new Error('Недопустимый уровень тайловой пирамиды.');
  if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 || x >= side || y >= side) throw new Error('Тайл вне сетки уровня.');
  let acc = 0;
  for (let level = 0; level < z; level += 1) acc += (1 << level) ** 2;
  return acc + hilbertIndex(side, x, y);
}

export function zxyFromTileId(tileId) {
  let acc = 0;
  for (let z = 0; z <= 15; z += 1) {
    const count = (1 << z) ** 2;
    if (acc + count > tileId) { const { x, y } = hilbertPoint(1 << z, tileId - acc); return { z, x, y }; }
    acc += count;
  }
  throw new Error('TileID вне поддерживаемого диапазона.');
}

function decodeDirectory(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const header = readVarint(view, 0);
  const entries = [];
  let lastId = 0, position = header.position;
  for (let i = 0; i < header.value; i += 1) {
    const delta = readVarint(view, position);
    position = delta.position; lastId += delta.value;
    entries.push({ tileId: lastId });
  }
  for (const entry of entries) { const run = readVarint(view, position); position = run.position; entry.run = run.value; }
  for (const entry of entries) { const length = readVarint(view, position); position = length.position; entry.length = length.value; }
  for (let i = 0; i < entries.length; i += 1) {
    const raw = readVarint(view, position); position = raw.position;
    entries[i].offset = raw.value === 0 && i > 0 ? entries[i - 1].offset + entries[i - 1].length : raw.value - 1;
  }
  return entries;
}

function search(entries, tileId) {
  let low = 0, high = entries.length - 1, found = null;
  while (low <= high) {
    const middle = (low + high) >> 1;
    if (entries[middle].tileId <= tileId) { found = entries[middle]; low = middle + 1; } else high = middle - 1;
  }
  return found;
}

export function fileSource(filePath) {
  const opened = fs.open(filePath, 'r');
  return {
    async read(offset, length) {
      const handle = await opened;
      // allocUnsafeSlow: байты уходят в кэш архива и должны пережить следующие чтения, а пул Node переиспользуется.
      const target = Buffer.allocUnsafeSlow(length);
      const { bytesRead } = await handle.read(target, 0, length, offset);
      return new Uint8Array(target.buffer, 0, bytesRead);
    },
    close: async () => { (await opened).close(); },
  };
}

export class PmtilesArchive {
  constructor(source) {
    this.source = source;
    this.leaves = new Map();
  }
  static forFile(filePath) { return new PmtilesArchive(fileSource(filePath)); }

  async open() {
    const initial = await this.source.read(0, INITIAL_BYTES);
    const view = new DataView(initial.buffer, initial.byteOffset, initial.byteLength);
    if (Buffer.from(initial.slice(0, 7)).toString() !== MAGIC) throw new Error('Это не PMTiles: отсутствует сигнатура.');
    if (view.getUint8(7) !== 3) throw new Error('Поддерживаются только архивы PMTiles версии 3.');
    const u64 = offset => Number(view.getBigUint64(offset, true));
    this.rootOffset = u64(8); this.rootLength = u64(16);
    this.metadataOffset = u64(24); this.metadataLength = u64(32);
    this.leafOffset = u64(40); this.leafLength = u64(48);
    this.dataOffset = u64(56); this.dataLength = u64(64);
    this.addressedTiles = u64(72); this.entryCount = u64(80); this.contentCount = u64(88);
    this.clustered = view.getUint8(96) === 1;
    this.internalCompression = view.getUint8(97);
    this.tileCompression = view.getUint8(98);
    this.tileType = TILE_TYPES[view.getUint8(99)] || 'unknown';
    this.minZoom = view.getUint8(100); this.maxZoom = view.getUint8(101);
    const rootBytes = this.rootOffset + this.rootLength <= initial.byteLength
      ? initial.subarray(this.rootOffset, this.rootOffset + this.rootLength)
      : await this.source.read(this.rootOffset, this.rootLength);
    this.root = decodeDirectory(decompress(rootBytes, this.internalCompression));
    if (!this.root.length) throw new Error('В архиве пустой корневой каталог.');
    return this.summary();
  }

  summary() {
    return {
      tileType: this.tileType, minZoom: this.minZoom, maxZoom: this.maxZoom,
      addressedTiles: this.addressedTiles, clustered: this.clustered,
      compression: COMPRESSIONS[this.tileCompression], bytes: this.dataOffset + this.dataLength,
    };
  }

  async metadata() {
    if (this.cachedMetadata) return this.cachedMetadata;
    const raw = await this.source.read(this.metadataOffset, this.metadataLength);
    this.cachedMetadata = JSON.parse(Buffer.from(decompress(raw, this.internalCompression)).toString('utf8'));
    return this.cachedMetadata;
  }

  async #directoryEntries(entry) {
    const found = this.leaves.get(entry.offset);
    if (found) return found;
    const raw = await this.source.read(this.leafOffset + entry.offset, entry.length);
    const entries = decodeDirectory(decompress(raw, this.internalCompression));
    if (this.leaves.size > 16) this.leaves.clear();
    this.leaves.set(entry.offset, entries);
    return entries;
  }

  async getTile(z, x, y) {
    const tileId = tileIdFromZxy(z, x, y);
    let entry = search(this.root, tileId);
    if (entry && entry.run === 0) {
      const leaf = search(await this.#directoryEntries(entry), tileId);
      entry = leaf;
    }
    if (!entry || !entry.run || tileId >= entry.tileId + entry.run) return null;
    const raw = await this.source.read(this.dataOffset + entry.offset, entry.length);
    return decompress(raw, this.tileCompression);
  }

  async close() { await this.source.close?.(); }
}
