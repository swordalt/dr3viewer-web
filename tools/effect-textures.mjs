import { readdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import sharp from 'sharp';

export async function optimizeEffectTextures(outDir) {
  const effects = join(outDir, 'assets', 'effects');
  const dir = join(effects, 'tex');
  for (const name of await readdir(dir)) {
    if (!name.endsWith('.png')) continue;
    const input = join(dir, name);
    const resized = sharp(input).resize({
      width: 128, height: 128, fit: 'inside', withoutEnlargement: true,
      kernel: sharp.kernel.mitchell,
    });
    // Buffer before replacing Vite's copy, keeping the original prefab URLs.
    await writeFile(input, await resized.png({ compressionLevel: 6 }).toBuffer());
  }
}

// Vite copies public assets before writeBundle. Never modify the dev assets.
export function effectTextures() {
  let config;
  return {
    name: 'effect-textures',
    apply: 'build',
    configResolved(resolved) { config = resolved; },
    async writeBundle({ dir }) {
      if (!dir || !config.build.copyPublicDir || !config.publicDir) return;
      const output = resolve(config.root, dir);
      if (output === resolve(config.publicDir)) throw new Error('Output must differ from publicDir');
      await optimizeEffectTextures(output);
    },
  };
}
