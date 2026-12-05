const REFERENCE_PPU = 100; // Canvas.referencePixelsPerUnit default

// Arial's vertical metrics as Unity's legacy Text uses them (ascent / descent per em)
const ASCENT = 0.905;
const DESCENT = 0.212;

let imageObserver = null;
/** Receives (url, done) for every image loadImage starts (done = false) and settles (done = true). */
export function observeImageLoads(fn) {
  imageObserver = fn;
}

export function loadImage(url) {
  const observer = imageObserver;
  observer?.(url, false);
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => { observer?.(url, true); resolve(img); };
    img.onerror = () => { observer?.(url, true); reject(new Error(`failed to load ${url}`)); };
    img.src = url;
  });
}

function rotationZ(q) {
  if (!q) return 0;
  return Math.atan2(2 * (q.w * q.z + q.x * q.y), 1 - 2 * (q.y * q.y + q.z * q.z));
}

/** Indexes the tree by name and adds the runtime state the game drives. */
export function prepareTree(root) {
  const byName = new Map();
  const visit = (n) => {
    if (!byName.has(n.name)) byName.set(n.name, n);
    n.rotZ = rotationZ(n.rotation);
    n.extraScale = 1; // combo bump
    n.offset = { x: 0, y: 0 }; // combo jitter, in canvas units
    n.children.forEach(visit);
  };
  visit(root);
  return byName;
}

/** RectTransform rect of `n` inside a parent whose own rect is `parent` (size + pivot). */
function layout(n, parent) {
  const pw = parent.w;
  const ph = parent.h;
  const w = (n.anchorMax.x - n.anchorMin.x) * pw + n.sizeDelta.x;
  const h = (n.anchorMax.y - n.anchorMin.y) * ph + n.sizeDelta.y;
  // Parent rect in its own local space starts at -pivot * size.
  const ax = -parent.px * pw + (n.anchorMin.x + (n.anchorMax.x - n.anchorMin.x) * n.pivot.x) * pw;
  const ay = -parent.py * ph + (n.anchorMin.y + (n.anchorMax.y - n.anchorMin.y) * n.pivot.y) * ph;
  return {
    x: ax + n.anchoredPosition.x + n.offset.x, // pivot position in parent space (y-up)
    y: ay + n.anchoredPosition.y + n.offset.y,
    w,
    h,
    px: n.pivot.x,
    py: n.pivot.y,
  };
}

const tintCache = new Map();
function tinted(img, color) {
  const [r, g, b] = color;
  if (r === 1 && g === 1 && b === 1) return img;
  const key = `${img.src}|${r.toFixed(3)},${g.toFixed(3)},${b.toFixed(3)}`;
  let c = tintCache.get(key);
  if (!c) {
    c = document.createElement('canvas');
    c.width = img.width;
    c.height = img.height;
    const g2 = c.getContext('2d');
    g2.drawImage(img, 0, 0);
    g2.globalCompositeOperation = 'multiply';
    g2.fillStyle = `rgb(${r * 255},${g * 255},${b * 255})`;
    g2.fillRect(0, 0, c.width, c.height);
    g2.globalCompositeOperation = 'destination-in';
    g2.drawImage(img, 0, 0);
    tintCache.set(key, c);
  }
  return c;
}

