import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { HitEffects, JudgeSprites } from '../src/particles.js';
import { SceneRenderer } from '../src/renderer.js';

const read = path => JSON.parse(readFileSync(new URL('../public/assets/' + path, import.meta.url)));
const manifest = read('manifest.json');

function fixture() {
  const hits = new HitEffects(null);
  hits.byKind = manifest.effects.byKind;
  for (const [name, file] of Object.entries(manifest.effects.prefabs)) hits.prefabs.set(name, read(file));
  return hits;
}

const visible = SceneRenderer.prototype.inView.bind({
  cameraBasis: { position: [0, 9, -7], forward: [0, -0.5, Math.sqrt(3) / 2] },
  viewSlope: Math.hypot(1, 16 / 9) / Math.sqrt(3),
});

test('the prefab can reach the camera even when the hit center is outside', () => {
  const hits = fixture();
  assert.equal(visible(92, 0, 0, 0), false);
  hits.enqueue(10, 92, 1, 0);
  hits.enqueue(10, 92, 128, 0);
  hits.flush(visible);
  assert.equal(hits.effects.length, 1);
  assert.equal(hits.pending[0].width, 1);
  hits.update(3);
  hits.flush(visible);
  assert.equal(hits.pending.length, 0);
});

test('delayed visibility restores bursts at their current age, including sub-emitters', () => {
  const hits = fixture();
  hits.enqueue(10, 100, 1, 0.01);
  hits.flush(visible);
  hits.update(0.03);
  hits.flush(visible);
  hits.update(0.02);
  hits.flush(() => true);
  const root = hits.effects[0].systems.find(s => s.def.root);
  assert.ok(Math.abs(root.time - 0.06) < 1e-8);
  assert.ok(root.children.length > 0);
  assert.ok(Math.abs(root.children[0].time - 0.02) < 1e-8);
  hits.enqueue(10, 100, 1, 0);
  hits.flush(visible);
  hits.clear();
  hits.flush(() => true);
  assert.equal(hits.effects.length, 0);
});

test('screen-relative minimum sizes bypass world-space rejection', () => {
  const hits = fixture();
  hits.prefabs.get(hits.byKind[10]).systems.find(s => s.root).renderer.minSize = 0.1;
  hits.enqueue(10, 100, 1, 0);
  hits.flush(visible);
  assert.equal(hits.effects.length, 1);
});

test('overlap merging is opt-in and scoped to one frame, position, width and prefab', () => {
  const hits = fixture();
  for (let i = 0; i < 2; i++) hits.enqueue(10, 0, 4, 0);
  hits.flush(visible);
  assert.equal(hits.effects.length, 2);
  hits.clear();
  hits.mergeOverlaps = true;
  for (let i = 0; i < 10; i++) hits.enqueue(10, 0, 4, 0);
  hits.enqueue(10, 0, 16, 0);
  hits.enqueue(10, 1, 4, 0);
  hits.enqueue(1, 0, 4, 0);
  hits.flush(visible);
  assert.equal(hits.effects.length, 4);
  hits.enqueue(10, 0, 4, 0);
  hits.flush(visible);
  assert.equal(hits.effects.length, 5);
});

test('judgement text is checked independently at its animated position', () => {
  const judge = new JudgeSprites(null);
  judge.judge = manifest.judge;
  let drawn = 0;
  const batch = { begin() {}, add() { drawn++; }, end() {} };
  judge.kinds = new Map([['perfectJ', { meta: manifest.judge.sprites.perfectJ, batch }]]);
  judge.spawn('perfectJ', 92, 0.05);
  judge.draw(visible);
  assert.equal(drawn, 0);
  judge.update(0.01);
  judge.draw(() => true);
  assert.equal(drawn, 1);
});

test('a running effect keeps its clock while outside the camera', () => {
  const hits = fixture();
  hits.enqueue(10, 0, 1);
  hits.flush(visible);
  let drawn = 0;
  hits.drawSystem = () => { drawn++; };
  hits.draw({ fov: 60 }, () => false);
  assert.equal(drawn, 0);
  hits.update(0.07);
  hits.draw({ fov: 60 }, visible);
  assert.ok(drawn > 0);
  assert.equal(hits.effects[0].systems.find(s => s.def.root).time, 0.07);
});
