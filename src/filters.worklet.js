const K1 = 1.8477590650225735; // 1 / Q1
const K2 = 0.7653668647301796; // 1 / Q2

function valueAt(values, i) {
  return values.length === 1 ? values[0] : values[i];
}

// Each channel has two lowpass stages followed in storage by the highpass pair.
const HP_OFFSET = 8;

class FiltersProcessor extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [
      { name: 'center', defaultValue: 669, minValue: 20, maxValue: 22000, automationRate: 'a-rate' },
      { name: 'gainDb', defaultValue: 0, minValue: 0, maxValue: 16, automationRate: 'a-rate' },
      { name: 'highpass', defaultValue: 20, minValue: 20, maxValue: 22000, automationRate: 'a-rate' },
      { name: 'frequency', defaultValue: 22000, minValue: 20, maxValue: 22000, automationRate: 'a-rate' },
      { name: 'generation', defaultValue: 0, minValue: 0, maxValue: 65535, automationRate: 'a-rate' },
    ];
  }

  constructor() {
    super();
    this.eq = new Float64Array(4);
    this.eqHz = this.db = -1;
    this.eqG = this.mix = this.eqA = 0;
    this.follow = -Math.expm1(-1 / (.0015 * sampleRate));
    this.state = new Float64Array(12);
    this.generation = 0;
    this.hpHz = -1;
    this.hpTarget = -1;
    this.hpDamping = 1;
    this.attackLeft = this.attackFrames = this.attackDepth = 0;
    this.inputPeak = new Float64Array(2);
    this.peakDecay = Math.exp(-1 / (.015 * sampleRate));
    this.hpG = this.hpA = 0;
    this.frequency = -1;
    this.g = this.a1 = this.a2 = 0;
    this.limit = Math.min(22000, sampleRate * .499);
    this.scale = Math.PI / sampleRate;
  }

  updatePeak(target, db) {
    if (db === 0) {
      if (this.db !== 0) this.eq.fill(0);
      this.db = 0;
      return;
    }
    if (this.eqHz < 0 || this.db === 0) {
      this.logHz = Math.log(target);
    } else if (target !== this.eqHz) {
      const goal = Math.log(target);
      this.logHz += (goal - this.logHz) * this.follow;
      if (Math.abs(goal - this.logHz) < 1e-7) this.logHz = goal;
      else target = Math.exp(this.logHz);
    }
    if (target === this.eqHz && db === this.db) return;
    const g = Math.tan(this.scale * target);
    if (g < this.eqG) {
      const scale = Math.sqrt((1 + g * g) / (1 + this.eqG * this.eqG));
      for (let j = 0; j < 4; j++) this.eq[j] *= scale;
    }
    const A = 10 ** (db / 40);
    this.eqA = 1 / (1 + g * (g + 1 / A));
    this.mix = A - 1 / A;
    this.eqG = g;
    this.eqHz = target;
    this.db = db;
  }

  peak(x, j) {
    const s = this.eq, g = this.eqG;
    const band = (s[j] + g * (x - s[j + 1])) * this.eqA;
    const low = s[j + 1] + g * band;
    s[j] = 2 * band - s[j];
    s[j + 1] = 2 * low - s[j + 1];
    return x + this.mix * band;
  }

  // Shape abrupt high-pass transitions using the existing filter state.
  startHighpassAttack(target) {
    const edge = Math.min(1, (target / this.hpTarget - 4) / 6);
    const hz = Math.min(900, target);
    this.attackFrames = Math.ceil(1.5 * sampleRate / hz);
    this.attackLeft = this.attackFrames;
    this.attackDepth = edge;
    const ratio = hz / this.hpTarget;
    for (let ch = 0; ch < 2; ch++) {
      const j = HP_OFFSET + 2 * ch;
      const band = this.state[j] * ratio;
      const low = this.state[j + 1] * ratio * ratio;
      const magnitude = Math.hypot(band, low);
      const limit = Math.min(1.65, 2.5 * this.inputPeak[ch]);
      if (!magnitude || !limit) continue;
      const gain = limit * Math.tanh(magnitude / limit) / magnitude;
      this.state[j] += edge * (gain * band - this.state[j]);
      this.state[j + 1] += edge * (gain * low - this.state[j + 1]);
    }
  }

  reset(generation) {
    this.state.fill(0);
    this.eq.fill(0);
    this.eqHz = this.db = -1;
    this.hpTarget = -1;
    this.attackLeft = 0;
    this.inputPeak.fill(0);
    this.generation = generation;
  }

  updateHighpass(targetHP) {
    const state = this.state;
    if (this.hpTarget > 0 && this.hpTarget <= 40 && targetHP >= 120 && targetHP > 4 * this.hpTarget) {
      this.startHighpassAttack(targetHP);
    }
    this.hpTarget = targetHP;
    if (targetHP < 120) this.attackLeft = 0;
    const attack = this.attackLeft > 0
      ? this.attackDepth * Math.min(1, 3 * this.attackLeft / this.attackFrames) : 0;
    if (this.attackLeft) this.attackLeft--;
    const damping = 1 - .65 * attack;
    const hp = attack ? Math.min(targetHP, 900) : targetHP;
    if (hp !== this.hpHz || damping !== this.hpDamping) {
      const g = Math.tan(this.scale * hp);
      if (g < this.hpG) {
        const scale = Math.sqrt(g / this.hpG);
        if (this.hpG > 1 && this.g > 1 && scale < .1) state.fill(0, 0, HP_OFFSET);
        for (let j = HP_OFFSET; j < state.length; j++) state[j] *= scale;
      }
      this.hpHz = hp;
      this.hpG = g;
      this.hpDamping = damping;
      this.hpA = 1 / (1 + g * (g + damping));
    }
    return attack;
  }

  updateLowpass(hz) {
    if (hz === this.frequency) return;
    const state = this.state;
    this.frequency = hz;
    const g = Math.tan(this.scale * hz);
    if (this.g > g) {
      const scale = Math.sqrt((1 + g * g) / (1 + this.g * this.g));
      for (let j = 0; j < HP_OFFSET; j++) state[j] *= scale;
    }
    this.g = g;
    this.a1 = 1 / (1 + g * (g + K1));
    this.a2 = 1 / (1 + g * (g + K2));
  }

  filterChannel(dry, ch, attack) {
    const state = this.state, g = this.g;
    const index = ch * 4;
    const x = this.db > 0 ? this.peak(dry, 2 * ch) : dry;
    this.inputPeak[ch] = Math.max(Math.abs(x), this.inputPeak[ch] * this.peakDecay);
    const hi = HP_OFFSET + 2 * ch;
    const band = (state[hi] + this.hpG * (x - state[hi + 1])) * this.hpA;
    const low = state[hi + 1] + this.hpG * band;
    let high = x - this.hpDamping * band - low;
    if (attack) high += attack * (Math.tanh(high) - high);
    state[hi] = 2 * band - state[hi];
    state[hi + 1] = 2 * low - state[hi + 1];
    const b1 = (state[index] + g * (high - state[index + 1])) * this.a1;
    const l1 = state[index + 1] + g * b1;
    const b2 = (state[index + 2] + g * (l1 - state[index + 3])) * this.a2;
    const l2 = state[index + 3] + g * b2;
    if (!Number.isFinite(l2)) {
      this.eq.fill(0, 2 * ch, 2 * ch + 2);
      state.fill(0, hi, hi + 2);
      state.fill(0, index, index + 4);
      this.inputPeak[ch] = 0;
      return 0;
    }
    state[index] = 2 * b1 - state[index];
    state[index + 1] = 2 * l1 - state[index + 1];
    state[index + 2] = 2 * b2 - state[index + 2];
    state[index + 3] = 2 * l2 - state[index + 3];
    return l2;
  }

  process(inputs, outputs, parameters) {
    const input = inputs[0], output = outputs[0];
    const { frequency, generation, highpass, center, gainDb } = parameters;
    if (generation.length === 1 && !generation[0] && !this.generation) {
      for (let ch = 0; ch < output.length; ch++) output[ch].fill(0);
      return true;
    }
    for (let i = 0; i < output[0].length; i++) {
      const next = valueAt(generation, i);
      if (next !== this.generation) this.reset(next);
      if (!next) {
        for (let ch = 0; ch < output.length; ch++) output[ch][i] = 0;
        continue;
      }
      if (center && gainDb) {
        this.updatePeak(Math.min(this.limit, valueAt(center, i)), valueAt(gainDb, i));
      }
      const attack = this.updateHighpass(Math.min(this.limit, valueAt(highpass, i)));
      this.updateLowpass(Math.min(this.limit, valueAt(frequency, i)));
      for (let ch = 0; ch < output.length; ch++) {
        const samples = input[ch] ?? input[0];
        output[ch][i] = this.filterChannel(samples ? samples[i] : 0, ch, attack);
      }
    }
    return true;
  }
}

registerProcessor('dr3-filters', FiltersProcessor);
