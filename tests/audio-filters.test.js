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
  const c = buildDR3FilterCurves({ notes, fakeNotes }, 3, 8, 0);
  near(sampleFilterLane(c.highpass, 1.5), 669);
  near(sampleFilterLane(c.lowpass, 1.5), 5462);
  near(sampleFilterLane(c.center, 1.5), 669);
  near(sampleFilterLane(c.gainDb, 1.5), 40 * Math.log10(2.2 - 1.2 * (2 / 3) ** 31));
});

test('frequency mapping matches all serialized keys, Hermite midpoints and clamps', () => {
  [20, 41, 82, 165, 332, 669, 1354, 2728, 5462, 11059, 22000].forEach(
    (value, i) => near(evaluateUnityEQCurve(i / 10), value));
  near(evaluateUnityEQCurve(.25), (82 + 165) / 2 + .0125 * (620 - 1250));
  near(evaluateUnityEQCurve(.85), (5462 + 11059) / 2 + .0125 * (41655.008 - 82690));
  near(evaluateUnityEQCurve(-.1), 20);
  near(evaluateUnityEQCurve(1.1), 22000);
});

test('frequency mapping is monotone and bounded between keys', () => {
  let previous = 20;
  for (let i = 0; i <= 4096; i++) {
    const frequency = evaluateUnityEQCurve(i / 4096);
    assert.ok(frequency >= previous && frequency <= 22000);
    previous = frequency;
  }
});

test('overlapping guides keep ordered lanes and right-continuous edges', () => {
  const chart = { notes: [
    guide(21, 100, 180, 0), guide(22, 180, 230, 0.7),
    guide(19, 100, 150, 1), guide(20, 130, 220, 0.2),
    guide(6, 90, 230, 0, 1), guide(7, 150, 250, 1, 0),
  ] };
  for (const lead of [-25, 0, 100]) {
    const curves = buildDR3FilterCurves(chart, 0.5, 10, lead);
    for (const name of ['center', 'gainDb', 'highpass', 'lowpass']) {
      const lane = curves[name];
      let previous = -Infinity;
      for (const { time, before, value } of lane) {
        assert.ok(time > previous);
        assert.ok(Number.isFinite(before) && Number.isFinite(value));
        assert.equal(sampleFilterLane(lane, time), value);
        previous = time;
      }
    }
  }
});

test('default applies 25 ms compensation before aligning HP attacks', () => {
  const chart = { notes: [6, 19, 21].map(k => guide(k, 1000, 1120, .5)) };
  const c = buildDR3FilterCurves(chart, 2);
  near(sampleFilterLane(c.highpass, 1.0249), 20);
  near(sampleFilterLane(c.lowpass, 1.0249), 22000);
  near(sampleFilterLane(c.gainDb, 1.0249), 0);
  near(sampleFilterLane(c.highpass, 1.025), 20);
  near(sampleFilterLane(c.highpass, 1.02667), 669);
  near(sampleFilterLane(c.lowpass, 1.025), 669);
  near(sampleFilterLane(c.lowpass, 1.037), 669);
  near(sampleFilterLane(c.gainDb, 1.025), 40 * Math.log10(1.35));
  near(sampleFilterLane(c.highpass, 1.16), 20);
  near(sampleFilterLane(c.lowpass, 1.16), 22000);
});

test('explicit 100 ms lead, boundary jumps, continuous interior and seek', () => {
  const c = buildDR3FilterCurves({ notes: [guide(19, 1111, 2222, .5, .7)] }, 3, 8, 100);
  near(sampleFilterLane(c.highpass, 1.0053), 20);
  assert.ok(sampleFilterLane(c.highpass, 1.021) > 669);
  near(sampleFilterLane(c.highpass, 2.122), 20);
  near(sampleFilterLane(c.highpass, 2.128), 20);
  assert.ok(sampleFilterLane(c.highpass, 1.7) > 669);
  const noLead = buildDR3FilterCurves({ notes: [guide(19, 1111, 2222, .5)] }, 3, 8, 0);
  near(sampleFilterLane(noLead.highpass, 1.05), 20);
  near(sampleFilterLane(noLead.highpass, 1.121), 669);
});

