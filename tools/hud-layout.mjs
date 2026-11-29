// Extracts the game scene's HUD canvases from game.unity into a plain JSON tree: RectTransforms,
// Images (sprite, colour, simple/sliced), legacy Texts (font size, alignment, best fit, colour),
// Outline/Shadow effects and CanvasGroup alpha. Colours are the scene's authored values, which are
// the dark-side ones (the SideChanger components only change them for the light side).

import fs from 'node:fs';
import path from 'node:path';

// uGUI script GUIDs (com.unity.ugui package).
const SCRIPT = {
  fe87c0e1cc204ed48ad3b37840f39efc: 'Image',
  '1344c3c82d62a2a41a3576d8abb8e3ea': 'RawImage',
  '5f7201a12d95ffc409449d95f23cf332': 'Text',
  e19747de3f5aca642ab2be37e372fb86: 'Outline',
  cfabb0440166ab443bba8876756fdfa9: 'Shadow',
};

const num = (s) => (s === undefined ? undefined : parseFloat(s));
function vec(s) {
  if (!s) return null;
  const out = {};
  for (const m of s.matchAll(/(\w+): ([-\d.eE]+)/g)) out[m[1]] = parseFloat(m[2]);
  return out;
}
const field = (body, key) => {
  const m = body.match(new RegExp(`^\\s*${key}: (.*)$`, 'm'));
  return m ? m[1].trim() : undefined;
};
const color = (s) => {
  const v = vec(s);
  return v ? [v.r, v.g, v.b, v.a] : [1, 1, 1, 1];
};

/** Unity's YAML-escaped string ("➡\nRESUME" style) to plain text. */
function unityString(s) {
  if (s === undefined) return '';
  if (s.startsWith('"') && s.endsWith('"')) {
    return JSON.parse(s.replace(/\\\\u/g, '\\u').replace(/\\\\n/g, '\\n'));
  }
  if (s.startsWith("'") && s.endsWith("'")) return s.slice(1, -1).replace(/''/g, "'");
  return s;
}

export function extractHud(scenePath, canvasNames, resolveGuid) {
  const text = fs.readFileSync(scenePath, 'utf8');
  const objs = new Map();
  const re = /^--- !u!(\d+) &(\d+).*$/gm;
  let m;
  let last = null;
  while ((m = re.exec(text))) {
    if (last) last.body = text.slice(last.start, m.index);
    last = { cls: m[1], id: m[2], start: re.lastIndex };
    objs.set(m[2], last);
  }
  last.body = text.slice(last.start);

  const goOf = (body) => body.match(/m_GameObject: \{fileID: (\d+)\}/)[1];
  const rects = [...objs.values()].filter((o) => o.cls === '224');
  const spritesUsed = new Set();

  function components(goId) {
    const go = objs.get(goId);
    const out = {};
    for (const cm of go.body.matchAll(/component: \{fileID: (\d+)\}/g)) {
      const c = objs.get(cm[1]);
      if (!c) continue;
      if (c.cls === '225') out.alpha = num(field(c.body, 'm_Alpha'));
      if (c.cls !== '114') continue;
      const g = (c.body.match(/m_Script: \{fileID: \d+, guid: (\w+)/) || [])[1];
      const type = SCRIPT[g];
      if (!type) continue;
      const enabled = field(c.body, 'm_Enabled') === '1';
      if (type === 'Image' || type === 'RawImage') {
        const sg = (c.body.match(/m_(?:Sprite|Texture): \{fileID: \d+(?:, guid: (\w+))?/) || [])[1];
        const sprite = sg ? resolveGuid(sg) : null;
        if (sprite) spritesUsed.add(sprite);
        out.image = { enabled, sprite, color: color(field(c.body, 'm_Color')), type: parseInt(field(c.body, 'm_Type') ?? '0', 10) };
      } else if (type === 'Text') {
        const fg = (c.body.match(/m_Font: \{fileID: \d+(?:, guid: (\w+))?/) || [])[1];
        out.text = {
          enabled,
          text: unityString(field(c.body, 'm_Text')),
          color: color(field(c.body, 'm_Color')),
          font: fg && fg !== '0000000000000000e000000000000000' ? path.basename(resolveGuid(fg) || '') : 'Arial',
          size: num(field(c.body, 'm_FontSize')),
          style: parseInt(field(c.body, 'm_FontStyle'), 10), // 0 normal, 1 bold, 2 italic, 3 bold-italic
          align: parseInt(field(c.body, 'm_Alignment'), 10), // 0..8, upper-left .. lower-right
          bestFit: field(c.body, 'm_BestFit') === '1',
          minSize: num(field(c.body, 'm_MinSize')),
          maxSize: num(field(c.body, 'm_MaxSize')),
          wrap: field(c.body, 'm_HorizontalOverflow') === '0',
          lineSpacing: num(field(c.body, 'm_LineSpacing')),
        };
      } else {
        (out.effects ??= []).push({ type, enabled, color: color(field(c.body, 'm_EffectColor')), dist: vec(field(c.body, 'm_EffectDistance')) });
      }
    }
    return out;
  }

  function node(rt) {
    const goId = goOf(rt.body);
    const go = objs.get(goId);
    const rot = vec(field(rt.body, 'm_LocalRotation'));
    const n = {
      name: field(go.body, 'm_Name'),
      active: field(go.body, 'm_IsActive') === '1',
      anchorMin: vec(field(rt.body, 'm_AnchorMin')),
      anchorMax: vec(field(rt.body, 'm_AnchorMax')),
      anchoredPosition: vec(field(rt.body, 'm_AnchoredPosition')),
      sizeDelta: vec(field(rt.body, 'm_SizeDelta')),
      pivot: vec(field(rt.body, 'm_Pivot')),
      localPosition: vec(field(rt.body, 'm_LocalPosition')),
      rotation: rot,
      scale: vec(field(rt.body, 'm_LocalScale')),
      ...components(goId),
      children: [],
    };
    const kids = rt.body.split('m_Children:')[1]?.split('m_Father')[0] ?? '';
    for (const k of kids.matchAll(/- \{fileID: (\d+)\}/g)) {
      const child = objs.get(k[1]);
      if (child?.cls === '224') n.children.push(node(child));
    }
    return n;
  }

  const canvases = {};
  for (const rt of rects) {
    const name = field(objs.get(goOf(rt.body)).body, 'm_Name');
    if (canvasNames.includes(name) && !field(rt.body, 'm_Father')?.match(/fileID: [1-9]/)) canvases[name] = node(rt);
  }
  return { canvases, spritesUsed: [...spritesUsed] };
}
