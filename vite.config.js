import { defineConfig } from 'vite';

// `npm run dev:ui` serves the page with hot reload and forwards /api to `wrangler dev` on :8787.
export default defineConfig({
  server: { proxy: { '/api': { target: 'http://127.0.0.1:8787', ws: true } } },
  build: { outDir: 'dist', chunkSizeWarningLimit: 1200 },
});