function drawSliced(ctx, src, meta, x, y, w, h) {
  // Unity border order: left, bottom, right, top (pixels); in canvas units = px * ref/ppu.
  const k = REFERENCE_PPU / meta.ppu;
  let [bl, bb, br, bt] = meta.border.map((v) => v * k);
  const [sl, sb, sr, st] = meta.border;
  if (bl + br > w) { const s = w / (bl + br); bl *= s; br *= s; }
  if (bb + bt > h) { const s = h / (bb + bt); bb *= s; bt *= s; }
  const SW = src.width;
  const SH = src.height;
  const sx = [0, sl, SW - sr, SW];
  const sy = [0, st, SH - sb, SH]; // image rows are top-down
  const dx = [x, x + bl, x + w - br, x + w];
  const dy = [y, y + bt, y + h - bb, y + h];
  for (let i = 0; i < 3; i++) {
    for (let j = 0; j < 3; j++) {
      const sw = sx[i + 1] - sx[i];
      const sh = sy[j + 1] - sy[j];
      const dw = dx[i + 1] - dx[i];
      const dh = dy[j + 1] - dy[j];
      if (sw > 0 && sh > 0 && dw > 0 && dh > 0) ctx.drawImage(src, sx[i], sy[j], sw, sh, dx[i], dy[j], dw, dh);
    }
  }
}

function cssColor(c, alphaMul = 1) {
  return `rgba(${Math.round(c[0] * 255)},${Math.round(c[1] * 255)},${Math.round(c[2] * 255)},${c[3] * alphaMul})`;
}

function fontString(t, size) {
  const weight = t.style === 1 || t.style === 3 ? 'bold ' : '';
  const italic = t.style === 2 || t.style === 3 ? 'italic ' : '';
  const family = t.font === 'Arial' ? 'Arial, "Liberation Sans", Helvetica, sans-serif' : `"${t.font.replace(/\.(ttf|otf)$/i, '')}", Arial, sans-serif`;
  return `${italic}${weight}${size}px ${family}`;
}

function wrapLines(ctx, text, width, wrap) {
  const paragraphs = text.split('\n');
  if (!wrap || width <= 0) return paragraphs;
  const lines = [];
  for (const p of paragraphs) {
    const words = p.split(' ');
    let line = '';
    for (const word of words) {
      const candidate = line ? `${line} ${word}` : word;
      if (line && ctx.measureText(candidate).width > width) {
        lines.push(line);
        line = word;
      } else line = candidate;
    }
    lines.push(line);
  }
  return lines;
}

// Text layout (font size after best fit, wrapped lines) depends only on the text settings, the
// string and the rect, so it is measured once and reused on every repaint of the same text.
const layoutCache = new Map();
const LAYOUT_CACHE_MAX = 512;
// Measurements change if a font finishes loading after they were taken.
if (typeof document !== 'undefined' && document.fonts) {
  document.fonts.addEventListener('loadingdone', () => layoutCache.clear());
}

function layoutText(ctx, t, rect, lineH) {
  const key = `${t.font}|${t.style}|${t.size}|${t.lineSpacing}|${t.wrap ? 1 : 0}|` +
    `${t.bestFit ? `${t.minSize}-${t.maxSize}` : ''}|${rect.w}|${rect.h}|${t.text}`;
  let hit = layoutCache.get(key);
  if (hit) return hit;
  let size = t.size;
  ctx.font = fontString(t, size);
  let lines = wrapLines(ctx, t.text, rect.w, t.wrap);
  if (t.bestFit) {
    // resizeTextForBestFit: the largest size in [min, max] whose layout fits the rect.
    const min = t.minSize || 10;
    for (size = t.maxSize; size > min; size--) {
      ctx.font = fontString(t, size);
      lines = wrapLines(ctx, t.text, rect.w, t.wrap);
      const widest = Math.max(...lines.map((l) => ctx.measureText(l).width));
      if (widest <= rect.w + 0.01 && lines.length * lineH(size) <= rect.h + 0.01) break;
    }
    ctx.font = fontString(t, size);
    lines = wrapLines(ctx, t.text, rect.w, t.wrap);
  }
  hit = { size, lines, font: fontString(t, size) };
  if (layoutCache.size >= LAYOUT_CACHE_MAX) layoutCache.delete(layoutCache.keys().next().value);
  layoutCache.set(key, hit);
  return hit;
}

