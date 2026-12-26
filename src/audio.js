import { isFlick, NoteKind } from './chart.js';
import { AudioEffectRack } from './audio-effects.js';
import { FFT_SIZE } from './spectrum.js';
import { buildDR3FilterCurves, scheduleDR3FilterCurves, DEFAULT_FILTER_LEAD_MS } from './audio-filters.js';

// GlobalSetting defaults
export const AUDIO_DEFAULTS = { effectTap: 10, effectGater: 7, effectParamEQLevel: 7, filterLeadMs: DEFAULT_FILTER_LEAD_MS, volumeScale: 0.5 };

const tapSounds = new Set([
  NoteKind.TAP, NoteKind.ExTAP, NoteKind.MULTI_TAP_2, NoteKind.MULTI_TAP_3, NoteKind.MULTI_TAP_4,
  NoteKind.HOLD_START, NoteKind.HOLD_END, NoteKind.SLIDE_START, NoteKind.SLIDE_END,
  NoteKind.BOOM, NoteKind.BOOM_END, NoteKind.HPass_END, NoteKind.LPass_END, NoteKind.MOVER_END,
]);

function addSound(dst, src, start, frames, gain) {
  const from = Math.max(0, -start);
  const end = Math.min(src[0].length, frames - start);
  const [left, right] = src;
  const [dstL, dstR] = dst;
  for (let i = from; i < end; i++) {
    dstL[start + i] += left[i] * gain;
    dstR[start + i] += right[i] * gain;
  }
}

// Dense runs often repeat the same sample offsets. Reuse their mix without
// quantizing hit times or dropping distinct hits.
function mixHits(dst, src, starts, frames, gain) {
  const group = 8;
  const minHits = 4096;
  const cacheBytes = 8 * 1024 * 1024;
  const length = src[0].length;
  const cache = new Map();
  const maxSpan = length / 2;
  const entryBytes = (length + maxSpan) * src.length * Float32Array.BYTES_PER_ELEMENT;
  const cacheLimit = Math.min(64, Math.floor(cacheBytes / entryBytes));
  if (!cacheLimit || starts.length < minHits) {
    for (const start of starts) addSound(dst, src, start, frames, gain);
    return;
  }
  for (let i = 0; i < starts.length;) {
    const start = starts[i];
    const span = i + group <= starts.length ? starts[i + group - 1] - start : Infinity;
    if (span >= maxSpan) {
      addSound(dst, src, start, frames, gain);
      i++;
      continue;
    }

    const offsets = starts.slice(i, i + group).map(x => x - start);
    const key = offsets.join(',');
    let mix = cache.get(key);
    if (!mix) {
      mix = [new Float32Array(length + span), new Float32Array(length + span)];
      for (const offset of offsets) addSound(mix, src, offset, length + span, gain);
      if (cache.size === cacheLimit) cache.delete(cache.keys().next().value);
      cache.set(key, mix);
    }
    addSound(dst, mix, start, frames, 1);
    i += group;
  }
}

export class SongPlayer {
  constructor(context = new AudioContext({ latencyHint: 'interactive' })) {
    this.ctx = context;
    this.masterGain = this.ctx.createGain();
    this.masterGain.connect(this.ctx.destination);

    // Observe the final mix without inserting anything into the audible path.
    // Unity AudioListener.GetSpectrumData uses channel 0, not a stereo average.
    this.spectrumSplitter = this.ctx.createChannelSplitter(2);
    this.spectrumAnalyser = this.ctx.createAnalyser();
    this.spectrumAnalyser.fftSize = FFT_SIZE;
    this.masterGain.connect(this.spectrumSplitter);
    this.spectrumSplitter.connect(this.spectrumAnalyser, 0);
    // AnalyserNode works with its output unconnected; no duplicate audio route.

    // Gater applies to music before mixing in hitsounds.
    this.musicGain = this.ctx.createGain(); // volumeScale
    this.musicGain.gain.value = AUDIO_DEFAULTS.volumeScale;
    this.musicEffects = new AudioEffectRack(this.ctx);
    this.gaterGain = this.ctx.createGain();
    this.gaterGain.gain.value = 1;
    this.musicEffects.add('gater', this.gaterGain);

    this.mixEffects = new AudioEffectRack(this.ctx);

    this.musicGain.connect(this.musicEffects.input);
    this.musicEffects.output.connect(this.mixEffects.input);
    this.mixEffects.output.connect(this.masterGain);

    // Hitsounds bypass only Gater, not the mixer filters.
    this.fxGain = this.ctx.createGain();
    this.fxGain.connect(this.mixEffects.input);
    this.filterDSP = null;
    this.filterInit = null;
    this.generation = 0;
    this.dspRunning = false;
    this.original = null; // decoded song, untouched
    this.music = null; // music track: the decoded song itself
    this.fx = null; // prepared hitsound track
    this.sources = [];
    this.startedAt = 0; // ctx time at which song position 0 would have played
    this.pausedAt = 0; // song position (s) while paused
    this.playing = false;
    this.hitsoundsEnabled = true;
  }

