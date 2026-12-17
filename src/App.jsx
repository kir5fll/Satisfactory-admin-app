import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Activity, ArrowDownToLine, ArrowUpRight, Box, Check, ChevronRight, CircuitBoard, Cpu, Crosshair, FileArchive, FileCog, FolderOpen, Gauge, HardDrive, Layers, LockKeyhole, Map as MapIcon, Minus, Move, Network, Plus, RefreshCw, Search, Server, Settings, ShieldCheck, Terminal, Unlock, Users, X, Zap } from 'lucide-react';
import { invoke } from './bridge.js';
import { createAtlasLayer } from './atlas-layer.js';
import { filterLevels, filterPoints, heightBands, LEVEL_STEPS } from './map-filters.js';

const tabs = [{ id: 'overview', label: 'Пульт сервера', icon: Gauge }, { id: 'saves', label: 'Сохранения', icon: FileArchive }, { id: 'map', label: 'Редактор карты', icon: MapIcon }, { id: 'power', label: 'Энергосеть', icon: Zap }, { id: 'settings', label: 'Подключение', icon: Settings }];
const fmt = n => Number.isFinite(n) ? new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 1 }).format(n) : '—';
// Отметки ниже нуля пишутся математическим минусом: дефис в «-90-84» неотличим от тире между границами пояса.
const mLabel = value => (value < 0 ? '\u2212' : '') + Math.abs(value);
const bandLabel = band => `${mLabel(Math.round(band.from / 100))}–${mLabel(Math.round(band.to / 100))} м`;
const bytes = n => Number.isFinite(n) ? `${fmt(n / 1024 ** 3)} ГБ` : '—';
const short = name => name?.split('.').at(-1)?.replace(/^Build_/, '').replace(/_C$/, '') || 'Объект';
// Статусы приходят из основного процесса вместе с номером шага.
const UPDATE_STATUS = { running: 'выполняется', complete: 'готово', failed: 'сбой' };
const objectsWord = n => n % 10 === 1 && n % 100 !== 11 ? 'объект' : n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 10 || n % 100 >= 20) ? 'объекта' : 'объектов';
const time = value => value ? new Date(value).toLocaleTimeString('ru-RU') : 'не запрашивалось';
const localZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'местный пояс';
// Разница считается по моменту ответа: в неё входит время SSH-запроса, поэтому она и называется ориентировочной.
const clockDifference = (epochMs, checkedAt) => {
  const drift = Math.round((new Date(checkedAt).getTime() - epochMs) / 1000);
  if (!Number.isFinite(drift)) return '';
  return drift === 0 ? 'часы совпадают' : `разница ${drift > 0 ? '+' : '−'}${Math.abs(drift)} c`;
};
const isMapStructure = point => /Foundation|Ramp|Wall|Pillar|Beam|Fence|Roof|Conveyor|Pipeline|RailroadTrack/.test(point.typePath);
const THIN_STRUCTURES = /Wall|Beam|Fence|Conveyor|Pipeline|RailroadTrack/;
const GENERATORS = /Generator/;
const EMPTY_EDGES = [];
// Сорок тайлов на кадр — предел плавной прокрутки; широкий вид берётся с шагом, поэтому покрытие остаётся полным.
const BASEMAP_BUDGET = 40;

// Символ считается один раз при загрузке сохранения: в кадре остаются только арифметика и пути.
// kind: 0 — узел электрооборудования (круг), 1 — генератор (квадрат оранжевый), 2 — прочее (квадрат бирюзовый).
function mapGeometry(points) {
  const structures = [], others = [];
  for (const point of points) {
    const position = point.position;
    if (!position) continue;
    const path = point.typePath || '', heading = point.heading || 0;
    if (isMapStructure(point)) { structures.push({ id: point.id, x: position.x, y: position.y, thin: THIN_STRUCTURES.test(path), cos: Math.cos(heading), sin: Math.sin(heading) }); continue; }
    const power = point.category === 'power';
    others.push({ id: point.id, x: position.x, y: position.y, kind: power ? (GENERATORS.test(path) ? 1 : 0) : 2, cos: Math.cos(heading), sin: Math.sin(heading) });
  }
  return { structures, others };
}

const mark = (path, cx, cy, halfWidth, halfHeight, cosine, sine) => {
  const dx = halfWidth * cosine, dy = halfWidth * sine, ex = -halfHeight * sine, ey = halfHeight * cosine;
  path.moveTo(cx + dx + ex, cy + dy + ey); path.lineTo(cx - dx + ex, cy - dy + ey); path.lineTo(cx - dx - ex, cy - dy - ey); path.lineTo(cx + dx - ex, cy + dy - ey); path.closePath();
};

function Metric({ icon: Icon, title, value, detail, percent, accent }) {
  return <section className={`metric ${accent ? 'accent' : ''}`}><div className="metric-label"><Icon size={16} />{title}</div><div className="metric-value">{value}</div><div className="metric-detail">{detail}</div>{Number.isFinite(percent) && <div className="meter"><span style={{ width: `${Math.min(100, Math.max(0, percent))}%` }} /></div>}</section>;
}

