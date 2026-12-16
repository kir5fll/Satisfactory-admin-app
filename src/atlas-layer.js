const MAX_BITMAPS = 140;
const IN_FLIGHT = 6;
const MAX_MISSING = 4000;

// Слой рисует подложку FICSIT Atlas по привязке из самого архива: тайл (x, y) накрывает квадрат
// span × span игровых сантиметров, ось Y смотрит на юг. Бюджет ограничивает число тайлов кадра —
// широкий вид берётся с шагом и растягивается на покрытую область, поэтому карта закрашена целиком.
export function createAtlasLayer({ grid, format, fetchTile, budget = 40, onRepaint }) {
  const bitmaps = new Map(), pending = new Set(), missing = new Set();
  let queue = [], running = 0, disposed = false, wanted = new Set();
  const level = grid.levels.at(-1);

  function plan(rect) {
    const first = { x: Math.floor((rect.west - grid.origin.x) / level.span), y: Math.floor((rect.north - grid.origin.y) / level.span) };
    const last = { x: Math.floor((rect.east - grid.origin.x) / level.span), y: Math.floor((rect.south - grid.origin.y) / level.span) };
    const x0 = Math.max(0, first.x), y0 = Math.max(0, first.y);
    const x1 = Math.min(level.across - 1, last.x), y1 = Math.min(level.across - 1, last.y);
    const columns = x1 - x0 + 1, rows = y1 - y0 + 1;
    if (columns <= 0 || rows <= 0) return { zoom: level.zoom, span: level.span, stride: 1, tiles: [] };
    const stride = Math.max(1, Math.ceil(Math.sqrt((columns * rows) / budget)));
    const tiles = [];
    for (let y = y0; y <= y1; y += stride) for (let x = x0; x <= x1; x += stride) tiles.push({ x, y });
    // Центр кадра интереснее края: тайлы из середины приходят первыми, и вид перестаёт быть пустым раньше.
    const middle = { x: (rect.west + rect.east) / 2, y: (rect.north + rect.south) / 2 };
    const distance = tile => (grid.origin.x + (tile.x + .5) * level.span - middle) ** 2 + (grid.origin.y + (tile.y + .5) * level.span - middle) ** 2;
    tiles.sort((a, b) => distance(a) - distance(b));
    return { zoom: level.zoom, span: level.span, stride, tiles };
  }

  function forget(key) {
    if (missing.size > MAX_MISSING) missing.clear();
    missing.add(key);
  }

  function pump() {
    while (running < IN_FLIGHT && queue.length) {
      const { zoom, tile, key } = queue.shift();
      // Быстрая прокрутка оставляет в очереди тайлы уже ушедшего кадра — тащить их с диска смысла нет.
      if (!wanted.has(key)) { pending.delete(key); continue; }
      running += 1;
      load(zoom, tile, key).catch(() => forget(key));
    }
  }

  async function load(zoom, tile, key) {
    try {
      const bytes = await fetchTile(zoom, tile.x, tile.y);
      if (disposed) return;
      if (!bytes) forget(key);
      else remember(key, await createImageBitmap(new Blob([bytes], { type: `image/${format || 'avif'}` })));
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
    const next = plan(rect);
    wanted = new Set();
    for (const tile of next.tiles) {
      const key = `${next.zoom}/${tile.x}/${tile.y}`;
      wanted.add(key);
      if (bitmaps.has(key)) { const bitmap = bitmaps.get(key); bitmaps.delete(key); bitmaps.set(key, bitmap); }
      else if (!pending.has(key) && !missing.has(key)) { pending.add(key); queue.push({ zoom: next.zoom, tile, key }); }
    }
    pump();
    return next;
  }

  function draw(context, { zoom, span, stride, tiles }, { x, y, scale }) {
    const side = span * stride * scale;
    if (side < 1) return 0;
    let painted = 0;
    for (const tile of tiles) {
      const bitmap = bitmaps.get(`${zoom}/${tile.x}/${tile.y}`);
      if (!bitmap) continue;
      context.drawImage(bitmap, x(grid.origin.x + tile.x * span), y(grid.origin.y + tile.y * span), side, side);
      painted += 1;
    }
    return painted;
  }

  function dispose() {
    disposed = true;
    queue = [];
    for (const bitmap of bitmaps.values()) bitmap.close();
    bitmaps.clear();
    pending.clear();
  }

  return { plan, update, draw, dispose };
}
