import * as measure from './measure-settings.js';
import { loadBundle, readBundle } from './bundle.js';
import { parseChart, prepareChart } from './chart.js';
import { ARROR_ALPHA_RANGE, ARROR_SIZE_RANGE, arrorStyle, DEFAULTS, Playfield } from './playfield.js';
import { SceneRenderer } from './renderer.js';
import { AUDIO_DEFAULTS, SongPlayer } from './audio.js';
import { Spectrum } from './spectrum.js';
import { Hud, tierColor } from './hud.js';
import { loadImage } from './ui-canvas.js';
import { HitEffects, JudgeSprites } from './particles.js';
import { LoadLog } from './load-log.js';

// ?bundle=<url> skips the import screen entirely

const $ = (id) => document.getElementById(id);
const ui = {
  canvas: $('view'), play: $('play'), time: $('time'), seek: $('seek'), settings: $('settings'),
  bottom: $('bottom'), hideBar: $('hideBar'),
  overlay: $('overlay'), settingsPanel: $('settingsPanel'),
  edit: $('edit'), editPanel: $('editPanel'), editTitle: $('editTitle'), editArtist: $('editArtist'),
  editJacket: $('editJacket'), editJacketPreview: $('editJacketPreview'), editJacketFile: $('editJacketFile'),
  editError: $('editError'), editReset: $('editReset'),
  importPick: $('importPick'), importSetup: $('importSetup'), setupJacket: $('setupJacket'),
  setupJacketPreview: $('setupJacketPreview'), setupJacketFile: $('setupJacketFile'), setupTitle: $('setupTitle'),
  setupArtist: $('setupArtist'), setupTierRow: $('setupTierRow'), setupTiers: $('setupTiers'),
  setupBack: $('setupBack'), setupStart: $('setupStart'),
  setSpeed: $('setSpeed'), setSpeedValue: $('setSpeedValue'), setEffects: $('setEffects'),
  mergeEffects: $('mergeEffects'),
  setParamEQ: $('setParamEQ'), setParamEQValue: $('setParamEQValue'),
  setGater: $('setGater'), setGaterValue: $('setGaterValue'),
  setHitsounds: $('setHitsounds'), setHitsoundsValue: $('setHitsoundsValue'), setStats: $('setStats'), stats: $('stats'),
  setChartStats: $('setChartStats'), chartStats: $('chartStats'), setTapArrowSize: $('setTapArrowSize'), setFlickArrowSize: $('setFlickArrowSize'), setArrowOpacity: $('setArrowOpacity'),
  setMeasureWidth: $('setMeasureWidth'), setMeasureWidthValue: $('setMeasureWidthValue'),
  setMeasureOpacity: $('setMeasureOpacity'), setMeasureOpacityValue: $('setMeasureOpacityValue'),
  importer: $('importer'), importFile: $('importFile'), importError: $('importError'),
  importStatus: $('importStatus'), importClose: $('importClose'),
};

function showOverlay(msg, sub = '', isError = false) {
  ui.overlay.classList.remove('hidden');
  ui.overlay.classList.toggle('error', isError);
  ui.overlay.querySelector('.msg').textContent = msg;
  ui.overlay.querySelector('.sub').textContent = sub;
}
const hideOverlay = () => ui.overlay.classList.add('hidden');

const PLAY_HINT = '[Space] = play/pause | [<>] = seek 5s | scroll = seek';
const fmt = (s) => `${Math.floor(s / 60)}:${(s % 60).toFixed(1).padStart(4, '0')}`;

// A chart with no notes, so the stage renders behind the import screen before anything is loaded.
const EMPTY_CHART = '#OFFSET=0;\n#BEAT=1;\n#BPM_NUMBER=1;\n#BPM [0]=120;\n#BPMS[0]=0;\n';

const PREFS_KEY = 'dr3viewer-web-prefs';
const PREF_DEFAULTS = {
  scrollSpeed: 6, // 1-15x in 0.5 steps, as the game labels it
  tapArrowSize: DEFAULTS.tapSize, // 1-4, the game's tap size slider
  flickArrowSize: DEFAULTS.flickSize, // 1-4, the game's flick size slider
  arrowOpacity: DEFAULTS.tapAlpha, // 0-3, the game's alpha sliders (drawn at value / 3)
  hitEffects: true,
  mergeEffects: false,
  effectParamEQLevel: AUDIO_DEFAULTS.effectParamEQLevel,
  effectGater: AUDIO_DEFAULTS.effectGater,
  hitsoundVolume: 50, // percent; 50 is the game's own mix
  showStats: false, // fps / draw-call readout, top right
  showChartStats: false, // distance / BPM / scroll-speed readout, top left
};