function MapCanvas({ points, objects, edges, selected, onSelect, view, panning, onPan, bounds, zoom, setZoom, setPan, wheel, basemap, onBasemapProgress }) {
  const canvas = useRef(null);
  const projection = useRef(null);
  const drag = useRef(null);
  const repaint = useRef(null);
  const progress = useRef(null);
  progress.current = onBasemapProgress;
  // Слой подложки живёт ровно столько, сколько выбранный архив: смена файла обязана сбросить декодированные тайлы.
  const layer = useMemo(() => (basemap ? createAtlasLayer({
    grid: basemap.grid,
    format: basemap.info?.format,
    budget: BASEMAP_BUDGET,
    fetchTile: (z, x, y) => invoke('basemapTile', { zoom: z, x, y }),
    onRepaint: () => repaint.current?.(),
    onProgress: value => progress.current?.(value),
  }) : null), [basemap]);
  useEffect(() => () => layer?.dispose(), [layer]);
  function flushDrag(gesture) {
    if (gesture.frame !== null) cancelAnimationFrame(gesture.frame);
    gesture.frame = null;
    if (gesture.dx || gesture.dy) onPan(-gesture.dx / gesture.scale, -gesture.dy / gesture.scale);
    gesture.dx = 0; gesture.dy = 0;
  }
  function finishDrag(event) {
    const gesture = drag.current;
    if (gesture?.id !== event.pointerId) return;
    flushDrag(gesture); drag.current = null;
    const element = canvas.current;
    if (element?.hasPointerCapture(event.pointerId)) element.releasePointerCapture(event.pointerId);
  }
  useEffect(() => () => {
    if (drag.current?.frame !== null && drag.current?.frame !== undefined) cancelAnimationFrame(drag.current.frame);
    drag.current = null;
  }, [panning]);
  const queued = useRef(null);
  const state = useRef(null);
  const geometry = useMemo(() => mapGeometry(points), [points]);
  const scene = useMemo(() => {
    const index = new Map(objects.map(object => [object.id, object])), wires = [];
    for (const edge of edges) { const a = index.get(edge.from)?.position, b = index.get(edge.to)?.position; if (a && b) wires.push(a.x, a.y, b.x, b.y); }
    return { index, wires };
  }, [objects, edges]);
  const draw = useCallback(() => {
    const element = canvas.current, snapshot = state.current;
    if (!element || !snapshot) return;
    const rect = element.getBoundingClientRect(), ratio = window.devicePixelRatio || 1;
    const width = Math.max(1, Math.round(rect.width * ratio)), height = Math.max(1, Math.round(rect.height * ratio));
    if (element.width !== width || element.height !== height) { element.width = width; element.height = height; }
    const context = element.getContext('2d');
    context.setTransform(ratio, 0, 0, ratio, 0, 0);
    context.clearRect(0, 0, rect.width, rect.height);
    const [vx, vy, vw, vh] = snapshot.view.split(' ').map(Number);
    const scale = Math.min(rect.width / vw, rect.height / vh), ox = (rect.width - vw * scale) / 2, oy = (rect.height - vh * scale) / 2;
    const x = value => (value - vx) * scale + ox, y = value => (value - vy) * scale + oy;
    projection.current = { scale, ox, oy, vx, vy };
    if (snapshot.layer) {
      // Полосы по краям кадра тоже мир: прямоугольник берётся от границ холста, а не от объявленного вида.
      const west = vx - ox / scale, north = vy - oy / scale;
      const needed = snapshot.layer.update({ west, north, east: west + rect.width / scale, south: north + rect.height / scale });
      // Рельеф остаётся фоном: полупрозрачный слой не спорит с символами построек поверх него.
      context.save(); context.globalAlpha = .85; snapshot.layer.draw(context, needed, { x, y, scale }); context.restore();
    }
    const step = vw / 16, grid = new Path2D();
    for (let gx = Math.floor(vx / step) * step; gx < vx + vw; gx += step) { grid.moveTo(x(gx), 0); grid.lineTo(x(gx), rect.height); }
    for (let gy = Math.floor(vy / step) * step; gy < vy + vh; gy += step) { grid.moveTo(0, y(gy)); grid.lineTo(rect.width, y(gy)); }
    context.strokeStyle = '#36515c'; context.lineWidth = .5; context.stroke(grid);
    const box = Math.max(4, Math.min(20, 800 * scale)) / 2, plain = Math.max(7, Math.min(22, 1000 * scale)) / 2, limit = 24;
    // Skia красит пятьдесят тысяч повёрнутых четырёхугольников десять секунд, а столько же rect() одним путём — пятнадцать миллисекунд.
    // Поворот остаётся только там, где он ещё читается: символ крупнее десяти пикселей, а таких в кадре сотни.
    const rotateStructures = box > 5, rotateOthers = plain > 5;
    const structures = new Path2D(), nodes = new Path2D(), generators = new Path2D(), others = new Path2D();
    for (const item of snapshot.geometry.structures) {
      const px = x(item.x), py = y(item.y);
      if (px < -limit || py < -limit || px > rect.width + limit || py > rect.height + limit) continue;
      const half = item.thin ? 1 : box;
      if (rotateStructures) mark(structures, px, py, box, half, item.cos, item.sin);
      else structures.rect(px - box, py - half, box * 2, half * 2);
    }
    const wires = new Path2D();
    for (let i = 0; i < snapshot.wires.length; i += 4) {
      const ax = x(snapshot.wires[i]), ay = y(snapshot.wires[i + 1]), bx = x(snapshot.wires[i + 2]), by = y(snapshot.wires[i + 3]);
      if ((ax < -limit && bx < -limit) || (ay < -limit && by < -limit) || (ax > rect.width + limit && bx > rect.width + limit) || (ay > rect.height + limit && by > rect.height + limit)) continue;
      wires.moveTo(ax, ay); wires.lineTo(bx, by);
    }
    for (const item of snapshot.geometry.others) {
      const px = x(item.x), py = y(item.y);
      if (px < -limit || py < -limit || px > rect.width + limit || py > rect.height + limit) continue;
      if (!item.kind) { nodes.moveTo(px + 3.5, py); nodes.arc(px, py, 3.5, 0, Math.PI * 2); }
      else if (item.kind === 1) mark(generators, px, py, plain, plain, item.cos, item.sin);
      else if (rotateOthers) mark(others, px, py, plain, plain, item.cos, item.sin);
      else others.rect(px - plain, py - plain, plain * 2, plain * 2);
    }
    context.lineWidth = 1;
    context.strokeStyle = '#e9ad5877'; context.stroke(wires);
    context.fillStyle = '#84b6b533'; context.fill(structures); context.strokeStyle = '#84b6b5'; context.stroke(structures);
    context.fillStyle = '#f5b35e'; context.fill(nodes); context.strokeStyle = '#17242b'; context.stroke(nodes);
    context.fill(generators); context.stroke(generators);
    context.fillStyle = '#84b6b5'; context.fill(others); context.stroke(others);
    const picked = snapshot.index.get(snapshot.selected)?.position;
    if (picked) { context.strokeStyle = '#ffffff'; context.lineWidth = 2; context.beginPath(); context.arc(x(picked.x), y(picked.y), 7, 0, Math.PI * 2); context.stroke(); }
  }, []);
  const paint = useCallback(() => {
    if (queued.current !== null) return;
    queued.current = requestAnimationFrame(() => { queued.current = null; draw(); });
  }, [draw]);
  useEffect(() => {
    state.current = { geometry, wires: scene.wires, index: scene.index, selected, view, bounds, zoom, setZoom, setPan, onPan, layer };
    repaint.current = paint;
    paint();
  });
  useEffect(() => {
    const element = canvas.current, observer = new ResizeObserver(paint);
    observer.observe(element);
    return () => { observer.disconnect(); if (queued.current !== null) cancelAnimationFrame(queued.current); queued.current = null; };
  }, [paint]);
  useEffect(() => {
    const element = canvas.current;
    if (!wheel) return;
    // Слушатель обязан быть не пассивным: в пассивном браузер игнорирует preventDefault, и колесо уехало бы прокручивать страницу.
    function onWheel(event) {
      const snapshot = state.current, p = projection.current;
      if (!snapshot || !p) return;
      event.preventDefault();
      const rect = element.getBoundingClientRect();
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? rect.height : 1;
      const amount = (event.deltaY || event.deltaX) * unit;
      if (event.ctrlKey) return snapshot.onPan(0, amount / p.scale);
      if (event.shiftKey) return snapshot.onPan(amount / p.scale, 0);
      // Тачпад отдаёт горизонтальный жест без deltaY: масштабировать от него странно, поэтому просто сдвигаем карту.
      if (!event.deltaY) return snapshot.onPan(event.deltaX * unit / p.scale, 0);
      const next = Math.max(.5, Math.min(30, snapshot.zoom * Math.exp(-amount * .002)));
      const px = event.clientX - rect.left, py = event.clientY - rect.top;
      const wx = p.vx + (px - p.ox) / p.scale, wy = p.vy + (py - p.oy) / p.scale;
      const vw = snapshot.bounds.w / next, vh = snapshot.bounds.h / next;
      const scale = Math.min(rect.width / vw, rect.height / vh);
      // Мировая точка под курсором остаётся под курсором: сначала нужный начало вида, потом обратно pan той же формулой, что и view.
      const vx = wx - (px - (rect.width - vw * scale) / 2) / scale, vy = wy - (py - (rect.height - vh * scale) / 2) / scale;
      snapshot.setZoom(next);
      snapshot.setPan([vx - snapshot.bounds.x - snapshot.bounds.w * (1 - 1 / next) / 2, vy - snapshot.bounds.y - snapshot.bounds.h * (1 - 1 / next) / 2]);
    }
    element.addEventListener('wheel', onWheel, { passive: false });
    return () => element.removeEventListener('wheel', onWheel);
  }, [wheel]);
  useEffect(() => () => {
    if (drag.current?.frame !== null && drag.current?.frame !== undefined) cancelAnimationFrame(drag.current.frame);
    drag.current = null;
  }, [panning]);
  return <canvas ref={canvas} data-view={view} role="img" aria-label="Карта построек из сохранения, вид сверху. Объект можно выбрать также в списке." onPointerDown={event => {
    if (!panning || event.button !== 0 || !event.isPrimary || !projection.current) return;
    event.preventDefault();
    drag.current = { id: event.pointerId, x: event.clientX, y: event.clientY, scale: projection.current.scale, dx: 0, dy: 0, frame: null };
    // Указатель уже мог быть отпущен или быть синтетическим — захват тогда бросает NotFoundError, а перетаскивание работает и без него.
    try { canvas.current.setPointerCapture(event.pointerId); } catch {}
  }} onPointerMove={event => {
    const gesture = drag.current;
    if (gesture?.id !== event.pointerId) return;
    gesture.dx += event.clientX - gesture.x; gesture.dy += event.clientY - gesture.y;
    gesture.x = event.clientX; gesture.y = event.clientY;
    if (gesture.frame === null) gesture.frame = requestAnimationFrame(() => flushDrag(gesture));
  }} onPointerUp={finishDrag} onPointerCancel={finishDrag} onLostPointerCapture={finishDrag} onClick={event => {
    if (panning) return;
    const p = projection.current, snapshot = state.current; if (!p || !snapshot) return;
    const rect = canvas.current.getBoundingClientRect(), px = event.clientX - rect.left, py = event.clientY - rect.top;
    const box = Math.max(4, Math.min(20, 800 * p.scale)) / 2, plain = Math.max(7, Math.min(22, 1000 * p.scale)) / 2;
    let nearest, distance = 100;
    const pick = (item, halfWidth, halfHeight, radius) => {
      const dx = px - ((item.x - p.vx) * p.scale + p.ox), dy = py - ((item.y - p.vy) * p.scale + p.oy), d = dx * dx + dy * dy;
      const hit = radius ? d <= (radius + 2) ** 2 : Math.abs(dx * item.cos + dy * item.sin) <= halfWidth + 2 && Math.abs(-dx * item.sin + dy * item.cos) <= halfHeight + 2;
      if (hit) { onSelect?.(item.id); return true; }
      if (d < distance) { nearest = item; distance = d; }
      return false;
    };
    const { structures, others } = snapshot.geometry;
    for (let i = others.length - 1; i >= 0; i -= 1) if (pick(others[i], plain, plain, others[i].kind ? 0 : 3.5)) return;
    for (let i = structures.length - 1; i >= 0; i -= 1) if (pick(structures[i], box, structures[i].thin ? 1 : box, 0)) return;
    if (nearest) onSelect?.(nearest.id);
  }} />;
}

