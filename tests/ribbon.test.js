import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SceneRenderer } from '../src/renderer.js';

test('a live slide crossing behind the judge line remains in the draw batch', () => {
  const ribbons = [];
  const renderer = {
    tailBatches: [{ begin() {}, end() {}, add(points) { ribbons.push([...points]); } }],
    noteBatchList: [], cameraPos: [0, 9, -7], sprites: [], spritePool: [], placePool: [],
    P: new Float32Array(24), noteInfo: {},
  };
  const note = { tail: true, tailMaterial: 0, parent_pos: 14, pos: 14, width: 2, parent_width: 2 };
  for (const z of [0, -2]) {
    SceneRenderer.prototype.fillNotes.call(renderer, {
      active: [note], place: () => ({ z, pz: -14400 }),
    });
    assert.equal(ribbons.at(-1)[2], -14400);
    assert.equal(ribbons.at(-1)[5], z);
  }
  assert.equal(ribbons.length, 2);
});
