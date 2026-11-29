import * as THREE from 'three';

const MIRROR = new THREE.Matrix4().makeScale(1, 1, -1);

function loadImage(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error(`failed to load ${url}`));
    img.src = url;
  });
}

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
 * or a tail ribbon). Refilled every frame.
 */
class StripBatch {
  constructor(material, renderOrder) {
    this.capacity = 0;
    this.count = 0;
    this.geometry = new THREE.BufferGeometry();
    this.mesh = new THREE.Mesh(this.geometry, material);
    this.mesh.frustumCulled = false;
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
    this.positions.set(p, s * 24);
    const uv = this.uvs;
    const o = s * 16;
    for (let c = 0; c < 4; c++) {
      uv[o + c * 4] = u[c]; uv[o + c * 4 + 1] = v0;
      uv[o + c * 4 + 2] = u[c]; uv[o + c * 4 + 3] = v1;
    }
    const col = this.colors;
    for (let k = 0; k < 8; k++) {
      const ci = s * 32 + k * 4;
      col[ci] = r; col[ci + 1] = g; col[ci + 2] = b; col[ci + 3] = a;
    }
  }

  end() {
    this.geometry.setDrawRange(0, this.count * 18);
    for (const attr of [this.posAttr, this.uvAttr, this.colAttr]) {
      attr.clearUpdateRanges();
      attr.needsUpdate = true;
    }
  }
}

