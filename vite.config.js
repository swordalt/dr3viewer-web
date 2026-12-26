import { defineConfig } from 'vite';
import { effectTextures } from './tools/effect-textures.mjs';

// Kept apart from the Unity project: serve and build only this folder.
export default defineConfig({
  plugins: [effectTextures()],
  base: './',
  server: { port: 5174, strictPort: true },
  build: { target: 'es2022', chunkSizeWarningLimit: 1000 },
});