function drawText(ctx, t, rect, alphaMul) {
  if (!t.text) return;
  const lineH = (s) => s * (ASCENT + DESCENT) * t.lineSpacing;
  const { size, lines, font } = layoutText(ctx, t, rect, lineH);
  ctx.font = font;
  const hAlign = t.align % 3; // 0 left, 1 center, 2 right
  const vAlign = Math.floor(t.align / 3); // 0 upper, 1 middle, 2 lower
  const blockH = lines.length * lineH(size) - (t.lineSpacing - 1) * size * (ASCENT + DESCENT);
  let top;
  if (vAlign === 0) top = rect.y;
  else if (vAlign === 1) top = rect.y + (rect.h - blockH) / 2;
  else top = rect.y + rect.h - blockH;
  ctx.textAlign = hAlign === 0 ? 'left' : hAlign === 1 ? 'center' : 'right';
  ctx.textBaseline = 'alphabetic';
  const x = hAlign === 0 ? rect.x : hAlign === 1 ? rect.x + rect.w / 2 : rect.x + rect.w;

  const passes = [];
  for (const e of t.effects || []) {
    if (!e.enabled) continue;
    const { x: ex, y: ey } = e.dist;
    const offs = e.type === 'Outline' ? [[ex, ey], [ex, -ey], [-ex, ey], [-ex, -ey]] : [[ex, ey]];
    for (const [ox, oy] of offs) passes.push({ ox, oy: -oy, color: cssColor(e.color, (t.color[3] ?? 1) * alphaMul) });
  }
  passes.push({ ox: 0, oy: 0, color: cssColor(t.color, alphaMul) });
  for (const p of passes) {
    ctx.fillStyle = p.color;
    lines.forEach((line, i) => {
      ctx.fillText(line, x + p.ox, top + i * lineH(size) + ASCENT * size + p.oy);
    });
  }
}

/**
 * Paints `node` (and its subtree) whose layout inside its parent is `rect`. The context is set up
 * so that the parent's local origin is at (0, 0) with y pointing down.
 */
function paint(ctx, node, rect, sprites, alpha) {
  if (!node.active) return;
  const a = alpha * (node.alpha ?? 1);
  if (a <= 0) return;
  ctx.save();
  ctx.translate(rect.x, -rect.y);
  if (node.rotZ) ctx.rotate(-node.rotZ);
  ctx.scale(node.scale.x * node.extraScale, node.scale.y * node.extraScale);
  // This node's rect in its own space, y-down.
  const box = { x: -rect.px * rect.w, y: -(1 - rect.py) * rect.h, w: rect.w, h: rect.h };

  const img = node.image;
  if (img && img.enabled && img.color[3] > 0) {
    const src = img.sprite ? sprites.get(img.sprite) : null;
    ctx.globalAlpha = img.color[3] * a;
    if (img.sprite && !src) {
      // sprite missing: draw nothing
    } else if (!src) {
      ctx.fillStyle = cssColor([...img.color.slice(0, 3), 1]);
      ctx.fillRect(box.x, box.y, box.w, box.h);
    } else {
      const tex = tinted(src.img, img.color);
      if (img.type === 1 && src.meta.border.some((b) => b > 0)) drawSliced(ctx, tex, src.meta, box.x, box.y, box.w, box.h);
      else ctx.drawImage(tex, box.x, box.y, box.w, box.h);
    }
    ctx.globalAlpha = 1;
  }
  if (node.text && node.text.enabled) drawText(ctx, { ...node.text, effects: node.effects }, box, a);

  const own = { w: rect.w, h: rect.h, px: rect.px, py: rect.py };
  for (const c of node.children) paint(ctx, c, layout(c, own), sprites, a);
  ctx.restore();
}

/**
 * Bounds (canvas units, y-up, relative to the root pivot) of everything `root` draws, used to size
 * the texture. Texts that overflow their rect are measured.
 */