test('effect level zero is bypassed, starting before time zero works', () => {
  const chart = { notes: [guide(19, 50, 300, .5)] };
  const off = buildDR3FilterCurves(chart, 1, 0);
  assert.equal(off.enabled, false);
  near(sampleFilterLane(off.gainDb, .2), 0);
  near(sampleFilterLane(off.highpass, .2), 20);
  const on = buildDR3FilterCurves(chart, 1, 7, 100);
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

}

test('rack preserves external output; both tracks share filters and only music uses Gater', () => {
  globalThis.AudioContext = Context;
  const player = new SongPlayer();
  assert.ok(player.musicGain.outputs.has(player.musicEffects.input));
  assert.ok(player.musicEffects.output.outputs.has(player.mixEffects.input));
  assert.ok(player.fxGain.outputs.has(player.mixEffects.input));
  assert.ok(player.mixEffects.output.outputs.has(player.masterGain));
  assert.ok(player.mixEffects.input.outputs.has(player.mixEffects.output));
  const rack = new AudioEffectRack(player.ctx);
  rack.output.connect(player.masterGain);
  rack.add('test', player.ctx.createGain());
  assert.ok(rack.output.outputs.has(player.masterGain));
});

const params = () => new Map(['generation', 'highpass', 'frequency', 'center', 'gainDb']
  .map(name => [name, new Param()]));

test('source-clock jumps are sampled on seek and cancel earlier ramps', () => {
  const ctx = new Context(), nodes = params();
  const c = buildDR3FilterCurves({ notes: [guide(19, 1111, 2222, .5)] }, 3);
  scheduleDR3FilterCurves(nodes, c, ctx, 0, 2, 3);
  const events = nodes.get('highpass').events;
  assert.ok(events.some(([type, value, time]) =>
    type === 'set' && Math.abs(value - 669) < 1e-5 && Math.abs(time - (2 + 54400 / 48000)) < 1e-8));
  scheduleDR3FilterCurves(nodes, c, ctx, 1.141, 2.1, 1.5);
  const [type, value, time] = nodes.get('highpass').events[0];
  assert.equal(type, 'set');
  near(time, 2.1);
  near(value, sampleFilterLane(c.highpass, 1.141));
  near(value, 669);
});

test('ParamEQ samples half-open guides once per Unity Update, including on release', () => {
  const chart = { notes: [guide(6, 1002, 1007, .1), guide(7, 1100, 1150, .8)] };
  const c = buildDR3FilterCurves(chart, 2, 8, 0);
  near(sampleFilterLane(c.gainDb, 1.01), 0); // entirely between frames
  let pos = .5 + .5 * (2 / 3) ** 66;
  let gain = 1;
  for (let frame = 66; frame < 73; frame++) {
    const active = frame < 69;
    pos += ((active ? .8 : .5) - pos) / 3;
    gain += ((active ? 2.2 : 1) - gain) / 3;
    near(sampleFilterLane(c.center, frame / 60), evaluateUnityEQCurve(pos));
    near(sampleFilterLane(c.gainDb, frame / 60), 40 * Math.log10(gain));
  }
});

test('calibration translates the EQ curve without changing the sampled positions', () => {
  const chart = { notes: [guide(6, 1002, 1249, .1, .85)] };
  const base = buildDR3FilterCurves(chart, 2, 8, 0);
  for (const lead of [-25, 7, 50]) {
    const c = buildDR3FilterCurves(chart, 2, 8, lead);
    for (const key of ['center', 'gainDb']) {
      for (const t of [1, 1.019, 1.18, 1.25, 1.489]) {
        near(sampleFilterLane(c[key], t - lead / 1000), sampleFilterLane(base[key], t));
      }
    }
  }
});

test('pass filters keep exact edges, even for sub-frame guides', () => {
  const chart = { notes: [19, 21].map(k => guide(k, 1052, 1057, .5)) };
  const c = buildDR3FilterCurves(chart, 2, 8, 50);
  near(sampleFilterLane(c.highpass, 1.0019), 20);
  near(sampleFilterLane(c.lowpass, 1.0019), 22000);
  near(sampleFilterLane(c.highpass, 1.002), 669);
  near(sampleFilterLane(c.lowpass, 1.002), 669);
  near(sampleFilterLane(c.highpass, 1.021), 20);
  near(sampleFilterLane(c.lowpass, 1.021), 22000);
});

test('hardware latency does not move FX', () => {
  const ctx = new Context();
  const player = new SongPlayer(ctx);
  ctx.baseLatency = .01;
  ctx.outputLatency = .045;
  player.prepareFilters({ notes: [] }, 0, -25);
});

test('slider updates use the source clock without restarting playback', () => {
  const player = Object.create(SongPlayer.prototype);
  const chart = { notes: [] };
  const calls = [];
  Object.assign(player, {
    playing: true, ctx: { currentTime: 12 }, sourceStart: 10, startedAt: 7,
    filterLevel: 8, gaterLevel: 8, filterLeadMs: 50,
    prepareFilters(_, level, lead) {
      assert.equal(lead, 50);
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

test('a partial last frame ramps to the interpolated end instead of skipping it', () => {
  const ctx = new Context();
  const nodes = params();
  const c = buildDR3FilterCurves({ notes: [guide(6, 1000, 1500, .5)] }, 1.032);
  scheduleDR3FilterCurves(nodes, c, ctx, 1.026, 4, .006);
  const events = nodes.get('gainDb').events;
  near(events[0][1], sampleFilterLane(c.gainDb, 1.026));
  assert.equal(events.at(-1)[0], 'ramp');
  near(events.at(-1)[1], sampleFilterLane(c.gainDb, 1.032));
  near(events.at(-1)[2], 4.006);
});

test('one shared processor handles transport, bypass and errors', async t => {
  const ctx = new Context(), player = new SongPlayer(ctx);
  const original = globalThis.AudioWorkletNode;
  t.after(() => {
    if (original === undefined) delete globalThis.AudioWorkletNode;
    else globalThis.AudioWorkletNode = original;
  });
  t.mock.method(console, 'warn', () => {});
  assert.equal(await player.initFilters(), false);
  let loads = 0;
  ctx.audioWorklet = {
    async addModule(url) {
      assert.match(url.pathname, /filters\.worklet\.js$/);
      if (++loads === 1) throw new Error('Module unavailable');
    },
  };
  globalThis.AudioWorkletNode = class extends Node {
    constructor(context, id, options) {
      super(context);
      assert.equal(id, 'dr3-filters');
      assert.deepEqual(options.outputChannelCount, [2]);
      this.parameters = params();
    }
  };
  assert.equal(await player.initFilters(), false);
  assert.deepEqual(await Promise.all([player.initFilters(), player.initFilters()]), [true, true]);
  assert.equal(loads, 2);
  const dsp = player.filterDSP;
  assert.ok(await player.initFilters());
  assert.equal(player.filterDSP, dsp);
  player.original = { duration: 3 };
  const chart = { notes: [guide(21, 1000, 1300, 0)] };
  player.prepareFilters(chart, 7, 0);
  assert.deepEqual([...player.mixEffects.input.outputs], [dsp]);
  assert.deepEqual([...dsp.outputs], [player.mixEffects.output]);
  player.scheduleFilters(1.03725, 2, true);
  near(dsp.parameters.get('frequency').events[0][1], 25);
  const transport = dsp.parameters.get('generation');
  player.scheduleFilters(1.04, 2.01);
  assert.deepEqual(transport.events, [['set', 1, 2]]);
  player.stopSources();
  assert.deepEqual(transport.events, [['set', 0, 1]]);
  player.prepareFilters(chart, 0, 0);
  assert.equal(dsp.outputs.size, 0);
  player.prepareFilters(chart, 7, 0);
  player.scheduleFilters(1.3, 2.1);
  assert.deepEqual(transport.events, [['set', 2, 2.1]]);
  const fail = dsp.onprocessorerror;
  fail();
  assert.equal(player.filterDSP, null);
  assert.deepEqual([...player.mixEffects.input.outputs], [player.mixEffects.output]);
  assert.equal(dsp.outputs.size, 0);

  Object.assign(player, { playing: true, sourceStart: 0, startedAt: 0 });
  ctx.currentTime = 1.03725;
  assert.ok(await player.initFilters());
  const replacement = player.filterDSP;
  fail();
  assert.deepEqual([...player.mixEffects.input.outputs], [replacement]);
  assert.deepEqual([...replacement.outputs], [player.mixEffects.output]);
  near(replacement.parameters.get('frequency').events[0][1], 25);
  assert.deepEqual(replacement.parameters.get('generation').events, [['set', 3, ctx.currentTime]]);
});

test('sustained deep cuts retain their measured tail and reopen immediately', () => {
  const chart = { notes: [guide(21, 1000, 1100, 0)] };
  const { lowpass } = buildDR3FilterCurves(chart, 2, 7, 0);
  for (const [t, hz] of [[1.00325, 22000], [1.00725, 30], [1.03725, 25],
    [1.06725, 20], [1.0999, 20], [1.1, 22000]]) near(sampleFilterLane(lowpass, t), hz);
});

test('moving cutoff starts at the guide position and short accents survive', () => {
  const notes = [guide(21, 1000, 1100, .5, .4), guide(21, 1200, 1210, 0)];
  const { lowpass } = buildDR3FilterCurves({ notes }, 2, 7, 0);
  near(sampleFilterLane(lowpass, 1.05), evaluateUnityEQCurve(.45));
  assert.ok(sampleFilterLane(lowpass, 1.008) < 669);
  near(sampleFilterLane(lowpass, 1.209), 20);
  assert.ok(lowpass.every((p, i) => !i || p.time > lowpass[i - 1].time));
});

test('Unity tap sounds include HP, LP and mover tails and exclude centers', () => {
  const ctx = new Context();
  ctx.createBuffer = (n, length, sampleRate) => {
    const channels = Array.from({ length: n }, () => new Float32Array(length));
    return { numberOfChannels: n, length, sampleRate, duration: length / sampleRate,
      getChannelData: i => channels[i], copyToChannel: (a, i) => channels[i].set(a) };
  };
  const player = new SongPlayer(ctx);
  player.original = ctx.createBuffer(2, 48000, 48000);
  const hit = ctx.createBuffer(1, 1, 48000);
  hit.getChannelData(0)[0] = 1;
  player.se = { hit, flick: ctx.createBuffer(1, 1, 48000) };
  const notes = [19, 20, 21, 22, 23, 24].map((kind, i) => guide(kind, 0, 100 * (i + 1), .5));
  notes.push(guide(1, 0, 200, .5), guide(20, 0, 400, .5));
  player.prepare({ notes });
  for (const ch of [0, 1]) {
    const x = player.fx.getChannelData(ch);
    assert.equal(x.filter(Boolean).length, 3);
    for (const i of [9600, 19200, 28800]) near(x[i], .65);
  }
});

test('highpass timing leaves shared, overlapping and shallow guides unchanged', () => {
  const notes = [guide(19, 100, 300, .5), guide(20, 200, 400, .6),
    guide(19, 500, 600, .2), guide(19, 700, 800, .5), guide(20, 700, 800, .7)];
  const { highpass } = buildDR3FilterCurves({ notes }, 1, 7, 0);
  for (const [t, hz] of [[.09999, 20], [.1, 669], [.4, 20], [.5, 82],
    [.6, 20], [.69999, 20], [.7, 1354], [.8, 20]]) near(sampleFilterLane(highpass, t), hz);
});