// Unity sprite slicing along x only (all note bodies have a left/right border, none vertical).
function slicedColumns(left, right, borderL, borderR) {
  const width = right - left;
  let bl = borderL;
  let br = borderR;
  if (bl + br > width && bl + br > 0) {
    const k = width / (bl + br);
    bl *= k;
    br *= k;
  }
  return [left, left + bl, right - br, right];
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
  }

  async load(manifest, baseUrl) {
    const url = (e) => `${baseUrl}${encodeURI(e.file)}`;
    const noteEntries = [];
    for (const [kind, e] of Object.entries(manifest.notes)) noteEntries.push({ key: `n${kind}`, img: await loadImage(url(e)), meta: e });
    for (const [idx, e] of Object.entries(manifest.arrors)) noteEntries.push({ key: `a${idx}`, img: await loadImage(url(e)), meta: e });
    const atlas = buildAtlas(noteEntries);
    this.atlasRects = atlas.rects;
    this.noteMeta = manifest.notes;
    this.arrorMeta = manifest.arrors;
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
    for (const b of Object.values(this.noteBatches)) this.mainRoot.add(b.mesh);

    // Tail ribbons, one batch per tail material (MeshDrawer), in the mesh pass.
    this.tailBatches = [];
    for (const e of manifest.tails) {
      const batch = new StripBatch(flareMaterial(makeTexture(await loadImage(url(e)))), 10);
      this.tailBatches.push(batch);
      this.meshRoot.add(batch.mesh);
    }

    const world = {};
    for (const [k, e] of Object.entries(manifest.world)) world[k] = { img: await loadImage(url(e)), meta: e };
    this.buildStaticSet(world);
  }

  /** A flat sprite lying on the rail (rotation +90° about X): image top points to +z. */
  flatSprite(tex, cx, y, cz, w, d, color, renderOrder) {
    const geo = new THREE.BufferGeometry();
    const x0 = cx - w / 2, x1 = cx + w / 2, z0 = cz - d / 2, z1 = cz + d / 2;
    geo.setAttribute('position', new THREE.Float32BufferAttribute([x0, y, z0, x1, y, z0, x0, y, z1, x1, y, z1], 3));
    geo.setAttribute('uv', new THREE.Float32BufferAttribute([0, 0, 1, 0, 0, 1, 1, 1], 2));
    geo.setAttribute('color', new THREE.Float32BufferAttribute([...color, ...color, ...color, ...color], 4));
    geo.setIndex([0, 1, 2, 2, 1, 3]);
    const mesh = new THREE.Mesh(geo, spriteMaterial(tex));
    mesh.renderOrder = renderOrder;
    mesh.frustumCulled = false;
    return mesh;
  }

  buildStaticSet(world) {
    const tex = {};
    for (const [k, v] of Object.entries(world)) tex[k] = makeTexture(v.img);
    const size = (k) => [world[k].meta.width / world[k].meta.ppu, world[k].meta.height / world[k].meta.ppu];

    // Backdrop: BackgroundCanvas Image, 4096x4096 canvas units, CanvasScaler 1920x1080 match width.
    const bgGeo = new THREE.PlaneGeometry(1, 1);
    this.backdrop = new THREE.Mesh(bgGeo, new THREE.MeshBasicMaterial({ map: tex.nebula, depthTest: false, depthWrite: false }));
    this.bgScene.add(this.backdrop);

    // --- mesh pass (layer 9) ---
    const [bw, bh] = size('background');
    // BackGround2 (y -0.3, faint) is slightly further from the camera than BackGround, so first.
    this.meshRoot.add(this.flatSprite(tex.background, 0, -0.3, 16, bw * 6.25, bh * 6.25, [0, 0.19607843, 0.39215687, 0.078431375], 0));
    this.meshRoot.add(this.flatSprite(tex.background, 0, -0.1, 16, bw * 6.25, bh * 6.25, [0, 0.19607843, 0.39215687, 0.78431374], 1));
    // Judge beams: BeamGroup (z 5.5) children at local y 5 -> world z 10.5; sprite 1x10, scale (1,2).
    const [beamW, beamH] = size('beam');
    this.beams = [];
    for (let i = 0; i < 16; i++) {
      const m = this.flatSprite(tex.beam, -7.5 + i, 0, 10.5, beamW, beamH * 2, [1, 1, 1, 0], 2);
      this.beams.push(m);
      this.meshRoot.add(m);
    }

    // --- main pass (default layer) ---
    // HanteiLine (z 0.5) / HanteiLine2 (z -0.5): 2x2 sliced at native size, scaled (8, 2).
    this.mainRoot.add(this.flatSprite(tex.hanteiline, 0, 0, -0.5, 16, 4, [1, 1, 1, 1], 0));
    this.mainRoot.add(this.flatSprite(tex.hanteiline, 0, 0, 0.5, 16, 4, [1, 1, 1, 1], 0));
    // HP strip: 20 segments at x = -7.6 + 0.8i, scale (0.35, 0.2), green at full HP (dark side).
    const [hw, hh] = size('hpbar');
    for (let i = 0; i < 20; i++) {
      this.mainRoot.add(this.flatSprite(tex.hpbar, -7.6 + 0.8 * i, 0, 0, hw * 0.35, hh * 0.2, [0, 1, 0, 1], 0));
    }
    // AudioSpectrum: 31 bars per side at x = ±8, z = 1, 3, ... 61, rotated -90° about Y so the
    // sprite's width (1.8 after scaling) runs along +z; pivot at the bottom, height = level * 20.
    // Drawn before the HUD panels (renderOrder 0.5+), which sit on top of the bars in the game.
    this.spectrumBatch = new StripBatch(flareMaterial(tex.spectrum), 0);
    this.spectrumWidth = size('spectrum')[0] * 1.8;
    this.spectrumUnitHeight = size('spectrum')[1];
    this.mainRoot.add(this.spectrumBatch.mesh);
    this.spectrumLevels = new Float32Array(31);
  }

  setSpectrum(levels) {
    this.spectrumLevels.set(levels);
  }

  fillSpectrum() {
    const b = this.spectrumBatch;
    const P = new Array(24);
    const half = this.spectrumWidth / 2;
    b.begin();
    for (const x of [-8, 8]) {
      for (let i = 0; i < 31; i++) {
        const h = this.spectrumLevels[i] * 20 * this.spectrumUnitHeight;
        if (h <= 0.0001) continue;
        const zc = 1 + 2 * i;
        const zs = [zc - half, zc - half / 3, zc + half / 3, zc + half];
        for (let c = 0; c < 4; c++) {
          P[c * 6] = x; P[c * 6 + 1] = 0; P[c * 6 + 2] = zs[c];
          P[c * 6 + 3] = x; P[c * 6 + 4] = h; P[c * 6 + 5] = zs[c];
        }
        b.add(P, [0, 1 / 3, 2 / 3, 1], 0, 1, 1, 1, 1, 1);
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
  }

  setCamera(cam) {
    // Unity: Quaternion.Euler(x, y, z) applies z, then x, then y. Build that in Unity space and
    // conjugate by the z-mirror for three.js (which also swaps +z-forward for -z-forward).
    const d = Math.PI / 180;
    const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(cam.pitch * d, cam.yaw * d, cam.roll * d, 'YXZ'));
    const unity = new THREE.Matrix4().compose(new THREE.Vector3(cam.x, cam.y, cam.z), q, new THREE.Vector3(1, 1, 1));
    this.camera.matrix.copy(MIRROR).multiply(unity).multiply(MIRROR);
    this.camera.matrixWorldNeedsUpdate = true;
    this.cameraPos = [cam.x, cam.y, cam.z];
    // Unity-space camera basis, for anything that has to face the camera (particles).
    const e = unity.elements;
    this.cameraBasis = {
      position: this.cameraPos,
      right: [e[0], e[1], e[2]],
      up: [e[4], e[5], e[6]],
      forward: [e[8], e[9], e[10]],
      fov: this.camera.fov,
    };
  }

  drawFrame(playfield, beforeRender = null) {
    this.setCamera(playfield.camera);
    if (beforeRender) beforeRender(this.cameraBasis);

    for (let i = 0; i < 16; i++) {
      const col = this.beams[i].geometry.attributes.color;
      const [r, g, b] = playfield.beamColor[i];
      const a = playfield.beamAlpha[i];
      for (let k = 0; k < 4; k++) col.setXYZW(k, r, g, b, a);
      col.needsUpdate = true;
    }

    this.fillNotes(playfield);
    this.fillSpectrum();

    const gl = this.gl;
    gl.info.reset();
    gl.clear(true, true, true);
    gl.render(this.bgScene, this.bgCamera);
    gl.clearDepth();
    gl.render(this.meshScene, this.camera);
    gl.clearDepth();
    gl.render(this.mainScene, this.camera);
  }

  fillNotes(playfield) {
    for (const b of this.tailBatches) b.begin();
    for (const b of Object.values(this.noteBatches)) b.begin();

    const [cx, cy, cz] = this.cameraPos;
    const sprites = []; // {order, dist, emit}
    const tmp = {};
    const P = new Array(24);
    for (const n of playfield.active) {
      const t = playfield.place(n, { ...tmp });

      // Tail ribbon (MeshDrawer.AddQue), drawn unless it is entirely behind the judge line.
      if (n.tail && n.tailMaterial >= 0 && !(t.z <= 0 && t.pz <= 0)) {
        const pp = n.parent_pos - 8;
        const p = n.pos - 8;
        const pr = pp + n.parent_width;
        const r = p + n.width;
        const pts = [
          [pp, t.pz], [p, t.z], [pp + 0.4, t.pz], [p + 0.4, t.z],
          [pr - 0.4, t.pz], [r - 0.4, t.z], [pr, t.pz], [r, t.z],
        ];
        for (let k = 0; k < 8; k++) { P[k * 3] = pts[k][0]; P[k * 3 + 1] = -0.1; P[k * 3 + 2] = pts[k][1]; }
        this.tailBatches[n.tailMaterial].add(P, [0, 0.25, 0.75, 1], 0, 1, 1, 1, 1, 1);
      }

      const rect = this.atlasRects.get(`n${n.kind}`);
      if (rect) {
        const dx = t.x - cx, dy = t.y - cy, dz = t.z - cz;
        sprites.push({ order: n.sortingOrder, dist: dx * dx + dy * dy + dz * dz, n, t, kind: 'note', rect });
      }
      if (n.arror) {
        const ay = t.y + n.arrorOffsetY;
        const dx = t.x - cx, dy = ay - cy, dz = t.z - cz;
        sprites.push({ order: 2, dist: dx * dx + dy * dy + dz * dz, n, t, kind: 'arror', rect: this.atlasRects.get(`a${n.arror}`) });
      }
    }

    // Unity sorts transparent sprites by sorting order, then back to front.
    sprites.sort((a, b) => b.dist - a.dist);
    for (const s of sprites) {
      const { n, t, rect } = s;
      const du = rect.u1 - rect.u0;
      if (s.kind === 'note') {
        const meta = this.noteMeta[n.kind];
        const ppu = meta.ppu;
        const xs = slicedColumns(t.x - n.width / 2, t.x + n.width / 2, meta.border[0] / ppu, meta.border[2] / ppu);
        const us = [0, meta.border[0] / meta.width, 1 - meta.border[2] / meta.width, 1].map((u) => rect.u0 + u * du);
        const z0 = t.z - t.depth / 2;
        const z1 = t.z + t.depth / 2;
        for (let c = 0; c < 4; c++) {
          P[c * 6] = xs[c]; P[c * 6 + 1] = t.y; P[c * 6 + 2] = z0;
          P[c * 6 + 3] = xs[c]; P[c * 6 + 4] = t.y; P[c * 6 + 5] = z1;
        }
        this.noteBatches[s.order].add(P, us, rect.v0, rect.v1, 1, 1, 1, n.alpha);
      } else {
        const meta = this.arrorMeta[n.arror];
        const half = (meta.width / meta.ppu) * n.arrorScale * 0.5;
        const ay = t.y + n.arrorOffsetY;
        const xs = [t.x - half, t.x - half / 3, t.x + half / 3, t.x + half];
        const us = [0, 1 / 3, 2 / 3, 1].map((u) => rect.u0 + u * du);
        for (let c = 0; c < 4; c++) {
          P[c * 6] = xs[c]; P[c * 6 + 1] = ay - half; P[c * 6 + 2] = t.z;
          P[c * 6 + 3] = xs[c]; P[c * 6 + 4] = ay + half; P[c * 6 + 5] = t.z;
        }
        this.noteBatches.arror.add(P, us, rect.v0, rect.v1, 1, 1, 1, n.arrorAlpha);
      }
    }

    for (const b of this.tailBatches) b.end();
    for (const b of Object.values(this.noteBatches)) b.end();
  }
}