/** Saved preferences, clamped to their ranges; storage may be unavailable, so fall back to the defaults. */
function loadPrefs() {
  let saved = {};
  try {
    saved = JSON.parse(localStorage.getItem(PREFS_KEY)) ?? {};
  } catch {
    // no storage
  }
  const num = (v, lo, hi, step, fallback) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.round(n / step) * step)) : fallback;
  };
  return {
    scrollSpeed: num(saved.scrollSpeed, 1, 15, 0.5, PREF_DEFAULTS.scrollSpeed),
    tapArrowSize: num(saved.tapArrowSize, ...ARROR_SIZE_RANGE, 1, PREF_DEFAULTS.tapArrowSize),
    flickArrowSize: num(saved.flickArrowSize, ...ARROR_SIZE_RANGE, 1, PREF_DEFAULTS.flickArrowSize),
    arrowOpacity: num(saved.arrowOpacity, ...ARROR_ALPHA_RANGE, 1, PREF_DEFAULTS.arrowOpacity),
    mergeEffects: typeof saved.mergeEffects === 'boolean' ? saved.mergeEffects : PREF_DEFAULTS.mergeEffects,
    hitEffects: typeof saved.hitEffects === 'boolean' ? saved.hitEffects : PREF_DEFAULTS.hitEffects,
    effectParamEQLevel: num(saved.effectParamEQLevel, 0, 10, 1, PREF_DEFAULTS.effectParamEQLevel),
    effectGater: num(saved.effectGater, 0, 10, 1, PREF_DEFAULTS.effectGater),
    hitsoundVolume: num(saved.hitsoundVolume, 0, 100, 1, PREF_DEFAULTS.hitsoundVolume),
    showStats: typeof saved.showStats === 'boolean' ? saved.showStats : PREF_DEFAULTS.showStats,
    showChartStats: typeof saved.showChartStats === 'boolean' ? saved.showChartStats : PREF_DEFAULTS.showChartStats,
    measureWidthLevel: measure.thickness.load(saved.measureWidthLevel, saved.measureLineWidth),
    measureOpacityLevel: measure.opacity.load(saved.measureOpacityLevel, saved.measureLineOpacity),
  };
}

function savePrefs(prefs) {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
  } catch {
    // no storage
  }
}

