import * as THREE from 'three';

export function evalKeys(keys, t) {
  if (!keys || keys.length === 0) return 0;
  if (keys.length === 1 || t <= keys[0][0]) return keys[0][1];
  const last = keys[keys.length - 1];
  if (t >= last[0]) return last[1];
  let i = 0;
  while (i < keys.length - 2 && t >= keys[i + 1][0]) i++;
  const [t0, v0, , m0] = keys[i];
  const [t1, v1, m1] = keys[i + 1];
  const dt = t1 - t0;
  if (dt <= 0) return v1;
  if (!Number.isFinite(m0) || !Number.isFinite(m1)) return t < t1 ? v0 : v1; // stepped keys
  const s = (t - t0) / dt;
  const s2 = s * s;
  const s3 = s2 * s;
  return (2 * s3 - 3 * s2 + 1) * v0 + (s3 - 2 * s2 + s) * dt * m0 + (-2 * s3 + 3 * s2) * v1 + (s3 - s2) * dt * m1;
}

/** MinMaxCurve: 0 constant, 1 curve, 2 random between two curves, 3 random between two constants. */
function evalCurve(c, t, r) {
  if (!c) return 0;
  switch (c.s) {
    case 0: return c.a;
    case 1: return c.a * evalKeys(c.max, t);
    case 2: { const lo = c.a * evalKeys(c.min, t); return lo + (c.a * evalKeys(c.max, t) - lo) * r; }
    case 3: return c.b + (c.a - c.b) * r;
    default: return c.a;
  }
}

function evalGradientKeys(g, t, out) {
  const ch = (keys, idx) => {
    if (!keys.length) return 1;
    if (t <= keys[0][0]) return keys[0][idx];
    for (let i = 0; i < keys.length - 1; i++) {
      const [ta] = keys[i];
      const [tb] = keys[i + 1];
      if (t <= tb) {
        if (g.fixed) return keys[i + 1][idx];
        const k = tb > ta ? (t - ta) / (tb - ta) : 1;
        return keys[i][idx] + (keys[i + 1][idx] - keys[i][idx]) * k;
      }
    }
    return keys[keys.length - 1][idx];
  };
  out[0] = ch(g.c, 1);
  out[1] = ch(g.c, 2);
  out[2] = ch(g.c, 3);
  out[3] = ch(g.a, 1);
  return out;
}

const tmpA = [0, 0, 0, 0];
const tmpB = [0, 0, 0, 0];
/** MinMaxGradient: 0 colour, 1 gradient, 2 random between two colours, 3 two gradients, 4 random colour. */
function evalGradient(g, t, r, out) {
  if (!g) { out[0] = out[1] = out[2] = out[3] = 1; return out; }
  switch (g.s) {
    case 0: out.splice(0, 4, ...g.max); return out;
    case 1: return evalGradientKeys(g.gmax, t, out);
    case 2: for (let i = 0; i < 4; i++) out[i] = g.min[i] + (g.max[i] - g.min[i]) * r; return out;
    case 3:
      evalGradientKeys(g.gmin, t, tmpA);
      evalGradientKeys(g.gmax, t, tmpB);
      for (let i = 0; i < 4; i++) out[i] = tmpA[i] + (tmpB[i] - tmpA[i]) * r;
      return out;
    case 4: return evalGradientKeys(g.gmax, r, out);
    default: out.splice(0, 4, ...g.max); return out;
  }
}

// --- simulation ----------------------------------------------------------------------------------

const DEG = Math.PI / 180;

function randomUnitVector() {
  const z = Math.random() * 2 - 1;
  const a = Math.random() * Math.PI * 2;
  const r = Math.sqrt(1 - z * z);
  return [r * Math.cos(a), r * Math.sin(a), z];
}

