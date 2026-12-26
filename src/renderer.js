import { NOTE_SPAWN_DISTANCE } from './playfield.js';
import * as THREE from 'three';
import { speedChangeAlpha } from './speed-change.js';
import { loadImage } from './ui-canvas.js';

const TRACK_HALF_WIDTH = 8.25;
const MEASURE_RENDER_DISTANCE = 110;

const MIRROR = new THREE.Matrix4().makeScale(1, 1, -1);

// Scratch objects for setCamera (reused every frame).
const _euler = new THREE.Euler(0, 0, 0, 'YXZ');
const _quat = new THREE.Quaternion();
const _pos = new THREE.Vector3();
const _one = new THREE.Vector3(1, 1, 1);
const _unity = new THREE.Matrix4();

// The world sprites buildStaticSet draws (the manifest also lists ones nothing here uses).
const WORLD_USED = ['background', 'hanteiline', 'beam', 'hpbar', 'spectrum', 'nebula'];

function makeTexture(image) {
  const tex = image instanceof HTMLCanvasElement ? new THREE.CanvasTexture(image) : new THREE.Texture(image);
  // Unity import settings for these sprites: bilinear, clamp, no mipmaps; the project is in
  // Gamma colour space, so no sRGB decode/encode anywhere.
  tex.generateMipmaps = false;
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.wrapS = tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.colorSpace = THREE.NoColorSpace;
  tex.needsUpdate = true;
  return tex;
}

function spriteMaterial(map) {
  return new THREE.MeshBasicMaterial({
    map, vertexColors: true, transparent: true, depthWrite: false, depthTest: false, side: THREE.DoubleSide,
  });
}

/**
 * Built-in "FX/Flare" (shader fileID 101 in unity_builtin_extra), which the tail materials and
 * Spectrum.mat use: colour = vertex colour * texture, Blend One One, ZTest Always, Cull Off.
 * Additive, so a dark texture brightens what is behind it rather than covering it.
 */
function flareMaterial(map) {
  return new THREE.MeshBasicMaterial({
    map, vertexColors: true, transparent: true, depthWrite: false, depthTest: false, side: THREE.DoubleSide,
    blending: THREE.CustomBlending,
    blendEquation: THREE.AddEquation,
    blendSrc: THREE.OneFactor,
    blendDst: THREE.OneFactor,
  });
}

/** Packs sprites into one texture so every note of a sorting group can be one sorted draw call. */
function buildAtlas(entries) {
  const PAD = 6;
  const cell = Math.max(...entries.map((e) => Math.max(e.img.width, e.img.height))) + PAD * 2;
  const cols = 8;
  const rows = Math.ceil(entries.length / cols);
  const canvas = document.createElement('canvas');
  canvas.width = cols * cell;
  canvas.height = rows * cell;
  const g = canvas.getContext('2d');
  const rects = new Map();
  entries.forEach((e, i) => {
    const x = (i % cols) * cell + PAD;
    const y = Math.floor(i / cols) * cell + PAD;
    // Smear the edge texels into the padding so bilinear sampling at the border behaves like
    // Unity's clamp-to-edge on a standalone texture.
    for (let d = PAD; d >= 1; d--) {
      for (const [ox, oy] of [[-d, 0], [d, 0], [0, -d], [0, d], [-d, -d], [d, -d], [-d, d], [d, d]]) {
        g.drawImage(e.img, x + ox, y + oy);
      }
    }
    g.clearRect(x, y, e.img.width, e.img.height);
    g.drawImage(e.img, x, y);
    // UV rect with v measured from the bottom (the texture is uploaded flipped).
    rects.set(e.key, {
      u0: x / canvas.width,
      u1: (x + e.img.width) / canvas.width,
      v0: 1 - (y + e.img.height) / canvas.height,
      v1: 1 - y / canvas.height,
    });
  });
  return { texture: makeTexture(canvas), rects };
}

/**
 * A dynamic mesh of 3-column strips (8 vertices each: a 9-slice sprite with no vertical border,
 * or a tail ribbon). Refilled every frame; only the strips written this frame are uploaded.
 */
