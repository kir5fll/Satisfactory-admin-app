import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { createService } from './lib/service.mjs';

export default defineConfig({
  plugins: [react(), {
    name: 'local-preview-bridge',
    configureServer(server) {
      const service = createService({ root: process.cwd(), preview: true });
      server.middlewares.use('/__local', async (request, response) => {
        if (request.method !== 'POST' || request.headers['x-local-preview'] !== '1' || (request.headers.origin && request.headers.origin !== 'http://127.0.0.1:5173')) { response.statusCode = 403; response.end(); return; }
        let body = ''; let exceeded = false;
        for await (const chunk of request) { body += chunk; if (body.length > 1024 * 1024) { exceeded = true; break; } }
        response.setHeader('Content-Type', 'application/json');
        if (exceeded) { response.statusCode = 413; response.end(JSON.stringify({ error: 'Слишком большой запрос.' })); return; }
        try { const { method, args } = JSON.parse(body); response.end(JSON.stringify({ result: await service.invoke(method, args) })); }
        catch (error) { response.statusCode = 400; response.end(JSON.stringify({ error: error.message })); }
      });
    },
  }],
  base: './',
  server: { host: '127.0.0.1', port: 5173, strictPort: true },
});
