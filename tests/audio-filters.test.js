import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AudioEffectRack } from '../src/audio-effects.js';
import { buildDR3FilterCurves, evaluateUnityEQCurve, sampleFilterLane, scheduleDR3FilterCurves } from '../src/audio-filters.js';
import { SongPlayer } from '../src/audio.js';

const guide = (kind, start, end, a, b = a) => ({
  kind, parent_ms: start, ms: end, parent_pos: a * 16, pos: b * 16,
  parent_width: 0, width: 0,
});
const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-5, `${actual} != ${expected}`);

test('same-kind guides average position before frequency mapping, including fake notes', () => {
  const notes = [guide(19, 1000, 2000, .2), guide(21, 1000, 2000, .8),
    guide(6, 1000, 2000, .2)];
  const fakeNotes = [guide(20, 1000, 2000, .8), guide(7, 1000, 2000, .8)];
  const c = buildDR3FilterCurves({ notes, fakeNotes }, 3, 8);
  near(sampleFilterLane(c.highpass, 1.5), 669);
  near(sampleFilterLane(c.lowpass, 1.5), 5462);
  near(sampleFilterLane(c.center, 1.5), 669);
  near(sampleFilterLane(c.gainDb, 1.5), 40 * Math.log10(2.2));
});

test('exact 100 ms lead, boundary jumps, continuous interior and seek', () => {
  const c = buildDR3FilterCurves({ notes: [guide(19, 1111, 2222, .5, .7)] }, 3, 8);
  near(sampleFilterLane(c.highpass, 1.0109), 20);
  near(sampleFilterLane(c.highpass, 1.011), 669);
  near(sampleFilterLane(c.highpass, 2.122), 20);
  assert.ok(sampleFilterLane(c.highpass, 1.7) > 669);
  const noLead = buildDR3FilterCurves({ notes: [guide(19, 1111, 2222, .5)] }, 3, 8, 0);
  near(sampleFilterLane(noLead.highpass, 1.05), 20);
  near(sampleFilterLane(noLead.highpass, 1.111), 669);
});

test('effect level zero is bypassed, starting before time zero works', () => {
  const chart = { notes: [guide(19, 50, 300, .5)] };
  const off = buildDR3FilterCurves(chart, 1, 0);
  assert.equal(off.enabled, false);
  near(sampleFilterLane(off.gainDb, .2), 0);
  near(sampleFilterLane(off.highpass, .2), 20);
  const on = buildDR3FilterCurves(chart, 1);
  near(sampleFilterLane(on.highpass, 0), 669);
  near(evaluateUnityEQCurve(.5), 669);
});

class Param {
  constructor() { this.value = 0; this.events = []; }
  cancelScheduledValues(t) { assert.equal(t, 0); this.events = []; }
  setValueAtTime(v, t) { assert.ok(Number.isFinite(v) && Number.isFinite(t)); this.events.push(['set', v, t]); }
  linearRampToValueAtTime(v, t) { this.events.push(['ramp', v, t]); }
}
class Node {
  constructor(context) {
    this.context = context;
    this.gain = new Param(); this.frequency = new Param(); this.Q = new Param();
    this.outputs = new Set();
  }
  connect(node) { this.outputs.add(node); return node; }
  disconnect() { this.outputs.clear(); }
}
class Context {
  constructor() { this.sampleRate = 48000; this.currentTime = 1; this.destination = new Node(this); }
  createGain() { return new Node(this); }
  createChannelSplitter() { return new Node(this); }
  createAnalyser() { return new Node(this); }
  createBiquadFilter() { return new Node(this); }
}

