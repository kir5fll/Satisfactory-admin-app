import { Parser } from '@etothepii/satisfactory-file-parser';

const first = property => Array.isArray(property) ? property[0] : property;
export const property = (object, name) => first(object?.properties?.[name]);
const value = (object, name) => property(object, name)?.value;
const numericTypes = new Set(['FloatProperty', 'DoubleProperty', 'IntProperty', 'UInt32Property', 'ByteProperty']);
const editableTypes = new Set([...numericTypes, 'BoolProperty', 'StrProperty', 'NameProperty']);
const label = path => path?.split('.').at(-1)?.split('/').at(-1)?.replace(/^Build_/, '').replace(/_C$/, '') || 'Объект';
const safeJSON = data => JSON.stringify(data, (_key, v) => typeof v === 'bigint' ? v.toString() : v);
const display = data => { const text = typeof data === 'string' ? data : safeJSON(data); return text?.length > 300 ? text.slice(0, 300) + '…' : text || '—'; };
const validPosition = position => position && ['x', 'y', 'z'].every(axis => Number.isFinite(position[axis]));
const heading = transform => {
  const { x = 0, y = 0, z = 0, w = 1 } = transform?.rotation || {};
  return Math.atan2(2 * (w * z + x * y), 1 - 2 * (y * y + z * z));
};
const fields = object => Object.entries(object.properties || {}).flatMap(([name, entries]) => (Array.isArray(entries) ? entries : [entries]).map(entry => ({ name, type: entry.type, value: typeof entry.value === 'bigint' ? entry.value.toString() : entry.value, display: display(entry.value ?? entry.values ?? entry), numeric: numericTypes.has(entry.type), editable: !Array.isArray(entries) && editableTypes.has(entry.type) && ['number', 'boolean', 'string'].includes(typeof entry.value) && !(entry.type === 'ByteProperty' && typeof entry.value !== 'number') })));

