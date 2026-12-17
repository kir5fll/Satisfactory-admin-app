import { test } from 'node:test';
import assert from 'node:assert/strict';
import { filterPoints, isFloor, isRoof, isWall, shortClass } from '../src/map-filters.js';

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