class StripBatch {
  constructor(material, renderOrder) {
    this.capacity = 0;
    this.count = 0;
    this.geometry = new THREE.BufferGeometry();
    this.mesh = new THREE.Mesh(this.geometry, material);
    this.mesh.frustumCulled = false;
    this.mesh.matrixAutoUpdate = false;
    this.mesh.renderOrder = renderOrder;
    this.grow(256);
  }

  grow(capacity) {
    const old = this.capacity ? { p: this.positions, u: this.uvs, c: this.colors } : null;
    this.capacity = capacity;
    this.positions = new Float32Array(capacity * 8 * 3);
    this.uvs = new Float32Array(capacity * 8 * 2);
    this.colors = new Float32Array(capacity * 8 * 4);
    if (old) { this.positions.set(old.p); this.uvs.set(old.u); this.colors.set(old.c); }
    const index = new Uint32Array(capacity * 18);
    const T = [0, 1, 2, 2, 1, 3, 2, 3, 4, 4, 3, 5, 4, 5, 6, 6, 5, 7];
    for (let s = 0; s < capacity; s++) for (let k = 0; k < 18; k++) index[s * 18 + k] = s * 8 + T[k];
    this.geometry.setIndex(new THREE.BufferAttribute(index, 1));
    this.posAttr = new THREE.BufferAttribute(this.positions, 3).setUsage(THREE.DynamicDrawUsage);
    this.uvAttr = new THREE.BufferAttribute(this.uvs, 2).setUsage(THREE.DynamicDrawUsage);
    this.colAttr = new THREE.BufferAttribute(this.colors, 4).setUsage(THREE.DynamicDrawUsage);
    this.geometry.setAttribute('position', this.posAttr);
    this.geometry.setAttribute('uv', this.uvAttr);
    this.geometry.setAttribute('color', this.colAttr);
  }

  begin() {
    this.count = 0;
  }

  /**
   * @param {number[]} p 8 points [x,y,z]*8 ordered near/far pairs across the strip: (c0 near,
   *   c0 far, c1 near, c1 far, ...) — the same order MeshDrawer uses for tails.
   * @param {number[]} u 4 column u coordinates; v runs v0 (near) -> v1 (far)
   */
  add(p, u, v0, v1, r, g, b, a) {
    if (this.count === this.capacity) this.grow(this.capacity * 2);
    const s = this.count++;
    const pos = this.positions;
    const po = s * 24;
    for (let k = 0; k < 24; k++) pos[po + k] = p[k];
    const uv = this.uvs;
    const o = s * 16;
    for (let c = 0; c < 4; c++) {
      const uc = u[c];
      uv[o + c * 4] = uc; uv[o + c * 4 + 1] = v0;
      uv[o + c * 4 + 2] = uc; uv[o + c * 4 + 3] = v1;
    }
    const col = this.colors;
    const co = s * 32;
    for (let k = 0; k < 32; k += 4) {
      col[co + k] = r; col[co + k + 1] = g; col[co + k + 2] = b; col[co + k + 3] = a;
    }
  }

  end() {
    const n = this.count;
    this.geometry.setDrawRange(0, n * 18);
    // An empty batch draws nothing, so there is nothing worth uploading.
    if (n === 0) return;
    this.posAttr.clearUpdateRanges();
    this.posAttr.addUpdateRange(0, n * 24);
    this.posAttr.needsUpdate = true;
    this.uvAttr.clearUpdateRanges();
    this.uvAttr.addUpdateRange(0, n * 16);
    this.uvAttr.needsUpdate = true;
    this.colAttr.clearUpdateRanges();
    this.colAttr.addUpdateRange(0, n * 32);
    this.colAttr.needsUpdate = true;
  }
}

// Unity sprite slicing along x only (all note bodies have a left/right border, none vertical).
function slicedColumns(left, right, borderL, borderR, out) {
  const width = right - left;
  let bl = borderL;
  let br = borderR;
  if (bl + br > width && bl + br > 0) {
    const k = width / (bl + br);
    bl *= k;
    br *= k;
  }
  out[0] = left; out[1] = left + bl; out[2] = right - br; out[3] = right;
  return out;
}