async function main() {
  const params = new URLSearchParams(location.search);

  const renderer = new SceneRenderer(ui.canvas);
  const hud = new Hud(renderer);
  const hitEffects = new HitEffects(renderer.mainRoot);
  const judgeSprites = new JudgeSprites(renderer.mainRoot);
  const player = new SongPlayer();
  // Everything loads in parallel; the log under "Loading…" shows what is still on its way.
  const log = new LoadLog(ui.overlay.querySelector('.log'));
  const json = (url) => fetch(url).then((r) => r.json());
  const [manifest, hudLayout] = await log.step('Asset manifest and HUD layout',
    Promise.all([json('assets/manifest.json'), json('assets/hud.json')]));
  let placeholderCover = null;
  await player.initFilters();
  await Promise.all([
    log.step('Notes, tails and stage', renderer.load(manifest, 'assets/')),
    log.step('HUD panels', hud.load(hudLayout, manifest, 'assets/')),
    log.step('Sound effects', player.loadSoundEffects({ hit: `assets/${manifest.se.hit}`, flick: `assets/${manifest.se.flick}` })),
    log.step('Hit effects', hitEffects.load(manifest, 'assets/', loadImage)),
    log.step('Judgement sprites', judgeSprites.load(manifest.judge, 'assets/', loadImage)),
    log.step('Placeholder jacket', loadImage(`assets/${manifest.placeholderCover}`).then((img) => { placeholderCover = img; }, () => {})),
  ]);
  await log.step('Uploading textures and compiling shaders', renderer.warmUp());
  log.finish();
  const inView = renderer.inView.bind(renderer);
  // Judge() under autoplay: every note is a PERFECT-J, so it shows the PERFECT-J sprite (no
  // FAST/SLOW) and spawns the hit effect for its kind, fake notes included.
  const onJudge = (note, x, age) => {
    judgeSprites.spawn('perfectJ', x, age);
    hitEffects.enqueue(note.kind, x, note.width, age);
  };
  const clearEffects = () => { hitEffects.clear(); judgeSprites.clear(); };
  const spectrum = new Spectrum(player.ctx.sampleRate);

  const settings = { ...DEFAULTS };
  const prefs = loadPrefs();
  let tier = null; // the tier being shown (set when a bundle opens)
  let bundle = null;
  let cover = null; // the jacket shown: the bundle's, or one picked in the edit popup
  let coverUrl = null; // object URL of the bundle's own cover
  let original = null; // the bundle's own { title, artist, cover, coverUrl }, for "Reset to original"
  let customCoverUrl = null; // object URL of a jacket picked in the edit popup
  let playfield = new Playfield(prepareChart(parseChart(EMPTY_CHART)), settings);
  hud.setSong({ title: '', artist: '', tier: 0, cover: placeholderCover, noteTimes: [] });

  function loadTier(id) {
    const entry = bundle.charts.find((c) => c.id === id);
    const chart = entry.prepared ?? prepareChart(parseChart(entry.text));
    delete entry.prepared;
    playfield = new Playfield(chart, settings);
    playfield.onJudge = onJudge;
    clearEffects();
    playfield.setNoteSpeed(prefs.scrollSpeed * 2);
    playfield.seek(player.position * 1000);
    player.prepare(chart, {
      ...AUDIO_DEFAULTS, effectGater: prefs.effectGater, effectParamEQLevel: prefs.effectParamEQLevel,
    });
    hud.setSong({
      title: bundle.title,
      artist: bundle.artist,
      tier: entry.tier,
      cover: cover ?? placeholderCover, // StartA: the cover, or Util.SpritePlaceholder
      noteTimes: chart.notes.map((n) => n.ms),
    });
    hud.resetCounts(player.position * 1000);
    console.info(`Loaded ${entry.label}: ${chart.notes.length} notes, ${chart.fakeNotes.length} fake, ` +
      `${chart.scs.length} speed changes, last note at ${(chart.lastNoteTime / 1000).toFixed(1)}s; ` +
      `audio prepared in ${player.prepareMs.toFixed(0)} ms`);
    return chart;
  }

  /**
   * Parses every chart up front, so a broken bundle cannot leave a half-loaded song. Every .txt in a
   * bundle counts as a chart, so ones that do not parse are dropped instead of failing the whole bundle.
   */
  function dropUnreadableCharts(next) {
    const errors = [];
    next.charts = next.charts.filter((c) => {
      if (c.readable) return true; // already checked (the setup step, then opening the bundle)
      try {
        const chart = prepareChart(parseChart(c.text));
        // Reuse validation without retaining every difficulty in a multi-chart bundle.
        if (next.charts.length === 1) c.prepared = chart;
        c.readable = true;
        return true;
      } catch (e) {
        errors.push(`${c.label}: ${e.message}`);
        console.warn(`${c.file} is not a readable chart, skipping it: ${e.message}`);
        return false;
      }
    });
    if (!next.charts.length) throw new Error(`No chart could be read (${errors.join('; ')})`);
  }

  /** Swaps in a new chart bundle. Throws (leaving the current song untouched) if it is unusable. */
  /**
   * info (from the chart setup step) overrides the bundle's own title / artist / jacket; the
   * originals stay available to the edit popup's "Reset to original".
   */
  async function openBundle(next, { tier: wantTier = null, startAt = null, info = null } = {}) {
    dropUnreadableCharts(next);
    player.pause();
    try {
      await player.load(next.audio);
    } catch {
      throw new Error('The song audio could not be decoded by this browser.');
    }
    bundle = next;
    if (coverUrl) URL.revokeObjectURL(coverUrl);
    coverUrl = bundle.cover ? URL.createObjectURL(bundle.cover) : null;
    cover = coverUrl ? await loadImage(coverUrl).catch(() => null) : null;
    if (customCoverUrl) URL.revokeObjectURL(customCoverUrl);
    customCoverUrl = null;
    original = { title: bundle.title, artist: bundle.artist, cover, coverUrl };
    if (info) {
      bundle.title = info.title;
      bundle.artist = info.artist;
      if (info.jacket) {
        customCoverUrl = info.jacket.url; // ownership passes to the viewer
        cover = info.jacket.img;
      }
    }

    document.title = `${bundle.title} — DR3FP Web Viewer`;
    // wantTier is a chart id (from the setup step) or a tier number (from ?tier=).
    const wanted = wantTier === null ? null
      : bundle.charts.find((c) => c.id === `${wantTier}`) ?? bundle.charts.find((c) => `${c.tier}` === `${wantTier}`);
    tier = (wanted ?? bundle.charts[bundle.charts.length - 1]).id; // hardest by default

    player.seek(0);
    const chart = loadTier(tier);
    // Start paused just before the first note so the first frame is not empty.
    const firstNote = chart.notes.reduce((min, n) => Math.min(min, n.ms), chart.notes[0]?.ms ?? 0);
    const at = startAt ?? Math.max(0, firstNote / 1000 - 1.5);
    player.seek(at);
    playfield.seek(at * 1000);
    hud.resetCounts(at * 1000);
    for (const el of [ui.play, ui.seek, ui.edit]) el.disabled = false;
    fillEditForm();
    syncPlayButton();
    showOverlay('Click here to start', PLAY_HINT);
  }

  // --- import screen: pick a .zip, then the chart setup step, then play ---
  let pending = null; // { bundle, jacket: { url, img } | null, bundleCoverUrl } while the setup step is showing
  const setupOpen = () => !ui.importSetup.hidden;
  const showStep = (setup) => {
    ui.importPick.hidden = setup;
    ui.importSetup.hidden = !setup;
    ui.setupBack.hidden = !setup;
    ui.setupStart.hidden = !setup;
    ui.importClose.hidden = setup || !bundle;
    ui.importer.setAttribute('aria-labelledby', setup ? '' : 'importTitle');
    ui.importer.setAttribute('aria-label', setup ? 'Chart setup' : 'Import a chart');
  };
  const discardPending = () => {
    if (!pending) return;
    if (pending.jacket) URL.revokeObjectURL(pending.jacket.url);
    if (pending.bundleCoverUrl) URL.revokeObjectURL(pending.bundleCoverUrl);
    pending = null;
  };
  const showImporter = (message = '') => {
    player.pause();
    discardPending();
    showStep(false);
    ui.importError.textContent = message;
    ui.importStatus.textContent = '';
    ui.importer.classList.remove('hidden');
    hideOverlay();
  };
  const hideImporter = () => ui.importer.classList.add('hidden');

  function showSetup(next) {
    dropUnreadableCharts(next); // throws before the current setup is discarded
    discardPending();
    pending = { bundle: next, jacket: null, bundleCoverUrl: next.cover ? URL.createObjectURL(next.cover) : null };
    ui.setupTitle.value = next.title;
    ui.setupArtist.value = next.artist;
    ui.setupTitle.placeholder = next.title;
    ui.setupArtist.placeholder = next.artist;
    ui.setupJacketPreview.src = pending.bundleCoverUrl ?? `assets/${manifest.placeholderCover}`;
    // Difficulty: one choice per chart, hardest selected; hidden when there is only one.
    ui.setupTiers.replaceChildren(...next.charts.map((c, i) => {
      const label = document.createElement('label');
      const [r, g, b] = tierColor(c.tier);
      label.style.setProperty('--tier', `rgb(${r * 255} ${g * 255} ${b * 255})`);
      const input = Object.assign(document.createElement('input'), { type: 'radio', name: 'setupTier', value: c.id });
      input.checked = i === next.charts.length - 1;
      const span = document.createElement('span');
      span.textContent = c.label;
      label.append(input, span);
      return label;
    }));
    ui.setupTierRow.hidden = next.charts.length < 2;
    ui.importStatus.textContent = '';
    ui.importError.textContent = '';
    showStep(true);
    ui.setupStart.focus();
  }

  async function setSetupJacket(file) {
    if (!file || !pending) return;
    if (!file.type.startsWith('image/')) {
      ui.importError.textContent = `${file.name} is not an image.`;
      return;
    }
    const url = URL.createObjectURL(file);
    const img = await loadImage(url).catch(() => null);
    if (!img || !pending) {
      URL.revokeObjectURL(url);
      if (!img) ui.importError.textContent = `${file.name} could not be read as an image.`;
      return;
    }
    if (pending.jacket) URL.revokeObjectURL(pending.jacket.url);
    pending.jacket = { url, img };
    ui.setupJacketPreview.src = url;
    ui.importError.textContent = '';
  }
  ui.setupJacketFile.addEventListener('change', () => {
    setSetupJacket(ui.setupJacketFile.files[0]);
    ui.setupJacketFile.value = '';
  });
  ui.setupJacket.addEventListener('dragover', (e) => { e.preventDefault(); e.stopPropagation(); ui.setupJacket.classList.add('dragging'); });
  ui.setupJacket.addEventListener('dragleave', () => ui.setupJacket.classList.remove('dragging'));
  ui.setupJacket.addEventListener('drop', (e) => {
    e.preventDefault();
    e.stopPropagation();
    ui.setupJacket.classList.remove('dragging');
    setSetupJacket(e.dataTransfer?.files?.[0]);
  });
  ui.setupBack.addEventListener('click', () => showImporter());

  let busy = false;
  async function startPending() {
    if (busy || !pending) return;
    busy = true;
    ui.setupStart.disabled = ui.setupBack.disabled = true;
    const { bundle: next, jacket } = pending;
    const info = {
      title: ui.setupTitle.value.trim() || next.title, // blank fields keep the bundle's own
      artist: ui.setupArtist.value.trim() || next.artist,
      jacket,
    };
    const tierChoice = ui.setupTiers.querySelector('input:checked')?.value ?? null;
    ui.importError.textContent = '';
    ui.importStatus.textContent = `Decoding audio for ${info.title}…`;
    try {
      await openBundle(next, { tier: tierChoice, info });
      // The jacket now belongs to the viewer; only the bundle-cover preview URL is ours to free.
      if (pending.bundleCoverUrl) URL.revokeObjectURL(pending.bundleCoverUrl);
      pending = null;
      hideImporter();
      showStep(false);
      ui.importStatus.textContent = '';
    } catch (e) {
      console.error(e);
      ui.importStatus.textContent = '';
      ui.importError.textContent = e.message;
    } finally {
      busy = false;
      ui.setupStart.disabled = ui.setupBack.disabled = false;
    }
  }
  ui.setupStart.addEventListener('click', startPending);
  ui.importSetup.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && e.target instanceof HTMLInputElement && e.target.type === 'text') startPending();
  });

  async function importFrom(load, label) {
    if (busy) return;
    busy = true;
    ui.importError.textContent = '';
    ui.importStatus.textContent = `Loading ${label}…`;
    try {
      showSetup(await load());
    } catch (e) {
      console.error(e);
      ui.importStatus.textContent = '';
      ui.importError.textContent = `${label}: ${e.message}`;
      ui.importer.classList.remove('hidden');
    } finally {
      busy = false;
    }
  }
  const importFile = (file) => {
    if (!file) return;
    if (!/\.zip$/i.test(file.name)) {
      // An image dropped anywhere during setup is taken as the jacket.
      if (setupOpen() && file.type.startsWith('image/')) {
        setSetupJacket(file);
        return;
      }
      showImporter(`${file.name}: choose a .zip chart bundle.`);
      return;
    }
    player.pause();
    hideOverlay();
    ui.importer.classList.remove('hidden');
    importFrom(async () => readBundle(new Uint8Array(await file.arrayBuffer()), file.name), file.name);
  };
  ui.importFile.addEventListener('change', () => {
    importFile(ui.importFile.files[0]);
    ui.importFile.value = '';
  });
  ui.importClose.addEventListener('click', () => {
    hideImporter();
    showOverlay('Click to play', PLAY_HINT);
  });
  // Drop a zip anywhere on the page, at any time.
  window.addEventListener('dragover', (e) => {
    e.preventDefault();
    ui.importer.classList.add('dragging');
  });
  window.addEventListener('dragleave', (e) => {
    if (e.relatedTarget === null) ui.importer.classList.remove('dragging');
  });
  window.addEventListener('drop', (e) => {
    e.preventDefault();
    ui.importer.classList.remove('dragging');
    importFile(e.dataTransfer?.files?.[0]);
  });

  // --- controls ---
  const syncPlayButton = () => {
    ui.play.classList.toggle('playing', player.playing);
    ui.play.setAttribute('aria-label', player.playing ? 'Pause' : 'Play');
  };
  const syncSeek = () => {
    ui.seek.style.setProperty('--progress', `${ui.seek.value / 10}%`);
    ui.time.textContent = `${fmt(player.position)} / ${fmt(player.duration || 0)}`;
  };
  // The chart's own numbers at the current time. #BPM/#SC are keyed by chart beat position, both
  // lists are sorted, and each value holds until the next entry, so the last one already reached wins.
  const syncChartStats = () => {
    const chart = playfield.chart;
    const nowMs = player.position * 1000;
    let bpm = chart.bpms[0]?.bpm ?? 0;
    for (const b of chart.bpms) {
      if (chart.timeOf(b.time) > nowMs) break;
      bpm = b.bpm;
    }
    let sc = chart.scs[0]?.sc ?? 1; // no #SC at all means a flat 1x
    for (const c of chart.scs) {
      if (chart.timeOf(c.sci) > nowMs) break;
      sc = c.sc;
    }
    ui.chartStats.textContent = [
      `distance  ${playfield.distance.toFixed(1)}`,
      `bpm       ${(+bpm.toFixed(3)).toString()}`,
      `speed     ${sc.toFixed(2)}x`,
    ].join('\n');
  };

  const togglePlay = async () => {
    if (!bundle) return;
    if (player.playing) player.pause();
    else await player.play();
    syncPlayButton();
    hideOverlay();
  };
  ui.play.addEventListener('click', togglePlay);
  ui.overlay.addEventListener('click', () => { if (!ui.overlay.classList.contains('error')) togglePlay(); });
  ui.seek.addEventListener('input', () => {
    clearEffects();
    const s = (ui.seek.value / 1000) * player.duration;
    player.seek(s);
    playfield.seek(s * 1000);
    syncSeek();
  });

  // --- settings popup ---
  const measureControls = [
    { input: ui.setMeasureWidth, output: ui.setMeasureWidthValue, scale: measure.thickness, key: 'measureWidthLevel' },
    { input: ui.setMeasureOpacity, output: ui.setMeasureOpacityValue, scale: measure.opacity, key: 'measureOpacityLevel' },
  ];
  const applyPrefs = () => {
    playfield.setNoteSpeed(prefs.scrollSpeed * 2); // the game's noteSpeed is twice the labelled speed
    const style = arrorStyle(prefs.tapArrowSize, prefs.flickArrowSize, prefs.arrowOpacity);
    Object.assign(settings, style); // for playfields made later (tier changes)
    playfield.setArrorStyle(style);
    renderer.setMeasureLineStyle({
      width: measure.thickness.value(prefs.measureWidthLevel),
      opacity: measure.opacity.value(prefs.measureOpacityLevel),
    });
    // GlobalSetting.DisableHitEffect: the particles only; the PERFECT text stays.
    hitEffects.enabled = prefs.hitEffects;
    hitEffects.mergeOverlaps = prefs.mergeEffects;
    ui.mergeEffects.checked = prefs.mergeEffects;
    ui.mergeEffects.disabled = !prefs.hitEffects;
    if (!prefs.hitEffects) hitEffects.clear();
    player.setHitsoundVolume(prefs.hitsoundVolume / 100);
    ui.setSpeed.value = String(prefs.scrollSpeed);
    ui.setSpeedValue.textContent = `${prefs.scrollSpeed.toFixed(1)}x`;
    ui.setEffects.checked = prefs.hitEffects;
    ui.setTapArrowSize.querySelector(`input[value="${prefs.tapArrowSize}"]`).checked = true;
    ui.setFlickArrowSize.querySelector(`input[value="${prefs.flickArrowSize}"]`).checked = true;
    ui.setArrowOpacity.querySelector(`input[value="${prefs.arrowOpacity}"]`).checked = true;
    ui.setParamEQ.value = String(prefs.effectParamEQLevel);
    ui.setParamEQValue.textContent = String(prefs.effectParamEQLevel);
    ui.setGater.value = String(prefs.effectGater);
    ui.setGaterValue.textContent = String(prefs.effectGater);
    ui.setHitsounds.value = String(prefs.hitsoundVolume);
    ui.setHitsoundsValue.textContent = `${prefs.hitsoundVolume}%`;
    ui.setStats.checked = prefs.showStats;
    ui.stats.hidden = !prefs.showStats;
    ui.setChartStats.checked = prefs.showChartStats;
    ui.chartStats.hidden = !prefs.showChartStats;
    for (const { input, output, scale, key } of measureControls) {
      input.value = String(prefs[key]);
      output.textContent = scale.label(prefs[key]);
      input.setAttribute('aria-valuetext', output.textContent);
    }
    savePrefs(prefs);
  };
  ui.setSpeed.addEventListener('input', () => { prefs.scrollSpeed = parseFloat(ui.setSpeed.value); applyPrefs(); });
  ui.setTapArrowSize.addEventListener('change', (e) => { prefs.tapArrowSize = Number(e.target.value); applyPrefs(); });
  ui.setFlickArrowSize.addEventListener('change', (e) => { prefs.flickArrowSize = Number(e.target.value); applyPrefs(); });
  ui.setArrowOpacity.addEventListener('change', (e) => { prefs.arrowOpacity = Number(e.target.value); applyPrefs(); });
  for (const { input, scale, key } of measureControls) {
    input.max = String(scale.maxLevel);
    input.addEventListener('input', () => {
      prefs[key] = input.valueAsNumber;
      applyPrefs();
    });
  }
  ui.mergeEffects.addEventListener('change', () => { prefs.mergeEffects = ui.mergeEffects.checked; applyPrefs(); });
  ui.setEffects.addEventListener('change', () => { prefs.hitEffects = ui.setEffects.checked; applyPrefs(); });
  // Coalesce slider events without interrupting the two playing sources.
  let effectTimer;
  function queueAudioUpdate() {
    clearTimeout(effectTimer);
    effectTimer = setTimeout(() => {
      if (bundle) player.setEffectLevels(playfield.chart, prefs.effectParamEQLevel, prefs.effectGater);
    }, 60);
  }
  ui.setParamEQ.addEventListener('input', () => {
    prefs.effectParamEQLevel = ui.setParamEQ.valueAsNumber;
    ui.setParamEQValue.textContent = ui.setParamEQ.value;
    savePrefs(prefs);
    queueAudioUpdate();
  });
  ui.setGater.addEventListener('input', () => {
    prefs.effectGater = ui.setGater.valueAsNumber;
    ui.setGaterValue.textContent = ui.setGater.value;
    savePrefs(prefs);
    queueAudioUpdate();
  });
  ui.setHitsounds.addEventListener('input', () => { prefs.hitsoundVolume = parseInt(ui.setHitsounds.value, 10); applyPrefs(); });
  ui.setStats.addEventListener('change', () => { prefs.showStats = ui.setStats.checked; applyPrefs(); });
  ui.setChartStats.addEventListener('change', () => { prefs.showChartStats = ui.setChartStats.checked; applyPrefs(); });
  applyPrefs();

  // --- popups (settings, edit song info): one open at a time ---
  const popups = [
    { button: ui.settings, panel: ui.settingsPanel },
    { button: ui.edit, panel: ui.editPanel },
  ];
  const openPopup = () => popups.find((p) => !p.panel.hidden);
  const setPopupOpen = (popup, open) => {
    for (const p of popups) {
      const on = open && p === popup;
      p.panel.hidden = !on;
      p.button.setAttribute('aria-expanded', String(on));
    }
  };
  for (const p of popups) p.button.addEventListener('click', () => setPopupOpen(p, p.panel.hidden));
  // Close on a click anywhere else (including the playfield) or on Escape.
  window.addEventListener('pointerdown', (e) => {
    const p = openPopup();
    if (p && !p.panel.contains(e.target) && !p.button.contains(e.target)) setPopupOpen(p, false);
  }, true);
  window.addEventListener('keydown', (e) => {
    const p = openPopup();
    if (e.code === 'Escape' && p) {
      setPopupOpen(p, false);
      p.button.focus();
    }
  });

  // --- hiding the control bar: mouse inactivity, or the hide button. Any mouse move brings it back. ---
  const IDLE_MS = 2600;
  let idleTimer = 0;
  let lastPointer = null;
  // While a popup is open, the pointer is over the bar, or something in it has focus, idling must not hide it.
  const barPinned = () => !ui.importer.classList.contains('hidden')
    || Boolean(openPopup())
    || ui.bottom.matches(':hover')
    || ui.bottom.contains(document.activeElement);
  function hideBar() {
    clearTimeout(idleTimer);
    idleTimer = 0;
    if (ui.bottom.contains(document.activeElement)) document.activeElement.blur();
    ui.bottom.classList.add('ui-hidden');
    document.body.classList.add('cursor-hidden');
  }
  function showBar() {
    ui.bottom.classList.remove('ui-hidden');
    document.body.classList.remove('cursor-hidden');
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => (barPinned() ? showBar() : hideBar()), IDLE_MS);
  }
  ui.hideBar.addEventListener('click', () => {
    ui.hideBar.blur();
    hideBar();
  });
  // A click on the hide button can fire a pointermove with no real movement; only a moved mouse reveals the bar.
  window.addEventListener('pointermove', (e) => {
    if (e.pointerType === 'mouse' && lastPointer
      && Math.abs(e.clientX - lastPointer.x) < 2 && Math.abs(e.clientY - lastPointer.y) < 2) return;
    lastPointer = { x: e.clientX, y: e.clientY };
    showBar();
  });
  window.addEventListener('pointerdown', () => showBar(), true);
  window.addEventListener('keydown', () => showBar(), true);
  showBar();

  // --- scroll to navigate: the wheel seeks through the song (up = forward) ---
  const WHEEL_SECONDS = 0.5;
  window.addEventListener('wheel', (e) => {
    if (!bundle || !ui.importer.classList.contains('hidden')) return;
    if (e.target instanceof Element && e.target.closest('.popup, #importer, #bottom')) return;
    e.preventDefault();
    const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? window.innerHeight : 1;
    const notches = (e.deltaY * unit) / 100;
    if (!notches) return;
    clearEffects();
    player.seek(player.position - notches * WHEEL_SECONDS);
    playfield.seek(player.position * 1000);
    syncSeek();
  }, { passive: false });

  // --- edit song info (this session only; the bundle file is not changed) ---
  const showSongInfo = () => {
    hud.setSongInfo({ title: bundle.title, artist: bundle.artist, cover: cover ?? placeholderCover });
    document.title = `${bundle.title || 'Untitled'} | DR3Viewer Web`;
    ui.editJacketPreview.src = customCoverUrl ?? original.coverUrl ?? `assets/${manifest.placeholderCover}`;
    ui.editReset.disabled = bundle.title === original.title && bundle.artist === original.artist && !customCoverUrl;
  };
  function fillEditForm() {
    ui.editTitle.value = bundle.title;
    ui.editArtist.value = bundle.artist;
    ui.editTitle.placeholder = original.title;
    ui.editArtist.placeholder = original.artist;
    ui.editError.textContent = '';
    showSongInfo();
  }
  ui.editTitle.addEventListener('input', () => { bundle.title = ui.editTitle.value; showSongInfo(); });
  ui.editArtist.addEventListener('input', () => { bundle.artist = ui.editArtist.value; showSongInfo(); });
  async function setJacket(file) {
    if (!file || !bundle) return;
    if (!file.type.startsWith('image/')) {
      ui.editError.textContent = `${file.name} is not an image.`;
      return;
    }
    const url = URL.createObjectURL(file);
    const img = await loadImage(url).catch(() => null);
    if (!img) {
      URL.revokeObjectURL(url);
      ui.editError.textContent = `${file.name} could not be read as an image.`;
      return;
    }
    if (customCoverUrl) URL.revokeObjectURL(customCoverUrl);
    customCoverUrl = url;
    cover = img;
    ui.editError.textContent = '';
    showSongInfo();
  }
  ui.editJacketFile.addEventListener('change', () => {
    setJacket(ui.editJacketFile.files[0]);
    ui.editJacketFile.value = '';
  });
  // Dropping an image on the jacket preview sets it (and does not reach the page-wide .zip drop).
  ui.editJacket.addEventListener('dragover', (e) => { e.preventDefault(); e.stopPropagation(); ui.editJacket.classList.add('dragging'); });
  ui.editJacket.addEventListener('dragleave', () => ui.editJacket.classList.remove('dragging'));
  ui.editJacket.addEventListener('drop', (e) => {
    e.preventDefault();
    e.stopPropagation();
    ui.editJacket.classList.remove('dragging');
    setJacket(e.dataTransfer?.files?.[0]);
  });
  ui.editReset.addEventListener('click', () => {
    bundle.title = original.title;
    bundle.artist = original.artist;
    if (customCoverUrl) URL.revokeObjectURL(customCoverUrl);
    customCoverUrl = null;
    cover = original.cover;
    fillEditForm();
  });

  window.addEventListener('keydown', (e) => {
    if (!bundle || !ui.importer.classList.contains('hidden')) return;
    // Keys inside a popup belong to its sliders and text fields.
    if (e.target instanceof Node && popups.some((p) => p.panel.contains(e.target))) return;
    if (e.code === 'Space' && e.target === document.body) { e.preventDefault(); togglePlay(); }
    if (e.code === 'ArrowLeft' || e.code === 'ArrowRight') {
      clearEffects();
      const s = player.position + (e.code === 'ArrowLeft' ? -5 : 5);
      player.seek(s);
      playfield.seek(player.position * 1000);
    }
  });

  const resize = () => {
    renderer.resize(window.innerWidth, window.innerHeight, Math.min(window.devicePixelRatio || 1, 2));
  };
  window.addEventListener('resize', resize);
  resize();

  // --- frame loop ---
  // While the tab is hidden requestAnimationFrame stops but the song keeps playing, so the clock
  // has jumped far ahead by the time it comes back. A stepped frame can only advance by dt's 100ms
  // clamp, so anything larger is a jump: re-seek instead of stepping, or the playfield would release
  // every note skipped over in one frame and pile all their effects on the judge line at once.
  const MAX_STEP_MS = 250;
  let last = performance.now();
  let uiAt = last;
  let frames = 0;
  let cpuMs = 0;
  let statsAt = last;
  let prevSongMs = player.position * 1000;
  function frame(nowWall) {
    const dt = Math.min(0.1, (nowWall - last) / 1000);
    last = nowWall;
    const t0 = performance.now();
    const duration = player.duration || 1;
    const songMs = player.position * 1000;
    // Effects run on game time: frozen while paused, like the rest of the scene.
    const effectDt = player.playing ? dt : 0;
    hitEffects.update(effectDt);
    judgeSprites.update(effectDt);
    if (songMs > prevSongMs + MAX_STEP_MS) {
      clearEffects();
      playfield.seek(songMs);
    } else {
      playfield.update(songMs, dt, effectDt);
    }
    prevSongMs = songMs;
    hud.update(songMs, dt, player.position / duration);
    renderer.setSpectrum(spectrum.update(player.playing ? player.spectrumAnalyser : null, dt));
    renderer.drawFrame(playfield, (camera) => {
      hitEffects.flush(inView);
      hitEffects.draw(camera, inView);
      judgeSprites.draw(inView);
    });
    const seekValue = String(Math.round((player.position / duration) * 1000) || 0);
    // Only touch the slider when its value actually changes.
    if (ui.seek.value !== seekValue && !ui.seek.matches(':active')) ui.seek.value = seekValue;
    if (nowWall - uiAt > 100) {
      syncSeek();
      if (prefs.showChartStats) syncChartStats();
      syncPlayButton(); // catches the song ending on its own
      uiAt = nowWall;
    }
    cpuMs += performance.now() - t0;
    frames++;
    if (nowWall - statsAt > 500) {
      if (prefs.showStats) {
        const info = renderer.gl.info.render;
        ui.stats.textContent = [
          `${Math.round((frames * 1000) / (nowWall - statsAt))} fps  ${(cpuMs / frames).toFixed(2)} ms cpu`,
          `${info.calls} draw calls  ${info.triangles} tris`,
          `${playfield.stats.active} live notes  ${hitEffects.particleCount} particles`,
        ].join('\n');
      }
      frames = 0;
      cpuMs = 0;
      statsAt = nowWall;
    }
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
  window.__viewer = { player, renderer, hud, spectrum, hitEffects, judgeSprites, get playfield() { return playfield; } };

  // ?bundle=<url>[&tier=N][&t=seconds] loads straight away; otherwise ask for a chart.
  if (params.has('bundle')) {
    const url = params.get('bundle');
    ui.importStatus.textContent = `Loading ${url}…`;
    try {
      await openBundle(await loadBundle(url), {
        tier: params.get('tier'),
        startAt: params.has('t') ? parseFloat(params.get('t')) : null,
      });
      hideImporter();
    } catch (e) {
      console.error(e);
      showImporter(`${url}: ${e.message}`);
    }
  } else {
    showImporter();
  }
}

main().catch((e) => {
  console.error(e);
  showOverlay('Could not start the viewer', e.stack || String(e), true);
});
