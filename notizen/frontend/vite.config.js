import { defineConfig } from 'vite';

// Baut die Oberfläche nach notizen/static/dist (wird vom Backend ausgeliefert).
export default defineConfig({
  base: './',
  build: {
    outDir: '../notizen/static/dist',
    emptyOutDir: true,
    chunkSizeWarningLimit: 4000,
  },
  server: {
    proxy: { '/api': 'http://127.0.0.1:8000', '/files': 'http://127.0.0.1:8000', '/icon.svg': 'http://127.0.0.1:8000' },
  },
});
