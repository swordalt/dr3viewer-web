// Exports the hit-effect prefabs (Unity ParticleSystems from "Hit & Slashes Vol.3") into compact
// JSON for src/particles.js. Only what those prefabs use is kept: the main module, emission,
// shape, size / rotation / colour over lifetime, texture-sheet animation, limit velocity,
// birth sub-emitters, and the renderer (billboard / stretched billboard, material, sorting fudge).

import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';

// Slot indices correspond to NoteKind, including empty and repeated references.
export function parseEffectSlots(scene) {
  const block = scene.match(/^  prefabEffect:[ \t]*\r?\n((?:  - [^\r\n]+(?:\r?\n|$))+)/m);
  if (!block) throw new Error('Missing or invalid prefabEffect list.');
  return block[1].trim().split(/\r?\n/).map((line, index) => {
    if (/\bfileID:\s*0\s*[,}]/.test(line)) return null;
    const guid = line.match(/\bguid:\s*(\w+)/)?.[1];
    if (!guid) throw new Error('Missing prefab GUID at slot ' + index);
    return guid;
  });
}

export function parseUnityYaml(file) {
  const text = fs.readFileSync(file, 'utf8');
  const parts = text.split(/^--- !u!(\d+) &(-?\d+).*$/m);
  const objs = new Map();
  for (let i = 1; i < parts.length; i += 3) {
    // fileIDs are 64-bit and lose precision as JS numbers, so keep them (and only them) as strings.
    const body = parts[i + 2].replace(/fileID: (-?\d+)/g, 'fileID: "$1"');
    const doc = YAML.parse(body);
    objs.set(parts[i + 1], { cls: parts[i], data: Object.values(doc)[0] });
  }
  return objs;
}

const keys = (curve) => (curve?.m_Curve ?? []).map((k) => [k.time, k.value, k.inSlope, k.outSlope]);

/** MinMaxCurve -> { s: state, a: scalar (max), b: minScalar, max: keys, min: keys } */
function curve(c) {
  if (!c) return null;
  const out = { s: c.minMaxState, a: c.scalar, b: c.minScalar };
  if (c.minMaxState === 1 || c.minMaxState === 2) {
    out.max = keys(c.maxCurve);
    if (c.minMaxState === 2) out.min = keys(c.minCurve);
  }
  return out;
}

function gradientKeys(g) {
  if (!g) return null;
  const colors = [];
  const alphas = [];
  for (let i = 0; i < g.m_NumColorKeys; i++) {
    const k = g[`key${i}`];
    colors.push([g[`ctime${i}`] / 65535, k.r, k.g, k.b]);
  }
  for (let i = 0; i < g.m_NumAlphaKeys; i++) alphas.push([g[`atime${i}`] / 65535, g[`key${i}`].a]);
  return { c: colors, a: alphas, fixed: g.m_Mode === 1 };
}

/** MinMaxGradient -> { s: state, max: rgba, min: rgba, gmax, gmin } */
function gradient(g) {
  if (!g) return null;
  const rgba = (c) => [c.r, c.g, c.b, c.a];
  return { s: g.minMaxState, max: rgba(g.maxColor), min: rgba(g.minColor), gmax: gradientKeys(g.maxGradient), gmin: gradientKeys(g.minGradient) };
}

function material(matPath, resolveGuid, copyTexture) {
  const mat = parseUnityYaml(matPath).values().next().value.data;
  const shaderId = Number(mat.m_Shader.fileID);
  // Legacy Shaders/Particles: 200 = Additive (Blend SrcAlpha One), 203 = Alpha Blended.
  const blend = shaderId === 200 ? 'additive' : shaderId === 203 ? 'alpha' : `unknown-${shaderId}`;
  const texEnv = mat.m_SavedProperties.m_TexEnvs.find((e) => e._MainTex)?._MainTex;
  const texPath = texEnv?.m_Texture?.guid ? resolveGuid(texEnv.m_Texture.guid) : null;
  const tint = mat.m_SavedProperties.m_Colors.find((e) => e._TintColor)?._TintColor ?? { r: 0.5, g: 0.5, b: 0.5, a: 0.5 };
  return {
    name: path.basename(matPath, '.mat'),
    blend,
    texture: texPath ? copyTexture(texPath) : null,
    tint: [tint.r, tint.g, tint.b, tint.a],
  };
}

/**
 * @param {string} prefabPath absolute path of the effect prefab
 * @param {(guid: string) => string|null} resolveGuid guid -> absolute asset path
 * @param {(absPath: string) => string} copyTexture copies a texture, returns its exported path
 */
