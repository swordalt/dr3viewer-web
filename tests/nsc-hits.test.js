import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeNscCurve } from '../src/curve.js';
import { parseChart, prepareChart } from '../src/chart.js';
import { Playfield } from '../src/playfield.js';
import { SceneRenderer } from '../src/renderer.js';

function fixture() {
  return new Playfield(prepareChart(parseChart(`#BPM [0]=130;
#BPMS[0]=0;
#SC [0]=0.5;
#SCI[0]=0;
<0><2><72.25><8><4><0><0><L>
<1><2><72.625><8><4><0.375:0;0.1875:0.25;0:0><0>`)));
}

test('single zero follows SC, multi NSC starts at the judge line and rises independently', () => {
  const field = fixture();
  const [a, b] = field.chart.notes;
  field.seek(a.ms - 100);
  assert.ok(Math.abs(field.place(a, {}).z / field.realNoteSpeed - 0.5) < 0.001);
  assert.equal(field.place(b, {}).z, 300);
  field.seek(a.ms);
  assert.equal(field.place(b, {}).z, 0);
  field.seek(field.chart.timeOf(72.4375));
  assert.ok(Math.abs(field.place(b, {}).z / field.realNoteSpeed - 600 / 130) < 0.001);
});

test('pending short NSC submits neither body nor arrow until its first key', () => {
  const field = fixture();
  const n = field.chart.notes[1];
  const renderer = { tailBatches: [], noteBatchList: [], cameraPos: [0, 9, -7],
    sprites: [], spritePool: [], placePool: [], noteInfo: {} };
  let calls = 0;
  const view = { active: [{ ...n, arror: 0 }], now: n.maxtime - 1, place() { calls++; return {}; } };
  SceneRenderer.prototype.fillNotes.call(renderer, view);
  assert.equal(calls, 0);
  view.now++;
  SceneRenderer.prototype.fillNotes.call(renderer, view);
  assert.equal(calls, 1);
});

test('L approach uses hit-time x and only ages effects for the remaining frame', () => {
  const field = fixture();
  const t = field.chart.notes[0].ms;
  field.seek(t - 15);
  const hits = [];
  field.onJudge = (n, x, age) => hits.push([n.id, x, age]);
  field.update(t + 5, 0.02);
  field.update(t + 25, 0.02);
  assert.deepEqual(hits, [[0, 2, 0.005]]);
});

test('unordered NSC uses the authored start and preserves source tangents across a time inversion', () => {
  const field = new Playfield(prepareChart(parseChart(`#BPM [0]=240;
#BPMS[0]=0;
<0><2><1><0><4><0.125:0;0.1095:0.125;0.935:0.1875;0.78:0.23435;0.0625:0.25;0:0><0>`)));
  const n = field.chart.notes[0];
  assert.equal(n.maxtime, 875);
  field.seek(874);
  assert.equal(field.place(n, {}).z, 300);
  field.update(875, 0.001);
  assert.equal(field.place(n, {}).z, 0);
  // Midpoint of the reordered segment (890.5–937.5 ms).
  assert.ok(Math.abs(n.acNSC.evaluate(914) - 813.0729507773771) < 0.001);
  field.seek(914);
  assert.ok(field.place(n, {}).z > 0);
  field.seek(500);
  assert.equal(field.place(n, {}).z, 300);
});

test('NSC clamps at both ends and the last interior duplicate wins', () => {
  const curve = makeNscCurve([[0, 0], [2, 4], [1, 2], [1, 3]]);
  assert.equal(curve.evaluate(-1), 0);
  assert.equal(curve.evaluate(1), 3);
  assert.equal(curve.evaluate(3), 4);
});