function WorldMap({ objects = [], edges = [], selected, onSelect, large = false, basemap, basemapOn, onToggleBasemap, onAttachBasemap, onBasemapSite }) {
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState([0, 0]);
  const [panning, setPanning] = useState(false);
  const [filter, setFilter] = useState('all');
  const [hidden, setHidden] = useState({ wall: false, roof: false, floor: false });
  const [levels, setLevels] = useState({ on: false, step: 600, hidden: [] });
  const [basemapProgress, setBasemapProgress] = useState(0);
  const points = useMemo(() => objects.filter(o => o.position && (filter === 'all' || (filter === 'power' ? o.category === 'power' : o.category !== 'power'))), [objects, filter]);
  const shown = useMemo(() => filterLevels(filterPoints(points, hidden), levels.step, levels.hidden), [points, hidden, levels]);
  const bounds = useMemo(() => {
    let low = Infinity, high = -Infinity, left = Infinity, right = -Infinity;
    for (const point of points) { const position = point.position; if (!position) continue; if (position.x < low) low = position.x; if (position.x > high) high = position.x; if (position.y < left) left = position.y; if (position.y > right) right = position.y; }
    if (!Number.isFinite(low)) return { x: -50000, y: -50000, w: 100000, h: 100000 };
    const w = Math.max(10000, high - low), h = Math.max(10000, right - left), size = Math.max(w, h) * 1.16;
    return { x: low + w / 2 - size / 2, y: left + h / 2 - size / 2, w: size, h: size };
  }, [points]);
  const view = `${bounds.x + bounds.w * (1 - 1 / zoom) / 2 + pan[0]} ${bounds.y + bounds.h * (1 - 1 / zoom) / 2 + pan[1]} ${bounds.w / zoom} ${bounds.h / zoom}`;
  // Прямоугольник кадра нужен и для высотной лестницы: уровни считаются по тому, что видно, а не по всей карте.
  // Квант в 20 м держит пересчёт лестницы на паузе между кадрами перетаскивания: 58 тысяч точек сканируются не каждый кадр.
  const [vx, vy, vw, vh] = view.split(' ').map(value => Math.round(Number(value) / 2000));
  const bands = useMemo(() => levels.on ? heightBands(points, { x: vx * 2000, y: vy * 2000, w: vw * 2000, h: vh * 2000 }, levels.step) : [], [levels.on, levels.step, points, vx, vy, vw, vh]);
  // На обзоре всей карты уровней больше, чем помещается в строку: показываем самые населённые, порядок остаётся сверху вниз.
  const shownBands = bands.length > 24 ? [...bands].sort((a, b) => b.count - a.count).slice(0, 24).sort((a, b) => b.index - a.index) : bands;
  const layer = large && basemapOn && basemap?.grid ? basemap : null;
  return <div className={`world-map ${large ? 'large' : ''} ${panning ? 'panning' : ''}`}>
    <div className="map-stage">
    <div className="map-caption"><span><span className="live-dot orange" />КООРДИНАТЫ СОХРАНЕНИЯ</span><span className="map-count">{fmt(shown.length)} {objectsWord(shown.length)}{shown.length !== points.length && ` · скрыто ${fmt(points.length - shown.length)}`}</span></div>
    <MapCanvas points={shown} objects={objects} edges={filter === 'buildings' ? EMPTY_EDGES : edges} selected={selected} onSelect={onSelect} view={view} panning={panning} onPan={(dx, dy) => setPan(([x, y]) => [x + dx, y + dy])} bounds={bounds} zoom={zoom} setZoom={setZoom} setPan={setPan} wheel={large} basemap={layer} onBasemapProgress={setBasemapProgress} />
    {!points.length && <div className="map-empty">Откройте сохранение, чтобы увидеть постройки</div>}
    <div className="map-bottom"><div className="map-legend"><span><i />Постройки</span><span><i className="power" />Электрооборудование</span></div>{large && basemapOn && basemap?.grid && basemapProgress < 100 && <span className="basemap-progress">Рельеф {basemapProgress}%</span>}<span>{panning ? 'Перемещение · удерживайте левую кнопку мыши' : large ? 'Колесо — зум · Ctrl/Shift + колесо — сдвиг' : 'Условные обозначения · вид сверху'}</span></div>
    <div className="map-tools"><button aria-label="Увеличить карту" onClick={() => setZoom(z => Math.min(30, z * 1.5))}><Plus size={17} /></button><button aria-label="Уменьшить карту" onClick={() => setZoom(z => Math.max(.5, z / 1.5))}><Minus size={17} /></button><button aria-label="Показать всю карту" onClick={() => { setZoom(1); setPan([0, 0]); }}><Move size={16} /></button><button aria-label="Перемещать карту мышью" title="Перемещать карту левой кнопкой мыши" aria-pressed={panning} onClick={() => setPanning(value => !value)}><Crosshair size={16} /></button>{large && basemap?.available && <button aria-label="Подложка FICSIT Atlas" title="Рельеф из архива PMTiles под схемой построек" aria-pressed={basemapOn} disabled={!basemap.grid} onClick={onToggleBasemap}><Layers size={16} /></button>}</div>
    </div>
    {large && <div className="map-controls"><div className="map-controls-row"><label className="map-filter">Слой<select aria-label="Слой карты" value={filter} onChange={e => { setFilter(e.target.value); setPan([0, 0]); }}><option value="all">Все постройки</option><option value="power">Электрооборудование</option><option value="buildings">Остальные постройки</option></select></label><span className="map-layers"><span>Скрыть</span>{[['wall', 'Стены'], ['roof', 'Крыши'], ['floor', 'Пол']].map(([key, label]) => <label key={key}><input type="checkbox" aria-label={`Скрыть ${label.toLowerCase()}`} checked={hidden[key]} onChange={e => setHidden(value => ({ ...value, [key]: e.target.checked }))} />{label}</label>)}</span><span className="map-divider" /><label className="map-levels-toggle"><input type="checkbox" aria-label="Показывать постройки по уровням" checked={levels.on} onChange={e => setLevels(value => ({ ...value, on: e.target.checked, hidden: [] }))} />По уровням</label>{levels.on && <select aria-label="Шаг уровня" value={levels.step} onChange={e => setLevels(value => ({ ...value, step: Number(e.target.value), hidden: [] }))}>{LEVEL_STEPS.map(step => <option key={step} value={step}>{step / 100} м</option>)}</select>}{levels.on && <button type="button" className="map-levels-hide" disabled={!bands.length || levels.hidden.length === bands.length} onClick={() => setLevels(value => ({ ...value, hidden: bands.map(band => band.index) }))}>скрыть все</button>}{levels.on && <button type="button" className="map-levels-reset" disabled={!levels.hidden.length} onClick={() => setLevels(value => ({ ...value, hidden: [] }))}>показать все</button>}</div>{levels.on && <div className="map-levels">{!bands.length && <span className="map-levels-note">в кадре нет построек с отметкой высоты</span>}{shownBands.map(band => { const off = levels.hidden.includes(band.index); return <button type="button" key={band.index} className={`level-chip ${off ? 'off' : ''}`} aria-pressed={!off} aria-label={`${off ? 'Показать' : 'Скрыть'} уровень ${bandLabel(band)}`} onClick={() => setLevels(value => ({ ...value, hidden: off ? value.hidden.filter(index => index !== band.index) : [...value.hidden, band.index] }))}>{bandLabel(band)} · {fmt(band.count)}</button>; })}{bands.length > shownBands.length && <span className="map-levels-note">показаны {shownBands.length} самых населённых уровня из {bands.length}</span>}</div>}</div>}
  </div>;
}