  async initFilters() {
    if (this.filterDSP) return true;
    if (this.filterInit) return this.filterInit;
    this.filterInit = this.createFilterNode();
    try {
      return await this.filterInit;
    } finally {
      this.filterInit = null;
    }
  }

  async createFilterNode() {
    if (!this.ctx.audioWorklet || typeof AudioWorkletNode === 'undefined') {
      console.warn('Filters unavailable. AudioWorklet requires HTTPS or localhost.');
      return false;
    }
    try {
      await this.ctx.audioWorklet.addModule(new URL('./filters.worklet.js?no-inline', import.meta.url));
      const node = new AudioWorkletNode(this.ctx, 'dr3-filters', {
        numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2],
        channelCount: 2, channelCountMode: 'explicit',
      });
      this.mixEffects.add('filter-dsp', node, { enabled: this.filterCurves?.enabled ?? false });
      this.filterDSP = node;
      node.onprocessorerror = () => {
        console.warn('Filter processor failed. Bypassing filters.');
        if (this.filterDSP === node) this.removeFilterNode();
      };
      this.rescheduleEffects(true, false);
      return true;
    } catch (error) {
      if (this.filterDSP) this.removeFilterNode();
      console.warn('AudioWorklet unavailable. Bypassing filters.', error);
      return false;
    }
  }

  removeFilterNode() {
    this.filterDSP.onprocessorerror = null;
    this.mixEffects.remove('filter-dsp');
    this.filterDSP = null;
    this.dspRunning = false;
  }

  async load(bytes) {
    // decodeAudioData detaches the buffer it is given, so hand it a copy.
    this.original = await this.ctx.decodeAudioData(bytes.slice().buffer);
    this.music = this.original;
    return this.original.duration;
  }

  async loadSoundEffects(urls) {
    const decode = async (url) => this.ctx.decodeAudioData(await (await fetch(url)).arrayBuffer());
    const [hit, flick] = await Promise.all([decode(urls.hit), decode(urls.flick)]);
    this.se = { hit, flick };
  }

  /** ProcessMusic for one chart: builds the hitsound track. Call while stopped or it restarts playback. */
  prepare(chart, options = AUDIO_DEFAULTS) {
    const wasPlaying = this.playing;
    if (wasPlaying) this.pause();
    const t0 = performance.now();
    const { original, ctx } = this;
    const rate = original.sampleRate;
    const frames = original.length;
    const channels = 2;
    const read = (buf, c) => buf.getChannelData(Math.min(c, buf.numberOfChannels - 1)); // MonoToStereo
    const frameAt = (ms) => Math.trunc((ms / 1000) * rate);

    // Music: untouched; only scaled in volume.
    this.music = original;
    this.musicGain.gain.value = options.volumeScale;
    this.prepareGater(chart, options.effectGater ?? AUDIO_DEFAULTS.effectGater);
    this.prepareFilters(chart, options.effectParamEQLevel ?? AUDIO_DEFAULTS.effectParamEQLevel,
      options.filterLeadMs ?? AUDIO_DEFAULTS.filterLeadMs);

    // Hitsounds. Without a custom note-SFX pack, exhit/slide/hold all fall back to hit and
    // free-flick to flick, so every note writes at most one hit and one flick sound.
    const hit = [read(this.se.hit, 0), read(this.se.hit, 1)];
    const flick = [read(this.se.flick, 0), read(this.se.flick, 1)];
    const extra = Math.max(this.se.hit.length, this.se.flick.length);
    const fx = [new Float32Array(frames + extra), new Float32Array(frames + extra)];
    const gain = 0.5 * ((options.effectTap + 3) / 10);
    if (options.effectTap >= 1) {
      const hits = new Set(), flicks = new Set();
      for (const n of chart.notes) {
        const k = n.kind;
        if (tapSounds.has(k)) hits.add(frameAt(n.ms));
        if (isFlick(k) || k === NoteKind.FLICK) flicks.add(frameAt(n.ms));
      }
      mixHits(fx, hit, [...hits].sort((a, b) => a - b), frames, gain);
      mixHits(fx, flick, [...flicks].sort((a, b) => a - b), frames, gain);
    }
    this.fx = ctx.createBuffer(channels, frames + extra, rate);
    this.fx.copyToChannel(fx[0], 0);
    this.fx.copyToChannel(fx[1], 1);
    this.prepareMs = performance.now() - t0;
    if (wasPlaying) this.play();
  }

  /**
   * Build the DR3 Gater intervals from HOLD_END / HOLD_CENTER notes.
   * The original lowers the latter half of each parent-to-tail interval.
   */
  prepareGater(chart, level) {
    const requestedLevel = Number(level);
    this.gaterLevel = Number.isFinite(requestedLevel)
      ? Math.max(0, Math.min(10, requestedLevel))
      : AUDIO_DEFAULTS.effectGater;
    this.gaterAttenuation = (10 - this.gaterLevel) / 10;
    this.gaterIntervals = [];

    if (this.gaterLevel === 0) return;

    const notes = [...(chart.notes ?? []), ...(chart.fakeNotes ?? [])];
    const durationMs = this.duration * 1000;
    for (const note of notes) {
      if (note.kind !== NoteKind.HOLD_END && note.kind !== NoteKind.HOLD_CENTER) continue;

      const parentMs = Number(note.parent_ms);
      const endMs = Number(note.ms);
      if (!Number.isFinite(parentMs) || !Number.isFinite(endMs)) continue;
      if (endMs <= parentMs || endMs >= durationMs) continue;

      const start = Math.max(0, (parentMs + (endMs - parentMs) * 0.5) / 1000);
      const end = Math.min(this.duration, endMs / 1000);
      if (end > start) this.gaterIntervals.push({ start, end });
    }

    this.gaterIntervals.sort((a, b) => a.start - b.start || a.end - b.end);
  }

  /**
   * Schedule the Gater against the same AudioContext timeline as the music source.
   * Overlapping DR3 intervals multiply their attenuation, matching sequential PCM edits.
   */
  scheduleGater(from, when) {
    const param = this.gaterGain.gain;
    const now = this.ctx.currentTime;
    param.cancelScheduledValues(now);
    param.setValueAtTime(1, now);

    const intervals = this.gaterIntervals ?? [];
    const attenuation = this.gaterAttenuation ?? 1;
    let active = 0;
    const changes = new Map();

    for (const interval of intervals) {
      if (interval.start <= from && from < interval.end) active++;
      if (interval.start > from) {
        changes.set(interval.start, (changes.get(interval.start) ?? 0) + 1);
      }
      if (interval.end > from) {
        changes.set(interval.end, (changes.get(interval.end) ?? 0) - 1);
      }
    }

    param.setValueAtTime(Math.pow(attenuation, active), when);
    for (const [time, delta] of [...changes].sort((a, b) => a[0] - b[0])) {
      active += delta;
      param.setValueAtTime(
        Math.pow(attenuation, active),
        when + time - from,
      );
    }
  }

  /** Prepare DR3 ParamEQ / Highpass / Lowpass automation for the current chart. */
  prepareFilters(chart, level, leadMs) {
    this.filterLevel = level;
    this.filterLeadMs = leadMs;
    this.filterCurves = buildDR3FilterCurves(chart, this.duration, level, leadMs);
    if (this.filterDSP) this.mixEffects.setEnabled('filter-dsp', this.filterCurves.enabled);
    if (!this.filterCurves.enabled) this.dspRunning = false;
  }

  /** Schedule filter automation on the AudioContext clock, including after a seek. */
  scheduleFilters(from, when, restart = false) {
    const dsp = this.filterDSP;
    if (!dsp || !this.filterCurves?.enabled) return;
    if (restart || !this.dspRunning) {
      const transport = dsp.parameters.get('generation');
      transport.cancelScheduledValues(0);
      this.generation = (this.generation % 65535) + 1;
      transport.setValueAtTime(this.generation, when);
    }
    this.dspRunning = true;
    scheduleDR3FilterCurves(
      dsp.parameters,
      this.filterCurves,
      this.ctx,
      from,
      when,
      Math.max(0, this.duration - from),
    );
  }

  setEffectLevels(chart, eq, gater) {
    const changeEQ = eq !== this.filterLevel;
    const changeGater = gater !== this.gaterLevel;
    if (changeEQ) this.prepareFilters(chart, eq, this.filterLeadMs);
    if (changeGater) this.prepareGater(chart, gater);
    this.rescheduleEffects(changeEQ, changeGater);
  }

  rescheduleEffects(changeEQ, changeGater) {
    if (!this.playing) return;

    // Automation follows the source clock, including the 50 ms start delay.
    // The UI position subtracts device latency and would replay earlier events.
    const when = Math.max(this.sourceStart, this.ctx.currentTime);
    const from = Math.max(0, when - this.startedAt);
    if (changeGater) this.scheduleGater(from, when);
    if (changeEQ) this.scheduleFilters(from, when);
  }

  get duration() {
    return this.original ? this.original.duration : 0;
  }

  /** Song position in seconds, as heard. */
  get position() {
    if (!this.playing) return this.pausedAt;
    const latency = (this.ctx.outputLatency || 0) + (this.ctx.baseLatency || 0);
    return Math.max(0, this.ctx.currentTime - this.startedAt - latency);
  }

  /**
   * Starts both tracks at the current position. Everything is scheduled synchronously: an await
   * before `playing` is set would let a seek or a second play() slip in between and start another
   * pair of sources that nothing ever stops. A suspended context (the first play, before any user
   * gesture) is resumed afterwards; its clock is frozen until then, so the start time still holds.
   */
  play() {
    if (this.playing || !this.music) return Promise.resolve();
    this.stopSources(); // nothing should be left over, but never let two pairs play at once
    const from = Math.min(this.pausedAt, this.duration);
    const when = this.ctx.currentTime + 0.05;
    this.sourceStart = when;
    this.scheduleGater(from, when);
    this.scheduleFilters(from, when, true);
    const tracks = this.hitsoundsEnabled && this.fx ? [this.music, this.fx] : [this.music];
    this.sources = tracks.map((buffer) => {
      const src = this.ctx.createBufferSource();
      src.buffer = buffer;
      src.connect(buffer === this.fx ? this.fxGain : this.musicGain);
      src.start(when, from);
      return src;
    });
    this.sources[0].onended = () => {
      if (this.playing && this.position >= this.duration - 0.05) {
        this.playing = false;
        this.pausedAt = this.duration;
      }
    };
    this.startedAt = when - from;
    this.playing = true;
    return this.ctx.state === 'running' ? Promise.resolve() : this.ctx.resume();
  }

  stopSources() {
    if (this.filterDSP && this.dspRunning) {
      const transport = this.filterDSP.parameters.get('generation');
      transport.cancelScheduledValues(0);
      transport.setValueAtTime(0, this.ctx.currentTime);
      this.dspRunning = false;
    }
    for (const s of this.sources) {
      s.onended = null;
      try {
        s.stop();
      } catch {
        // already stopped
      }
    }
    this.sources = [];
  }

  pause() {
    if (!this.playing) return;
    this.pausedAt = this.position;
    this.playing = false;
    this.stopSources();
  }

  seek(seconds) {
    const wasPlaying = this.playing;
    if (wasPlaying) this.pause();
    this.pausedAt = Math.max(0, Math.min(seconds, this.duration));
    if (wasPlaying) this.play();
  }

  /**
   * Hitsound volume, 0..1. 0.5 is the game's own mix (fx track at unity gain); 1 doubles it.
   * At 0 the hitsound track is not played at all.
   */
  setHitsoundVolume(volume) {
    this.fxGain.gain.value = volume * 2;
    const enabled = volume > 0;
    if (enabled === this.hitsoundsEnabled) return;
    this.hitsoundsEnabled = enabled;
    if (this.playing) this.seek(this.position);
  }
}