/** One running ParticleSystem (a prefab child, or a sub-emitter attached to a particle). */
class SystemInstance {
  constructor(def, origin, scale, follow = null, inheritRotation = 0) {
    this.def = def;
    this.origin = origin; // world position of the system transform
    this.scale = scale; // ParticleSystemScalingMode.Local: only the system's own transform scale
    this.follow = follow; // sub-emitters stay on their parent particle
    this.inheritRotation = inheritRotation;
    this.time = -(def.startDelay ? evalCurve(def.startDelay, 0, Math.random()) : 0);
    this.rateAccum = 0;
    this.bursts = def.emission.bursts.map(() => 0); // cycles fired so far
    this.particles = [];
    this.children = []; // sub-emitter instances
    const sh = def.shape;
    this.shapeRotation = sh ? new THREE.Quaternion().setFromEuler(new THREE.Euler(sh.rotation[0] * DEG, sh.rotation[1] * DEG, sh.rotation[2] * DEG, 'YXZ')) : null;
    this.systemRotation = new THREE.Quaternion(...def.rotation);
  }

  get emitting() {
    return this.def.looping || this.time < this.def.duration;
  }

  get alive() {
    return this.emitting || this.particles.length > 0 || this.children.some((c) => c.alive);
  }

  emit(count, systems) {
    const def = this.def;
    const m = def.main;
    const nt = Math.max(0, Math.min(1, this.time / def.duration));
    for (let n = 0; n < count && this.particles.length < (m.maxParticles || 1000); n++) {
      let pos = [0, 0, 0];
      let dir = [0, 0, 1];
      const sh = def.shape;
      if (sh) {
        const u = randomUnitVector();
        if (sh.type === 1 || sh.type === 2) u[2] = Math.abs(u[2]); // hemisphere: +z half
        const dist = sh.radius * Math.cbrt(1 - sh.radiusThickness + sh.radiusThickness * Math.random());
        pos = [u[0] * dist, u[1] * dist, u[2] * dist];
        dir = u;
        const v = new THREE.Vector3(pos[0] * sh.scale[0], pos[1] * sh.scale[1], pos[2] * sh.scale[2]).applyQuaternion(this.shapeRotation);
        pos = [v.x + sh.position[0], v.y + sh.position[1], v.z + sh.position[2]];
        const d = new THREE.Vector3(...dir).applyQuaternion(this.shapeRotation);
        dir = [d.x, d.y, d.z];
      }
      // Local space -> world (system rotation, own scale), plus the system origin.
      const wp = new THREE.Vector3(...pos).multiplyScalar(this.scale).applyQuaternion(this.systemRotation);
      const wd = new THREE.Vector3(...dir).applyQuaternion(this.systemRotation);
      const o = this.follow ? this.follow.position : this.origin;
      const speed = evalCurve(m.speed, nt, Math.random()) * this.scale;
      const flip = Math.random() < m.randomizeRotationDirection ? -1 : 1;
      const p = {
        position: [o[0] + wp.x, o[1] + wp.y, o[2] + wp.z],
        velocity: [wd.x * speed, wd.y * speed, wd.z * speed],
        age: 0,
        lifetime: Math.max(0.0001, evalCurve(m.lifetime, nt, Math.random())),
        startSize: evalCurve(m.size, nt, Math.random()) * this.scale,
        rotation: flip * evalCurve(m.rotation, nt, Math.random()) + this.inheritRotation,
        flip,
        startColor: evalGradient(m.color, nt, Math.random(), [0, 0, 0, 0]),
        // One random value per over-lifetime property, as Unity seeds them per particle.
        rSize: Math.random(), rRot: Math.random(), rCol: Math.random(), rFrame: Math.random(),
        rStartFrame: Math.random(), rLimit: Math.random(), row: 0,
      };
      if (def.textureSheet?.randomRow) p.row = Math.floor(Math.random() * def.textureSheet.tilesY);
      this.particles.push(p);
      for (const se of def.subEmitters) {
        if (se.type !== 0) continue; // birth only; the prefabs use nothing else
        const subDef = systems[se.system];
        if (!subDef) continue;
        const inheritRot = se.properties & 4 ? p.rotation : 0;
        this.children.push(new SystemInstance(subDef, p.position, subDef.scale[0], p, inheritRot));
      }
    }
  }

