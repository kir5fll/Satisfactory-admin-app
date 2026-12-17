// Имена классов берутся из сохранений: короткое имя — это typePath без префикса Build_ и суффикса _C.
export const shortClass = typePath => typePath?.split('.').at(-1)?.replace(/^Build_/, '').replace(/_C$/, '') || '';

// «Стена» — сам несущий элемент: Wall_…, SteelWall…, ConveyorWallHole.
const WALL = /Wall/;
// Опоры, кронштейны и светильники называются «…Wall», но стенами не являются: их переключатель не трогает.
const WALL_MOUNT = /^(?:PowerPole|ConveyorPole|PipelineSupport|Floodlight)/;
export const isWall = typePath => { const name = shortClass(typePath); return WALL.test(name) && !WALL_MOUNT.test(name); };
export const isRoof = typePath => /^Roof(?:_|$)/.test(shortClass(typePath));
// Пол — всё, по чему ходят: основания, рампы, мостики, люки.
export const isFloor = typePath => /Foundation|Ramp|Catwalk|Walkway|Hatch|Floor/.test(shortClass(typePath));

export function filterPoints(points, hidden) {
  const wall = hidden?.wall, roof = hidden?.roof, floor = hidden?.floor;
  if (!wall && !roof && !floor) return points;
  return points.filter(point => !(wall && isWall(point.typePath)) && !(roof && isRoof(point.typePath)) && !(floor && isFloor(point.typePath)));
}

export const LEVEL_STEPS = [300, 600, 1200];
// Отметка −100000 см в сохранениях — «высота не задана»: такие объекты не относятся ни к одному уровню.
export const NO_LEVEL = -50000;
export const levelIndex = (z, step) => Math.floor(z / step);

// Уровни считаются по той части карты, которая сейчас в кадре: высотная лестница у скалы и у завода разная.
export function heightBands(points, rect, step) {
  const counts = new Map();
  for (const point of points) {
    const position = point.position, z = position?.z;
    if (z === undefined || z < NO_LEVEL) continue;
    if (position.x < rect.x || position.x > rect.x + rect.w || position.y < rect.y || position.y > rect.y + rect.h) continue;
    const index = levelIndex(z, step);
    counts.set(index, (counts.get(index) || 0) + 1);
  }
  return [...counts].sort((a, b) => b[0] - a[0]).map(([index, count]) => ({ index, count, from: index * step, to: (index + 1) * step }));
}

export function filterLevels(points, step, hidden) {
  if (!hidden?.length) return points;
  const off = new Set(hidden);
  return points.filter(point => {
    const z = point.position?.z;
    return z === undefined || z < NO_LEVEL || !off.has(levelIndex(z, step));
  });
}
