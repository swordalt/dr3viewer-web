import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { buildDR3FilterCurves, sampleFilterLane } from '../src/audio-filters.js';

const source = readFileSync(new URL('../src/filters.worklet.js', import.meta.url), 'utf8');
function processor(sampleRate) {
  let Processor;
  runInNewContext(source, {
    sampleRate, AudioWorkletProcessor: class {},
    registerProcessor(name, type) {
      assert.equal(name, 'dr3-filters');
      Processor = type;
    },
  });
  return new Processor();
}

function render(rate, x, hp, lp, quantum = 128) {
  const dsp = processor(rate);
  const left = new Float32Array(x.length), right = new Float32Array(x.length);
  for (let i = 0; i < x.length; i += quantum) {
    const slice = a => a.subarray(i, i + quantum);
    const param = a => typeof a === 'number' ? [a] : slice(a);
    const y = [slice(left), slice(right)];
    const inputs = [slice(x), new Float32Array(y[0].length)];
    dsp.process([inputs], [y], { highpass: param(hp), frequency: param(lp), generation: [1] });
  }
  assert.ok(left.every(Number.isFinite));
  assert.ok(right.every(v => v === 0), 'left input leaked into right channel');
  return left;
}

const rms = a => Math.sqrt(a.reduce((p, v) => p + v * v, 0) / a.length);
const tone = (rate, hz) => Float32Array.from({ length: rate / 2 },
  (_, i) => Math.sin(2 * Math.PI * i * hz / rate + .4));

for (const rate of [44100, 48000, 96000]) {
  test('steady-state HP + LP response at ' + rate, () => {
    for (const [hp, lp, hz] of [[20, 3831, 3831], [20, 9217, 9217],
      [669, 669, 669], [669, 22000, 669], [669, 22000, 300], [20, 669, 1338]]) {
      const x = tone(rate, hz), y = render(rate, x, hp, lp);
      const r = f => Math.tan(Math.PI * hz / rate) / Math.tan(Math.PI * f / rate);
      const z = r(hp) ** 2;
      const expected = z / Math.sqrt(((1-z)**2 + z) * (1 + r(lp)**8));
      const actual = rms(y.subarray(rate / 4)) / rms(x.subarray(rate / 4));
      assert.ok(Math.abs(20 * Math.log10(actual / expected)) < .05);
    }
  });

  test('deep cutoff and HP release stay bounded at ' + rate, () => {
    const chart = { notes: [{ kind: 21, parent_ms: 200, ms: 340,
      parent_pos: 0, pos: 0, parent_width: 0, width: 0 }] };
    const c = buildDR3FilterCurves(chart, .5, 7, 0);
    const lp = Float32Array.from({ length: rate / 2 },
      (_, i) => sampleFilterLane(c.lowpass, i / rate));
    const hp = Float32Array.from(lp, (_, i) => i / rate < .1 ? 22000 : 20);
    for (const hz of [100, 1000, 4000, 21000, 22000]) {
      const x = tone(rate, hz);
      const y = render(rate, x, hp, lp);
      assert.ok(y.every(v => Math.abs(v) < 2), 'transient at ' + hz);
      if (hz === 4000) {
        assert.ok(rms(y.slice(rate * .23, rate * .29)) < .01);
        assert.ok(rms(y.slice(rate * .40)) > .6);
        assert.deepEqual(y, render(rate, x, hp, lp, 97));
      }
    }
  });
}

test('transport resets inside a quantum, including after silence', () => {
  const dsp = processor(48000);
  const x = new Float32Array(128).fill(1, 0, 64);
  const y = new Float32Array(128);
  const generation = new Float32Array(128).fill(1).fill(2, 64).fill(0, 100);
  dsp.process([[x]], [[y]], { highpass: [20], frequency: [669], generation });
  assert.ok(y[60] > .5);
  assert.ok(y.slice(64).every(v => v === 0));
  dsp.process([[]], [[y]], { highpass: [20], frequency: [20], generation: [3] });
  assert.ok(y.every(v => v === 0));
});

test('repeated opposing sweeps stay finite across channel and block boundaries', () => {
  const rate = 44100;
  const n = rate * 2;
  const x = Float32Array.from({ length: n }, (_, i) => .25 * Math.sin(i * 3.133) + .25 * Math.sin(i * .042));
  const hp = Float32Array.from(x, (_, i) => [20, 22000, 20, 669][Math.floor(i / 1031) % 4]);
  const lp = Float32Array.from(x, (_, i) => [22000, 9217, 20, 669][Math.floor(i / 769) % 4]);
  const y = render(rate, x, hp, lp);
  assert.ok(y.every(v => Math.abs(v) < 2));
  assert.deepEqual(y, render(rate, x, hp, lp, 256));
});

