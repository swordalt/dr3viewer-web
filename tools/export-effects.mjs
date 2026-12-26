// node tools/export-effects.mjs <Reconstructed project>/Assets
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { exportEffect, parseEffectSlots } from './particles.mjs';

const assets = path.resolve(process.argv[2] ?? '../Assets');
const pack = path.join(assets, 'Hit & Slashes Vol.3');
const out = fileURLToPath(new URL('../public/assets/', import.meta.url));
const manifestPath = path.join(out, 'manifest.json');
const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
const scene = fs.readFileSync(path.join(assets, 'DR3ViewerNext/Scenes/game.unity'), 'utf8');
const index = new Map();
for (const rel of fs.readdirSync(pack, { recursive: true }).sort()) {
  if (!rel.endsWith('.meta')) continue;
  const file = path.join(pack, rel);
  const guid = fs.readFileSync(file, 'utf8').match(/^guid: (\w+)/m)?.[1];
  if (guid) index.set(guid, file.slice(0, -5));
}
function resolve(guid) {
  if (!index.has(guid)) throw new Error('Missing effect dependency ' + guid);
  return index.get(guid);
}
const byKind = parseEffectSlots(scene).map(guid =>
  guid === null ? null : path.basename(resolve(guid), '.prefab'));
const prefabs = {};
const textures = new Map();
function texture(file) {
  const target = 'effects/tex/' + path.basename(file);
  if (textures.has(target) && textures.get(target) !== file) throw new Error(target);
  textures.set(target, file);
  return target;
}
const data = new Map();
for (const name of new Set(byKind.filter(Boolean))) {
  const file = path.join(pack, 'Prefabs', name + '.prefab');
  prefabs[name] = 'effects/' + name + '.json';
  data.set(prefabs[name], JSON.stringify(exportEffect(file, resolve, texture)));
}
fs.mkdirSync(path.join(out, 'effects/tex'), { recursive: true });
for (const [target, file] of textures) fs.copyFileSync(file, path.join(out, target));
for (const [target, json] of data) fs.writeFileSync(path.join(out, target), json);
manifest.effects = { byKind, prefabs };
fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
console.log(byKind, data.size, textures.size);
