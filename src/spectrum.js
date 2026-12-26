export const FFT_SIZE = 2048; // AudioSpectrum.numberOfSamples (1024) * 2
// One-sided FFT magnitude, without compensating the Blackman-Harris window.
// Display calibration only; Unity's internal FFT normalization is not exposed.
const MAGNITUDE_SCALE = 2;
const SENSIBILITY = 8;
const MIDDLE_FREQUENCIES = [20, 25, 31.5, 40, 50, 63, 80, 100, 125, 160, 200, 250, 315, 400, 500, 630, 800, 1000,
  1250, 1600, 2000, 2500, 3150, 4000, 5000, 6300, 8000, 10000, 12500, 16000, 20000];
const BANDWIDTH = 1.122; // 2^(1/6)

export class Spectrum {
  constructor(sampleRate) {
    const bins = FFT_SIZE / 2;
    this.real = new Float32Array(FFT_SIZE);
    this.imag = new Float32Array(FFT_SIZE);
    this.raw = new Float32Array(bins);
    this.window = new Float32Array(FFT_SIZE);
    for (let i = 0; i < FFT_SIZE; i++) {
      const a = (2 * Math.PI * i) / (FFT_SIZE - 1);
      this.window[i] = 0.35875 - 0.48829 * Math.cos(a) + 0.14128 * Math.cos(2 * a) - 0.01168 * Math.cos(3 * a);
    }
    this.cos = new Float32Array(FFT_SIZE / 2);
    this.sin = new Float32Array(FFT_SIZE / 2);
    for (let i = 0; i < FFT_SIZE / 2; i++) {
      const angle = (-2 * Math.PI * i) / FFT_SIZE;
      this.cos[i] = Math.cos(angle);
      this.sin[i] = Math.sin(angle);
    }
    // FrequencyToSpectrumIndex, with the output rate standing in for AudioSettings.outputSampleRate.
    const index = (f) => Math.max(0, Math.min(bins - 1, Math.floor((f / sampleRate) * 2 * bins)));
    this.bandMin = MIDDLE_FREQUENCIES.map((f) => index(f / BANDWIDTH));
    this.bandMax = MIDDLE_FREQUENCIES.map((f) => index(f * BANDWIDTH));
    this.meanLevels = new Float32Array(MIDDLE_FREQUENCIES.length);
    this.usedBins = Math.max(...this.bandMax) + 1; // bins above the top band are never read
  }

  fft() {
    const { real, imag, cos, sin } = this;
    const n = FFT_SIZE;
    for (let i = 1, j = 0; i < n; i++) {
      let bit = n >> 1;
      for (; j & bit; bit >>= 1) j ^= bit;
      j ^= bit;
      if (i < j) {
        let t = real[i]; real[i] = real[j]; real[j] = t;
        t = imag[i]; imag[i] = imag[j]; imag[j] = t;
      }
    }
    for (let len = 2; len <= n; len <<= 1) {
      const half = len >> 1;
      const step = n / len;
      for (let i = 0; i < n; i += len) {
        for (let j = 0, k = 0; j < half; j++, k += step) {
          const a = i + j;
          const b = a + half;
          const vr = real[b] * cos[k] - imag[b] * sin[k];
          const vi = real[b] * sin[k] + imag[b] * cos[k];
          real[b] = real[a] - vr;
          imag[b] = imag[a] - vi;
          real[a] += vr;
          imag[a] += vi;
        }
      }
    }
  }

  /** Read the actual post-DSP channel-0 waveform, or decay towards silence. */
  update(analyser, dt) {
    this.real.fill(0);
    this.imag.fill(0);
    if (analyser) {
      analyser.getFloatTimeDomainData(this.real);
      // Post-EQ floating-point samples may exceed full scale. Scale the
      // entire analysis window together to avoid adding clipping harmonics.
      let peak = 1;
      for (let i = 0; i < FFT_SIZE; i++) peak = Math.max(peak, Math.abs(this.real[i]));
      for (let i = 0; i < FFT_SIZE; i++) this.real[i] *= this.window[i] / peak;
      this.fft();
    }
    const normalize = MAGNITUDE_SCALE / FFT_SIZE;
    const { raw, real, imag } = this;
    for (let i = 0; i < this.usedBins; i++) {
      raw[i] = Math.sqrt(real[i] * real[i] + imag[i] * imag[i]) * normalize;
    }
    const filter = Math.exp(-SENSIBILITY * dt);
    for (let b = 0; b < this.meanLevels.length; b++) {
      let bandMax = 0;
      for (let i = this.bandMin[b]; i <= this.bandMax[b]; i++) if (this.raw[i] > bandMax) bandMax = this.raw[i];
      this.meanLevels[b] = bandMax - (bandMax - this.meanLevels[b]) * filter;
    }
    return this.meanLevels;
  }
}
