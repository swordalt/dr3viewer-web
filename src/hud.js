import * as THREE from 'three';
import { layout, loadImage, measureBounds, paintCanvas, paintLooseText, prepareTree } from './ui-canvas.js';

const WORLD_CANVASES = ['CanvasSongData', 'CanvasProgramInfo', 'CanvasPause', 'CanvasScoreData'];
const PANEL_PX_PER_UNIT = 2;
const COMBO_PX_PER_UNIT = 1;
const JUDGE_BEAMS = ['ImagePerfectBeam', 'ImagePerfectBeam2', 'ImageGoodBeam', 'ImageMissBeam'];
const COMBO_PARTS = [['label', 'COMBO'], ['red', null], ['blue', null], ['white', null]];

// updateCombo scratch, reused every frame.
const _local = new THREE.Matrix4();
const _pos = new THREE.Vector3();
const _scale = new THREE.Vector3();
const _rot = new THREE.Quaternion();

// Util.GetTierColor
export function tierColor(tier) {
  if (tier === 0) return [1, 1, 1, 1];
  if (tier > 0 && tier < 6) return [0.5, 0.5, 1, 1];
  if (tier > 5 && tier < 11) return [1, 1, 0.5, 1];
  if (tier > 10 && tier < 16) return [1, 0.5, 0.5, 1];
  if (tier > 15 && tier < 21) return [1, 0.5, 1, 1];
  return [0.1, 0.1, 0.1, 1];
}

