// Copies the sprites the game scene's 3D view uses out of the Unity project and writes
// public/assets/manifest.json with the import settings the renderer needs (size,
// pixels-per-unit, 9-slice border, pivot).
//
// public/assets/ is committed, so the viewer runs and builds without the Unity project.
// This script is only for refreshing those files after the Unity assets change:
//
//   npm run export-assets                          # Unity Assets folder at ../Assets (default)
//   npm run export-assets -- <path/to/Unity/Assets>
//   DR3FP_ASSETS=<path/to/Unity/Assets> npm run export-assets
//
// It only ever reads the Unity Assets folder; nothing in the Unity project is modified.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { extractHud } from './hud-layout.mjs';
import { exportEffect, parseUnityYaml } from './particles.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const unityAssets = path.resolve(process.argv[2] ?? process.env.DR3FP_ASSETS ?? path.join(here, '../../Assets'));
const outDir = path.resolve(here, '../public/assets');

if (!fs.existsSync(path.join(unityAssets, 'Scenes/game.unity'))) {
  console.error(`export-assets: no Unity Assets folder at ${unityAssets} (expected Scenes/game.unity).\n` +
    'Pass the path as an argument or set DR3FP_ASSETS. The committed public/assets/ is left as is.');
  process.exit(1);
}

// --- What the scene references (resolved from game.unity / Onpu.prefab GUIDs, dark side) ---

// TheGameManager.SpriteNotesDark, indexed by NoteKind. 0 is the prefab's default sprite.
const NOTE_SPRITES = {};
NOTE_SPRITES[0] = 'Sprites/Game/notes/note.png';
for (let k = 1; k <= 27; k++) NOTE_SPRITES[k] = `Sprites/Game/notes/note${k}.png`;

// TheGameManager.SpriteArrorDark, indexed the way TheNote.Ready picks them.
const ARROR_SPRITES = {
  1: 'arror01', 2: 'arror02', 3: 'arror13', 4: 'arror14', 5: 'arror15',
  6: 'arror16', 7: 'arror09', 8: 'arror25', 9: 'arror26', 10: 'arror27',
};

// Onpu.prefab _material1Dark.._material6Dark (hold, slide, boom, hpass, lpass, mover).
const TAIL_MATERIALS = ['longnote04', 'longnote07', 'longnote18', 'longnote20', 'longnote22', 'longnote24'];

const WORLD_SPRITES = {
  background: 'Sprites/Game/background.png',
  hanteiline: 'Sprites/Game/hanteiline.png',
  beam: 'Sprites/Game/beam.png',
  hpbar: 'Sprites/Game/hpbar_b.png',
  spectrum: 'Sprites/Game/spectrum.png',
  nebula: 'Sprites/Game/Nebula Aqua-Pink.png',
  white: 'Sprites/Other/white.png',
};

// --- helpers ---

function pngSize(file) {
  const b = fs.readFileSync(file);
  if (b.readUInt32BE(0) !== 0x89504e47) throw new Error(`not a PNG: ${file}`);
  return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
}

function readMeta(file) {
  const meta = fs.readFileSync(file + '.meta', 'utf8');
  const num = (re, d) => { const m = meta.match(re); return m ? parseFloat(m[1]) : d; };
  const vec = (key) => {
    const m = meta.match(new RegExp(`${key}: \\{x: ([-\\d.e]+), y: ([-\\d.e]+)(?:, z: ([-\\d.e]+), w: ([-\\d.e]+))?\\}`));
    return m ? m.slice(1).filter((v) => v !== undefined).map(Number) : null;
  };
  return {
    ppu: num(/spritePixelsToUnits: ([\d.]+)/, 100),
    // Unity order: x=left, y=bottom, z=right, w=top (pixels)
    border: vec('spriteBorder') ?? [0, 0, 0, 0],
    pivot: vec('spritePivot') ?? [0.5, 0.5],
    guid: (meta.match(/^guid: (\w+)/m) || [])[1],
  };
}

