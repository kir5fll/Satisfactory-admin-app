import { test } from 'node:test';
import assert from 'node:assert/strict';
import { filterLevels, filterPoints, heightBands, isFloor, isRoof, isWall, LEVEL_STEPS, shortClass } from '../src/map-filters.js';

// Имена взяты из сохранений: по ним игрок понимает, что скрывает переключатель.
test('короткое имя класса снимает префикс Build_ и суффикс _C', () => {
  assert.equal(shortClass('/Game/FactoryGame/Buildable/Factory/Build_Wall_Concrete_8x4.Build_Wall_Concrete_8x4_C'), 'Wall_Concrete_8x4');
  assert.equal(shortClass(undefined), '');
});

test('стеной считается несущая панель, а не кронштейн опоры', () => {
  for (const name of ['Wall_Concrete_8x4', 'Wall_8x4_01', 'Wall_Frame_01', 'Wall_Window_8x4_01', 'SteelWall_8x4_01', 'ConveyorWallHole']) {
    assert.equal(isWall(`x.Build_${name}_C`), true, name);
  }
  for (const name of ['PowerPoleWall', 'ConveyorPoleWall', 'PipelineSupportWall', 'FloodlightWall', 'Fence_01', 'Gate_Automated_8x4', 'Foundation_Mk1']) {
    assert.equal(isWall(`x.Build_${name}_C`), false, name);
  }
});

test('крыша отличается от основания и от стены', () => {
  for (const name of ['Roof_Orange_A_8x4', 'Roof_Metal_03', 'Roof_Window_01']) assert.equal(isRoof(`x.Build_${name}_C`), true, name);
  for (const name of ['Wall_8x4_01', 'Foundation_Mk1', 'Canopy_01']) assert.equal(isRoof(`x.Build_${name}_C`), false, name);
});

test('полом считаются основания, рампы, мостики и люки', () => {
  for (const name of ['Foundation_Mk1', 'FoundationGlass_01', 'Ramp_8x1', 'RampDouble_8x4', 'InvertedRamp_8x1', 'CatwalkStairs_01', 'WalkwayRamp', 'Hatch_01']) {
    assert.equal(isFloor(`x.Build_${name}_C`), true, name);
  }
  for (const name of ['Wall_8x4_01', 'ConveyorBelt_01', 'AssemblerMK2', 'PowerPole_01']) assert.equal(isFloor(`x.Build_${name}_C`), false, name);
});

test('переключатели убирают только свой класс построек', () => {
  const points = [
    { id: 1, typePath: 'x.Build_Wall_8x4_01_C' },
    { id: 2, typePath: 'x.Build_Roof_Metal_01_C' },
    { id: 3, typePath: 'x.Build_Foundation_Mk1_C' },
    { id: 4, typePath: 'x.Build_ConveyorPoleWall_C' },
    { id: 5, typePath: 'x.Build_AssemblerMK2_C' },
  ];
  assert.equal(filterPoints(points, { wall: false, roof: false, floor: false }), points);
  assert.deepEqual(filterPoints(points, { wall: true }).map(point => point.id), [2, 3, 4, 5]);
  assert.deepEqual(filterPoints(points, { roof: true, floor: true }).map(point => point.id), [1, 4, 5]);
  assert.deepEqual(filterPoints(points, { wall: true, roof: true, floor: true }).map(point => point.id), [4, 5]);
});

test('уровни считаются по кадру и сверху вниз', () => {
  const rect = { x: 0, y: 0, w: 10000, h: 10000 };
  const points = [
    { id: 1, position: { x: 100, y: 100, z: 0 } },
    { id: 2, position: { x: 200, y: 200, z: 300 } },
    { id: 3, position: { x: 300, y: 300, z: 650 } },
    { id: 4, position: { x: 400, y: 400, z: 700 } },
    { id: 5, position: { x: 99999, y: 100, z: 600 } },
    { id: 6, position: { x: 500, y: 500, z: -100000 } },
    { id: 7, position: { x: 600, y: 600 } },
  ];
  assert.deepEqual(heightBands(points, rect, 600), [
    { index: 1, count: 2, from: 600, to: 1200 },
    { index: 0, count: 2, from: 0, to: 600 },
  ]);
  // Отрицательная отметка — отдельный уровень ниже нуля, а не «без уровня».
  assert.deepEqual(heightBands([{ id: 1, position: { x: 0, y: 0, z: -700 } }], rect, 600), [{ index: -2, count: 1, from: -1200, to: -600 }]);
  assert.deepEqual(heightBands([], rect, 600), []);
  assert.deepEqual(LEVEL_STEPS, [300, 600, 1200]);
});

test('переключатель уровня убирает только свой пояс высот', () => {
  const points = [
    { id: 1, position: { x: 0, y: 0, z: 0 } },
    { id: 2, position: { x: 0, y: 0, z: 500 } },
    { id: 3, position: { x: 0, y: 0, z: 600 } },
    { id: 4, position: { x: 0, y: 0, z: -100000 } },
    { id: 5, position: { x: 0, y: 0 } },
    { id: 6, typePath: 'x.Build_AssemblerMK2_C' },
  ];
  assert.equal(filterLevels(points, 600, []), points);
  assert.deepEqual(filterLevels(points, 600, [0]).map(point => point.id), [3, 4, 5, 6]);
  assert.deepEqual(filterLevels(points, 600, [0, 1]).map(point => point.id), [4, 5, 6]);
});
