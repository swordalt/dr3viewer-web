import { defineConfig } from 'vite';

// Kept apart from the Unity project: serve and build only this folder.
export default defineConfig({
  base: './',
  server: { port: 5174, strictPort: true },
  build: { target: 'es2022', chunkSizeWarningLimit: 1000 },
});
