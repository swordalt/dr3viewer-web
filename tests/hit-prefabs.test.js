import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { HitEffects } from '../src/particles.js';

const read = file => readFileSync(new URL('../public/assets/' + file, import.meta.url));
const { effects } = JSON.parse(read('manifest.json'));
const hits = new HitEffects(null);
hits.byKind = effects.byKind;
for (const [name, file] of Object.entries(effects.prefabs)) {
  hits.prefabs.set(name, JSON.parse(read(file)));
}

test('bundled effect slots and referenced PNGs resolve', () => {
  assert.deepEqual(hits.byKind.slice(19, 26), Array(7).fill('hit-white-2'));
  assert.deepEqual(hits.byKind.slice(26, 28), ['hit-red-1', 'hit-red-1']);
  for (const name of new Set(hits.byKind)) {
    const prefab = hits.prefabs.get(name);
    assert.equal(prefab.name, name);
    for (const def of prefab.systems) {
      if (def.renderer?.material) assert.equal(read(def.renderer.material.texture).readUInt32BE(), 0x89504e47);
      for (const sub of def.subEmitters) assert.ok(prefab.systems[sub.system].isSubEmitter);
    }
  }
});

test('white impact skips inactive sw but keeps the glow', () => {
  hits.clear();
  hits.spawn(10, 0, 4);
  const names = hits.effects[0].systems.map(s => s.def.name);
  assert.ok(names.includes('glow'));
  assert.ok(!names.includes('sw'));
});

test('particles with separate size axes retain their independent height', () => {
  const prefab = structuredClone(hits.prefabs.get('hit-white-2'));
  const glow = prefab.systems.find(s => s.name === 'glow');
  Object.assign(glow.main, { size3D: true, size: { s: 0, a: 6 }, sizeY: { s: 0, a: 1 } });
  const fixture = new HitEffects(null);
  fixture.byKind = [prefab.name];
  fixture.prefabs.set(prefab.name, prefab);
  fixture.spawn(0, 0, 4);
  const [particle] = fixture.effects[0].systems.find(s => s.def === glow).particles;
  assert.equal(particle.startSize, 6);
  assert.equal(particle.startSizeY, 1);
});