test('rack preserves external output; both tracks share filters and only music uses Gater', () => {
  globalThis.AudioContext = Context;
  const player = new SongPlayer();
  assert.ok(player.musicGain.outputs.has(player.musicEffects.input));
  assert.ok(player.musicEffects.output.outputs.has(player.mixEffects.input));
  assert.ok(player.fxGain.outputs.has(player.mixEffects.input));
  assert.ok(player.mixEffects.output.outputs.has(player.masterGain));
  player.configureFilters(false, 24);
  assert.ok(player.mixEffects.input.outputs.has(player.mixEffects.output));
  assert.ok(player.mixEffects.output.outputs.has(player.masterGain));
  player.configureFilters(true, 12);
  assert.equal(player.mixEffects.isEnabled('lowpass-extra'), false);
  player.configureFilters(true, 24);
  assert.equal(player.mixEffects.isEnabled('lowpass-extra'), true);
  const rack = new AudioEffectRack(player.ctx);
  rack.output.connect(player.masterGain);
  rack.add('test', player.ctx.createGain());
  assert.ok(rack.output.outputs.has(player.masterGain));
});

test('schedules discrete edges and cancels prior schedules on seek', () => {
  const ctx = new Context();
  const nodes = { paramEQ: new Node(ctx), highpass: new Node(ctx), lowpass: [new Node(ctx), new Node(ctx)] };
  const c = buildDR3FilterCurves({ notes: [guide(19, 1111, 2222, .5)] }, 3);
  scheduleDR3FilterCurves(nodes, c, ctx, 0, 2, 3);
  const events = nodes.highpass.frequency.events;
  assert.ok(events.some(([type, value, time]) => type === 'set' && value === 669 && Math.abs(time - 3.011) < 1e-8));
  scheduleDR3FilterCurves(nodes, c, ctx, 1.5, 2.1, 1.5);
  assert.deepEqual(nodes.highpass.frequency.events[0], ['set', 669, 2.1]);
  const a = nodes.lowpass[0].frequency.events, b = nodes.lowpass[1].frequency.events;
  assert.deepEqual(a, b);
});

test('ParamEQ includes a 5 ms guide between control ticks without pre-echo', () => {
  const c = buildDR3FilterCurves({ notes: [guide(6, 1102, 1107, .5)] }, 2, 8);
  near(sampleFilterLane(c.gainDb, 1.002), 0);
  const peak = sampleFilterLane(c.gainDb, 1.007);
  near(peak, 40 * Math.log10(1 + 1.2 * (1 - (2 / 3) ** .3)));
  assert.ok(sampleFilterLane(c.gainDb, 1.02) < peak);
});

test('ParamEQ and both pass filters share the same lead while EQ smooths at 60 Hz', () => {
  const chart = { notes: [6, 19, 21].map(k => guide(k, 1050, 1550, .5)) };
  const c = buildDR3FilterCurves(chart, 2, 8, 50);
  near(sampleFilterLane(c.gainDb, 1), 0);
  near(sampleFilterLane(c.gainDb, 1 + 1 / 60), 40 * Math.log10(1.4));
  near(sampleFilterLane(c.highpass, .99), 20);
  near(sampleFilterLane(c.lowpass, .99), 22000);
  near(sampleFilterLane(c.highpass, 1), 669);
  near(sampleFilterLane(c.lowpass, 1), 669);
});

test('slider updates use the source clock without restarting playback', () => {
  const player = Object.create(SongPlayer.prototype);
  const chart = { notes: [] };
  const calls = [];
  Object.assign(player, {
    playing: true, ctx: { currentTime: 12 }, sourceStart: 10, startedAt: 7,
    filterLevel: 8, gaterLevel: 8, filterLeadMs: 50, filterLowpassSlope: 12,
    prepareFilters(_, level, lead, slope) {
      assert.equal(lead, 50);
      assert.equal(slope, 12);
      this.filterLevel = level;
    },
    prepareGater(_, level) { this.gaterLevel = level; },
    scheduleFilters(from, when) { calls.push(['eq', from, when]); },
    scheduleGater(from, when) { calls.push(['gater', from, when]); },
  });
  player.setEffectLevels(chart, 0, 8);
  player.ctx.currentTime = 9.99;
  player.setEffectLevels(chart, 0, 10);
  player.playing = false;
  player.setEffectLevels(chart, 8, 0);
  assert.deepEqual(calls, [['eq', 5, 12], ['gater', 3, 10]]);
  assert.equal(player.filterLevel, 8);
  assert.equal(player.gaterLevel, 0);
});