  update(dt, systems) {
    const def = this.def;
    const prev = this.time;
    this.time += dt * def.simulationSpeed;
    if (this.time >= 0 && this.emitting) {
      const nt = Math.min(1, this.time / def.duration);
      // Bursts fire when the system clock passes their time (and repeat for their cycles).
      def.emission.bursts.forEach((b, i) => {
        while (this.bursts[i] < Math.max(1, b.cycles)) {
          const at = b.time + this.bursts[i] * b.interval;
          if (this.time < at || at > def.duration) break;
          this.bursts[i]++;
          if (Math.random() <= b.probability) this.emit(Math.round(evalCurve(b.count, nt, Math.random())), systems);
        }
      });
      this.rateAccum += evalCurve(def.emission.rate, nt, Math.random()) * Math.max(0, this.time - Math.max(0, prev));
      const whole = Math.floor(this.rateAccum);
      if (whole > 0) { this.rateAccum -= whole; this.emit(whole, systems); }
    }

    const lv = def.limitVelocity;
    const rot = def.rotationOverLifetime;
    for (let i = this.particles.length - 1; i >= 0; i--) {
      const p = this.particles[i];
      p.age += dt * def.simulationSpeed;
      if (p.age >= p.lifetime) { this.particles.splice(i, 1); continue; }
      const a = p.age / p.lifetime;
      if (lv) {
        const limit = evalCurve(lv.magnitude, a, p.rLimit) * this.scale;
        const v = p.velocity;
        const speed = Math.hypot(v[0], v[1], v[2]);
        if (speed > limit && speed > 0) {
          // Dampen is the share of the excess removed per frame, normalised to 30 fps.
          const k = 1 - Math.pow(1 - lv.dampen, dt * 30);
          const target = speed - (speed - limit) * k;
          const s = target / speed;
          v[0] *= s; v[1] *= s; v[2] *= s;
        }
      }
      p.position[0] += p.velocity[0] * dt;
      p.position[1] += p.velocity[1] * dt;
      p.position[2] += p.velocity[2] * dt;
      if (rot) p.rotation += p.flip * evalCurve(rot.curve, a, p.rRot) * dt;
    }
    for (let i = this.children.length - 1; i >= 0; i--) {
      const c = this.children[i];
      if (c.follow && this.particles.includes(c.follow)) c.origin = c.follow.position;
      else c.follow = null;
      c.update(dt, systems);
      if (!c.alive) this.children.splice(i, 1);
    }
  }
}

// --- rendering -----------------------------------------------------------------------------------

const VERT = `
attribute vec4 color;
varying vec2 vUv;
varying vec4 vColor;
void main() {
  vUv = uv;
  vColor = color;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}`;
// Legacy Shaders/Particles/*: col = 2 * vertexColour * _TintColor * tex, alpha clamped.
const FRAG = `
uniform sampler2D map;
uniform vec4 tint;
varying vec2 vUv;
varying vec4 vColor;
void main() {
  vec4 col = 2.0 * vColor * tint * texture2D(map, vUv);
  col.a = clamp(col.a, 0.0, 1.0);
  gl_FragColor = col;
}`;

class QuadBatch {
  constructor(material, renderOrder) {
    this.capacity = 0;
    this.geometry = new THREE.BufferGeometry();
    this.mesh = new THREE.Mesh(this.geometry, material);
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = renderOrder;
    this.grow(512);
  }

  grow(capacity) {
    this.capacity = capacity;
    this.pos = new Float32Array(capacity * 12);
    this.uv = new Float32Array(capacity * 8);
    this.col = new Float32Array(capacity * 16);
    const index = new Uint32Array(capacity * 6);
    for (let q = 0; q < capacity; q++) index.set([q * 4, q * 4 + 1, q * 4 + 2, q * 4 + 2, q * 4 + 1, q * 4 + 3], q * 6);
    this.geometry.setIndex(new THREE.BufferAttribute(index, 1));
    this.posAttr = new THREE.BufferAttribute(this.pos, 3).setUsage(THREE.DynamicDrawUsage);
    this.uvAttr = new THREE.BufferAttribute(this.uv, 2).setUsage(THREE.DynamicDrawUsage);
    this.colAttr = new THREE.BufferAttribute(this.col, 4).setUsage(THREE.DynamicDrawUsage);
    this.geometry.setAttribute('position', this.posAttr);
    this.geometry.setAttribute('uv', this.uvAttr);
    this.geometry.setAttribute('color', this.colAttr);
  }

  begin() { this.count = 0; }