export class SceneRenderer {
  constructor(canvas) {
    this.canvas = canvas;
    this.gl = new THREE.WebGLRenderer({ canvas, antialias: false, alpha: false, powerPreference: 'high-performance' });
    this.gl.outputColorSpace = THREE.LinearSRGBColorSpace; // Gamma colour-space project
    this.gl.autoClear = false;
    this.gl.info.autoReset = false;
    this.gl.setClearColor(0x000000, 1);

    this.camera = new THREE.PerspectiveCamera(60, 16 / 9, 0.3, 120);
    this.camera.matrixAutoUpdate = false;
    this.cameraPos = [0, 0, 0];
    this.viewSlope = Infinity;
    // Unity-space camera basis, for anything that has to face the camera (particles).
    this.cameraBasis = { position: this.cameraPos, right: [1, 0, 0], up: [0, 1, 0], forward: [0, 0, 1], fov: this.camera.fov };

    this.bgScene = new THREE.Scene();
    this.bgCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, -1, 1);
    this.meshScene = new THREE.Scene();
    this.mainScene = new THREE.Scene();
    this.meshRoot = new THREE.Group();
    this.mainRoot = new THREE.Group();
    for (const root of [this.meshRoot, this.mainRoot]) {
      root.matrixAutoUpdate = false;
      root.matrix.copy(MIRROR);
    }
    this.meshScene.add(this.meshRoot);
    this.mainScene.add(this.mainRoot);