// Util.ParseScore for SCORE_TYPE.ORIGINAL: thousands separators, no padding.
function parseScore(score) {
  const s = String(Math.abs(score)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return score < 0 ? `-${s}` : s;
}

// Mathf.Round: halves go to the even neighbour.
function roundHalfEven(v) {
  const r = Math.round(v);
  return Math.abs(v % 1) === 0.5 && r % 2 !== 0 ? r - 1 : r;
}

function rootTransform(root) {
  // A root RectTransform's position is its anchoredPosition, with z from localPosition.
  return new THREE.Matrix4().compose(
    new THREE.Vector3(root.anchoredPosition.x, root.anchoredPosition.y, root.localPosition.z),
    new THREE.Quaternion(root.rotation.x, root.rotation.y, root.rotation.z, root.rotation.w),
    new THREE.Vector3(root.scale.x, root.scale.y, 1),
  );
}

function rootRect(root) {
  return { w: root.sizeDelta.x, h: root.sizeDelta.y, px: root.pivot.x, py: root.pivot.y };
}

function quadGeometry(x0, y0, x1, y1) {
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute([x0, y0, 0, x1, y0, 0, x0, y1, 0, x1, y1, 0], 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute([0, 0, 1, 0, 0, 1, 1, 1], 2));
  geo.setIndex([0, 1, 2, 2, 1, 3]);
  return geo;
}

function uiTexture(canvas) {
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.NoColorSpace; // Gamma colour-space project
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.generateMipmaps = true;
  tex.anisotropy = 4;
  return tex;
}

function uiMaterial(map) {
  return new THREE.MeshBasicMaterial({ map, transparent: true, depthWrite: false, depthTest: false, side: THREE.DoubleSide });
}

export class Hud {
  constructor(renderer) {
    this.renderer = renderer;
    this.panels = new Map(); // name -> { root, nodes, canvas, ctx, texture, bounds, dirty }
    this.state = { judged: 0, combo: 0, maxCombo: 0, perfectJ: 0 };
    this.beamAlpha = [0, 0, 0, 0];
    this.sliderValue = -1;
  }

  async load(hudJson, manifest, baseUrl) {
    this.sprites = new Map();
    await Promise.all(Object.entries(manifest.ui).map(async ([key, meta]) => {
      this.sprites.set(key, { img: await loadImage(`${baseUrl}${encodeURI(meta.file)}`), meta });
    }));
    const measureCtx = document.createElement('canvas').getContext('2d');

    for (const name of WORLD_CANVASES) {
      const root = hudJson[name];
      const nodes = prepareTree(root);
      const rect = rootRect(root);
      const bounds = measureBounds(root, rect, measureCtx);
      const canvas = document.createElement('canvas');
      canvas.width = Math.ceil((bounds.x1 - bounds.x0) * PANEL_PX_PER_UNIT);
      canvas.height = Math.ceil((bounds.y1 - bounds.y0) * PANEL_PX_PER_UNIT);
      const texture = uiTexture(canvas);
      const mesh = new THREE.Mesh(quadGeometry(bounds.x0, bounds.y0, bounds.x1, bounds.y1), uiMaterial(texture));
      mesh.matrixAutoUpdate = false;
      mesh.matrix.copy(rootTransform(root));
      // After the judge lines, HP strip and spectrum bars (all 0), before the notes (1-3).
      mesh.renderOrder = 0.5;
      mesh.frustumCulled = false;
      this.renderer.mainRoot.add(mesh);
      this.panels.set(name, { root, nodes, rect, bounds, canvas, ctx: canvas.getContext('2d'), texture, dirty: true });
    }
    this.node = (panel, name) => this.panels.get(panel).nodes.get(name);

    // The judgement bars start invisible (UpdateGameplay fades them out within the first frames).
    this.beamImages = JUDGE_BEAMS.map((n) => this.node('CanvasScoreData', n).image);
    for (const img of this.beamImages) img.color[3] = 0;
    this.scorePanel = this.panels.get('CanvasScoreData');
    this.songPanel = this.panels.get('CanvasSongData');
    this.sliderFill = this.node('CanvasSongData', 'Fill');
    this.sliderHandle = this.node('CanvasSongData', 'Handle');

    this.buildCombo(hudJson.CanvasCombo);

    // GlobalSetting.AutoplayHint != 0: the program-info panel is retitled instead of showing the
    // screen-space AutoPlayHint banner. The viewer always uses this mode.
    this.node('CanvasProgramInfo', 'Title').text.text = 'DR3 AUTOPLAY';
  }

  buildCombo(root) {
    const nodes = prepareTree(root);
    const base = rootTransform(root);
    const rect = rootRect(root);
    const make = (name, order) => {
      const node = nodes.get(name);
      const canvas = document.createElement('canvas');
      const texture = uiTexture(canvas);
      const material = uiMaterial(texture);
      const mesh = new THREE.Mesh(quadGeometry(-0.5, -0.5, 0.5, 0.5), material);
      mesh.matrixAutoUpdate = false;
      mesh.renderOrder = order; // hierarchy order inside the canvas: label, red, blue, white
      mesh.frustumCulled = false;
      mesh.visible = false;
      this.renderer.mainRoot.add(mesh);
      const pivot = layout(node, rect); // where the text's rect centre sits in the canvas
      return { node, canvas, texture, material, mesh, pivot, size: { w: 1, h: 1 }, scale: 1, offset: { x: 0, y: 0 }, text: null };
    };
    this.combo = {
      base,
      label: make('TextCombo', 0.6),
      red: make('TextComboRed', 0.7),
      blue: make('TextComboBlue', 0.8),
      white: make('TextComboWhite', 0.9),
    };
    // GameComboDisplay.COMBO (default): the label reads COMBO, the colours are comboColorDark.
    this.combo.white.color = [1, 1, 1];
    this.combo.label.color = [1, 1, 1];
    this.combo.red.color = [1, 0.25, 0.25];
    this.combo.blue.color = [0, 1, 1];
  }

  /** Song metadata (StartA) and the chart's note times, for the autoplay score. */
  setSong({ title, artist, tier, cover, noteTimes }) {
    const n = (name) => this.node('CanvasSongData', name);
    this.setSongInfo({ title, artist, cover });
    n('TextSongHard').text.text = `Tier ${tier === 0 ? '?' : tier}`;
    n('TextSongHard').text.color = tierColor(tier);
    this.noteTimes = Float64Array.from(noteTimes).sort();
    this.resetCounts(0);
    this.panels.get('CanvasSongData').dirty = true;
  }

  /** The song-data panel's title, artist and cover, without touching the score. */
  setSongInfo({ title, artist, cover }) {
    const n = (name) => this.node('CanvasSongData', name);
    n('TextSongTitle').text.text = title;
    n('TextSongArtist').text.text = artist;
    if (cover) {
      this.sprites.set('__cover', { img: cover, meta: { ppu: 100, border: [0, 0, 0, 0] } });
      n('ImageSongImage').image.sprite = '__cover';
    } else {
      n('ImageSongImage').image.sprite = null;
    }
    this.panels.get('CanvasSongData').dirty = true;
  }

  judgedBy(nowMs) {
    // Autoplay judges a note on the first frame at or past its time.
    const t = this.noteTimes;
    let lo = 0;
    let hi = t.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (t[mid] <= nowMs) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  resetCounts(nowMs) {
    const judged = this.judgedBy(nowMs);
    this.state = { judged, combo: judged, maxCombo: judged, perfectJ: judged };
    this.beamAlpha = [0, 0, 0, 0];
    for (const k of ['white', 'red', 'blue']) { this.combo[k].scale = 1; this.combo[k].offset = { x: 0, y: 0 }; }
    this.refreshScore();
  }

  /** ReflashCombo, minus the animation. */
  refreshScore() {
    const s = this.state;
    const total = this.noteTimes.length || 1;
    const score = (3000000 * (s.perfectJ * 1.0)) / total;
    const n = (name) => this.node('CanvasScoreData', name);
    n('TextScoreNumber').text.text = parseScore(roundHalfEven(score));
    n('TextMaxComboNumber').text.text = `${s.maxCombo}`;
    n('TextPerfectNunber').text.text = `${s.perfectJ}`;
    n('TextPerfectNunber2').text.text = '0';
    n('TextGoodNumber').text.text = '0';
    n('TextMissNumber').text.text = '0';
    this.panels.get('CanvasScoreData').dirty = true;
  }

  /** AddCombo's display side: each new combo bumps the scale and jitters the red/blue copies. */
  bumpCombo() {
    const jitter = () => (Math.random() < 0.5 ? -1 : 1) * (0.04 + Math.random() * 0.04) / 0.02; // world -> canvas units
    for (const k of ['white', 'red', 'blue']) this.combo[k].scale = Math.min(2, this.combo[k].scale + 0.1);
    for (const k of ['red', 'blue']) {
      this.combo[k].offset.x += jitter();
      this.combo[k].offset.y += jitter();
    }
  }

  update(nowMs, dt, progress) {
    const judged = this.judgedBy(nowMs);
    if (judged < this.state.judged) {
      this.resetCounts(nowMs);
    } else if (judged > this.state.judged) {
      const added = judged - this.state.judged;
      this.state.judged = judged;
      this.state.perfectJ += added;
      this.state.combo += added;
      this.state.maxCombo = Math.max(this.state.maxCombo, this.state.combo);
      for (let i = 0; i < Math.min(added, 20); i++) this.bumpCombo();
      this.beamAlpha[0] = 1; // imgJudgeBeam[0] lights on every PERFECT-J
      this.refreshScore();
    }

    // UpdateGameplay: judgement bars fade at 2/s and snap off below 0.1.
    for (let i = 0; i < 4; i++) {
      const a = this.beamAlpha[i];
      const next = a > 0.1 ? a - 2 * dt : 0;
      const img = this.beamImages[i];
      if (next !== a || img.color[3] !== next) {
        this.beamAlpha[i] = next;
        img.color[3] = next;
        this.scorePanel.dirty = true;
      }
    }

    // Slider: Slider.UpdateVisuals sets the fill's anchorMax.x and the handle's anchors to the value.
    const v = Math.max(0, Math.min(1, progress));
    if (Math.abs(v - this.sliderValue) > 0.0015) {
      this.sliderValue = v;
      const fill = this.sliderFill;
      fill.anchorMin = { x: 0, y: 0 };
      fill.anchorMax = { x: v, y: 1 };
      const handle = this.sliderHandle;
      handle.anchorMin = { x: v, y: 0 };
      handle.anchorMax = { x: v, y: 1 };
      this.songPanel.dirty = true;
    }

    this.updateCombo(dt);

    for (const p of this.panels.values()) {
      if (!p.dirty) continue;
      paintCanvas(p.ctx, p.root, p.rect, p.bounds, PANEL_PX_PER_UNIT, this.sprites);
      p.texture.needsUpdate = true;
      p.dirty = false;
    }
  }

  updateCombo(dt) {
    const c = this.combo;
    const combo = this.state.combo;
    // COMBO display hides a combo of 2 or less.
    const visible = combo > 2;
    const text = visible ? `${combo}` : '';
    for (const [k, fixed] of COMBO_PARTS) {
      const label = fixed ?? text;
      const q = c[k];
      q.mesh.visible = visible;
      if (!visible) continue;
      if (q.text !== label) {
        q.size = paintLooseText(q.canvas, q.node, label, COMBO_PX_PER_UNIT);
        q.texture.dispose(); // canvas size may have changed
        q.texture = uiTexture(q.canvas);
        q.material.map = q.texture;
        q.text = label;
      }
      if (!q.colorSet) {
        q.material.color.setRGB(q.color[0], q.color[1], q.color[2]);
        q.colorSet = true;
      }
      // ComboAnimation: scale and position ease back at 10/s.
      if (k !== 'label') {
        q.scale -= (q.scale - 1) * dt * 10;
        q.offset.x -= q.offset.x * dt * 10;
        q.offset.y -= q.offset.y * dt * 10;
      }
      const s = q.scale ?? 1;
      _local.compose(
        _pos.set(q.pivot.x + (q.offset?.x ?? 0), q.pivot.y + (q.offset?.y ?? 0), 0),
        _rot,
        _scale.set(q.size.w * s, q.size.h * s, 1),
      );
      q.mesh.matrix.multiplyMatrices(c.base, _local);
    }
  }
}
