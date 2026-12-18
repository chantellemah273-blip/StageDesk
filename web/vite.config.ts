import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import { randomUUID } from 'node:crypto';

// StageDesk web dev server.
// Defaults to loopback (127.0.0.1) for safety; set VITE_HOST=0.0.0.0 to expose
// the workbench on your LAN (e.g. for iPad/phone control).
const host = process.env.VITE_HOST || '127.0.0.1';
const port = Number(process.env.VITE_PORT || 3310);
const gatewayTarget = process.env.VITE_GATEWAY_TARGET || 'http://127.0.0.1:3308';

export default defineConfig({
  base: './',
  plugins: [react(), {
    name: 'workbench-instance-header',
    configureServer(server) {
      const instance = randomUUID();
      server.middlewares.use((_req, res, next) => {
        res.setHeader('X-Workbench-Instance', instance);
        next();
      });
    },
  }],
  server: {
    host,
    port,
    strictPort: true,
    proxy: {
      '/api': {
        target: gatewayTarget,
        changeOrigin: false,
        ws: true,
      },
      '/health': {
        target: gatewayTarget,
        changeOrigin: false,
      },
    },
    // Agent edits land through a temp dir (.<name>.<pid>.<uuid>.tmpdir); on
    // Windows fs.watch on it can fail with EBUSY and kill the dev server.
    watch: {
      ignored: ['**/.*.tmpdir/**'],
    },
  },
  preview: {
    host,
    port,
    strictPort: false,
  },
  test: {
    environment: 'jsdom',
    globals: true,
    setupFiles: ['./tests/setup.ts'],
    css: false,
  },
});
