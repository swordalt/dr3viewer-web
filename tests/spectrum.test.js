import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Spectrum, FFT_SIZE } from '../src/spectrum.js';
import { SongPlayer } from '../src/audio.js';

const rate = 48000;
const tone = (frequency, amplitude = 1) => ({
  getFloatTimeDomainData(data) {
    assert.equal(data.length, FFT_SIZE);
    for (let i = 0; i < data.length; i++) data[i] = amplitude * Math.sin(2 * Math.PI * frequency * i / rate);
  },
});

test('post-DSP waveform preserves frequency bands and linear amplitude', () => {
  const spectrum = new Spectrum(rate);
  const levels = spectrum.update(tone(1000), 10);
  const peak = Math.max(...levels);
  assert.equal(levels.indexOf(peak), 17); // 1000 Hz
  const quiet = new Spectrum(rate).update(tone(1000, 0.2), 10);
  assert.ok(Math.abs(quiet[17] / peak - 0.2) < 1e-5);
});

test('paused spectrum decays using the existing smoothing constant', () => {
  const spectrum = new Spectrum(rate);
  const before = spectrum.update(tone(1000), 10)[17];
  const after = spectrum.update(null, 0.1)[17];
  assert.ok(Math.abs(after / before - Math.exp(-0.8)) < 1e-6);
});

test('silent post-DSP signal produces no frequency energy', () => {
  const levels = new Spectrum(rate).update(tone(1000, 0), 1);
  assert.ok(levels.every(v => v === 0));
});

test('spectrum observes master channel zero without a second audible route', () => {
  class Node {
    constructor(context) { this.context = context; this.outputs = []; this.gain = {}; this.frequency = {}; this.Q = {}; }
    connect(node, output = 0) { this.outputs.push({ node, output }); return node; }
    disconnect() { this.outputs = []; }
  }
  class Context {
    constructor() { this.destination = new Node(this); }
    createGain() { return new Node(this); }
    createBiquadFilter() { return new Node(this); }
    createChannelSplitter(count) { assert.equal(count, 2); return new Node(this); }
    createAnalyser() { return new Node(this); }
  }
  globalThis.AudioContext = Context;
  try {
    const player = new SongPlayer();
    assert.equal(player.spectrumAnalyser.fftSize, FFT_SIZE);
    assert.deepEqual(player.masterGain.outputs.map(o => o.node), [player.ctx.destination, player.spectrumSplitter]);
    assert.deepEqual(player.spectrumSplitter.outputs, [{ node: player.spectrumAnalyser, output: 0 }]);
    assert.equal(player.spectrumAnalyser.outputs.length, 0);
  } finally { delete globalThis.AudioContext; }
});

test('over-range EQ windows remain bounded without clipping or changing quiet signals', () => {
  const read = amplitude => new Spectrum(rate).update(tone(937.5, amplitude), 10);
  const full = read(1), hot = read(4.84), quiet = read(.25);
  assert.ok(Math.abs(Math.max(...full) - .35875) < .001);
  for (let i = 0; i < full.length; i++) {
    assert.ok(Math.abs(hot[i] - full[i]) < 1e-5);
    assert.ok(Math.abs(quiet[i] - .25 * full[i]) < 1e-5);
  }
});
