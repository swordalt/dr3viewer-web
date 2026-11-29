import { unzipSync, strFromU8 } from 'fflate';

// Extensions in order of preference when a bundle holds more than one candidate.
const AUDIO_EXTS = ['ogg', 'mp3', 'wav', 'opus', 'flac', 'm4a', 'aac', 'webm'];
const IMAGE_EXTS = ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'avif'];

export async function loadBundle(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Could not fetch ${url}: ${res.status}`);
  return readBundle(new Uint8Array(await res.arrayBuffer()), url.split('/').pop());
}

const baseName = (path) => path.split('/').pop();
const extOf = (path) => {
  const name = baseName(path);
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
};
const stem = (path) => {
  const name = baseName(path);
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(0, dot) : name;
};
const nonEmpty = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
const toNumber = (v) => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

/**
 * Reads a chart bundle (.zip). Nothing inside is required by name:
 *  - every .txt (other than info.txt) is a chart, named <tier>.txt or <keyword>.<tier>.txt;
 *  - the audio file is the song, the image file is the illustration;
 *  - manifest.json and/or info.txt, when present, supply metadata and may name the files to use.
 * Whatever manifest.json / info.txt settle is taken from them; only the rest is guessed from the files.
 */
export function readBundle(bytes, name = 'bundle.zip') {
  const files = unzipSync(bytes);
  const paths = Object.keys(files).filter((p) => {
    if (p.endsWith('/')) return false;
    if (/(^|\/)__MACOSX\//.test(p)) return false; // macOS zip resource forks
    return !baseName(p).startsWith('.'); // .DS_Store and friends
  });
  const zipName = name.replace(/\.zip$/i, '');

  const manifestPath = shallowest(paths.filter((p) => baseName(p).toLowerCase() === 'manifest.json'));
  const infoPath = shallowest(paths.filter((p) => baseName(p).toLowerCase() === 'info.txt'));

  // --- metadata: manifest.json first, info.txt for anything it leaves out ---
  let m = {};
  if (manifestPath) {
    try {
      m = JSON.parse(strFromU8(files[manifestPath]));
    } catch (e) {
      throw new Error(`${name}: manifest.json is not valid JSON (${e.message})`);
    }
    if (!m || typeof m !== 'object' || Array.isArray(m)) throw new Error(`${name}: manifest.json is not an object`);
    if (m.version !== undefined && m.version !== 1) {
      console.warn(`${name}: manifest version ${m.version} is newer than this viewer knows (1); reading it as version 1`);
    }
  }
  let info = {};
  if (infoPath) {
    const lines = strFromU8(files[infoPath]).split(/\r?\n/);
    info = { title: nonEmpty(lines[0]), artist: nonEmpty(lines[1]), bpm: toNumber(parseFloat(lines[2])) };
  }

  // Look a manifest path up relative to the manifest's folder, ignoring case and leading "./".
  const base = manifestPath?.includes('/') ? manifestPath.slice(0, manifestPath.lastIndexOf('/') + 1) : '';
  const lower = new Map(paths.map((p) => [p.toLowerCase(), p]));
  const findPath = (rel, field) => {
    if (typeof rel !== 'string' || !rel) return null;
    const clean = rel.replace(/\\/g, '/').replace(/^\.\//, '');
    const hit = lower.get(`${base}${clean}`.toLowerCase()) ?? lower.get(clean.toLowerCase());
    if (!hit) console.warn(`${name}: manifest.json names ${field} "${rel}", which is not in the zip; looking for one instead`);
    return hit ?? null;
  };
  if (Array.isArray(m.files)) {
    const missing = m.files.filter((f) => typeof f === 'string' && !lower.has(`${base}${f}`.toLowerCase()) && !lower.has(f.toLowerCase()));
    if (missing.length) console.warn(`${name}: manifest.json lists files that are not in the zip: ${missing.join(', ')}`);
  }

  // --- charts: the one(s) the manifest names, else every .txt in the zip ---
  const manifestTier = toNumber(m.diff);
  let chartPaths = [];
  if (Array.isArray(m.charts)) {
    chartPaths = m.charts
      .map((c) => (typeof c === 'string' ? { path: findPath(c, 'chart') } : c && typeof c === 'object'
        ? { path: findPath(c.chart ?? c.file ?? c.path, 'chart'), tier: toNumber(c.diff ?? c.tier) }
        : { path: null }))
      .filter((c) => c.path);
  } else if (m.chart) {
    const path = findPath(m.chart, 'chart');
    if (path) chartPaths = [{ path, tier: manifestTier }];
  }
  if (!chartPaths.length) {
    chartPaths = paths.filter((p) => extOf(p) === 'txt' && p !== infoPath && baseName(p).toLowerCase() !== 'info.txt')
      .map((path) => ({ path }));
  }
  if (!chartPaths.length) throw new Error(`${name}: no chart (.txt) inside`);

  let nameKeyword = null;
  const charts = chartPaths.map(({ path, tier }) => {
    const parsed = parseChartName(path);
    nameKeyword ??= parsed.keyword;
    const t = Number.isInteger(tier) && tier >= 0 ? tier : parsed.tier;
    return { tier: t, file: baseName(path), text: strFromU8(files[path]) };
  });
  charts.sort((a, b) => a.tier - b.tier || a.file.localeCompare(b.file));
  // Each chart gets a unique id; the label only names the file when the tier alone is ambiguous.
  const tierCount = new Map();
  for (const c of charts) tierCount.set(c.tier, (tierCount.get(c.tier) ?? 0) + 1);
  for (const c of charts) {
    const unique = tierCount.get(c.tier) === 1;
    c.id = unique ? `${c.tier}` : c.file;
    c.label = unique && c.tier > 0 ? `Tier ${c.tier}` : `${c.tier > 0 ? `Tier ${c.tier}` : 'Tier ?'} (${c.file})`;
  }

  // --- audio and illustration: as named, else whatever audio / image file is inside ---
  const audioPath = (m.audio && findPath(m.audio, 'audio')) || pickFile(paths, AUDIO_EXTS);
  if (!audioPath) throw new Error(`${name}: no audio file inside (${AUDIO_EXTS.join(' / ')})`);
  const coverPath = (m.illustration && findPath(m.illustration, 'illustration')) || pickFile(paths, IMAGE_EXTS);

  const keyword = nonEmpty(m.keyword) ?? nameKeyword ?? zipName;
  return {
    keyword,
    title: nonEmpty(m.title) ?? info.title ?? keyword,
    artist: nonEmpty(m.artist) ?? info.artist ?? '',
    bpm: toNumber(m.bpm) ?? info.bpm ?? null,
    charts,
    audio: files[audioPath],
    cover: coverPath ? new Blob([files[coverPath]]) : null,
  };
}

/** "18.txt" -> tier 18; "song.18.txt" -> keyword "song", tier 18; anything else -> trailing digits, or 0 (unknown). */
function parseChartName(path) {
  const s = stem(path);
  let match = s.match(/^\d+$/);
  if (match) return { keyword: null, tier: parseInt(s, 10) };
  match = s.match(/^(.+)\.(\d+)$/);
  if (match) return { keyword: match[1], tier: parseInt(match[2], 10) };
  match = s.match(/(\d+)$/);
  return { keyword: null, tier: match ? parseInt(match[1], 10) : 0 };
}

/** The best file with one of exts: "base.*" first, then by extension preference, then the shallowest. */
function pickFile(paths, exts) {
  const candidates = paths.filter((p) => exts.includes(extOf(p)));
  const depth = (p) => p.split('/').length;
  candidates.sort((a, b) =>
    (stem(b).toLowerCase() === 'base') - (stem(a).toLowerCase() === 'base') ||
    exts.indexOf(extOf(a)) - exts.indexOf(extOf(b)) ||
    depth(a) - depth(b) ||
    a.localeCompare(b));
  return candidates[0] ?? null;
}

function shallowest(paths) {
  return paths.sort((a, b) => a.split('/').length - b.split('/').length)[0] ?? null;
}