  /** corners: 4 points [x,y,z] (bottom-left, bottom-right, top-left, top-right); uv rect u0,v0,u1,v1. */
  add(c, u0, v0, u1, v1, rgba) {
    if (this.count === this.capacity) {
      const old = { p: this.pos, u: this.uv, c: this.col };
      this.grow(this.capacity * 2);
      this.pos.set(old.p); this.uv.set(old.u); this.col.set(old.c);
    }
    const q = this.count++;
    for (let k = 0; k < 4; k++) this.pos.set(c[k], q * 12 + k * 3);
    this.uv.set([u0, v0, u1, v0, u0, v1, u1, v1], q * 8);
    for (let k = 0; k < 4; k++) this.col.set(rgba, q * 16 + k * 4);
  }

  end() {
    this.geometry.setDrawRange(0, this.count * 6);
    for (const a of [this.posAttr, this.uvAttr, this.colAttr]) { a.clearUpdateRanges(); a.needsUpdate = true; }
  }
}

function particleTexture(img) {
  const tex = new THREE.Texture(img);
  tex.colorSpace = THREE.NoColorSpace; // Gamma colour-space project
  tex.generateMipmaps = true; // the effect textures import with mipmaps
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.needsUpdate = true;
  return tex;
}

export class HitEffects {
  constructor(root) {
    this.root = root; // the renderer's mirrored main-pass group
    this.effects = []; // { systems: SystemInstance[] }
    this.prefabs = new Map();
    this.batches = new Map(); // material name -> QuadBatch
    this.enabled = true;
  }

  async load(manifest, baseUrl, loadImage) {
    const textures = new Map();
    for (const [name, file] of Object.entries(manifest.effects.prefabs)) {
      const prefab = await (await fetch(`${baseUrl}${file}`)).json();
      this.prefabs.set(name, prefab);
      for (const s of prefab.systems) {
        const mat = s.renderer?.material;
        if (!mat || this.batches.has(mat.name)) continue;
        if (!textures.has(mat.texture)) textures.set(mat.texture, particleTexture(await loadImage(`${baseUrl}${mat.texture}`)));
        const material = new THREE.ShaderMaterial({
          uniforms: { map: { value: textures.get(mat.texture) }, tint: { value: new THREE.Vector4(...mat.tint) } },
          vertexShader: VERT,
          fragmentShader: FRAG,
          transparent: true,
          depthWrite: false,
          depthTest: false,
          side: THREE.DoubleSide,
          blending: THREE.CustomBlending,
          blendEquation: THREE.AddEquation,
          blendSrc: THREE.SrcAlphaFactor,
          blendDst: mat.blend === 'additive' ? THREE.OneFactor : THREE.OneMinusSrcAlphaFactor,
        });
        // Same sorting order (0) as the HUD canvases and judge lines; drawn after them since the
        // hit sits at the judge line, closest to the camera. A negative sorting fudge draws later.
        const batch = new QuadBatch(material, 0.95 - s.renderer.sortingFudge * 0.01);
        this.batches.set(mat.name, batch);
        this.root.add(batch.mesh);
      }
    }
    this.byKind = manifest.effects.byKind;
  }

  /** SpawnHitEffect + Judge: the prefab for this kind at (x, 0, 0), scaled by width * 0.2 + 2. */
  spawn(kind, x, width) {
    if (!this.enabled) return;
    const prefab = this.prefabs.get(this.byKind[kind]);
    if (!prefab) return;
    const scale = width * 0.2 + 2;
    const systems = prefab.systems;
    const instances = [];
    for (const def of systems) {
      if (def.isSubEmitter) continue; // sub-emitters only run from their parent's particles
      // The root carries the spawn scale; children (Local scaling mode) only their own.
      const s = def.root ? scale * def.scale[0] : def.scale[0];
      const origin = [x + def.position[0] * scale, def.position[1] * scale, def.position[2] * scale];
      instances.push(new SystemInstance(def, origin, s));
    }
    this.effects.push({ systems: instances, prefab });
  }

  clear() {
    this.effects.length = 0;
  }

  update(dt) {
    if (dt <= 0) return;
    for (let i = this.effects.length - 1; i >= 0; i--) {
      const e = this.effects[i];
      for (const s of e.systems) s.update(dt, e.prefab.systems);
      if (!e.systems.some((s) => s.alive)) this.effects.splice(i, 1);
    }
  }