export class SaveDocument {
  static async load(buffer, name) {
    const bytes = Uint8Array.from(buffer);
    const save = Parser.ParseSave(name.replace(/\.sav$/i, ''), bytes.buffer, { throwErrors: true });
    return new SaveDocument(save, name, buffer.length);
  }
  constructor(save, name, size) {
    this.save = save; this.name = name; this.size = size; this.dirty = false;
    this.objects = Object.values(save.levels).flatMap(level => level.objects);
    this.index = new Map(this.objects.map(object => [object.instanceName, object]));
    this.items = this.objects.map(object => ({ id: object.instanceName, name: label(object.typePath), typePath: object.typePath, position: validPosition(object.transform?.translation) ? { ...object.transform.translation } : null, heading: heading(object.transform), category: /Power|Generator|Circuit|Switch/.test(object.typePath) ? 'power' : 'building' }));
    this.lightweight = new Map();
    for (const subsystem of this.objects) {
      if (subsystem.specialProperties?.type !== 'BuildableSubsystemSpecialProperties') continue;
      for (const [groupIndex, group] of subsystem.specialProperties.buildables.entries()) {
        for (const [instanceIndex, instance] of group.instances.entries()) {
          if (!validPosition(instance.transform?.translation)) continue;
          const id = `lightweight:${subsystem.instanceName}:${groupIndex}:${instanceIndex}`;
          const typePath = group.typeReference.pathName;
          this.lightweight.set(id, { instance, typePath });
          this.items.push({ id, name: label(typePath), typePath, position: { ...instance.transform.translation }, heading: heading(instance.transform), category: 'building' });
        }
      }
    }
    this.itemIndex = new Map(this.items.map(item => [item.id, item]));
    this.power = this.extractPower();
  }
  mapObjects() {
    // Состав слоя не зависит от координат (правки проверяют конечность), поэтому считаем его один раз.
    if (this.mapObjectCache && this.mapObjectCache.length <= this.items.length) return this.mapObjectCache;
    const marker = item => item.position && this.index.get(item.id)?.specialProperties?.type !== 'PowerLineSpecialProperties' && (this.lightweight.has(item.id) || /Build_|\/Buildable\//.test(item.typePath));
    return (this.mapObjectCache = this.items.filter(marker));
  }
  summary() {
    const header = this.save.header;
    return { name: this.name, size: this.size, header: JSON.parse(safeJSON(header)), objectCount: this.objects.length, lightweightCount: this.lightweight.size, dirty: this.dirty, mapObjects: this.mapObjects(), power: this.power };
  }
  searchKeys() {
    // Имена, id и пути класса не меняются при правках координат, поэтому строчку поиска считаем один раз.
    if (!this.searchCache || this.searchCache.length !== this.items.length) this.searchCache = this.items.map(item => `${item.name} ${item.id} ${item.typePath}`.toLocaleLowerCase('ru-RU'));
    return this.searchCache;
  }
  list({ search = '', page = 0 } = {}) {
    if (typeof search !== 'string' || search.length > 300 || !Number.isInteger(page) || page < 0) throw new Error('Неверные параметры поиска.');
    const query = search.toLocaleLowerCase('ru-RU').trim();
    let items = this.items;
    if (query) {
      const keys = this.searchKeys();
      items = [];
      for (let index = 0; index < keys.length; index += 1) if (keys[index].includes(query)) items.push(this.items[index]);
    }
    return { total: items.length, items: items.slice(page * 60, (page + 1) * 60) };
  }
  inspect(id) {
    const item = this.itemIndex.get(id);
    if (!item) throw new Error('Объект не найден.');
    const object = this.index.get(id);
    return { ...item, properties: object ? fields(object) : [], lightweight: this.lightweight.has(id) };
  }
  edit({ id, position, properties = {} }) {
    const item = this.itemIndex.get(id);
    const object = this.index.get(id);
    const lightweight = this.lightweight.get(id);
    if (!item) throw new Error('Объект не найден.');
    if (!properties || typeof properties !== 'object' || Array.isArray(properties)) throw new Error('Неверные свойства объекта.');
    const translation = object?.transform?.translation || lightweight?.instance.transform.translation;
    if (position && (!translation || !validPosition(position) || ['x', 'y', 'z'].some(axis => Math.abs(position[axis]) > 1e8))) throw new Error('Координаты должны быть конечными числами в пределах ±100 000 000 см.');
    const edits = [];
    for (const [name, next] of Object.entries(properties)) {
      const current = property(object, name);
      if (!current || Array.isArray(object.properties[name]) || !editableTypes.has(current.type)) throw new Error(`Свойство ${name} нельзя изменять.`);
      if (typeof current.value !== typeof next) throw new Error(`Неверный тип свойства ${name}.`);
      if (typeof next === 'number' && (!Number.isFinite(next) || Math.abs(next) > 1e20)) throw new Error(`Неверное число ${name}.`);
      if (['IntProperty', 'UInt32Property', 'ByteProperty'].includes(current.type) && !Number.isInteger(next)) throw new Error(`${name}: нужно целое число.`);
      if (current.type === 'IntProperty' && (next < -2147483648 || next > 2147483647)) throw new Error(`${name}: число вне диапазона Int32.`);
      if (current.type === 'UInt32Property' && (next < 0 || next > 4294967295)) throw new Error(`${name}: число вне диапазона UInt32.`);
      if (current.type === 'ByteProperty' && (next < 0 || next > 255)) throw new Error(`${name}: число вне диапазона Byte.`);
      if (typeof next === 'string' && (next.length > 4096 || next.includes('\0'))) throw new Error(`${name}: недопустимая строка.`);
      edits.push([current, next]);
    }
    if (position) { Object.assign(translation, position); item.position = { ...position }; }
    for (const [current, next] of edits) current.value = next;
    this.dirty = true;
    this.power = this.extractPower();
  }
  change(id) {
    // Полный summary весит десятки мегабайт, поэтому после правки отдаём только изменённый объект и энергосеть.
    return { dirty: this.dirty, item: this.itemIndex.get(id) ?? null, power: this.power };
  }
  extractPower() {
    const resolve = reference => reference && this.index.get(reference.pathName);
    const infoByOwner = new Map();
    const infos = this.objects.filter(object => object.typePath === '/Script/FactoryGame.FGPowerInfoComponent');
    for (const info of infos) { const group = infoByOwner.get(info.parentEntityName) || []; group.push(info); infoByOwner.set(info.parentEntityName, group); }
    const subsystem = this.objects.find(object => object.specialProperties?.type === 'CircuitSpecialProperties');
    const entries = subsystem?.specialProperties.circuits || this.objects.filter(object => object.typePath === '/Script/FactoryGame.FGPowerCircuit').map(object => ({ id: value(object, 'mCircuitID'), objectReference: { pathName: object.instanceName } }));
    const circuits = entries.map(entry => {
      const circuit = resolve(entry.objectReference);
      if (!circuit) return null;
      const connections = property(circuit, 'mComponents')?.values || [];
      const circuitInfos = new Map();
      for (const reference of connections) {
        const connection = resolve(reference);
        const owner = this.index.get(connection?.parentEntityName);
        const direct = resolve(value(owner, 'mPowerInfo'));
        for (const info of direct ? [direct] : infoByOwner.get(owner?.instanceName) || []) circuitInfos.set(info.instanceName, info);
      }
      const sum = key => { const values = [...circuitInfos.values()].map(info => value(info, key)).filter(v => typeof v === 'number'); return values.length ? { sum: values.reduce((a, b) => a + b, 0), recordedComponents: values.length } : null; };
      return { id: circuit.instanceName, number: entry.id ?? value(circuit, 'mCircuitID'), components: connections.length, powerInfos: circuitInfos.size, fuseTriggered: typeof value(circuit, 'mIsFuseTriggered') === 'boolean' ? value(circuit, 'mIsFuseTriggered') : null, fields: fields(circuit).filter(field => field.name !== 'mComponents'), savedTargetConsumption: sum('mTargetConsumption'), savedDynamicCapacity: sum('mDynamicProductionCapacity'), savedBaseProduction: sum('mBaseProduction') };
    }).filter(Boolean);
    const wires = this.objects.filter(object => object.specialProperties?.type === 'PowerLineSpecialProperties');
    const edges = wires.map(wire => {
      const source = resolve(wire.specialProperties.source), target = resolve(wire.specialProperties.target);
      return { id: wire.instanceName, from: source?.parentEntityName, to: target?.parentEntityName };
    }).filter(edge => this.itemIndex.get(edge.from)?.position && this.itemIndex.get(edge.to)?.position);
    return { circuits, wireCount: wires.length, edges, powerInfoCount: infos.length, switches: this.objects.filter(object => /Build_.*Switch/.test(object.typePath)).map(object => ({ id: object.instanceName, isOn: value(object, 'mIsSwitchOn') ?? null })), storageCount: this.objects.filter(object => property(object, 'mPowerStore')).length, samples: infos.filter(info => fields(info).length).slice(0, 18).map(info => ({ id: info.instanceName, fields: fields(info) })), explanation: 'Извлечены цепи, ссылки на подключения, провода и PowerInfo. mTargetConsumption — сохранённый запрос потребления; mDynamicProductionCapacity и mBaseProduction — сохранённые параметры производства. Отсутствующее поле не считается нулём. Мгновенное потребление, фактическая выработка и история графика обычно не сохраняются. Включённые переключатели могут объединять несколько цепей: таблица показывает записанные цепи, а не реконструированные объединённые сети.' };
  }
  powerReport() {
    return { source: this.name, saveVersion: this.save.header.saveVersion, generatedAt: new Date().toISOString(), scope: 'saved-circuits-not-live-telemetry', ...this.power, allPowerInfo: this.objects.filter(object => object.typePath === '/Script/FactoryGame.FGPowerInfoComponent').map(object => ({ id: object.instanceName, owner: object.parentEntityName, fields: fields(object) })) };
  }
  json() { return JSON.parse(safeJSON(this.save)); }
  async serialize() {
    const parts = [];
    Parser.WriteSave(this.save, header => parts.push(Buffer.from(header)), chunk => parts.push(Buffer.from(chunk)));
    const buffer = Buffer.concat(parts);
    const parsed = Parser.ParseSave(this.name, Uint8Array.from(buffer).buffer, { throwErrors: true });
    if (Object.values(parsed.levels).reduce((sum, level) => sum + level.objects.length, 0) !== this.objects.length || parsed.header.saveVersion !== this.save.header.saveVersion) throw new Error('Проверка экспортированного сохранения не пройдена. Файл не записан.');
    return buffer;
  }
}