let guidIndex = null;
function findByGuid(guid) {
  if (!guidIndex) {
    guidIndex = new Map();
    const walk = (dir) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (e.name.endsWith('.meta')) {
          const g = (fs.readFileSync(p, 'utf8').match(/^guid: (\w+)/m) || [])[1];
          if (g) guidIndex.set(g, p.slice(0, -5));
        }
      }
    };
    walk(unityAssets);
  }
  return guidIndex.get(guid);
}

const manifest = { notes: {}, arrors: {}, tails: [], world: {} };

function exportSprite(relPath, outName) {
  const src = path.join(unityAssets, relPath);
  const meta = readMeta(src);
  const size = pngSize(src);
  const dst = path.join(outDir, outName);
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
  return { file: outName.replace(/\\/g, '/'), ...size, ppu: meta.ppu, border: meta.border, pivot: meta.pivot };
}

for (const [kind, rel] of Object.entries(NOTE_SPRITES)) {
  manifest.notes[kind] = exportSprite(rel, `notes/${path.basename(rel)}`);
}
for (const [idx, name] of Object.entries(ARROR_SPRITES)) {
  manifest.arrors[idx] = exportSprite(`Sprites/Game/notes/arrors/${name}.png`, `arrors/${name}.png`);
}
for (const mat of TAIL_MATERIALS) {
  const matText = fs.readFileSync(path.join(unityAssets, `Sprites/Game/notes/longnotes/${mat}.mat`), 'utf8');
  const guid = matText.match(/_MainTex:\s*\n\s*m_Texture: \{fileID: \d+, guid: (\w+)/)[1];
  const tex = findByGuid(guid);
  if (!tex) throw new Error(`texture for ${mat} not found`);
  manifest.tails.push(exportSprite(path.relative(unityAssets, tex), `tails/${mat}${path.extname(tex)}`));
}
for (const [key, rel] of Object.entries(WORLD_SPRITES)) {
  manifest.world[key] = exportSprite(rel, `world/${key}.png`);
}

// The nebula backdrop is a 4096x4096 PNG (~7.5 MB), most of the viewer's download. Lossless WebP
// keeps every pixel and is about a third smaller. Needs ffmpeg (with libwebp) on the PATH; the
// result is decoded again and compared with the PNG, and the PNG is kept if anything differs.
function losslessWebp(key) {
  const png = path.join(outDir, `world/${key}.png`);
  const webp = path.join(outDir, `world/${key}.webp`);
  const run = (args) => spawnSync('ffmpeg', ['-v', 'error', '-y', ...args], { maxBuffer: 1 << 30 });
  const raw = (file) => run(['-i', file, '-f', 'rawvideo', '-pix_fmt', 'rgba', '-']);
  const enc = run(['-i', png, '-c:v', 'libwebp', '-lossless', '1', '-compression_level', '6', '-q:v', '100', webp]);
  if (enc.error || enc.status !== 0) {
    console.warn(`export-assets: ffmpeg not available or failed; keeping world/${key}.png`);
    return;
  }
  const a = raw(png);
  const b = raw(webp);
  if (a.status !== 0 || b.status !== 0 || !a.stdout.length || !a.stdout.equals(b.stdout)) {
    console.warn(`export-assets: WebP of world/${key}.png is not pixel-identical; keeping the PNG`);
    fs.rmSync(webp, { force: true });
    return;
  }
  fs.rmSync(png);
  manifest.world[key].file = `world/${key}.webp`;
}
losslessWebp('nebula');

// --- HUD: the world-space panels and the combo counter ---
const HUD_CANVASES = ['CanvasSongData', 'CanvasProgramInfo', 'CanvasPause', 'CanvasScoreData', 'CanvasCombo'];
const hud = extractHud(path.join(unityAssets, 'Scenes/game.unity'), HUD_CANVASES, (guid) => {
  const p = findByGuid(guid);
  return p ? path.relative(unityAssets, p).replace(/\\/g, '/') : null;
});
manifest.ui = {};
for (const rel of hud.spritesUsed) {
  if (!rel.toLowerCase().endsWith('.png')) continue;
  manifest.ui[rel] = exportSprite(rel, `ui/${path.basename(rel)}`);
}
fs.writeFileSync(path.join(outDir, 'hud.json'), JSON.stringify(hud.canvases, null, 1));

// --- Hit effects: TheGameManager.prefabEffect, indexed by NoteKind ---
const sceneText = fs.readFileSync(path.join(unityAssets, 'Scenes/game.unity'), 'utf8');
const effectBlock = sceneText.match(/\n {2}prefabEffect:\r?\n((?: {2}- .*\r?\n)+)/)[1];
const effectGuids = [...effectBlock.matchAll(/guid: (\w+)/g)].map((m) => m[1]);
manifest.effects = { byKind: [], prefabs: {} };
const copyEffectTexture = (abs) => exportSprite(path.relative(unityAssets, abs), `effects/tex/${path.basename(abs)}`).file;
for (const guid of effectGuids) {
  const prefab = findByGuid(guid);
  const name = path.basename(prefab, '.prefab');
  if (!manifest.effects.prefabs[name]) {
    const data = exportEffect(prefab, findByGuid, copyEffectTexture);
    const file = `effects/${name}.json`;
    fs.mkdirSync(path.join(outDir, 'effects'), { recursive: true });
    fs.writeFileSync(path.join(outDir, file), JSON.stringify(data));
    manifest.effects.prefabs[name] = file;
  }
  manifest.effects.byKind.push(name);
}

// --- Judgement sprite: HanteiPrefab (Prefabs/Game/SpriteJudge.prefab) and its JudgeImage curves ---
{
  const judgeObjs = parseUnityYaml(path.join(unityAssets, 'Prefabs/Game/SpriteJudge.prefab'));
  const judgeImage = [...judgeObjs.values()].find((o) => o.cls === '114' && o.data.PosyCurve).data;
  const curveKeys = (name) => judgeImage[name].m_Curve.map((k) => [k.time, k.value, k.inSlope, k.outSlope]);
  const sprite = (field) => {
    const rel = path.relative(unityAssets, findByGuid(judgeImage[field].guid));
    return exportSprite(rel, `judge/${path.basename(rel)}`);
  };
  const bigGo = [...judgeObjs].find(([, o]) => o.cls === '1' && o.data.m_Name === 'SpriteBigJudge')[0];
  const bigY = [...judgeObjs.values()].find((o) => o.cls === '4' && String(o.data.m_GameObject.fileID) === bigGo).data.m_LocalPosition.y;
  manifest.judge = {
    sprites: { perfectJ: sprite('sPJ'), perfect: sprite('sPF'), good: sprite('sGD'), miss: sprite('sMS'), fast: sprite('sFA'), slow: sprite('sSL') },
    posY: curveKeys('PosyCurve'),
    alpha: curveKeys('AlphaCurve'),
    bigOffsetY: bigY, // SpriteBigJudge local position y
    lifetime: 0.3,
    sortingOrder: 3,
  };
}

// Util.SpritePlaceholder: the song-info cover when a song has none.
fs.mkdirSync(path.join(outDir, 'ui'), { recursive: true });
fs.copyFileSync(path.join(unityAssets, 'Resources/placeholder.png'), path.join(outDir, 'ui/placeholder.png'));
manifest.placeholderCover = 'ui/placeholder.png';

// --- Note sound effects: Resources/SE/*.rawwav are plain RIFF WAV files (what the game loads) ---
manifest.se = {};
for (const id of ['hit', 'flick']) {
  const dst = path.join(outDir, `se/${id}.wav`);
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(path.join(unityAssets, `Resources/SE/${id}.rawwav`), dst);
  manifest.se[id] = `se/${id}.wav`;
}

fs.writeFileSync(path.join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2));
console.log(`exported ${Object.keys(manifest.notes).length} notes, ${Object.keys(manifest.arrors).length} arrors, ` +
  `${manifest.tails.length} tails, ${Object.keys(manifest.world).length} world sprites, ` +
  `${Object.keys(manifest.ui).length} UI sprites, ${Object.keys(hud.canvases).length} HUD canvases -> ${outDir}`);