  /** Builds this frame's quads. `cam` is the Unity-space camera (position + rotation matrix). */
  draw(cam) {
    for (const b of this.batches.values()) b.begin();
    const right = cam.right;
    const up = cam.up;
    const fwd = cam.forward;
    const tanHalf = Math.tan((cam.fov * DEG) / 2);
    const corners = [[0, 0, 0], [0, 0, 0], [0, 0, 0], [0, 0, 0]];
    const color = [0, 0, 0, 0];
    const lifeColor = [0, 0, 0, 0];
    const visit = (inst) => {
      const def = inst.def;
      const r = def.renderer;
      if (r?.material) {
        const batch = this.batches.get(r.material.name);
        const ts = def.textureSheet;
        for (const p of inst.particles) {
          const a = p.age / p.lifetime;
          // Size over lifetime. With "separate axes" the width follows the X curve and the height
          // the Y curve (the flick effects' line is drawn this way); otherwise one curve for both.
          const sol = def.sizeOverLifetime;
          let sizeX = p.startSize * (sol ? evalCurve(sol.curve, a, p.rSize) : 1);
          let sizeY = sol && sol.separateAxes ? p.startSize * evalCurve(sol.y, a, p.rSize) : sizeX;
          // Renderer min/max particle size: a fraction of the viewport height at this distance,
          // applied to the particle's larger side so its proportions are kept.
          const dx = p.position[0] - cam.position[0];
          const dy = p.position[1] - cam.position[1];
          const dz = p.position[2] - cam.position[2];
          const depth = dx * fwd[0] + dy * fwd[1] + dz * fwd[2];
          if (depth <= 0.01) continue;
          const viewH = 2 * depth * tanHalf;
          const largest = Math.max(Math.abs(sizeX), Math.abs(sizeY));
          if (largest <= 0) continue;
          const clamped = Math.max(r.minSize * viewH, Math.min(largest, r.maxSize * viewH));
          sizeX *= clamped / largest;
          sizeY *= clamped / largest;
          const size = sizeX;

          color.splice(0, 4, ...p.startColor);
          if (def.colorOverLifetime) {
            evalGradient(def.colorOverLifetime, a, p.rCol, lifeColor);
            for (let k = 0; k < 4; k++) color[k] *= lifeColor[k];
          }

          // Texture sheet: frame from frameOverTime (over `cycles` repeats), rows top to bottom.
          let u0 = 0, v0 = 0, u1 = 1, v1 = 1;
          if (ts) {
            const singleRow = ts.animationType === 1;
            const frames = singleRow ? ts.tilesX : ts.tilesX * ts.tilesY;
            const cyc = (a * (ts.cycles || 1)) % 1;
            let f = Math.floor(evalCurve(ts.frameOverTime, cyc, p.rFrame) * frames + evalCurve(ts.startFrame, 0, p.rStartFrame));
            f = Math.max(0, Math.min(frames - 1, f));
            const col = f % ts.tilesX;
            const row = singleRow ? (ts.randomRow ? p.row : ts.rowIndex) : Math.floor(f / ts.tilesX);
            u0 = col / ts.tilesX; u1 = (col + 1) / ts.tilesX;
            v1 = 1 - row / ts.tilesY; v0 = 1 - (row + 1) / ts.tilesY;
          }

          const half = size / 2;
          const px = p.position[0];
          const py = p.position[1];
          const pz = p.position[2];
          if (r.mode === 1) {
            // Stretched billboard: long axis along the velocity, width facing the camera.
            const v = p.velocity;
            const speed = Math.hypot(v[0], v[1], v[2]);
            const dir = speed > 1e-5 ? [v[0] / speed, v[1] / speed, v[2] / speed] : up;
            let side = [dir[1] * fwd[2] - dir[2] * fwd[1], dir[2] * fwd[0] - dir[0] * fwd[2], dir[0] * fwd[1] - dir[1] * fwd[0]];
            const sl = Math.hypot(side[0], side[1], side[2]) || 1;
            side = side.map((s) => (s / sl) * half);
            const len = size * r.lengthScale + speed * r.velocityScale;
            const back = [px - dir[0] * len, py - dir[1] * len, pz - dir[2] * len];
            // The quad trails behind the particle: its head is at the particle's position.
            corners[0] = [back[0] - side[0], back[1] - side[1], back[2] - side[2]];
            corners[1] = [back[0] + side[0], back[1] + side[1], back[2] + side[2]];
            corners[2] = [px - side[0], py - side[1], pz - side[2]];
            corners[3] = [px + side[0], py + side[1], pz + side[2]];
            // Stretched particles take the texture sideways (u along the length).
            batch.add([corners[0], corners[2], corners[1], corners[3]], u0, v0, u1, v1, color);
            continue;
          }
          // Billboard: a sizeX x sizeY rectangle (shifted by the renderer pivot, in particle space)
          // rotated clockwise on screen by the particle's rotation.
          const c = Math.cos(p.rotation);
          const s = Math.sin(p.rotation);
          const hx = sizeX / 2;
          const hy = sizeY / 2;
          const cx = -r.pivot[0] * sizeX;
          const cy = -r.pivot[1] * sizeY;
          const off = [[cx - hx, cy - hy], [cx + hx, cy - hy], [cx - hx, cy + hy], [cx + hx, cy + hy]];
          for (let k = 0; k < 4; k++) {
            const [ox, oy] = off[k];
            const rx = ox * c + oy * s;
            const ry = -ox * s + oy * c;
            corners[k] = [px + right[0] * rx + up[0] * ry, py + right[1] * rx + up[1] * ry, pz + right[2] * rx + up[2] * ry];
          }
          batch.add(corners, u0, v0, u1, v1, color);
        }
      }
      for (const child of inst.children) visit(child);
    };
    for (const e of this.effects) for (const s of e.systems) visit(s);
    for (const b of this.batches.values()) b.end();
  }