export function exportEffect(prefabPath, resolveGuid, copyTexture) {
  const objs = parseUnityYaml(prefabPath);
  const byClass = (cls) => [...objs.entries()].filter(([, o]) => o.cls === cls);
  const transforms = new Map(byClass('4').map(([, o]) => [String(o.data.m_GameObject.fileID), o.data]));
  const renderers = new Map(byClass('199').map(([, o]) => [String(o.data.m_GameObject.fileID), o.data]));
  const systems = byClass('198');
  const indexOf = new Map(systems.map(([id], i) => [id, i]));
  const subTargets = new Set();

  const out = systems.map(([, o]) => {
    const d = o.data;
    const go = String(d.m_GameObject.fileID);
    const gameObject = objs.get(go).data;
    const t = transforms.get(go);
    const isRoot = !t.m_Father || t.m_Father.fileID === '0';
    const r = renderers.get(go);
    const I = d.InitialModule;
    const S = d.ShapeModule;
    const E = d.EmissionModule;
    const sys = {
      name: gameObject.m_Name,
      active: gameObject.m_IsActive !== 0,
      root: isRoot,
      // Children sit at their local offset from the root; the root itself is placed at the hit.
      position: isRoot ? [0, 0, 0] : [t.m_LocalPosition.x, t.m_LocalPosition.y, t.m_LocalPosition.z],
      rotation: [t.m_LocalRotation.x, t.m_LocalRotation.y, t.m_LocalRotation.z, t.m_LocalRotation.w],
      scale: [t.m_LocalScale.x, t.m_LocalScale.y, t.m_LocalScale.z],
      duration: d.lengthInSec,
      looping: !!d.looping,
      startDelay: curve(d.startDelay),
      simulationSpeed: d.simulationSpeed ?? 1,
      worldSpace: d.moveWithTransform === 1,
      scalingMode: d.scalingMode, // 0 hierarchy, 1 local, 2 shape
      main: {
        lifetime: curve(I.startLifetime),
        speed: curve(I.startSpeed),
        color: gradient(I.startColor),
        size: curve(I.startSize),
        size3D: !!I.size3D,
        sizeY: curve(I.startSizeY),
        rotation: curve(I.startRotation),
        randomizeRotationDirection: I.randomizeRotationDirection ?? 0,
        gravity: curve(I.gravityModifier),
        maxParticles: I.maxNumParticles,
      },
      emission: {
        rate: curve(E.rateOverTime),
        bursts: (E.m_Bursts ?? []).slice(0, E.m_BurstCount ?? undefined).map((b) => ({
          time: b.time, count: curve(b.countCurve), cycles: b.cycleCount, interval: b.repeatInterval, probability: b.probability ?? 1,
        })),
      },
      shape: S.enabled ? {
        type: S.type,
        radius: S.radius?.value ?? 1,
        radiusThickness: S.radiusThickness ?? 1,
        angle: S.angle,
        arc: S.arc?.value ?? 360,
        position: [S.m_Position.x, S.m_Position.y, S.m_Position.z],
        rotation: [S.m_Rotation.x, S.m_Rotation.y, S.m_Rotation.z],
        scale: [S.m_Scale.x, S.m_Scale.y, S.m_Scale.z],
        randomDirection: S.randomDirectionAmount ?? 0,
        sphericalDirection: S.sphericalDirectionAmount ?? 0,
        randomPosition: S.randomPositionAmount ?? 0,
        alignToDirection: !!S.alignToDirection,
      } : null,
      sizeOverLifetime: d.SizeModule.enabled ? { curve: curve(d.SizeModule.curve), separateAxes: !!d.SizeModule.separateAxes, y: curve(d.SizeModule.y) } : null,
      rotationOverLifetime: d.RotationModule.enabled ? { curve: curve(d.RotationModule.curve) } : null,
      colorOverLifetime: d.ColorModule.enabled ? gradient(d.ColorModule.gradient) : null,
      textureSheet: d.UVModule.enabled ? {
        tilesX: d.UVModule.tilesX, tilesY: d.UVModule.tilesY,
        animationType: d.UVModule.animationType, // 0 whole sheet, 1 single row
        rowIndex: d.UVModule.rowIndex, randomRow: !!d.UVModule.randomRow,
        frameOverTime: curve(d.UVModule.frameOverTime), startFrame: curve(d.UVModule.startFrame),
        cycles: d.UVModule.cycles, flipU: d.UVModule.flipU ?? 0, flipV: d.UVModule.flipV ?? 0,
      } : null,
      limitVelocity: d.ClampVelocityModule.enabled ? {
        magnitude: curve(d.ClampVelocityModule.magnitude),
        separateAxis: !!d.ClampVelocityModule.separateAxis,
        dampen: d.ClampVelocityModule.dampen,
        drag: curve(d.ClampVelocityModule.drag),
      } : null,
      subEmitters: d.SubModule.enabled
        ? d.SubModule.subEmitters.filter((s) => s.emitter?.fileID && s.emitter.fileID !== '0').map((s) => {
          subTargets.add(String(s.emitter.fileID));
          return { system: String(s.emitter.fileID), type: s.type, properties: s.properties };
        })
        : [],
      renderer: r && r.m_Enabled ? {
        mode: r.m_RenderMode, // 0 billboard, 1 stretched
        sortingFudge: r.m_SortingFudge,
        minSize: r.m_MinParticleSize,
        maxSize: r.m_MaxParticleSize,
        lengthScale: r.m_LengthScale,
        velocityScale: r.m_VelocityScale,
        cameraVelocityScale: r.m_CameraVelocityScale,
        pivot: [r.m_Pivot.x, r.m_Pivot.y, r.m_Pivot.z],
        material: r.m_Materials?.[0]?.guid ? material(resolveGuid(r.m_Materials[0].guid), resolveGuid, copyTexture) : null,
      } : null,
    };
    return sys;
  });
  // Point sub-emitters at array indices; a system used as a sub-emitter does not play on its own.
  for (const s of out) for (const se of s.subEmitters) se.system = indexOf.get(se.system);
  systems.forEach(([id], i) => { out[i].isSubEmitter = subTargets.has(id); });
  return { name: path.basename(prefabPath, '.prefab'), systems: out };
}
