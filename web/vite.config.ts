import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// The SPA calls /api/... on its own origin. In dev, Vite proxies to the server; in production the server serves this build itself.
const BUILD = `v68 · ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC`; // shown in the app so you can tell which build you are looking at
export default defineConfig({
  define: { __BUILD__: JSON.stringify(BUILD) },
  plugins: [react()],
  server: { port: 5173, proxy: { '/api': { target: 'http://localhost:3000', changeOrigin: false } } },
  build: { target: ['chrome109', 'firefox115', 'safari15'], sourcemap: false, assetsInlineLimit: 0 }, // never inline assets: the CSP allows fonts only from 'self'
});
