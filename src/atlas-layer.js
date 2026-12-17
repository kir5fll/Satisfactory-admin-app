const MAX_BITMAPS = 140;
const IN_FLIGHT = 12;
const MAX_MISSING = 4000;
const OVERVIEW_PX = 2048;
const DIRECT_LIMIT = 144;

// Слой рисует подложку FICSIT Atlas по привязке из самого архива: тайл (x, y) накрывает квадрат
// span × span игровых сантиметров, ось Y смотрит на юг. Широкий вид берётся из обзорного холста,
// который собирается в фоне из всех тайлов архива; близкий вид — из тайлов в настоящем размере.
export function createAtlasLayer({ grid, format, fetchTile, budget = 40, onRepaint, onProgress }) {
  const bitmaps = new Map(), pending = new Set(), missing = new Set(), processed = new Set();
  let queue = [], overviewQueue = [], running = 0, disposed = false, wanted = new Set();
  let overview = null, overviewContext = null, overviewComplete = false, reported = -1;
  let view = null, centre = null;
  const level = grid.levels.at(-1);
  const across = level.across;
  const cell = OVERVIEW_PX / across;
  onProgress?.(0);

  function plan(rect) {
    const first = { x: Math.floor((rect.west - grid.origin.x) / level.span), y: Math.floor((rect.north - grid.origin.y) / level.span) };
    const last = { x: Math.floor((rect.east - grid.origin.x) / level.span), y: Math.floor((rect.south - grid.origin.y) / level.span) };
    const x0 = Math.max(0, first.x), y0 = Math.max(0, first.y);
    const x1 = Math.min(across - 1, last.x), y1 = Math.min(across - 1, last.y);
    const columns = x1 - x0 + 1, rows = y1 - y0 + 1;
    if (columns <= 0 || rows <= 0) return { zoom: level.zoom, span: level.span, stride: 1, tiles: [], wide: false };
    const needed = columns * rows;
    const wide = needed > DIRECT_LIMIT;
    const stride = wide ? Math.max(1, Math.ceil(Math.sqrt(needed / budget))) : 1;
    const tiles = [];
    for (let y = y0; y <= y1; y += stride) for (let x = x0; x <= x1; x += stride) tiles.push({ x, y });
    // Центр кадра интереснее края: тайлы из середины приходят первыми, и вид перестаёт быть пустым раньше.
    const middle = { x: (rect.west + rect.east) / 2, y: (rect.north + rect.south) / 2 };
    const distance = tile => (grid.origin.x + (tile.x + .5) * level.span - middle.x) ** 2 + (grid.origin.y + (tile.y + .5) * level.span - middle.y) ** 2;
    tiles.sort((a, b) => distance(a) - distance(b));
    return { zoom: level.zoom, span: level.span, stride, tiles, wide };
  }

  function forget(key) {
    if (missing.size > MAX_MISSING) missing.clear();
    missing.add(key);
  }

  function sortOverview() {
    const middle = { x: (view.west + view.east) / 2, y: (view.north + view.south) / 2 };
    centre = middle;
    overviewQueue = overviewQueue
      .map(job => ({ job, distance: (grid.origin.x + (job.tile.x + .5) * level.span - middle.x) ** 2 + (grid.origin.y + (job.tile.y + .5) * level.span - middle.y) ** 2 }))
      .sort((a, b) => a.distance - b.distance)
      .map(entry => entry.job);
  }

  function ensureOverview() {
    if (overview) return;
    overview = document.createElement('canvas');
    overview.width = OVERVIEW_PX;
    overview.height = OVERVIEW_PX;
    overviewContext = overview.getContext('2d');
    for (let y = 0; y < across; y += 1) for (let x = 0; x < across; x += 1) overviewQueue.push({ zoom: level.zoom, tile: { x, y }, key: `${level.zoom}/${x}/${y}`, overview: true });
    sortOverview();
  }

  // Обзорный холст хранит мир целиком, поэтому панорама и зум не перекачивают архив: меняется только окно выборки.
  function settle(tile, key, bitmap) {
    if (!overview || processed.has(key)) return;
    processed.add(key);
    if (bitmap) overviewContext.drawImage(bitmap, tile.x * cell, tile.y * cell, cell, cell);
    const percent = Math.floor(processed.size / (across * across) * 100);
    if (percent !== reported) { reported = percent; onProgress?.(percent); }
    if (processed.size === across * across) overviewComplete = true;
  }

  function pump() {
    while (running < IN_FLIGHT && (queue.length || overviewQueue.length)) {
      const job = queue.length ? queue.shift() : overviewQueue.shift();
      // Быстрая прокрутка оставляет в очереди тайлы уже ушедшего кадра — тащить их с диска смысла нет.
      if (!job.overview && !wanted.has(job.key)) { pending.delete(job.key); continue; }
      if (job.overview && processed.has(job.key)) continue;
      running += 1;
      load(job).catch(() => forget(job.key));
    }
  }

  async function load({ zoom, tile, key, overview: forOverview }) {
    try {
      const bytes = await fetchTile(zoom, tile.x, tile.y);
      if (disposed) return;
      if (!bytes) {
        forget(key);
        if (forOverview) settle(tile, key, null);
        return;
      }
      // Обзорной ячейке нужны единицы пикселей: полный кадр пригодится только близкому виду.
      const size = forOverview ? { resizeWidth: Math.max(1, Math.round(cell)), resizeHeight: Math.max(1, Math.round(cell)) } : undefined;
      const bitmap = await createImageBitmap(new Blob([bytes], { type: `image/${format || 'avif'}` }), size);
      if (disposed) { bitmap.close(); return; }
      if (forOverview) { settle(tile, key, bitmap); bitmap.close(); }
      else { remember(key, bitmap); settle(tile, key, bitmap); }
    } finally {
      pending.delete(key);
      running -= 1;
      pump();
      if (!disposed) onRepaint?.();
    }
  }

  function remember(key, bitmap) {
    if (bitmaps.size >= MAX_BITMAPS) {
      const oldest = bitmaps.keys().next().value;
      bitmaps.get(oldest)?.close();
      bitmaps.delete(oldest);
    }
    bitmaps.set(key, bitmap);
  }

  function update(rect) {
    view = rect;
    const next = plan(rect);
    wanted = new Set();
    if (next.wide) {
      ensureOverview();
      const middle = { x: (rect.west + rect.east) / 2, y: (rect.north + rect.south) / 2 };
      if (!centre || Math.hypot(middle.x - centre.x, middle.y - centre.y) > level.span * 4) sortOverview();
    }
    // Пока обзор не собран, широкий вид подстилается укрупнёнными тайлами, чтобы кадр не был пустым.
    if (!next.wide || !overviewComplete) for (const tile of next.tiles) {
      const key = `${next.zoom}/${tile.x}/${tile.y}`;
      wanted.add(key);
      if (bitmaps.has(key)) { const bitmap = bitmaps.get(key); bitmaps.delete(key); bitmaps.set(key, bitmap); }
      else if (!pending.has(key) && !missing.has(key)) { pending.add(key); queue.push({ zoom: next.zoom, tile, key }); }
    }
    pump();
    return next;
  }

  function draw(context, { zoom, span, stride, tiles, wide }, { x, y, scale }) {
    let painted = 0;
    context.save();
    // За границей архива источник рисует пустоту чёрным: обрезка по border не пускает её в кадр.
    if (grid.border) {
      context.beginPath();
      context.rect(x(grid.border.west), y(grid.border.north), (grid.border.east - grid.border.west) * scale, (grid.border.south - grid.border.north) * scale);
      context.clip();
    }
    if (!wide || !overviewComplete) {
      const side = span * stride * scale;
      if (side >= 1) for (const tile of tiles) {
        const bitmap = bitmaps.get(`${zoom}/${tile.x}/${tile.y}`);
        if (!bitmap) continue;
        context.drawImage(bitmap, x(grid.origin.x + tile.x * span), y(grid.origin.y + tile.y * span), side, side);
        painted += 1;
      }
    }
    if (wide && overview && processed.size) {
      const k = OVERVIEW_PX / (span * across);
      const sx = Math.max(0, (view.west - grid.origin.x) * k), sy = Math.max(0, (view.north - grid.origin.y) * k);
      const ex = Math.min(OVERVIEW_PX, (view.east - grid.origin.x) * k), ey = Math.min(OVERVIEW_PX, (view.south - grid.origin.y) * k);
      if (ex > sx && ey > sy) {
        const west = grid.origin.x + sx / k, north = grid.origin.y + sy / k;
        context.drawImage(overview, sx, sy, ex - sx, ey - sy, x(west), y(north), (ex - sx) / k * scale, (ey - sy) / k * scale);
        painted += 1;
      }
    }
    context.restore();
    return painted;
  }

  function dispose() {
    disposed = true;
    queue = [];
    overviewQueue = [];
    for (const bitmap of bitmaps.values()) bitmap.close();
    bitmaps.clear();
    pending.clear();
    overview = null;
    overviewContext = null;
  }

  return { plan, update, draw, dispose };
}