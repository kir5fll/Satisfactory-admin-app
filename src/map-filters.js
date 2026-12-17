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
