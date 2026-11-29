import { unzipSync, strFromU8 } from 'fflate';

const AUDIO_NAMES = ['base.ogg', 'base.mp3', 'base.wav'];
const COVER_NAMES = ['base.png', 'base.jpg', 'base.jpeg'];

export async function loadBundle(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Could not fetch ${url}: ${res.status}`);
  return readBundle(new Uint8Array(await res.arrayBuffer()), url.split('/').pop());
}

export function readBundle(bytes, name = 'bundle.zip') {
  const files = unzipSync(bytes);
  const paths = Object.keys(files).filter((p) => !p.endsWith('/'));
  const manifestPath = paths.find((p) => p.split('/').pop().toLowerCase() === 'manifest.json');
  return manifestPath ? readManifestBundle(files, paths, manifestPath, name) : readFolderBundle(files, paths, name);
}

function readManifestBundle(files, paths, manifestPath, name) {
  let m;
  try {
    m = JSON.parse(strFromU8(files[manifestPath]));
  } catch (e) {
    throw new Error(`${name}: manifest.json is not valid JSON (${e.message})`);
  }
  if (!m || typeof m !== 'object') throw new Error(`${name}: manifest.json is not an object`);
  if (m.version !== undefined && m.version !== 1) {
    console.warn(`${name}: manifest version ${m.version} is newer than this viewer knows (1); reading it as version 1`);
  }

  // Look a manifest path up relative to the manifest's folder, ignoring case and leading "./".
  const base = manifestPath.includes('/') ? manifestPath.slice(0, manifestPath.lastIndexOf('/') + 1) : '';
  const lower = new Map(paths.map((p) => [p.toLowerCase(), p]));
  const find = (rel) => {
    if (typeof rel !== 'string' || !rel) return null;
    const clean = rel.replace(/\\/g, '/').replace(/^\.\//, '');
    const hit = lower.get(`${base}${clean}`.toLowerCase()) ?? lower.get(clean.toLowerCase());
    return hit ? files[hit] : null;
  };
  const need = (field) => {
    if (typeof m[field] !== 'string' || !m[field]) throw new Error(`${name}: manifest.json has no "${field}" file`);
    const data = find(m[field]);
    if (!data) throw new Error(`${name}: manifest.json names ${field} "${m[field]}", which is not in the zip`);
    return data;
  };

  const chartText = strFromU8(need('chart'));
  const audio = need('audio');
  let cover = null;
  if (m.illustration) {
    const data = find(m.illustration);
    if (data) cover = new Blob([data]);
    else console.warn(`${name}: manifest.json names illustration "${m.illustration}", which is not in the zip`);
  }
  if (Array.isArray(m.files)) {
    const missing = m.files.filter((f) => !find(f));
    if (missing.length) console.warn(`${name}: manifest.json lists files that are not in the zip: ${missing.join(', ')}`);
  }

  // The tier is "diff"; fall back to the chart's file name ("18.txt" -> 18), then to unknown (0).
  const diff = Number(m.diff);
  const fromName = parseInt(m.chart.split('/').pop(), 10);
  const tier = Number.isInteger(diff) && diff >= 0 ? diff : Number.isInteger(fromName) ? fromName : 0;

  const keyword = typeof m.keyword === 'string' && m.keyword ? m.keyword : name.replace(/\.zip$/i, '');
  return {
    keyword,
    title: typeof m.title === 'string' && m.title.trim() ? m.title.trim() : keyword,
    artist: typeof m.artist === 'string' ? m.artist.trim() : '',
    bpm: Number.isFinite(Number(m.bpm)) ? Number(m.bpm) : null,
    charts: [{ tier, text: chartText }],
    audio,
    cover,
  };
}

function readFolderBundle(files, paths, name) {
  // Bundles may wrap everything in a single folder; index by bare file name.
  const byName = new Map();
  for (const path of paths) byName.set(path.split('/').pop().toLowerCase(), files[path]);

  const charts = [];
  for (const [file, data] of byName) {
    const m = file.match(/^(\d+)\.txt$/);
    if (m) charts.push({ tier: parseInt(m[1], 10), text: strFromU8(data) });
  }
  if (!charts.length) throw new Error(`${name}: no manifest.json and no <tier>.txt chart inside`);
  charts.sort((a, b) => a.tier - b.tier);

  const audioName = AUDIO_NAMES.find((n) => byName.has(n));
  if (!audioName) throw new Error(`${name}: no base.ogg / base.mp3 / base.wav inside`);
  const coverName = COVER_NAMES.find((n) => byName.has(n));

  let title = name.replace(/\.zip$/i, '');
  let artist = '';
  let bpm = null;
  if (byName.has('info.txt')) {
    const lines = strFromU8(byName.get('info.txt')).split(/\r?\n/);
    title = lines[0]?.trim() || title;
    artist = lines[1]?.trim() || '';
    bpm = Number.isFinite(parseFloat(lines[2])) ? parseFloat(lines[2]) : null;
  }

  return {
    keyword: name.replace(/\.zip$/i, ''),
    title,
    artist,
    bpm,
    charts,
    audio: byName.get(audioName),
    cover: coverName ? new Blob([byName.get(coverName)]) : null,
  };
}