export function measureBounds(root, rootRect, ctx, margin = 8) {
  const b = { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity };
  const add = (x, y) => { b.x0 = Math.min(b.x0, x); b.x1 = Math.max(b.x1, x); b.y0 = Math.min(b.y0, y); b.y1 = Math.max(b.y1, y); };
  const visit = (n, rect, ox, oy, s) => {
    if (!n.active) return;
    const cx = ox + rect.x * s;
    const cy = oy + rect.y * s;
    const sx = s * n.scale.x;
    const sy = s * n.scale.y;
    const x0 = cx - rect.px * rect.w * sx;
    const y0 = cy - rect.py * rect.h * sy;
    if (n.image || (n.text && n.text.text)) { add(x0, y0); add(x0 + rect.w * sx, y0 + rect.h * sy); }
    if (n.text && n.text.text) {
      ctx.font = fontString(n.text, n.text.size);
      const tw = Math.max(...n.text.text.split('\n').map((l) => ctx.measureText(l).width)) * sx;
      const th = n.text.size * 1.2 * n.text.text.split('\n').length * sy;
      const midY = y0 + (rect.h * sy) / 2;
      const hA = n.text.align % 3;
      const left = hA === 0 ? x0 : hA === 1 ? x0 + (rect.w * sx - tw) / 2 : x0 + rect.w * sx - tw;
      add(left, midY - th / 2);
      add(left + tw, midY + th / 2);
    }
    const own = { w: rect.w, h: rect.h, px: rect.px, py: rect.py };
    for (const c of n.children) visit(c, layout(c, own), x0 + rect.px * rect.w * sx, y0 + rect.py * rect.h * sy, sx);
  };
  visit({ ...root, scale: { x: 1, y: 1 } }, { ...rootRect, x: 0, y: 0 }, 0, 0, 1);
  return { x0: b.x0 - margin, y0: b.y0 - margin, x1: b.x1 + margin, y1: b.y1 + margin };
}

/** Paints a root canvas into `ctx` covering `bounds` (canvas units) at `pxPerUnit`. */
export function paintCanvas(ctx, root, rootRect, bounds, pxPerUnit, sprites) {
  const { width, height } = ctx.canvas;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, width, height);
  // Root pivot sits at (-x0, y1) in y-down pixel space.
  ctx.setTransform(pxPerUnit, 0, 0, pxPerUnit, -bounds.x0 * pxPerUnit, bounds.y1 * pxPerUnit);
  // The root itself: draw its own graphics/children with its pivot at the origin and no scale
  // (the root's transform is applied in 3D / by the screen-space scaler instead).
  const shell = { ...root, scale: { x: 1, y: 1 }, rotZ: 0 };
  paint(ctx, shell, { x: 0, y: 0, w: rootRect.w, h: rootRect.h, px: rootRect.px, py: rootRect.py }, sprites, 1);
}

/**
 * Paints a single Text node centred in its own canvas (white, so the caller can tint it), for
 * texts that animate on their own (the combo counter). Returns the canvas and its size in units.
 */
export function paintLooseText(canvas, textNode, text, pxPerUnit) {
  const t = { ...textNode.text, text, color: [1, 1, 1, 1] };
  const ctx = canvas.getContext('2d');
  ctx.font = fontString(t, t.size);
  const w = Math.ceil(Math.max(...text.split('\n').map((l) => ctx.measureText(l).width))) + 16;
  const h = Math.ceil(t.size * 1.3 * text.split('\n').length) + 16;
  canvas.width = Math.max(1, Math.ceil(w * pxPerUnit));
  canvas.height = Math.max(1, Math.ceil(h * pxPerUnit));
  ctx.setTransform(pxPerUnit, 0, 0, pxPerUnit, 0, 0);
  ctx.clearRect(0, 0, w, h);
  drawText(ctx, { ...t, align: 4, wrap: false, bestFit: false, effects: textNode.effects }, { x: 0, y: 0, w, h }, 1);
  return { w, h };
}

export { layout };
