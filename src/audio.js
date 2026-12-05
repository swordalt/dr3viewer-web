import { isFlick, NoteKind } from './chart.js';

// GlobalSetting defaults
export const AUDIO_DEFAULTS = { effectTap: 10, volumeScale: 0.5 };

const isMultiTap = (k) => k >= NoteKind.MULTI_TAP_2 && k <= NoteKind.MULTI_TAP_4;
const isSlideSound = (k) => k === NoteKind.SLIDE_START || k === NoteKind.SLIDE_END || k === NoteKind.BOOM || k === NoteKind.BOOM_END;
const isHold = (k) => k === NoteKind.HOLD_START || k === NoteKind.HOLD_END;

export class SongPlayer {
  constructor() {
    this.ctx = new AudioContext({ latencyHint: 'interactive' });
    this.gain = this.ctx.createGain();
    this.gain.connect(this.ctx.destination);
    this.musicGain = this.ctx.createGain(); // volumeScale
    this.musicGain.gain.value = AUDIO_DEFAULTS.volumeScale;
    this.musicGain.connect(this.gain);
    this.fxGain = this.ctx.createGain(); // hitsound volume, on top of the game's own mix
    this.fxGain.connect(this.gain);
    this.original = null; // decoded song, untouched
    this.music = null; // music track: the decoded song itself
    this.fx = null; // prepared hitsound track
    this.sources = [];
    this.startedAt = 0; // ctx time at which song position 0 would have played
    this.pausedAt = 0; // song position (s) while paused
    this.playing = false;
    this.hitsoundsEnabled = true;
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

    // Hitsounds. Without a custom note-SFX pack, exhit/slide/hold all fall back to hit and
    // free-flick to flick, so every note writes at most one hit and one flick sound.
    const hit = [read(this.se.hit, 0), read(this.se.hit, 1)];
    const flick = [read(this.se.flick, 0), read(this.se.flick, 1)];
    const extra = Math.max(this.se.hit.length, this.se.flick.length);
    const fx = [new Float32Array(frames + extra), new Float32Array(frames + extra)];
    const gain = 0.5 * ((options.effectTap + 3) / 10);
    const written = { hit: new Set(), flick: new Set() };
    const write = (key, se, n) => {
      const start = frameAt(n.ms);
      if (written[key].has(start)) return; // the overlapping check: one copy per position
      written[key].add(start);
      for (let c = 0; c < 2; c++) {
        const dst = fx[c];
        const src = se[c];
        for (let i = 0; i < src.length && start + i < frames; i++) {
          if (start + i >= 0) dst[start + i] += src[i] * gain;
        }
      }
    };
    if (options.effectTap >= 1) {
      for (const n of chart.notes) {
        const k = n.kind;
        if (k === NoteKind.TAP || k === NoteKind.ExTAP || isMultiTap(k) || isSlideSound(k) || isHold(k)) write('hit', hit, n);
        if (isFlick(k) || k === NoteKind.FLICK) write('flick', flick, n);
      }
    }
    this.fx = ctx.createBuffer(channels, frames + extra, rate);
    this.fx.copyToChannel(fx[0], 0);
    this.fx.copyToChannel(fx[1], 1);
    this.prepareMs = performance.now() - t0;
    if (wasPlaying) this.play();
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