for (const rate of [44100, 48000, 96000]) {
  test('ParamEQ preserves center gain and Q at ' + rate, () => {
    for (const hz of [500, 1000, 2000]) {
      const x = tone(rate, hz), y = new Float32Array(x.length);
      processor(rate).process([[x]], [[y]], {
        generation: [1], highpass: [20], frequency: [22000], center: [1000], gainDb: [12],
      });
      const r = Math.tan(Math.PI * hz / rate) / Math.tan(Math.PI * 1000 / rate);
      const z = (r - 1 / r) ** 2;
      const expected = 10 * Math.log10((z + 10 ** .6) / (z + 10 ** -.6));
      const actual = 20 * Math.log10(rms(y.subarray(rate / 4)) / rms(x.subarray(rate / 4)));
      assert.ok(Math.abs(actual - expected) < .01, String(actual));
    }
  });
}

test('ParamEQ handles fast reversals, stereo isolation and a mid-block seek', () => {
  const x = tone(48000, 1500);
  const center = x.map((_, i) => 20 * 1100 ** Math.abs((i % 960) / 480 - 1));
  const generation = x.map((_, i) => i < 12003 ? 1 : 2);
  x.fill(0, 12003);
  function sweep(block) {
    const dsp = processor(48000), y = new Float32Array(x.length), right = y.slice();
    for (let i = 0; i < x.length; i += block) {
      const part = a => a.subarray(i, i + block);
      dsp.process([[part(x), new Float32Array(block)]], [[part(y), part(right)]], {
        highpass: [20], frequency: [22000], generation: part(generation),
        center: part(center), gainDb: [16],
      });
    }
    assert.ok(right.every(v => v === 0));
    assert.ok(y.subarray(12003).every(v => v === 0));
    assert.ok(y.every(v => Number.isFinite(v) && Math.abs(v) < 10));
    return y;
  }
  assert.deepEqual(sweep(128), sweep(71));
});

test('filter gestures on silent input produce no independent sound', () => {
  const chart = { notes: [19, 21].map(kind => ({ kind, parent_ms: 50, ms: 200,
    parent_pos: kind === 19 ? 16 : 0, pos: 0, width: 0, parent_width: 0 })) };
  const { highpass, lowpass } = buildDR3FilterCurves(chart, .3, 7, 0);
  const sample = lane => Float32Array.from({ length: 14400 }, (_, i) => sampleFilterLane(lane, i / 48000));
  const y = render(48000, new Float32Array(14400), sample(highpass), sample(lowpass));
  assert.ok(y.every(v => v === 0));
});

for (const rate of [44100, 48000, 96000]) {
  test('HP onset uses stored energy and settles at ' + rate, () => {
    const x = tone(rate, 80).map(v => .35 * v);
    const onset = Math.round(.15 * rate);
    x.fill(0, onset);
    const hp = x.map((_, i) => i < onset ? 20 : 834);
    const y = render(rate, x, hp, 22000);
    assert.ok(rms(y.slice(onset, onset + Math.round(.001 * rate))) > .3);
    assert.ok(rms(y.slice(onset + Math.round(.02 * rate))) < .00001);
    assert.ok(y.every(v => Math.abs(v) < 1.5));
    assert.deepEqual(y, render(rate, x, hp, 22000, 71));
    const quiet = render(rate, x.map(v => v * .001), hp, 22000);
    assert.ok(quiet.every(v => Math.abs(v) < .003));
  });
}

test('a seek into highpass clears both the stored signal and the attack', () => {
  const dsp = processor(48000), x = tone(48000, 80), y = x.slice();
  x.fill(0, 5010);
  dsp.process([[x]], [[y]], {
    frequency: [22000], highpass: x.map((_, i) => i < 5000 ? 20 : 834),
    generation: x.map((_, i) => i < 5010 ? 1 : 2),
  });
  assert.ok(y.subarray(5010).every(v => v === 0));
  assert.equal(dsp.attackLeft, 0);
});

test('a non-finite sample clears only the affected channel', () => {
  const dsp = processor(48000);
  const x = new Float32Array(256).fill(0.25);
  const left = x.slice(), right = x.slice();
  const bad = x.slice();
  bad[63] = NaN;
  const highpass = new Float32Array(256).fill(20).fill(1200, 128);
  dsp.process([[bad, x]], [[left, right]], { generation: [1], highpass, frequency: [12000] });
  assert.equal(left[63], 0);
  assert.deepEqual(right, render(48000, x, highpass, 12000));
  assert.deepEqual(left.slice(64), render(48000, x.slice(64), highpass.slice(64), 12000));
});
