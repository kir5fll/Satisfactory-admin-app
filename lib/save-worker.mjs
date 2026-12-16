import { parentPort } from 'node:worker_threads';
import { SaveDocument } from './save.mjs';
let document;
parentPort.on('message', async ({ requestId, method, args }) => {
  try {
    let result;
    if (method === 'load') { document = await SaveDocument.load(args.buffer, args.name); result = document.summary(); }
    else if (method === 'edit') { document.edit(args); result = document.change(args?.id); }
    else if (['summary', 'list', 'inspect', 'serialize', 'json', 'powerReport'].includes(method)) result = await document[method](args);
    else throw new Error('Неизвестная операция сохранения.');
    parentPort.postMessage({ requestId, result });
  } catch (error) { parentPort.postMessage({ requestId, error: error.message }); }
});
