import * as THREE from 'three';

export function evalKeys(keys, t) {
  if (!keys || keys.length === 0) return 0;
  if (keys.length === 1 || t <= keys[0][0]) return keys[0][1];
  const last = keys[keys.length - 1];
  if (t >= last[0]) return last[1];
  let i = 0;
  while (i < keys.length - 2 && t >= keys[i + 1][0]) i++;
  const ka = keys[i];
  const kb = keys[i + 1];
  const t0 = ka[0], v0 = ka[1], m0 = ka[3];
  const t1 = kb[0], v1 = kb[1], m1 = kb[2];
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

function gradientChannel(keys, idx, t, fixed) {
  if (!keys.length) return 1;
  if (t <= keys[0][0]) return keys[0][idx];
  for (let i = 0; i < keys.length - 1; i++) {
    const ta = keys[i][0];
    const tb = keys[i + 1][0];
    if (t <= tb) {
      if (fixed) return keys[i + 1][idx];
      const k = tb > ta ? (t - ta) / (tb - ta) : 1;
      return keys[i][idx] + (keys[i + 1][idx] - keys[i][idx]) * k;
    }
  }
  return keys[keys.length - 1][idx];
}

function evalGradientKeys(g, t, out) {
  out[0] = gradientChannel(g.c, 1, t, g.fixed);
  out[1] = gradientChannel(g.c, 2, t, g.fixed);
  out[2] = gradientChannel(g.c, 3, t, g.fixed);
  out[3] = gradientChannel(g.a, 1, t, g.fixed);
  return out;
}

function copy4(src, out) {
  out[0] = src[0]; out[1] = src[1]; out[2] = src[2]; out[3] = src[3];
  return out;
}

const tmpA = [0, 0, 0, 0];
const QUAD = new Array(12).fill(0); // one quad's corners, filled per particle
const LIFE_COLOR = [0, 0, 0, 0];
const isAlive = (s) => s.alive;
const tmpB = [0, 0, 0, 0];
/** MinMaxGradient: 0 colour, 1 gradient, 2 random between two colours, 3 two gradients, 4 random colour. */
function evalGradient(g, t, r, out) {
  if (!g) { out[0] = out[1] = out[2] = out[3] = 1; return out; }
  switch (g.s) {
    case 0: return copy4(g.max, out);
    case 1: return evalGradientKeys(g.gmax, t, out);
    case 2: for (let i = 0; i < 4; i++) out[i] = g.min[i] + (g.max[i] - g.min[i]) * r; return out;
    case 3:
      evalGradientKeys(g.gmin, t, tmpA);
      evalGradientKeys(g.gmax, t, tmpB);
      for (let i = 0; i < 4; i++) out[i] = tmpA[i] + (tmpB[i] - tmpA[i]) * r;
      return out;
    case 4: return evalGradientKeys(g.gmax, r, out);
    default: return copy4(g.max, out);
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
    if (this.particles.length || this.children.some(isAlive)) return true;
    if (!this.emitting) return false;
    const { rate, bursts } = this.def.emission;
    if (rate.s !== 0 || rate.a !== 0) return true;
    return bursts.some((b, i) => this.bursts[i] < Math.max(1, b.cycles));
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
        startSizeY: m.size3D ? evalCurve(m.sizeY, nt, Math.random()) * this.scale : null,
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
        if (!subDef || subDef.active === false) continue;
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
      const bursts = def.emission.bursts;
      for (let i = 0; i < bursts.length; i++) {
        const b = bursts[i];
        while (this.bursts[i] < Math.max(1, b.cycles)) {
          const at = b.time + this.bursts[i] * b.interval;
          if (this.time < at || at > def.duration) break;
          this.bursts[i]++;
          if (Math.random() <= b.probability) this.emit(Math.round(evalCurve(b.count, nt, Math.random())), systems);
        }
      }
      this.rateAccum += evalCurve(def.emission.rate, nt, Math.random()) * Math.max(0, this.time - Math.max(0, prev));
      const whole = Math.floor(this.rateAccum);
      if (whole > 0) { this.rateAccum -= whole; this.emit(whole, systems); }
    }

    const lv = def.limitVelocity;
    const rot = def.rotationOverLifetime;
    // Dead particles are dropped by compacting in place, which keeps the survivors' order.
    const particles = this.particles;
    let live = 0;
    for (let i = 0; i < particles.length; i++) {
      const p = particles[i];
      p.age += dt * def.simulationSpeed;
      if (p.age >= p.lifetime) { p.dead = true; continue; }
      particles[live++] = p;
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
    particles.length = live;
    const children = this.children;
    let anyGone = false;
    for (let i = children.length - 1; i >= 0; i--) {
      const c = children[i];
      if (c.follow && !c.follow.dead) c.origin = c.follow.position;
      else c.follow = null;
      c.update(dt, systems);
      if (!c.alive) { c.gone = true; anyGone = true; }
    }
    if (anyGone) {
      let k = 0;
      for (let i = 0; i < children.length; i++) if (!children[i].gone) children[k++] = children[i];
      children.length = k;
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
    this.count = 0;
    this.geometry = new THREE.BufferGeometry();
    this.mesh = new THREE.Mesh(this.geometry, material);
    this.mesh.frustumCulled = false;
    this.mesh.matrixAutoUpdate = false;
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

  /**
   * q: 12 numbers, 4 corners [x,y,z] (bottom-left, bottom-right, top-left, top-right); uv rect
   * u0,v0,u1,v1; one colour for all four corners.
   */
  add(q, u0, v0, u1, v1, r, g, b, a) {
    if (this.count === this.capacity) {
      const old = { p: this.pos, u: this.uv, c: this.col };
      this.grow(this.capacity * 2);
      this.pos.set(old.p); this.uv.set(old.u); this.col.set(old.c);
    }
    const i = this.count++;
    const pos = this.pos;
    const po = i * 12;
    for (let k = 0; k < 12; k++) pos[po + k] = q[k];
    const uv = this.uv;
    const uo = i * 8;
    uv[uo] = u0; uv[uo + 1] = v0; uv[uo + 2] = u1; uv[uo + 3] = v0;
    uv[uo + 4] = u0; uv[uo + 5] = v1; uv[uo + 6] = u1; uv[uo + 7] = v1;
    const col = this.col;
    const co = i * 16;
    for (let k = 0; k < 16; k += 4) { col[co + k] = r; col[co + k + 1] = g; col[co + k + 2] = b; col[co + k + 3] = a; }
  }

  end() {
    const n = this.count;
    this.geometry.setDrawRange(0, n * 6);
    // An empty batch draws nothing, so there is nothing worth uploading (the usual case).
    if (n === 0) return;
    this.posAttr.clearUpdateRanges();
    this.posAttr.addUpdateRange(0, n * 12);
    this.posAttr.needsUpdate = true;
    this.uvAttr.clearUpdateRanges();
    this.uvAttr.addUpdateRange(0, n * 8);
    this.uvAttr.needsUpdate = true;
    this.colAttr.clearUpdateRanges();
    this.colAttr.addUpdateRange(0, n * 16);
    this.colAttr.needsUpdate = true;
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

// A Hermite segment lies inside the hull of its four Bézier controls.
// Key values alone miss overshoot between keys.
function keyBound(keys) {
  let bound = 0;
  for (let i = 0; i < keys.length; i++) {
    const [time, value, incoming] = keys[i];
    bound = Math.max(bound, Math.abs(value));
    if (!i) continue;
    const [prev, start, , outgoing] = keys[i - 1];
    if (!Number.isFinite(incoming) || !Number.isFinite(outgoing)) continue;
    const third = (time - prev) / 3;
    bound = Math.max(bound, Math.abs(start + outgoing * third), Math.abs(value - incoming * third));
  }
  return bound;
}

function curveBound(c) {
  if (!c) return 0;
  switch (c.s) {
    case 0: return Math.abs(c.a);
    case 1: return Math.abs(c.a) * keyBound(c.max);
    case 2: return Math.abs(c.a) * Math.max(keyBound(c.min), keyBound(c.max));
    case 3: return Math.max(Math.abs(c.a), Math.abs(c.b));
    default: return Infinity;
  }
}

// Sub-emitters follow the parent particle but retain their own scale.
function systemBounds(def, systems) {
  const { main, renderer: r, shape, sizeOverLifetime: sol } = def;
  const lifetime = Math.max(0.0001, curveBound(main.lifetime));
  const speed = Math.max(curveBound(main.speed), curveBound(def.limitVelocity?.magnitude));
  const origin = shape ? Math.hypot(...shape.position) + Math.abs(shape.radius) * Math.max(...shape.scale.map(Math.abs)) : 0;
  const travel = origin + speed * lifetime / def.simulationSpeed;
  const sx = curveBound(main.size) * (sol ? curveBound(sol.curve) : 1);
  const sy = curveBound(main.size3D ? main.sizeY : main.size) *
    (sol ? curveBound(sol.separateAxes ? sol.y : sol.curve) : 1);
  let extent = 0;
  if (r?.material) {
    if (r.minSize > 0) return null; // Screen-relative minimum has no fixed world bound.
    extent = r.mode === 1
      ? Math.hypot(sx / 2, sx * Math.abs(r.lengthScale) + speed * Math.abs(r.velocityScale))
      : Math.hypot(sx * (0.5 + Math.abs(r.pivot[0])), sy * (0.5 + Math.abs(r.pivot[1])));
  }
  if (def.looping || !(def.simulationSpeed > 0)) return null;
  const scale = Math.abs(def.scale[0]);
  let extra = 0, childTime = 0;
  for (const link of def.subEmitters) {
    const child = systems[link.system];
    if (link.type !== 0 || !child || child.active === false) continue;
    const bounds = systemBounds(child, systems);
    if (!bounds) return null;
    extra = Math.max(extra, bounds.radius);
    childTime = Math.max(childTime, bounds.duration);
  }
  const radius = scale * (travel + extent) + extra;
  const duration = (curveBound(def.startDelay) + def.duration + lifetime) / def.simulationSpeed + childTime;
  return Number.isFinite(radius + duration) ? { radius, duration } : null;
}

function prefabBounds({ systems }) {
  let fixed = 0, scaled = 0, duration = 0;
  for (const def of systems) {
    if (def.active === false || def.isSubEmitter) continue;
    const b = systemBounds(def, systems);
    if (!b) return null;
    // Only root systems inherit the hit scale for motion and size.
    scaled = Math.max(scaled, Math.hypot(...def.position) + (def.root ? b.radius : 0));
    if (!def.root) fixed = Math.max(fixed, b.radius);
    duration = Math.max(duration, b.duration);
  }
  return { fixed, scaled, duration };
}

const hitScale = width => width * 0.2 + 2;

export class HitEffects {
  constructor(root) {
    this.root = root; // the renderer's mirrored main-pass group
    this.effects = [];
    this.prefabs = new Map();
    this.bounds = new WeakMap();
    this.pending = [];
    this.frame = {};
    this.overlap = new Map();
    this.mergeOverlaps = false;
    this.batches = new Map(); // material name -> QuadBatch
    this.enabled = true;
  }

  async load(manifest, baseUrl, loadImage) {
    // Fetch every prefab and texture at once, then build the batches in the original order.
    const entries = Object.entries(manifest.effects.prefabs);
    const prefabs = await Promise.all(entries.map(async ([, file]) => (await fetch(`${baseUrl}${file}`)).json()));
    // Only the first material of each name builds a batch, so only those textures are needed.
    const images = new Map();
    const seen = new Set();
    for (const prefab of prefabs) {
      for (const s of prefab.systems) {
        const mat = s.renderer?.material;
        if (!mat || seen.has(mat.name)) continue;
        seen.add(mat.name);
        if (!images.has(mat.texture)) images.set(mat.texture, loadImage(`${baseUrl}${mat.texture}`));
      }
    }
    await Promise.all(images.values());
    const textures = new Map();
    for (let pi = 0; pi < entries.length; pi++) {
      const name = entries[pi][0];
      const prefab = prefabs[pi];
      this.prefabs.set(name, prefab);
      for (const s of prefab.systems) {
        const mat = s.renderer?.material;
        if (!mat || this.batches.has(mat.name)) continue;
        if (!textures.has(mat.texture)) textures.set(mat.texture, particleTexture(await images.get(mat.texture)));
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
        // SpawnHitEffect raises particle renderers to at least order 8.
        const fudge = Math.max(-0.49, Math.min(0.49, s.renderer.sortingFudge * 0.01));
        const batch = new QuadBatch(material, 8.5 - fudge);
        this.batches.set(mat.name, batch);
        this.root.add(batch.mesh);
      }
    }
    this.byKind = manifest.effects.byKind;
  }

  // Queue until the current frame's camera has been applied.
  enqueue(kind, x, width, age = 0) {
    if (!this.enabled) return;
    const prefab = this.prefabs.get(this.byKind[kind]);
    if (!prefab) return;
    if (!this.bounds.has(prefab)) this.bounds.set(prefab, prefabBounds(prefab));
    const bounds = this.bounds.get(prefab);
    const radius = bounds ? bounds.fixed + bounds.scaled * Math.max(1, Math.abs(hitScale(width))) : Infinity;
    const hit = { kind, x, width, age, radius, duration: bounds?.duration ?? Infinity, frame: this.frame, elapsed: age };
    if (this.mergeOverlaps) {
      // Only combine the same preset at nearly identical positions and sizes.
      const key = prefab.name + ':' + Math.round(x * 256) + ':' + Math.round(width * 4);
      const previous = this.overlap.get(key);
      if (previous) {
        if (width > previous.width) Object.assign(previous, hit);
        return;
      }
      this.overlap.set(key, hit);
    }
    this.pending.push(hit);
  }

  flush(inView) {
    this.overlap.clear();
    let kept = 0;
    for (const hit of this.pending) {
      if (hit.elapsed > hit.duration) continue;
      if (hit.radius !== Infinity && !inView(hit.x, 0, 0, hit.radius)) {
        this.pending[kept++] = hit;
        continue;
      }
      this.spawn(hit.kind, hit.x, hit.width, hit.age, hit);
    }
    this.pending.length = kept;
  }

  spawn(kind, x, width, age = 0, { frame, radius = Infinity } = {}) {
    if (!this.enabled) return;
    const prefab = this.prefabs.get(this.byKind[kind]);
    if (!prefab) return;
    const scale = hitScale(width);
    const systems = prefab.systems;
    const instances = [];
    for (const def of systems) {
      if (def.active === false || def.isSubEmitter) continue; // sub-emitters only run from their parent's particles
      // The root carries the spawn scale; children (Local scaling mode) only their own.
      const s = def.root ? scale * def.scale[0] : def.scale[0];
      const origin = [x + def.position[0] * scale, def.position[1] * scale, def.position[2] * scale];
      instances.push(new SystemInstance(def, origin, s));
    }
    // Existing effects have already advanced. Fire time-zero bursts immediately.
    for (const system of instances) system.update(age, systems);
    // Replay missed steps on camera entry, including delayed bursts and children.
    for (let step = frame; step?.next; step = step.next) {
      for (const system of instances) system.update(step.dt, systems);
    }
    this.effects.push({ systems: instances, prefab, x, radius });
  }

  clear() {
    this.effects.length = 0;
    this.pending.length = 0;
    this.overlap.clear();
  }

  update(dt) {
    if (dt <= 0) return;
    // Deferred hits share frame deltas until they enter the view or expire.
    if (this.pending.length) {
      this.frame.dt = dt;
      this.frame.next = {};
      this.frame = this.frame.next;
      for (const hit of this.pending) hit.elapsed += dt;
    }
    const effects = this.effects;
    let anyDone = false;
    for (let i = effects.length - 1; i >= 0; i--) {
      const e = effects[i];
      for (const s of e.systems) s.update(dt, e.prefab.systems);
      if (!e.systems.some(isAlive)) { e.done = true; anyDone = true; }
    }
    if (anyDone) {
      let k = 0;
      for (let i = 0; i < effects.length; i++) if (!effects[i].done) effects[k++] = effects[i];
      effects.length = k;
    }
  }

  /** Builds this frame's quads. `cam` is the Unity-space camera (position + rotation matrix). */
  draw(cam, inView) {
    for (const b of this.batches.values()) b.begin();
    if (this.effects.length) {
      const tanHalf = Math.tan((cam.fov * DEG) / 2);
      for (const e of this.effects) {
        if (inView && e.radius !== Infinity && !inView(e.x, 0, 0, e.radius)) continue;
        for (const s of e.systems) this.drawSystem(s, cam, tanHalf);
      }
    }
    for (const b of this.batches.values()) b.end();
  }

  drawSystem(inst, cam, tanHalf) {
    const def = inst.def;
    const r = def.renderer;
    if (r?.material && inst.particles.length) {
      const right = cam.right;
      const up = cam.up;
      const fwd = cam.forward;
      const cpos = cam.position;
      const batch = this.batches.get(r.material.name);
      const ts = def.textureSheet;
      const sol = def.sizeOverLifetime;
      const col = def.colorOverLifetime;
      const Q = QUAD;
      const lifeColor = LIFE_COLOR;
      for (const p of inst.particles) {
        const a = p.age / p.lifetime;
        // Size over lifetime. With "separate axes" the width follows the X curve and the height
        // the Y curve (the flick effects' line is drawn this way); otherwise one curve for both.
        const factor = sol ? evalCurve(sol.curve, a, p.rSize) : 1;
        let sizeX = p.startSize * factor;
        let sizeY = (p.startSizeY ?? p.startSize) * (sol?.separateAxes ? evalCurve(sol.y, a, p.rSize) : factor);
        // Renderer min/max particle size: a fraction of the viewport height at this distance,
        // applied to the particle's larger side so its proportions are kept.
        const px = p.position[0];
        const py = p.position[1];
        const pz = p.position[2];
        const dx = px - cpos[0];
        const dy = py - cpos[1];
        const dz = pz - cpos[2];
        const depth = dx * fwd[0] + dy * fwd[1] + dz * fwd[2];
        if (depth <= 0.01) continue;
        const viewH = 2 * depth * tanHalf;
        const largest = Math.max(Math.abs(sizeX), Math.abs(sizeY));
        if (largest <= 0) continue;
        const maxSize = r.maxSize * Math.SQRT2;
        const clamped = Math.max(r.minSize * viewH, Math.min(largest, maxSize * viewH));
        sizeX *= clamped / largest;
        sizeY *= clamped / largest;
        const size = sizeX;

        const sc = p.startColor;
        let cr = sc[0], cg = sc[1], cb = sc[2], ca = sc[3];
        if (col) {
          evalGradient(col, a, p.rCol, lifeColor);
          cr *= lifeColor[0]; cg *= lifeColor[1]; cb *= lifeColor[2]; ca *= lifeColor[3];
        }

        // Texture sheet: frame from frameOverTime (over `cycles` repeats), rows top to bottom.
        let u0 = 0, v0 = 0, u1 = 1, v1 = 1;
        if (ts) {
          const singleRow = ts.animationType === 1;
          const frames = singleRow ? ts.tilesX : ts.tilesX * ts.tilesY;
          const cyc = (a * (ts.cycles || 1)) % 1;
          let f = Math.floor(evalCurve(ts.frameOverTime, cyc, p.rFrame) * frames + evalCurve(ts.startFrame, 0, p.rStartFrame));
          f = Math.max(0, Math.min(frames - 1, f));
          const column = f % ts.tilesX;
          const row = singleRow ? (ts.randomRow ? p.row : ts.rowIndex) : Math.floor(f / ts.tilesX);
          u0 = column / ts.tilesX; u1 = (column + 1) / ts.tilesX;
          v1 = 1 - row / ts.tilesY; v0 = 1 - (row + 1) / ts.tilesY;
        }

        const half = size / 2;
        if (r.mode === 1) {
          // Stretched billboard: long axis along the velocity, width facing the camera.
          const v = p.velocity;
          const speed = Math.hypot(v[0], v[1], v[2]);
          let d0, d1, d2;
          if (speed > 1e-5) { d0 = v[0] / speed; d1 = v[1] / speed; d2 = v[2] / speed; }
          else { d0 = up[0]; d1 = up[1]; d2 = up[2]; }
          let s0 = d1 * fwd[2] - d2 * fwd[1];
          let s1 = d2 * fwd[0] - d0 * fwd[2];
          let s2 = d0 * fwd[1] - d1 * fwd[0];
          const sl = Math.hypot(s0, s1, s2) || 1;
          s0 = (s0 / sl) * half; s1 = (s1 / sl) * half; s2 = (s2 / sl) * half;
          const len = size * r.lengthScale + speed * r.velocityScale;
          const b0 = px - d0 * len, b1 = py - d1 * len, b2 = pz - d2 * len;
          // The quad trails behind the particle: its head is at the particle's position.
          // Stretched particles take the texture sideways (u along the length), so the corners
          // go back-left, head-left, back-right, head-right.
          Q[0] = b0 - s0; Q[1] = b1 - s1; Q[2] = b2 - s2;
          Q[3] = px - s0; Q[4] = py - s1; Q[5] = pz - s2;
          Q[6] = b0 + s0; Q[7] = b1 + s1; Q[8] = b2 + s2;
          Q[9] = px + s0; Q[10] = py + s1; Q[11] = pz + s2;
          batch.add(Q, u0, v0, u1, v1, cr, cg, cb, ca);
          continue;
        }
        // Billboard: a sizeX x sizeY rectangle (shifted by the renderer pivot, in particle space)
        // rotated clockwise on screen by the particle's rotation.
        const c = Math.cos(p.rotation);
        const s = Math.sin(p.rotation);
        const hx = sizeX / 2;
        const hy = sizeY / 2;
        const ox0 = -r.pivot[0] * sizeX;
        const oy0 = -r.pivot[1] * sizeY;
        for (let k = 0; k < 4; k++) {
          const ox = (k & 1) ? ox0 + hx : ox0 - hx;
          const oy = (k & 2) ? oy0 + hy : oy0 - hy;
          const rx = ox * c + oy * s;
          const ry = -ox * s + oy * c;
          const o = k * 3;
          Q[o] = px + right[0] * rx + up[0] * ry;
          Q[o + 1] = py + right[1] * rx + up[1] * ry;
          Q[o + 2] = pz + right[2] * rx + up[2] * ry;
        }
        batch.add(Q, u0, v0, u1, v1, cr, cg, cb, ca);
      }
    }
    for (const child of inst.children) this.drawSystem(child, cam, tanHalf);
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
    const entries = Object.entries(judge.sprites);
    const images = await Promise.all(entries.map(([, meta]) => loadImage(`${baseUrl}${meta.file}`)));
    for (let i = 0; i < entries.length; i++) {
      const [name, meta] = entries[i];
      const tex = new THREE.Texture(images[i]);
      tex.colorSpace = THREE.NoColorSpace;
      tex.generateMipmaps = false;
      tex.minFilter = THREE.LinearFilter;
      tex.magFilter = THREE.LinearFilter;
      tex.needsUpdate = true;
      const material = new THREE.MeshBasicMaterial({ map: tex, vertexColors: true, transparent: true, depthWrite: false, depthTest: false, side: THREE.DoubleSide });
      // SpriteRenderer.sortingOrder 3: above taps and below hit particles.
      const batch = new QuadBatch(material, judge.sortingOrder + 0.2);
      this.root.add(batch.mesh);
      this.kinds.set(name, { meta, batch });
    }
  }

  spawn(kind, x, age = 0) {
    this.items.push({ kind, x, t: age });
  }

  clear() {
    this.items.length = 0;
  }

  update(dt) {
    const items = this.items;
    let k = 0;
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      it.t += dt;
      if (it.t <= this.judge.lifetime) items[k++] = it;
    }
    items.length = k;
  }

  draw(inView) {
    for (const { batch } of this.kinds.values()) batch.begin();
    for (const it of this.items) {
      const { meta, batch } = this.kinds.get(it.kind);
      const w = meta.width / meta.ppu;
      const h = meta.height / meta.ppu;
      const y = evalKeys(this.judge.posY, it.t) + this.judge.bigOffsetY;
      const alpha = evalKeys(this.judge.alpha, it.t);
      if (alpha <= 0) continue;
      const x0 = it.x - w * meta.pivot[0];
      const y0 = y - h * meta.pivot[1];
      if (inView && !inView(x0 + w / 2, y0 + h / 2, 0, Math.hypot(w, h) / 2)) continue;
      // Upright in the XY plane at z = 0, facing the camera like every unrotated sprite.
      const Q = QUAD;
      Q[0] = x0; Q[1] = y0; Q[2] = 0;
      Q[3] = x0 + w; Q[4] = y0; Q[5] = 0;
      Q[6] = x0; Q[7] = y0 + h; Q[8] = 0;
      Q[9] = x0 + w; Q[10] = y0 + h; Q[11] = 0;
      batch.add(Q, 0, 0, 1, 1, 1, 1, 1, alpha);
    }
    for (const { batch } of this.kinds.values()) batch.end();
  }
}
