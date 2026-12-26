import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, parse } from 'node:path';
import sharp from 'sharp';
import { optimizeEffectTextures } from '../tools/effect-textures.mjs';

test('built textures preserve aspect and alpha, and every prefab texture resolves', async t => {
  const out = await mkdtemp(join(tmpdir(), 'dr3-textures-'));
  t.after(() => rm(out, { recursive: true, force: true }));
  const src = 'public/assets/effects';
  const dest = join(out, 'assets/effects');
  await cp(src, dest, { recursive: true });
  await optimizeEffectTextures(out);
  const files = await readdir(join(dest, 'tex'));
  assert.deepEqual(files.sort(), (await readdir(join(src, 'tex'))).sort());
  for (const file of files) {
    const source = await sharp(join(src, 'tex', parse(file).name + '.png')).metadata();
    const built = await sharp(join(dest, 'tex', file)).metadata();
    assert.equal(built.format, 'png');
    const scale = Math.min(1, 128 / Math.max(source.width, source.height));
    assert.equal(built.width, Math.round(source.width * scale));
    assert.equal(built.height, Math.round(source.height * scale));
    if (source.hasAlpha) assert.ok(built.hasAlpha);
  }
  for (const file of await readdir(dest)) {
    if (!file.endsWith('.json')) continue;
    assert.deepEqual(await readFile(join(dest, file)), await readFile(join(src, file)));
    const { systems } = JSON.parse(await readFile(join(dest, file), 'utf8'));
    for (const system of systems) {
      const path = system.renderer?.material?.texture;
      if (path) assert.ok(files.some(name => path === 'effects/tex/' + name), path);
    }
  }
});
