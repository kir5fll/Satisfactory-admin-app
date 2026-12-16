import { Worker } from 'node:worker_threads';
export class SaveWorkspace {
  static async load(buffer, name) {
    const workspace = new SaveWorkspace(name);
    try { workspace.cachedSummary = await workspace.call('load', { buffer, name }); return workspace; }
    catch (error) { workspace.dispose(); throw error; }
  }
  constructor(name) {
    this.name = name; this.sequence = 0; this.pending = new Map(); this.failure = null;
    this.worker = new Worker(new URL('./save-worker.mjs', import.meta.url));
    this.worker.on('message', ({ requestId, result, error }) => {
      const request = this.pending.get(requestId); if (!request) return;
      this.pending.delete(requestId); clearTimeout(request.timer);
      if (error) request.reject(new Error(error)); else request.resolve(result);
      if (!this.pending.size) this.worker.unref();
    });
    this.worker.on('error', error => this.fail(error));
    this.worker.on('exit', () => this.fail(this.failure || new Error('Обработчик сохранения завершился. Откройте файл заново.')));
    this.worker.unref();
  }
  fail(error) { this.failure = error; for (const request of this.pending.values()) { clearTimeout(request.timer); request.reject(error); } this.pending.clear(); }
  call(method, args) {
    if (this.failure) return Promise.reject(this.failure);
    return new Promise((resolve, reject) => {
      const requestId = ++this.sequence;
      const timer = setTimeout(() => { this.fail(new Error('Обработка сохранения превысила 3 минуты. Откройте файл заново.')); this.worker.terminate(); }, 180000);
      this.pending.set(requestId, { resolve, reject, timer });
      this.worker.ref();
      try { this.worker.postMessage({ requestId, method, args }); }
      catch (error) { this.fail(error); this.worker.terminate(); }
    });
  }
  summary() { return this.cachedSummary; }
  list(args) { return this.call('list', args); }
  inspect(id) { return this.call('inspect', id); }
  async edit(args) {
    // Полный summary весит десятки мегабайт, поэтому правка отдаёт только изменённый объект и энергосеть.
    const change = await this.call('edit', args);
    const cached = this.cachedSummary;
    if (cached) {
      cached.dirty = change.dirty;
      cached.power = change.power;
      if (change.item) cached.mapObjects = cached.mapObjects.map(point => point.id === change.item.id ? change.item : point);
    }
    return change;
  }
  serialize() { return this.call('serialize'); }
  json() { return this.call('json'); }
  powerReport() { return this.call('powerReport'); }
  dispose() { this.fail(new Error('Сохранение закрыто.')); this.worker.terminate(); }
}