export default function App() {
  const [tab, setTab] = useState('overview');
  const [profile, setProfile] = useState(null);
  const [save, setSave] = useState(null);
  const [status, setStatus] = useState(null);
  const [game, setGame] = useState(null);
  const [sessions, setSessions] = useState([]);
  const [busy, setBusy] = useState('');
  const [toast, setToast] = useState(null);
  const [logs, setLogs] = useState([]);
  const [confirm, setConfirm] = useState(null);
  const [players, setPlayers] = useState(4);
  const [search, setSearch] = useState('');
  const [selected, setSelected] = useState(null);
  const [object, setObject] = useState(null);
  const [position, setPosition] = useState({});
  const [properties, setProperties] = useState({});
  const [fingerprint, setFingerprint] = useState('');
  const [editorMode, setEditorMode] = useState('objects');
  const [page, setPage] = useState(0);
  const [pageData, setPageData] = useState({ items: [], total: 0 });
  const [basemap, setBasemap] = useState(null);
  const [basemapOn, setBasemapOn] = useState(true);
  const [autoPoll, setAutoPoll] = useState(null);
  const [update, setUpdate] = useState(null);
  const [ready, setReady] = useState(false);
  const busyRef = useRef(false);
  const pollingRef = useRef(false);
  const pollKickedFor = useRef('');
  const log = (message, error = false) => setLogs(items => [{ message, error, at: new Date().toLocaleTimeString('ru-RU') }, ...items].slice(0, 50));
  async function run(label, action) {
    setBusy(label); setToast(null); busyRef.current = true;
    try { const result = await action(); return result; }
    catch (error) { setToast({ error: true, message: error.message }); log(error.message, true); }
    finally { setBusy(''); busyRef.current = false; }
  }
  function success(message) { setToast({ message }); log(message); }
  async function load(method, args) { const result = await invoke(method, args); if (result) { setSave(result); setSelected(null); setObject(null); setPage(0); success(`Открыто сохранение ${result.header.sessionName}. Оригинал не изменён.`); } return result; }
  // Шаги обновления приходят из основного процесса по одному: интерфейс показывает только то, что уже случилось.
  function trackProgress(value) {
    const tail = String(value.output || '').trim().split('\n').filter(Boolean).at(-1) || '';
    log(`${value.command || `Шаг ${value.step + 1}`}: ${value.status}${tail ? ' · ' + tail.slice(0, 120) : ''}`, value.status === 'failed');
    setUpdate(current => current && ({ ...current, running: value.status === 'running' ? value.step : null, steps: current.steps.map((step, index) => index === value.step ? { ...step, status: value.status, output: tail.slice(0, 300) } : step) }));
  }
  function startUpdate() {
    setUpdate(current => current && ({ ...current, running: null, steps: current.steps.map(step => ({ ...step, status: '', output: '' })) }));
    setConfirm({ kind: 'update', title: 'Обновить сервер?', message: 'Контейнер будет остановлен, образ обновлён и сервер запущен. Игроки будут отключены. Команды идут последовательно: следующая не стартует, пока предыдущая не завершилась.' });
  }
  useEffect(() => { run('Открываю локальное сохранение', async () => { setProfile(await invoke('getSettings')); setBasemap(await invoke('basemapState').catch(() => null)); setUpdate(await invoke('updatePlan').catch(() => null)); await load('loadSample'); }).then(() => setReady(true)); return window.desktop?.onProgress(trackProgress); }, []);
  useEffect(() => {
    if (!save) return;
    let active = true;
    invoke('listObjects', { search, page }).then(result => { if (active) setPageData(result); }).catch(error => { if (active) setToast({ error: true, message: error.message }); });
    return () => { active = false; };
  }, [save, search, page]);
  useEffect(() => {
    let active = true;
    setObject(null);
    if (selected) invoke('getObject', { id: selected }).then(result => { if (active) { setObject(result); setPosition(result.position || {}); setProperties({}); } }).catch(error => { if (active) setToast({ error: true, message: error.message }); });
    return () => { active = false; };
  }, [selected, save]);
  useEffect(() => {
    if (!confirm) return;
    const previous = document.activeElement;
    function trap(event) {
      if (event.key === 'Escape') { setConfirm(null); return; }
      if (event.key !== 'Tab') return;
      const buttons = [...document.querySelectorAll('.modal button:not(:disabled)')];
      const first = buttons[0], last = buttons.at(-1);
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
      if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
    }
    document.addEventListener('keydown', trap);
    return () => { document.removeEventListener('keydown', trap); previous?.focus(); };
  }, [confirm]);
  async function refresh() {
    await run('Запрашиваю сервер', async () => {
      const result = await invoke('status'); setStatus(result); success('Состояние контейнера и ресурсы получены по SSH.');
      try { const api = await invoke('game'); setGame(api.serverGameState); setPlayers(api.serverGameState.playerLimit); }
      catch (error) { log(`SSH доступен, API: ${error.message}`, true); setToast({ error: true, message: `SSH доступен. API: ${error.message}` }); }
    });
  }
  // Значение из файла профиля может быть старше валидации, поэтому период зажимается и здесь.
  const pollPeriod = Math.max(15, Math.min(3600, Math.round(Number(profile?.pollSeconds) || 60)));
  // Автоопрос не спорит с ручным: занята любая из очередей — цикл пропускается, а не ставится в очередь.
  async function autoRefresh() {
    if (busyRef.current || pollingRef.current) return;
    pollingRef.current = true;
    try {
      setStatus(await invoke('status'));
      try { const api = await invoke('game'); setGame(api.serverGameState); }
      catch (error) { log(`Автоопрос: SSH есть, API — ${error.message}`, true); }
      setAutoPoll({ at: new Date().toISOString(), error: '' });
    } catch (error) { setAutoPoll({ at: new Date().toISOString(), error: error.message }); log(`Автоопрос: ${error.message}`, true); }
    finally { pollingRef.current = false; }
  }
  // Как только автоопрос включён, первый запрос идёт сразу: ждать полный период после появления формы бессмысленно.
  // Период в ключ не входит — правка поля в форме не должна плодить запросы к серверу.
  useEffect(() => {
    if (!ready || !profile?.pollEnabled || !profile.host) { pollKickedFor.current = ''; return undefined; }
    if (pollKickedFor.current !== profile.host) { pollKickedFor.current = profile.host; autoRefresh(); }
    const timer = setInterval(autoRefresh, pollPeriod * 1000);
    return () => { clearInterval(timer); };
  }, [ready, profile?.pollEnabled, profile?.host, pollPeriod]);
  async function edit() {
    await run('Изменяю локальную копию', async () => {
      const change = await invoke('editObject', { id: selected, position: object.position ? Object.fromEntries(Object.entries(position).map(([key, value]) => [key, Number(value)])) : undefined, properties });
      // Правка не меняет состав слоя, поэтому пересобираем только слой: полный summary — двадцать мегабайт на каждое нажатие.
      setSave(current => current && ({ ...current, dirty: change.dirty, power: change.power, mapObjects: current.mapObjects.map(point => point.id === change.item?.id ? change.item : point) }));
      success('Изменения внесены в локальную копию. Экспортируйте новый .sav, чтобы сохранить их.');
    });
  }
  async function exportFile(kind) {
    await run('Экспортирую копию', async () => { const result = await invoke(kind); if (result) success(`Новый файл записан: ${result.name}`); });
  }
  // Переключатель в шапке отправляет только одно поле: пароли не возвращаются в интерфейс, остальной профиль остаётся сохранённым.
  async function setReadOnly(value) {
    await run(value ? 'Включаю режим только чтения' : 'Разрешаю операции на сервере', async () => {
      const saved = await invoke('saveSettings', { profile: { readOnly: value } });
      setProfile(saved);
      success(value ? 'Только чтение включено: обновление сервера и правка Game.ini заблокированы.' : 'Запись на сервере разрешена: операции по-прежнему требуют CONFIRM и доверенного отпечатка SSH.');
    });
  }
  async function readContainer() {
    await run('Читаю манифест Compose', async () => {
      const info = await invoke('containerInfo');
      setProfile(value => ({ ...value, container: info.container }));
      success(`Контейнер ${info.container}: сервис ${info.service} из ${info.file}. Сохраните подключение.`);
    });
  }
  async function attachBasemap() {
    await run('Открываю подложку', async () => {
      const result = await invoke('basemapAttach');
      if (result) { setBasemap(result); setBasemapOn(true); success(`Подложка ${result.info.name}: уровень ${result.grid.levels.at(-1).zoom}, ${result.info.format}.`); }
    });
  }
  async function openBasemapSite() { await run('Открываю сайт FICSIT Atlas', () => invoke('basemapSite')); }
  async function findBasemapFile() {
    await run('Ищу подложку FICSIT Atlas', async () => {
      const result = await invoke('basemapFind');
      if (result?.grid) { setBasemap(result); setBasemapOn(true); success(`Подложка ${result.info.name}: уровень ${result.grid.levels.at(-1).zoom}, ${result.info.format}.`); return; }
      setBasemap(await invoke('basemapState'));
      throw new Error('Архив PMTiles не найден ни в папке проекта, ни в загрузках, ни в документах. Скачайте map_16cm.pmtiles на ficsit-atlas.com и укажите файл вручную.');
    });
  }
  const state = status?.state;  const power = save?.power;
  const maxPages = Math.ceil(pageData.total / 60);
  const head = tabs.find(t => t.id === tab);
  const sampleLabel = save?.name || 'Сохранение не открыто';
  const locked = profile?.readOnly !== false || !!profile?.mutationsBlocked;
  const objectList = <><div className="search"><Search size={16} /><input aria-label="Поиск объектов" placeholder="Название, класс или путь объекта…" value={search} onChange={e => { setSearch(e.target.value); setPage(0); }} /></div><div className="object-list">{pageData.items.map(item => <button key={item.id} data-object-id={item.id} className={`object-row ${selected === item.id ? 'selected' : ''}`} onClick={() => setSelected(item.id)}><Box size={16} /><span><strong>{item.name}</strong><small>{item.id}</small></span><ChevronRight size={14} /></button>)}{!pageData.items.length && <p className="empty">Объекты не найдены. Измените запрос.</p>}</div><div className="pagination"><button disabled={!page} onClick={() => setPage(p => p - 1)}>Назад</button><span>{page + 1} / {maxPages || 1} · {fmt(pageData.total)}</span><button disabled={page + 1 >= maxPages} onClick={() => setPage(p => p + 1)}>Далее</button></div></>;
  const inspector = <aside className="inspector"><div className="panel-title"><Box size={16} /><h3>Свойства объекта</h3></div>{object ? <><h3 className="object-name">{object.name}</h3><p className="mono path-text">{object.id}</p>{object.position && <><h4>Координаты · сантиметры</h4><div className="coordinate-fields">{['x', 'y', 'z'].map(axis => <label key={axis}>{axis.toUpperCase()}<input aria-label={`Координата ${axis.toUpperCase()}`} type="number" step="any" value={position[axis] ?? ''} onChange={e => setPosition(p => ({ ...p, [axis]: e.target.value }))} /></label>)}</div></>}<h4>Сохранённые свойства</h4><div className="property-list">{object.properties.map((prop, i) => <label key={i}><span>{prop.name}<small>{prop.type}</small></span>{prop.editable ? prop.type === 'BoolProperty' ? <select aria-label={prop.name} value={String(properties[prop.name] ?? prop.value)} onChange={e => setProperties(p => ({ ...p, [prop.name]: e.target.value === 'true' }))}><option value="true">true</option><option value="false">false</option></select> : <input aria-label={prop.name} type={prop.numeric ? 'number' : 'text'} step="any" value={properties[prop.name] ?? prop.value} onChange={e => setProperties(p => ({ ...p, [prop.name]: prop.numeric ? (e.target.value === '' ? '' : Number(e.target.value)) : e.target.value }))} /> : <code>{prop.display}</code>}</label>)}</div><button className="primary full" disabled={!!busy} onClick={edit}><Check size={16} />Применить к локальной копии</button><p className="hint">Ссылки и сложные структуры доступны только для просмотра. Оригинальный файл защищён.</p></> : <div className="empty inspector-empty"><Move size={30} /><p>Выберите постройку на карте или объект в списке</p></div>}</aside>;

  return <div className="app-shell"><aside className="sidebar"><div className="brand"><div className="brand-symbol"><CircuitBoard size={25} /></div><div>SATISFACTORY<span>CONTROL ROOM</span></div></div><div className="workspace-label">УПРАВЛЕНИЕ ФАБРИКОЙ</div><nav>{tabs.map(({ id, label, icon: Icon }) => <button key={id} aria-label={label} aria-current={tab === id ? 'page' : undefined} className={tab === id ? 'active' : ''} onClick={() => setTab(id)}><Icon size={19} /><span>{label}</span>{id === 'power' && power?.circuits.length > 0 && <b>{power.circuits.length}</b>}</button>)}</nav><div className="sidebar-note"><ShieldCheck size={23} /><strong>{locked ? 'Безопасный режим' : 'Изменения разрешены'}</strong><p>{locked ? 'Сервер не останавливается. Все правки сохранения — локальные.' : 'Операции на сервере требуют подтверждения.'}</p></div><div className="sidebar-bottom"><div><span className={`live-dot ${state?.Running ? '' : 'muted'}`} /><span>{state ? state.Running ? 'Контейнер работает' : state.Status : 'Сервер не опрошен'}</span></div><span className="mono">DESKTOP / v1.0</span></div></aside>
    <main><header className="topbar"><div className="breadcrumbs">Фабрика<ChevronRight size={13} /><span>{head.label}</span></div><div className="topbar-right"><button type="button" role="switch" aria-checked={!locked} aria-label="Разрешить операции на сервере" title={profile?.mutationsBlocked ? 'В браузерном предпросмотре сервер доступен только для чтения' : !profile?.host ? 'Сначала сохраните адрес сервера в настройках' : locked ? 'Нажмите, чтобы разрешить обновление сервера и правку Game.ini' : 'Нажмите, чтобы вернуть режим только чтения'} className={`safe-badge ${locked ? '' : 'unlocked'}`} disabled={!!busy || profile?.mutationsBlocked || !profile?.host} onClick={() => setReadOnly(!locked)}>{locked ? <LockKeyhole size={13} /> : <Unlock size={13} />}<span className="badge-text">{locked ? 'Только чтение сервера' : 'Сервер: запись разрешена'}</span></button><button className="icon-button" aria-label="Настройки подключения" onClick={() => setTab('settings')}><Settings size={18} /></button></div></header>
      <div className="content"><div className="page-heading"><div><div className="eyebrow">{tab === 'overview' ? 'ЦЕНТР УПРАВЛЕНИЯ' : tab === 'power' ? 'АНАЛИЗ СОХРАНЕНИЯ' : 'РАБОЧЕЕ ПРОСТРАНСТВО'}</div><h1>{tab === 'overview' ? 'Фабрика под контролем.' : head.label}</h1><p>{tab === 'overview' ? 'Состояние сервера и мир игры — в одном пульте.' : tab === 'power' ? 'Топология и сохранённые параметры. Не телеметрия работающей игры.' : tab === 'map' ? 'Выбирайте постройки и меняйте координаты в локальной копии.' : tab === 'saves' ? 'Скачивайте, исследуйте и экспортируйте сохранения без изменения оригинала.' : 'SSH — для контейнера. HTTPS API — для состояния игры и сохранений.'}</p></div><div className="heading-actions">{tab === 'overview' ? <button className="primary" disabled={!!busy || !profile?.host} onClick={refresh}><RefreshCw size={16} className={busy ? 'spin' : ''} />Запросить сервер</button> : tab !== 'settings' && <><button disabled={!!busy} onClick={() => run('Открываю файл', () => load('openSave'))}><FolderOpen size={16} />Открыть .sav</button><button className="primary" disabled={!!busy || !save} onClick={() => exportFile('exportSave')}><ArrowDownToLine size={16} />Экспорт копии{save?.dirty ? ' •' : ''}</button></>}</div></div>
      {busy && <div className="busy-bar" role="status"><RefreshCw size={15} className="spin" />{busy}…</div>}{toast && <div className={`toast ${toast.error ? 'error' : ''}`} role={toast.error ? 'alert' : 'status'}><span>{toast.message}</span><button aria-label="Закрыть уведомление" onClick={() => setToast(null)}><X size={15} /></button></div>}

      {tab === 'overview' && <><div className="server-strip"><div className="server-emblem"><Server size={26} /></div><div><h2>{status?.containerName || profile?.container || 'satisfactory-server'}</h2><p>{profile?.host || 'Адрес не настроен'} <span> / </span> Docker · выделенный сервер{status?.composeFile ? ` · ${status.composeFile}` : ''}</p></div><span className={`status-pill ${state?.Running ? 'online' : ''}`}><span className={`live-dot ${state?.Running ? '' : 'muted'}`} />{state ? state.Status : 'Нет замера'}</span><div className="last-check"><span>Последний запрос</span><strong>{time(status?.checkedAt)}</strong></div>{status?.serverTime && <div className="last-check"><span>Время сервера у вас</span><strong>{new Date(status.serverTime.epochMs).toLocaleTimeString('ru-RU')}</strong><small>{localZone}{status.serverTime.zone ? ` · на сервере ${status.serverTime.zone}` : ''} · {clockDifference(status.serverTime.epochMs, status.checkedAt)}</small></div>}{profile?.pollEnabled && <div className="last-check"><span>Автоопрос</span><strong>{autoPoll ? (autoPoll.error ? 'сбой связи' : 'каждые ' + pollPeriod + ' с') : 'каждые ' + pollPeriod + ' с'}</strong><small>{!autoPoll ? 'первый цикл уже идёт' : autoPoll.error ? autoPoll.error : `последний цикл ${time(autoPoll.at)}`}</small></div>}</div><div className="metrics"><Metric icon={Cpu} title="CPU контейнера" value={status?.container?.CPUPerc || '—'} detail={status ? 'Однократный замер docker stats' : 'Получите данные по SSH'} percent={status ? parseFloat(status.container?.CPUPerc) : null} /><Metric icon={Layers} title="Память системы" value={bytes(status?.host.memoryUsed)} detail={status ? `из ${bytes(status.host.memoryTotal)} · контейнер ${status.container?.MemUsage || '—'}` : 'Реальные данные, без демо-значений'} percent={status ? status.host.memoryUsed / status.host.memoryTotal * 100 : null} /><Metric icon={HardDrive} title="Системный диск" value={bytes(status?.host.diskUsed)} detail={status ? `из ${bytes(status.host.diskTotal)} · корневой раздел` : 'Использование / на сервере'} percent={status ? status.host.diskUsed / status.host.diskTotal * 100 : null} /><Metric icon={Users} title="Игроки онлайн" value={game ? `${game.numConnectedPlayers} / ${game.playerLimit}` : '—'} detail={game ? `${fmt(game.averageTickRate)} тиков/с · ${game.isGamePaused ? 'пауза' : 'игра запущена'}` : 'Данные Dedicated Server API'} accent /></div><div className="overview-grid"><section className="panel world-panel"><div className="panel-title"><MapIcon size={18} /><h2>Мир из сохранения</h2><button className="text-button" onClick={() => setTab('map')}>Открыть редактор<ArrowUpRight size={15} /></button></div><WorldMap objects={save?.mapObjects} edges={power?.edges} onSelect={id => { setSelected(id); setTab('map'); }} /><div className="save-caption"><FileArchive size={16} /><div><strong>{save?.header.sessionName || 'Нет сохранения'}</strong><span>{sampleLabel}</span></div><span className="chip">ЛОКАЛЬНАЯ КОПИЯ</span></div></section><section className="panel operations"><div className="panel-title"><Terminal size={18} /><h2>Операции</h2></div><button className="operation" onClick={() => setTab('saves')}><ArrowDownToLine size={21} /><span><strong>Выгрузить сохранение</strong><small>Скачать существующий .sav через API</small></span><ChevronRight size={16} /></button><button className="operation" onClick={() => { setTab('saves'); setEditorMode('objects'); }}><Box size={21} /><span><strong>Открыть в редакторе</strong><small>{fmt(save?.objectCount)} объектов в локальной копии</small></span><ChevronRight size={16} /></button><button className="operation" onClick={() => setTab('power')}><Zap size={21} /><span><strong>Исследовать энергосеть</strong><small>{power ? `${power.circuits.length} цепей · ${power.powerInfoCount} PowerInfo` : 'Сначала откройте сохранение'}</small></span><ChevronRight size={16} /></button><div className="players-control"><label htmlFor="player-limit">Лимит игроков<small>Game.ini · после перезапуска</small></label><div><input id="player-limit" type="number" min="1" max="100" value={players} onChange={e => setPlayers(Number(e.target.value))} /><button disabled={!!busy || locked || !Number.isInteger(players) || players < 1 || players > 100} onClick={() => setConfirm({ kind: 'players', title: `Изменить лимит на ${players}?`, message: 'Будет создана резервная копия Game.ini и изменён MaxPlayers. Контейнер не перезапускается. Новый лимит вступит в силу после отдельного перезапуска.' })}>Изменить</button></div></div><button className="operation update-operation" disabled={!!busy || locked} onClick={startUpdate}><RefreshCw size={21} /><span><strong>Обновить сервер</strong><small>{locked ? 'Заблокировано режимом только чтения' : 'Остановка → pull → запуск'}</small></span><LockKeyhole size={15} /></button></section></div><div className="bottom-grid"><section className="panel"><div className="panel-title"><Activity size={17} /><h2>Журнал действий</h2><span className="subtle">Текущий сеанс приложения</span></div><div className="log-list">{logs.length ? logs.slice(0, 5).map((entry, i) => <div key={i} className={entry.error ? 'log-error' : ''}><time>{entry.at}</time><span>{entry.message}</span></div>) : <p className="empty">Действия ещё не выполнялись.</p>}</div></section><section className="power-brief"><Zap size={25} /><div><div className="eyebrow">ЭНЕРГОСЕТЬ ИЗ .SAV</div><h3>{power ? `${fmt(power.wireCount)} линий электропередачи` : 'Исследование энергосети'}</h3><p>Связи и параметры доступны офлайн. Мгновенные МВт могут не сохраняться.</p></div><button aria-label="Открыть энергосеть" onClick={() => setTab('power')}><ArrowUpRight size={20} /></button></section></div>{status && <p className="hint">Нагрузка системы: {status.host.load}</p>}</>}

      {tab === 'saves' && <><div className="save-toolbar panel"><div><FileArchive size={28} /><span><strong>{sampleLabel}</strong><small>{save ? `Версия ${save.header.saveVersion} · ${fmt(save.objectCount)} объектов · ${fmt(save.size / 1024 ** 2)} МБ${save.dirty ? ' · есть изменения' : ''}` : 'Нет открытого файла'}</small></span></div><div><button disabled={!!busy} onClick={() => run('Открываю исходное сохранение', () => load('loadSample'))}>Исходный файл</button><button disabled={!save || !!busy} onClick={() => exportFile('exportJson')}>Экспорт JSON</button></div></div><div className="section-tabs"><button className={editorMode === 'objects' ? 'active' : ''} onClick={() => setEditorMode('objects')}>Редактор объектов</button><button className={editorMode === 'server' ? 'active' : ''} onClick={() => setEditorMode('server')}>Сохранения сервера</button></div>{editorMode === 'objects' ? <div className="editor-grid"><section className="panel objects-panel">{objectList}</section>{inspector}</div> : <section className="panel server-saves"><div className="panel-title"><Server size={18} /><h2>Сохранения на сервере</h2><button disabled={!!busy || !profile?.host} onClick={() => run('Получаю список сохранений', async () => { const result = await invoke('sessions'); setSessions(result.sessions); success('Список сохранений получен.'); })}><RefreshCw size={15} />Получить список</button></div><p className="hint">Скачивается уже существующий файл. Команда создания нового сохранения не вызывается.</p>{!sessions.length && <p className="empty">Нажмите «Получить список» после настройки подключения.</p>}{sessions.map((session, i) => <div key={i}><h3>{session.sessionName}</h3>{session.saveHeaders.map((header, j) => <div className="remote-save" key={j}><FileArchive size={18} /><span>{header.saveName}</span><button disabled={!!busy} onClick={() => run('Скачиваю сохранение', async () => { const result = await invoke('downloadSave', { name: header.saveName }); if (result) { setSave(result); setSelected(null); setEditorMode('objects'); success('Сохранение скачано в новый локальный файл и открыто.'); } })}><ArrowDownToLine size={15} />Скачать и открыть</button></div>)}</div>)}</section>}</>}

      {tab === 'map' && <><div className="map-editor-grid"><section className="panel map-editor"><WorldMap objects={save?.mapObjects} edges={power?.edges} selected={selected} onSelect={setSelected} large basemap={basemap} basemapOn={basemapOn} onToggleBasemap={() => setBasemapOn(value => !value)} onAttachBasemap={attachBasemap} onBasemapSite={openBasemapSite} /><div className="map-status"><span>{fmt(save?.mapObjects.length)} построек · X / Y в сантиметрах</span><span>{save?.dirty ? 'Изменения в локальной копии' : 'Оригинал не изменён'}</span>{basemap?.available && (basemap.grid ? <button className="basemap-site" title={`Открыть https://ficsit-atlas.com — ${basemap.info.name}`} onClick={openBasemapSite}>{basemap.info.attribution}</button> : <><button className="basemap-find" onClick={findBasemapFile}><Layers size={14} />Найти подложку FICSIT Atlas</button><button className="basemap-attach" onClick={attachBasemap}>Указать файл…</button></>)}</div></section>{inspector}</div><details className="panel map-object-fallback"><summary>Выбрать объект из списка</summary>{objectList}</details></>}

      {tab === 'power' && <><div className="metrics"><Metric icon={Network} title="Цепи в сохранении" value={fmt(power?.circuits.length)} detail="Объекты FGPowerCircuit" /><Metric icon={Zap} title="Линии электропередачи" value={fmt(power?.wireCount)} detail={`${fmt(power?.edges.length)} связей с координатами`} /><Metric icon={CircuitBoard} title="Компоненты PowerInfo" value={fmt(power?.powerInfoCount)} detail="Сохранённые параметры оборудования" /><Metric icon={Activity} title="Фактические МВт" value="—" detail=".sav — снимок, а не поток МВт" /></div><div className="research-note"><ShieldCheck size={21} /><div><strong>Что удалось извлечь</strong><p>{power?.explanation || 'Откройте сохранение для анализа.'}</p></div><button disabled={!save || !!busy} onClick={() => exportFile('exportPower')}><ArrowDownToLine size={15} />Отчёт JSON</button></div><section className="panel"><div className="panel-title"><Network size={18} /><h2>Сохранённые цепи</h2><span className="subtle">Только фактически найденные поля</span></div><div className="table-wrap"><table><thead><tr><th>Цепь</th><th>Компоненты</th><th>Запрос · МВт</th><th>Мощности · МВт</th><th>Предохранитель</th><th>Сохранённые параметры</th></tr></thead><tbody>{power?.circuits.map(circuit => <tr key={circuit.id}><td><strong>{circuit.number ?? short(circuit.id)}</strong><small className="table-path">{circuit.id}</small></td><td>{circuit.components}</td><td>{fmt(circuit.savedTargetConsumption?.sum)}<small className="table-path">Записано: {circuit.savedTargetConsumption?.recordedComponents ?? 0} из {circuit.powerInfos} PowerInfo</small></td><td>Динамическая: {fmt(circuit.savedDynamicCapacity?.sum)}<br />Базовая: {fmt(circuit.savedBaseProduction?.sum)}</td><td><span className={`chip ${circuit.fuseTriggered === true ? 'danger' : ''}`}>{circuit.fuseTriggered === true ? 'Сработал' : circuit.fuseTriggered === false ? 'Не сработал' : 'Не записан'}</span></td><td>{circuit.fields.length ? circuit.fields.map(field => <div key={field.name}><span className="mono">{field.name}</span>: {field.display}</div>) : <span className="subtle">МВт не записаны в цепи</span>}</td></tr>)}</tbody></table>{!power?.circuits.length && <p className="empty">Объекты цепей не найдены в сохранении.</p>}</div></section><section className="panel power-components"><div className="panel-title"><Zap size={18} /><h2>Примеры сохранённых PowerInfo</h2></div><div className="table-wrap"><table><thead><tr><th>Компонент</th><th>Фактические поля .sav</th></tr></thead><tbody>{power?.samples.map(sample => <tr key={sample.id}><td className="mono table-path">{sample.id}</td><td>{sample.fields.map(field => <div key={field.name}><span className="mono">{field.name}</span>: {field.display}</div>)}</td></tr>)}</tbody></table></div></section></>}

      {tab === 'settings' && profile && <div className="settings-grid"><form className="panel settings-form" onSubmit={e => { e.preventDefault(); run('Сохраняю подключение', async () => { const saved = await invoke('saveSettings', { profile }); setProfile(saved); setUpdate(await invoke('updatePlan').catch(() => null)); success('Подключение сохранено. Сервер не изменён.'); return saved; }).then(saved => { if (saved?.pollEnabled) autoRefresh(); }); }}><div className="panel-title"><Server size={18} /><h2>Подключение к серверу</h2></div><div className="form-grid">{[{ key: 'host', label: 'Адрес сервера', hint: 'IP или DNS-имя' }, { key: 'username', label: 'Пользователь SSH', hint: 'user' }, { key: 'sshPort', label: 'Порт SSH', type: 'number' }, { key: 'apiPort', label: 'Порт HTTPS API', type: 'number' }, { key: 'container', label: 'Контейнер Docker', hint: 'читается из манифеста Compose' }, { key: 'directory', label: 'Каталог Docker Compose', hint: '/home/user/satisfactory' }, { key: 'password', label: 'Пароль SSH', type: 'password', hint: profile.hasPassword ? 'Сохранён — оставьте пустым' : 'Введите пароль' }, { key: 'adminPassword', label: 'Пароль администратора игры', type: 'password', hint: profile.hasAdminPassword ? 'Сохранён — оставьте пустым' : 'Пароль Dedicated Server' }].map(field => <label key={field.key}>{field.label}<input autoComplete="off" aria-label={field.label} type={field.type || 'text'} placeholder={field.hint || ''} value={profile[field.key] ?? ''} onChange={e => setProfile(p => ({ ...p, [field.key]: e.target.value }))} /></label>)}<label className="wide">Путь к Game.ini на хосте<input aria-label="Путь к Game.ini" placeholder="Абсолютный путь к существующему Game.ini" value={profile.gameIni || ''} onChange={e => setProfile(p => ({ ...p, gameIni: e.target.value }))} /><small>Нужен только для изменения MaxPlayers. Не путь внутри контейнера.</small></label></div><button type="button" className="manifest-read" disabled={!!busy} onClick={readContainer}><FileCog size={14} />Взять имя контейнера из манифеста</button><label className="checkbox-line"><input type="checkbox" aria-label="Только чтение сервера" checked={profile.readOnly !== false} onChange={e => setProfile(p => ({ ...p, readOnly: e.target.checked }))} /><span><strong>Только чтение сервера</strong><small>Блокирует обновление и изменение Game.ini на уровне приложения; тот же переключатель — в шапке окна</small></span></label><label className="checkbox-line"><input type="checkbox" checked={!!profile.allowSelfSigned} onChange={e => setProfile(p => ({ ...p, allowSelfSigned: e.target.checked }))} /><span><strong>Разрешить самоподписанный сертификат API</strong><small>Только для доверенного сервера: проверка сертификата HTTPS отключается</small></span></label><label className="checkbox-line"><input type="checkbox" aria-label="Опрашивать сервер автоматически" checked={!!profile.pollEnabled} onChange={e => setProfile(p => ({ ...p, pollEnabled: e.target.checked }))} /><span><strong>Периодический опрос сервера</strong><small>Состояние VPS и игры запрашивается по SSH и API без нажатия кнопки; сбои попадают в журнал, а не в уведомления. Период — в секундах, от 15 до 3600.</small></span><input className="poll-seconds" aria-label="Период автоопроса в секундах" type="number" min="15" max="3600" step="1" value={profile.pollSeconds ?? 60} onChange={e => setProfile(p => ({ ...p, pollSeconds: e.target.value }))} /></label><button className="primary" disabled={!!busy}><Check size={16} />Сохранить подключение</button><p className="hint">В десктопном приложении реквизиты шифруются средствами Windows. В браузерном предпросмотре пароли не сохраняются.</p></form><div><section className="panel fingerprint-panel"><div className="panel-title"><ShieldCheck size={18} /><h2>Проверка ключа SSH</h2></div><p>Перед первым входом получите отпечаток и сравните с ключом сервера по доверенному каналу. До подтверждения пароль не отправляется.</p><button disabled={!!busy || !profile.host} onClick={() => run('Получаю отпечаток SSH', async () => { const result = await invoke('fingerprint', { profile }); setFingerprint(result); })}>Получить отпечаток</button>{fingerprint && <><code className="fingerprint">SHA256 (hex): {fingerprint}</code><button disabled={!!busy} onClick={() => { setProfile(p => ({ ...p, fingerprint })); setFingerprint(''); success('Отпечаток выбран. Сохраните подключение после проверки ключа.'); }}>Ключ проверен — доверять</button></>}<label className="fingerprint-label">Доверенный SHA256 · hex<input aria-label="Доверенный отпечаток SSH" value={profile.fingerprint || ''} onChange={e => setProfile(p => ({ ...p, fingerprint: e.target.value.trim() }))} /></label></section><section className="panel update-guide"><div className="panel-title"><Terminal size={18} /><h2>Обновление сервера</h2></div><p>Команды идут одна за другой из каталога Compose, следующая не стартует, пока предыдущая не завершилась. Ошибка на шаге останавливает обновление — автоматического повтора нет.</p>{(update?.steps || []).map((step, i) => <div className={`command-step ${step.status}`} key={step.command}><span>{step.status === 'complete' ? <Check size={13} /> : step.status === 'failed' ? <X size={13} /> : i + 1}</span><div><code>{step.command}</code>{step.status && <small>{UPDATE_STATUS[step.status]}{step.output ? ` · ${step.output}` : ''}</small>}</div></div>)}{!update?.steps.length && <p className="hint">План обновления не загружен — перезапустите приложение.</p>}<button className="update-run" disabled={!!busy || locked || !update?.steps.length} onClick={startUpdate}><RefreshCw size={16} className={update?.running === null || update?.running === undefined ? '' : 'spin'} />{locked ? 'Обновление заблокировано режимом только чтения' : 'Обновить сервер'}</button><p className="hint">Используется sudo -n: если права требуют интерактивного пароля, операция завершится ошибкой, а не зависнет.</p></section></div></div>}
      <footer><span>FICSIT // ЛОКАЛЬНЫЙ ПУЛЬТ АДМИНИСТРИРОВАНИЯ</span><span><ShieldCheck size={13} />Оригинальное сохранение не перезаписывается</span></footer></div>
    </main>{confirm && <div className="modal-backdrop"><section className="modal" role="dialog" aria-modal="true" aria-labelledby="confirm-title"><div className="modal-icon"><RefreshCw size={26} /></div><h2 id="confirm-title">{confirm.title}</h2><p>{confirm.message}</p><div className="modal-actions"><button autoFocus onClick={() => setConfirm(null)}>Отмена</button><button className="danger-button" disabled={!!busy} onClick={() => { const action = confirm.kind; setConfirm(null); run(action === 'update' ? 'Обновляю сервер' : 'Изменяю лимит', async () => { const result = await invoke(action === 'update' ? 'updateServer' : 'setPlayerLimit', { confirmation: 'CONFIRM', limit: players }); success(action === 'update' ? 'Сервер обновлён и запущен.' : `Лимит записан: ${result.limit}. Резервная копия: ${result.backup}. Перезапуск не выполнялся.`); }); }}>Подтвердить {confirm.kind === 'update' ? 'обновление' : 'изменение'}</button></div></section></div>}</div>;
}
