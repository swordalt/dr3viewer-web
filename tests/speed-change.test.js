import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildSpeedChanges, speedChangeAlpha } from '../src/speed-change.js';
import { prepareChart, parseChart } from '../src/chart.js';

test('SC uses chart offset, BPM and a 123.4 ms lead, then holds the tint', () => {
  const chart = prepareChart(parseChart([
    '#OFFSET=0.25;', '#BEAT=1;', '#BPM_NUMBER=1;', '#BPM [0]=120;', '#BPMS[0]=0;',
    '#SC [0]=1;', '#SCI[0]=0;', '#SC [1]=2;', '#SCI[1]=1;',
  ].join('\n')));
  const changes = buildSpeedChanges(chart);
  assert.equal(changes[0].start, 2126.6);
  assert.deepEqual(speedChangeAlpha(changes, 2126.6), { down: 0, up: 0 });
  assert.deepEqual(speedChangeAlpha(changes, 4500), { down: 0, up: .1 });
});

const timeline = speeds => buildSpeedChanges({
  scs: speeds.map(([sci, sc]) => ({ sci, sc })), timeOf: ms => ms + 123.4,
});
test('speed is compared with 1, including stops, reverse and normal reset', () => {
  const changes = timeline([[0, 3], [300, 2], [600, -1], [900, 0], [1200, .5], [1500, 1]]);
  const at = ms => speedChangeAlpha(changes, ms);
  assert.equal(at(450).up, .1);
  for (const ms of [750, 1050, 1350]) assert.equal(at(ms).down, .1);
  assert.deepEqual(at(1700), { down: 0, up: 0 });
  assert.equal(at(450).up, .1);
});
test('interrupted fades preserve both alphas and equal speeds do not restart', () => {
  const changes = timeline([[0, 2], [25, 2], [50, 0], [100, 1]]);
  assert.equal(changes.length, 3);
  const a = speedChangeAlpha(changes, 100);
  assert.ok(Math.abs(a.down - .075) < 1e-7 && Math.abs(a.up - .01875) < 1e-7);
  assert.deepEqual(speedChangeAlpha(changes, 250), { down: 0, up: 0 });
});
