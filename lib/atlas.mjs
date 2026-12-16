import path from 'node:path';
import fs from 'node:fs/promises';
import { PmtilesArchive, fileSource } from './pmtiles.mjs';

const MAX_CACHED_TILES = 400;

// Привязка тайловой сетки берётся из метаданных архива: у FICSIT Atlas игровая система координат в сантиметрах,
// а не веб-меркатор, поэтому никаких догадок о происхождении сетки — только grid из самого файла.
function readGrid(metadata) {
  const grid = metadata?.grid;
  if (!grid || !Array.isArray(grid.grid_origin_cm) || !Number.isFinite(grid.cm_per_px_z0) || !grid.levels) {
    throw new Error('В файле нет описания привязки к игровым координатам. Возьмите архив PMTiles из загрузок FICSIT Atlas.');
  }
  const levels = new Map();
  for (const [name, level] of Object.entries(grid.levels)) {
    const zoom = Number(name);
    if (Number.isInteger(zoom) && Number.isFinite(level.cm_per_px)) levels.set(zoom, level.cm_per_px);
  }
  if (!levels.size) throw new Error('В описании привязки нет ни одного уровня тайлов.');
  return {
    origin: { x: grid.grid_origin_cm[0], y: grid.grid_origin_cm[1] },
    tilePx: Number(grid.tile_px) || 512,
    cmPerPxZ0: Number(grid.cm_per_px_z0),
    cmPerPx: levels,
    zooms: [...levels.keys()].sort((a, b) => a - b),
    border: Array.isArray(grid.border_cm) ? { west: grid.border_cm[0], north: grid.border_cm[1], east: grid.border_cm[2], south: grid.border_cm[3] } : null,
  };
}

export class AtlasBasemap {
  constructor(archive, grid, info) {
    this.archive = archive;
    this.grid = grid;
    this.info = info;
    this.cache = new Map();
  }

  static async open(filePath) {
    const resolved = path.resolve(filePath);
    if (path.extname(resolved).toLowerCase() !== '.pmtiles') throw new Error('Подложка — файл PMTiles с расширением .pmtiles.');
    const stat = await fs.stat(resolved).catch(() => null);
    if (!stat?.isFile()) throw new Error('Файл подложки не найден.');
    const archive = new PmtilesArchive(fileSource(resolved));
    try {
      const summary = await archive.open();
      const metadata = await archive.metadata();
      const grid = readGrid(metadata);
      const levels = grid.zooms.filter(zoom => zoom >= archive.minZoom && zoom <= archive.maxZoom);
      if (!levels.length) throw new Error('Уровни тайлов в архиве не совпадают с описанием привязки.');
      return new AtlasBasemap(archive, { ...grid, levels, path: resolved, bytes: stat.size }, {
        name: metadata.name || path.basename(resolved),
        description: metadata.description || '',
        attribution: metadata.attribution || 'Map rendered by FICSIT Atlas (https://ficsit-atlas.com)',
        version: metadata.version || '',
        format: summary.tileType,
        tileBytes: Math.round((archive.dataLength || 0) / Math.max(1, summary.addressedTiles || 1)),
      });
    } catch (error) { await archive.close(); throw error; }
  }

  tileSpan(zoom) { return this.cmPerPx(zoom) * this.grid.tilePx; }
  cmPerPx(zoom) { return this.grid.cmPerPx.get(zoom) ?? this.grid.cmPerPxZ0; }

  tileOf(x, y, zoom) {
    const span = this.tileSpan(zoom);
    return {
      x: Math.floor((x - this.grid.origin.x) / span),
      y: Math.floor((y - this.grid.origin.y) / span),
    };
  }

  tileRect(zoom, x, y) {
    const span = this.tileSpan(zoom);
    const west = this.grid.origin.x + x * span, north = this.grid.origin.y + y * span;
    return { west, north, east: west + span, south: north + span };
  }

  // Сколько тайлов высшего уровня покрывает прямоугольник вида, и с каким шагом их взять, чтобы уложиться в бюджет.
  plan(rect, budget) {
    const zoom = this.grid.levels.at(-1), span = this.tileSpan(zoom);
    const across = Math.max(1, 1 << zoom);
    const first = this.tileOf(rect.west, rect.north, zoom);
    const last = this.tileOf(rect.east, rect.south, zoom);
    const columns = Math.min(last.x, across - 1) - Math.max(first.x, 0) + 1;
    const rows = Math.min(last.y, across - 1) - Math.max(first.y, 0) + 1;
    if (columns <= 0 || rows <= 0) return { zoom, stride: 1, needed: 0, exact: true };
    const needed = columns * rows;
    const stride = Math.max(1, Math.ceil(Math.sqrt(needed / Math.max(1, budget))));
    return { zoom, stride, needed, exact: stride === 1, columns, rows };
  }

  async tile(zoom, x, y) {
    const across = 1 << zoom;
    if (x < 0 || y < 0 || x >= across || y >= across) return null;
    const key = `${zoom}/${x}/${y}`;
    const cached = this.cache.get(key);
    if (cached) { this.cache.delete(key); this.cache.set(key, cached); return cached; }
    const bytes = await this.archive.getTile(zoom, x, y);
    if (!bytes) return null;
    if (this.cache.size >= MAX_CACHED_TILES) this.cache.delete(this.cache.keys().next().value);
    this.cache.set(key, bytes);
    return bytes;
  }

  async close() { this.cache.clear(); await this.archive.close(); }
}