  get particleCount() {
    let n = 0;
    const count = (inst) => { n += inst.particles.length; inst.children.forEach(count); };
    for (const e of this.effects) e.systems.forEach(count);
    return n;
  }
}

// --- judgement text --------------------------------------------------------------------------------

/** JudgeImage: the PERFECT sprite rising on PosyCurve and fading on AlphaCurve for 0.3 s. */
export class JudgeSprites {
  constructor(root) {
    this.root = root;
    this.items = [];
  }

  async load(judge, baseUrl, loadImage) {
    this.judge = judge;
    this.kinds = new Map();
    for (const [name, meta] of Object.entries(judge.sprites)) {
      const tex = new THREE.Texture(await loadImage(`${baseUrl}${meta.file}`));
      tex.colorSpace = THREE.NoColorSpace;
      tex.generateMipmaps = false;
      tex.minFilter = THREE.LinearFilter;
      tex.magFilter = THREE.LinearFilter;
      tex.needsUpdate = true;
      const material = new THREE.MeshBasicMaterial({ map: tex, vertexColors: true, transparent: true, depthWrite: false, depthTest: false, side: THREE.DoubleSide });
      // SpriteRenderer.sortingOrder 3: with the taps, after every hit effect.
      const batch = new QuadBatch(material, judge.sortingOrder + 0.2);
      this.root.add(batch.mesh);
      this.kinds.set(name, { meta, batch });
    }
  }

  spawn(kind, x) {
    this.items.push({ kind, x, t: 0 });
  }

  clear() {
    this.items.length = 0;
  }

  update(dt) {
    for (let i = this.items.length - 1; i >= 0; i--) {
      this.items[i].t += dt;
      if (this.items[i].t > this.judge.lifetime) this.items.splice(i, 1);
    }
  }

  draw() {
    for (const { batch } of this.kinds.values()) batch.begin();
    for (const it of this.items) {
      const { meta, batch } = this.kinds.get(it.kind);
      const w = meta.width / meta.ppu;
      const h = meta.height / meta.ppu;
      const y = evalKeys(this.judge.posY, it.t) + this.judge.bigOffsetY;
      const alpha = evalKeys(this.judge.alpha, it.t);
      const x0 = it.x - w * meta.pivot[0];
      const y0 = y - h * meta.pivot[1];
      // Upright in the XY plane at z = 0, facing the camera like every unrotated sprite.
      batch.add([[x0, y0, 0], [x0 + w, y0, 0], [x0, y0 + h, 0], [x0 + w, y0 + h, 0]], 0, 0, 1, 1, [1, 1, 1, alpha]);
    }
    for (const { batch } of this.kinds.values()) batch.end();
  }
}