    // fillNotes scratch, reused every frame.
    this.placePool = [];
    this.spritePool = [];
    this.sprites = [];
    this.P = new Array(24).fill(0);
    this.xs = [0, 0, 0, 0];
  }

  async load(manifest, baseUrl) {
    const url = (e) => `${baseUrl}${encodeURI(e.file)}`;
    // Every image is fetched at once; everything below is still built in the original order.
    const all = (obj) => Promise.all(Object.entries(obj).map(async ([k, e]) => ({ k, e, img: await loadImage(url(e)) })));
    const [notes, arrors, tails, worlds] = await Promise.all([
      all(manifest.notes),
      all(manifest.arrors),
      Promise.all(manifest.tails.map((e) => loadImage(url(e)))),
      all(Object.fromEntries(Object.entries(manifest.world).filter(([k]) => WORLD_USED.includes(k)))),
    ]);
    const noteEntries = [];
    for (const { k, e, img } of notes) noteEntries.push({ key: `n${k}`, img, meta: e });
    for (const { k, e, img } of arrors) noteEntries.push({ key: `a${k}`, img, meta: e });
    const atlas = buildAtlas(noteEntries);
    this.atlasRects = atlas.rects;
    this.noteMeta = manifest.notes;
    this.arrorMeta = manifest.arrors;

    // Per-kind draw data, resolved once instead of per note per frame.
    this.noteInfo = {};
    for (const [kind, meta] of Object.entries(manifest.notes)) {
      const rect = this.atlasRects.get(`n${kind}`);
      if (!rect) continue;
      const du = rect.u1 - rect.u0;
      const ppu = meta.ppu;
      this.noteInfo[kind] = {
        rect,
        borderL: meta.border[0] / ppu,
        borderR: meta.border[2] / ppu,
        us: [0, meta.border[0] / meta.width, 1 - meta.border[2] / meta.width, 1].map((u) => rect.u0 + u * du),
      };
    }
    this.arrorInfo = {};
    for (const [idx, meta] of Object.entries(manifest.arrors)) {
      const rect = this.atlasRects.get(`a${idx}`);
      const du = rect.u1 - rect.u0;
      this.arrorInfo[idx] = {
        rect,
        size: meta.width / meta.ppu,
        us: [0, 1 / 3, 2 / 3, 1].map((u) => rect.u0 + u * du),
      };
    }
    const atlasMat = spriteMaterial(atlas.texture);

    // Main pass sorting groups (SpriteRenderer.sortingOrder): 1 = other notes, 2 = flicks, 3 = taps.
    // The arrows ("arror", order 2 in Onpu.prefab) get a group of their own drawn after every note
    // body: in the game they sit on top of the bodies of notes further down the lane, which a plain
    // order-2 group cannot do once a tap body (order 3) lies behind them. They stay under the
    // judgement text (order 3, drawn at 3.2).
    this.noteBatches = {
      1: new StripBatch(atlasMat, 1),
      2: new StripBatch(atlasMat, 2),
      3: new StripBatch(atlasMat, 3),
      arror: new StripBatch(atlasMat, 3.1),
    };
    this.noteBatchList = Object.values(this.noteBatches);
    for (const b of this.noteBatchList) this.mainRoot.add(b.mesh);

    this.measureGeometry = new THREE.PlaneGeometry(1, 1);
    this.measureMaterial = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      transparent: true,
      opacity: 0,
      depthTest: false,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    this.measureQuaternion = new THREE.Quaternion().setFromEuler(new THREE.Euler(-Math.PI / 2, 0, 0));
    this.measureMatrix = new THREE.Matrix4();
    this.measurePosition = new THREE.Vector3();
    this.measureScale = new THREE.Vector3();
    this.measureWidth = 0;
    this.measureMesh = this.createMeasureMesh(1);
    this.mainRoot.add(this.measureMesh);

    // Tail ribbons, one batch per tail material (MeshDrawer), in the mesh pass.
    this.tailBatches = [];
    for (const img of tails) {
      const batch = new StripBatch(flareMaterial(makeTexture(img)), 10);
      this.tailBatches.push(batch);
      this.meshRoot.add(batch.mesh);
    }

    const world = {};
    for (const { k, e, img } of worlds) world[k] = { img, meta: e };
    this.buildStaticSet(world);
  }

  /**
   * Flat sprites lying on the rail (rotation +90° about X): image top points to +z. Several quads
   * sharing a texture become one mesh; they draw in list order, as separate meshes at the same
   * spot would.
   */
  flatQuads(tex, quads, renderOrder) {
    const pos = [];
    const uv = [];
    const col = [];
    const idx = [];
    quads.forEach(({ cx, y, cz, w, d, color }, i) => {
      const x0 = cx - w / 2, x1 = cx + w / 2, z0 = cz - d / 2, z1 = cz + d / 2;
      pos.push(x0, y, z0, x1, y, z0, x0, y, z1, x1, y, z1);
      uv.push(0, 0, 1, 0, 0, 1, 1, 1);
      col.push(...color, ...color, ...color, ...color);
      const o = i * 4;
      idx.push(o, o + 1, o + 2, o + 2, o + 1, o + 3);
    });
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    geo.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
    geo.setAttribute('color', new THREE.Float32BufferAttribute(col, 4));
    geo.setIndex(idx);
    const mesh = new THREE.Mesh(geo, spriteMaterial(tex));
    mesh.renderOrder = renderOrder;
    mesh.frustumCulled = false;
    mesh.matrixAutoUpdate = false;
    return mesh;
  }

  /** A single flat sprite on the rail. */
  flatSprite(tex, cx, y, cz, w, d, color, renderOrder) {
    return this.flatQuads(tex, [{ cx, y, cz, w, d, color }], renderOrder);
  }

  buildStaticSet(world) {
    const tex = {};
    for (const [k, v] of Object.entries(world)) tex[k] = makeTexture(v.img);
    const size = (k) => [world[k].meta.width / world[k].meta.ppu, world[k].meta.height / world[k].meta.ppu];

    // Backdrop: BackgroundCanvas Image, 4096x4096 canvas units, CanvasScaler 1920x1080 match width.
    const bgGeo = new THREE.PlaneGeometry(1, 1);
    this.backdrop = new THREE.Mesh(bgGeo, new THREE.MeshBasicMaterial({ map: tex.nebula, depthTest: false, depthWrite: false }));
    this.backdrop.matrixAutoUpdate = false; // scale is set in resize()
    this.bgScene.add(this.backdrop);

    // BackgroundCanvas uses two sprite-less images, sized like the nebula.
    // The renderer outputs linear RGB directly, so use the raw RGB bytes.
    const overlay = (name, r, g, b) => {
      const material = new THREE.MeshBasicMaterial({
        color: new THREE.Color(r / 255, g / 255, b / 255),
        transparent: true, opacity: 0, depthTest: false, depthWrite: false,
      });
      const mesh = new THREE.Mesh(bgGeo, material);
      mesh.name = name;
      this.backdrop.add(mesh);
      return mesh;
    };
    this.speedOpacity = { down: 0, up: 0 };
    this.speedDown = overlay('ImageSpeedDown', 127, 160, 255);
    this.speedUp = overlay('ImageSpeedUp', 255, 160, 127);

    // --- mesh pass (layer 9) ---
    const [bw, bh] = size('background');
    // Both grid layers share a white alpha mask.
    const gridColor = [0, 128 / 255, 1];
    this.meshRoot.add(this.flatSprite(tex.background, 0, -0.3, 16, bw * 6.25, bh * 6.25, [...gridColor, 20 / 255], 0));
    this.meshRoot.add(this.flatSprite(tex.background, 0, -0.1, 16, bw * 6.25, bh * 6.25, [...gridColor, 100 / 255], 1));

    const w = TRACK_HALF_WIDTH;
    const trackGeometry = new THREE.BufferGeometry();
    trackGeometry.setAttribute('position', new THREE.Float32BufferAttribute([
      -w, -0.2, -10,  w, -0.2, -10,
      -w, -0.2, NOTE_SPAWN_DISTANCE,  w, -0.2, NOTE_SPAWN_DISTANCE,
    ], 3));
    trackGeometry.setIndex([0, 1, 2, 2, 1, 3]);
    const trackBackground = new THREE.Mesh(trackGeometry, new THREE.MeshBasicMaterial({
      color: 0x000000,
      transparent: true,
      opacity: 0.1,
      depthTest: false,
      depthWrite: false,
      side: THREE.DoubleSide,
    }));
    trackBackground.renderOrder = 1.5;
    trackBackground.frustumCulled = false;
    this.meshRoot.add(trackBackground);

    // Judge beams: BeamGroup (z 5.5) children at local y 5 -> world z 10.5; sprite 1x10, scale (1,2).
    // All 16 in one mesh; their colours are rewritten only when a beam changes.
    const [beamW, beamH] = size('beam');
    const beamQuads = [];
    for (let i = 0; i < 16; i++) beamQuads.push({ cx: -7.5 + i, y: 0, cz: 10.5, w: beamW, d: beamH * 2, color: [1, 1, 1, 0] });
    this.beamMesh = this.flatQuads(tex.beam, beamQuads, 2);
    this.beamColorAttr = this.beamMesh.geometry.attributes.color;
    this.beamLast = new Float64Array(16 * 4).fill(NaN);
    this.meshRoot.add(this.beamMesh);

    // --- main pass (default layer) ---
    // HanteiLine (z 0.5) / HanteiLine2 (z -0.5): 2x2 sliced at native size, scaled (8, 2).
    this.mainRoot.add(this.flatSprite(tex.hanteiline, 0, 0, -0.5, 16, 4, [1, 1, 1, 1], 0));
    this.mainRoot.add(this.flatSprite(tex.hanteiline, 0, 0, 0.5, 16, 4, [1, 1, 1, 1], 0));
    // HP strip: 20 segments at x = -7.6 + 0.8i, scale (0.35, 0.2), green at full HP (dark side).
    const [hw, hh] = size('hpbar');
    const hpQuads = [];
    for (let i = 0; i < 20; i++) hpQuads.push({ cx: -7.6 + 0.8 * i, y: 0, cz: 0, w: hw * 0.35, d: hh * 0.2, color: [0, 1, 0, 1] });
    this.mainRoot.add(this.flatQuads(tex.hpbar, hpQuads, 0));
    // AudioSpectrum: 31 bars per side at x = ±8, z = 1, 3, ... 61, rotated -90° about Y so the
    // sprite's width (1.8 after scaling) runs along +z; pivot at the bottom, height = level * 20.
    // Drawn before the HUD panels (renderOrder 0.5+), which sit on top of the bars in the game.
    this.spectrumBatch = new StripBatch(flareMaterial(tex.spectrum), 0);
    this.spectrumWidth = size('spectrum')[0] * 1.8;
    this.spectrumUnitHeight = size('spectrum')[1];
    this.mainRoot.add(this.spectrumBatch.mesh);
    this.spectrumLevels = new Float32Array(31);
    this.spectrumU = [0, 1 / 3, 2 / 3, 1];
    this.spectrumZ = [0, 0, 0, 0];
  }

  /**
   * Uploads every texture and compiles every shader now, so the first rendered frame does not
   * stall on them. Purely a head start: rendering is the same without it.
   */
  async warmUp() {
    const gl = this.gl;
    const seen = new Set();
    for (const scene of [this.bgScene, this.meshScene, this.mainScene]) {
      scene.traverse((o) => {
        const m = o.material;
        const t = m && (m.map ?? m.uniforms?.map?.value);
        if (t && !seen.has(t)) {
          seen.add(t);
          gl.initTexture(t);
        }
      });
    }
    try {
      await Promise.all([
        gl.compileAsync(this.bgScene, this.bgCamera),
        gl.compileAsync(this.meshScene, this.camera),
        gl.compileAsync(this.mainScene, this.camera),
      ]);
    } catch (e) {
      console.warn('Shader warm-up failed; shaders will compile on first use instead.', e);
    }
  }

  setSpectrum(levels) {
    this.spectrumLevels.set(levels);
  }

  fillSpectrum() {
    const b = this.spectrumBatch;
    const P = this.P;
    const zs = this.spectrumZ;
    const half = this.spectrumWidth / 2;
    b.begin();
    for (let side = 0; side < 2; side++) {
      const x = side === 0 ? -8 : 8;
      for (let i = 0; i < 31; i++) {
        const h = this.spectrumLevels[i] * 20 * this.spectrumUnitHeight;
        if (h <= 0.0001) continue;
        const zc = 1 + 2 * i;
        zs[0] = zc - half; zs[1] = zc - half / 3; zs[2] = zc + half / 3; zs[3] = zc + half;
        for (let c = 0; c < 4; c++) {
          P[c * 6] = x; P[c * 6 + 1] = 0; P[c * 6 + 2] = zs[c];
          P[c * 6 + 3] = x; P[c * 6 + 4] = h; P[c * 6 + 5] = zs[c];
        }
        b.add(P, this.spectrumU, 0, 1, 1, 1, 1, 1);
      }
    }
    b.end();
  }

  resize(width, height, pixelRatio) {
    this.gl.setPixelRatio(pixelRatio);
    this.gl.setSize(width, height, false);
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
    this.bgCamera.left = -width / 2;
    this.bgCamera.right = width / 2;
    this.bgCamera.top = height / 2;
    this.bgCamera.bottom = -height / 2;
    this.bgCamera.updateProjectionMatrix();
    const s = 4096 * (width / 1920);
    this.backdrop.scale.set(s, s, 1);
    this.backdrop.updateMatrix();
  }

  setCamera(cam) {
    // Unity: Quaternion.Euler(x, y, z) applies z, then x, then y. Build that in Unity space and
    // conjugate by the z-mirror for three.js (which also swaps +z-forward for -z-forward).
    const d = Math.PI / 180;
    _quat.setFromEuler(_euler.set(cam.pitch * d, cam.yaw * d, cam.roll * d, 'YXZ'));
    const unity = _unity.compose(_pos.set(cam.x, cam.y, cam.z), _quat, _one);
    this.camera.matrix.copy(MIRROR).multiply(unity).multiply(MIRROR);
    this.camera.matrixWorldNeedsUpdate = true;
    const p = this.cameraPos;
    p[0] = cam.x; p[1] = cam.y; p[2] = cam.z;
    // Unity-space camera basis, for anything that has to face the camera (particles).
    const e = unity.elements;
    const basis = this.cameraBasis;
    basis.right[0] = e[0]; basis.right[1] = e[1]; basis.right[2] = e[2];
    basis.up[0] = e[4]; basis.up[1] = e[5]; basis.up[2] = e[6];
    basis.forward[0] = e[8]; basis.forward[1] = e[9]; basis.forward[2] = e[10];
    basis.fov = this.camera.fov;
    this.viewSlope = Math.tan(basis.fov * Math.PI / 360) * Math.hypot(1, this.camera.aspect);
  }

  inView(x, y, z, radius) {
    const { position, forward } = this.cameraBasis;
    const dx = x - position[0], dy = y - position[1], dz = z - position[2];
    const depth = dx * forward[0] + dy * forward[1] + dz * forward[2];
    const limit = (Math.max(0, depth) + radius) * this.viewSlope + radius;
    return dx * dx + dy * dy + dz * dz - depth * depth <= limit * limit;
  }

  updateBeams(playfield) {
    const col = this.beamColorAttr;
    const arr = col.array;
    const last = this.beamLast;
    let changed = false;
    for (let i = 0; i < 16; i++) {
      const [r, g, b] = playfield.beamColor[i];
      const a = playfield.beamAlpha[i];
      const l = i * 4;
      if (last[l] === r && last[l + 1] === g && last[l + 2] === b && last[l + 3] === a) continue;
      last[l] = r; last[l + 1] = g; last[l + 2] = b; last[l + 3] = a;
      for (let k = 0; k < 4; k++) {
        const o = (i * 4 + k) * 4;
        arr[o] = r; arr[o + 1] = g; arr[o + 2] = b; arr[o + 3] = a;
      }
      changed = true;
    }
    if (changed) col.needsUpdate = true;
  }

  drawFrame(playfield, beforeRender = null) {
    this.setCamera(playfield.camera);
    if (beforeRender) beforeRender(this.cameraBasis);

    this.updateBeams(playfield);
    this.fillMeasureLines(playfield);
    this.fillNotes(playfield);
    this.fillSpectrum();
    const { down, up } = speedChangeAlpha(playfield.speedChanges, playfield.now, this.speedOpacity);
    this.speedDown.visible = down > 0;
    this.speedUp.visible = up > 0;
    this.speedDown.material.opacity = down;
    this.speedUp.material.opacity = up;

    const gl = this.gl;
    gl.info.reset();
    gl.clear(true, true, true);
    gl.render(this.bgScene, this.bgCamera);
    gl.clearDepth();
    gl.render(this.meshScene, this.camera);
    gl.clearDepth();
    gl.render(this.mainScene, this.camera);
  }

  createMeasureMesh(capacity) {
    const mesh = new THREE.InstancedMesh(this.measureGeometry, this.measureMaterial, capacity);
    mesh.count = 0;
    mesh.renderOrder = 0.5;
    mesh.frustumCulled = false;
    return mesh;
  }

  setMeasureLineStyle({ width, opacity }) {
    this.measureWidth = width;
    this.measureMaterial.opacity = opacity;
    this.measureMesh.visible = width > 0 && opacity > 0;
  }

  fillMeasureLines(playfield) {
    const lines = playfield.chart.measureLines;
    if (!lines?.length || this.measureWidth <= 0 || this.measureMaterial.opacity <= 0) {
      this.measureMesh.count = 0;
      return;
    }

    if (lines.length > this.measureMesh.instanceMatrix.count) {
      this.mainRoot.remove(this.measureMesh);
      this.measureMesh.dispose();
      this.measureMesh = this.createMeasureMesh(lines.length);
      this.mainRoot.add(this.measureMesh);
    }

    let count = 0;
    const { measureQuaternion, measureMatrix, measurePosition, measureScale } = this;

    for (const line of lines) {
      // SC stops and reversals make distance unreliable for expiry.
      if (line.ms <= playfield.now) continue;

      const z = 0.01 * (line.distance - playfield.distance) * playfield.realNoteSpeed;
      if (Math.abs(z) > MEASURE_RENDER_DISTANCE) continue;

      const halfThickness = (1 + z / 80) * this.measureWidth;
      measurePosition.set(0, 0.01, z);
      measureScale.set(16, halfThickness * 2, 1);
      measureMatrix.compose(measurePosition, measureQuaternion, measureScale);
      this.measureMesh.setMatrixAt(count++, measureMatrix);
    }

    this.measureMesh.count = count;
    this.measureMesh.instanceMatrix.needsUpdate = true;
  }

  fillNotes(playfield) {
    for (const b of this.tailBatches) b.begin();
    for (const b of this.noteBatchList) b.begin();

    const [cx, cy, cz] = this.cameraPos;
    const sprites = this.sprites; // {order, dist, n, t, isNote, info}, pooled
    const pool = this.spritePool;
    const places = this.placePool;
    sprites.length = 0;
    let used = 0;
    const take = () => {
      if (used === pool.length) pool.push({ order: 0, dist: 0, n: null, t: null, isNote: true, info: null });
      return pool[used++];
    };
    const P = this.P;
    const active = playfield.active;
    for (let i = 0; i < active.length; i++) {
      const n = active[i];
      // A pending NSC has no drawable geometry before its first key.
      if (!n.tail && n.drawNsc?.multi && playfield.now < n.maxtime) continue;
      const t = playfield.place(n, places[i] ?? (places[i] = {}));

      // SC stops and reversals can leave a live ribbon behind z=0.
      // The camera frustum, not the judgement line, clips its geometry.
      if (n.tail && n.tailMaterial >= 0) {
        const pp = n.parent_pos - 8;
        const p = n.pos - 8;
        const pr = pp + n.parent_width;
        const r = p + n.width;
        // Points (x, z) in near/far pairs; y is -0.1 throughout.
        P[0] = pp; P[2] = t.pz;
        P[3] = p; P[5] = t.z;
        P[6] = pp + 0.4; P[8] = t.pz;
        P[9] = p + 0.4; P[11] = t.z;
        P[12] = pr - 0.4; P[14] = t.pz;
        P[15] = r - 0.4; P[17] = t.z;
        P[18] = pr; P[20] = t.pz;
        P[21] = r; P[23] = t.z;
        for (let k = 1; k < 24; k += 3) P[k] = -0.1;
        this.tailBatches[n.tailMaterial].add(P, TAIL_U, 0, 1, 1, 1, 1, 1);
      }

      // Ribbons can cross the view even when both endpoints lie outside.
      const info = this.noteInfo[n.kind];
      if (info && !n.arror && !this.inView(t.x, t.y, t.z, (Math.abs(n.width) + Math.abs(t.depth)) / 2)) continue;
      if (info) {
        const dx = t.x - cx, dy = t.y - cy, dz = t.z - cz;
        const s = take();
        s.order = n.sortingOrder; s.dist = dx * dx + dy * dy + dz * dz; s.n = n; s.t = t; s.isNote = true; s.info = info;
        sprites.push(s);
      }
      if (n.arror) {
        const ay = t.y + n.arrorOffsetY;
        const dx = t.x - cx, dy = ay - cy, dz = t.z - cz;
        const s = take();
        s.order = 2; s.dist = dx * dx + dy * dy + dz * dz; s.n = n; s.t = t; s.isNote = false; s.info = this.arrorInfo[n.arror];
        sprites.push(s);
      }
    }

    // Unity sorts transparent sprites by sorting order, then back to front.
    sprites.sort(byDistance);
    const xs = this.xs;
    for (let i = 0; i < sprites.length; i++) {
      const s = sprites[i];
      const { n, t, info } = s;
      const rect = info.rect;
      if (s.isNote) {
        slicedColumns(t.x - n.width / 2, t.x + n.width / 2, info.borderL, info.borderR, xs);
        const z0 = t.z - t.depth / 2;
        const z1 = t.z + t.depth / 2;
        for (let c = 0; c < 4; c++) {
          P[c * 6] = xs[c]; P[c * 6 + 1] = t.y; P[c * 6 + 2] = z0;
          P[c * 6 + 3] = xs[c]; P[c * 6 + 4] = t.y; P[c * 6 + 5] = z1;
        }
        this.noteBatches[s.order].add(P, info.us, rect.v0, rect.v1, 1, 1, 1, n.alpha);
      } else {
        const half = info.size * n.arrorScale * 0.5;
        const ay = t.y + n.arrorOffsetY;
        xs[0] = t.x - half; xs[1] = t.x - half / 3; xs[2] = t.x + half / 3; xs[3] = t.x + half;
        for (let c = 0; c < 4; c++) {
          P[c * 6] = xs[c]; P[c * 6 + 1] = ay - half; P[c * 6 + 2] = t.z;
          P[c * 6 + 3] = xs[c]; P[c * 6 + 4] = ay + half; P[c * 6 + 5] = t.z;
        }
        this.noteBatches.arror.add(P, info.us, rect.v0, rect.v1, 1, 1, 1, n.arrorAlpha);
      }
    }
    // Drop references to this frame's notes so the pool does not keep old charts alive.
    for (let i = 0; i < used; i++) { pool[i].n = null; pool[i].t = null; }

    for (const b of this.tailBatches) b.end();
    for (const b of this.noteBatchList) b.end();
  }
}

const TAIL_U = [0, 0.25, 0.75, 1];
const byDistance = (a, b) => b.dist - a.dist;
