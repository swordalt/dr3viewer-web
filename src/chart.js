import { LinearCurve, SmoothCurve, makeNscCurve } from './curve.js';

const f = Math.fround;

export const NoteKind = {
  TAP: 1, ExTAP: 2, HOLD_START: 3, HOLD_END: 4, SLIDE_START: 5, SLIDE_CENTER: 6, SLIDE_END: 7,
  FAKE: 8, FLICK: 9, BOOM: 10, HOLD_CENTER: 11, FAKE_CENTER: 12, FLICK_LEFT: 13, FLICK_RIGHT: 14,
  FLICK_UP: 15, FLICK_DOWN: 16, BOOM_CENTER: 17, BOOM_END: 18, HPass_CENTER: 19, HPass_END: 20,
  LPass_CENTER: 21, LPass_END: 22, MOVER_CENTER: 23, MOVER_END: 24, MULTI_TAP_2: 25,
  MULTI_TAP_3: 26, MULTI_TAP_4: 27, MOVERBOOM_CENTER: 28, MOVERBOOM_END: 29,
};
const K = NoteKind;

export const AppearMode = { None: 0, Left: 1, Right: 2, High: 3, Jump: 4 };

// --- NoteTypeJudge.cs ---
const END = new Set([K.HOLD_END, K.SLIDE_END, K.FAKE, K.BOOM_END, K.HPass_END, K.LPass_END, K.MOVER_END]);
const CENTER = new Set([K.SLIDE_CENTER, K.HOLD_CENTER, K.FAKE_CENTER, K.BOOM_CENTER, K.HPass_CENTER, K.LPass_CENTER, K.MOVER_CENTER]);
const MULTI_TAP = new Set([K.MULTI_TAP_2, K.MULTI_TAP_3, K.MULTI_TAP_4]);
const DIR_FLICK = new Set([K.FLICK_LEFT, K.FLICK_RIGHT, K.FLICK_UP, K.FLICK_DOWN]);
const MOVER = new Set([K.MOVER_CENTER, K.MOVER_END, K.MOVERBOOM_CENTER, K.MOVERBOOM_END]);

export const isEnd = (k) => END.has(k);
export const isCenter = (k) => CENTER.has(k);
export const isTail = (k) => END.has(k) || CENTER.has(k);
export const isMultiTap = (k) => MULTI_TAP.has(k);
export const isTap = (k) => k === K.TAP || k === K.ExTAP || MULTI_TAP.has(k);
export const isFlick = (k) => DIR_FLICK.has(k);
export const isMover = (k) => MOVER.has(k);

// --- NoteSC ---
function parseNsc(str) {
  if (str.includes(':')) {
    const data = str.split(';').map((s) => {
      const parts = s.split(':');
      if (parts.length !== 2) throw new Error(`bad NSC entry "${s}"`);
      return { realValue: f(parseFloat(parts[0])), value: f(parseFloat(parts[1])) };
    });
    return { multi: true, value: 1, data };
  }
  return { multi: false, value: f(parseFloat(str)), data: [] };
}
const commonNsc = () => ({ multi: false, value: 1, data: [] });
const JUMP_NSC = '1:0;0.9:0.31;0.8:0.59;0.7:0.81;0.6:0.95;0.5:1;0.4:0.95;0.3:0.81;0.2:0.59;0.1:0.31;0:0';

function parseMode(s) {
  switch (s.toLowerCase()) {
    case 'l': return AppearMode.Left;
    case 'r': return AppearMode.Right;
    case 'h': return AppearMode.High;
    case 'p': return AppearMode.Jump;
    default: return AppearMode.None;
  }
}

function parseNote(line) {
  // NoteData.Parse: strip '<', drop the final '>', split on '>'.
  const ss = line.replaceAll('<', '').trim();
  const sss = ss.substring(0, ss.length - 1).split('>');
  let kind = parseInt(sss[1], 10);
  if (kind === K.FAKE_CENTER) kind = K.SLIDE_CENTER;
  if (kind === K.FAKE) kind = K.SLIDE_END;
  let nsc = parseNsc(sss[5].trim());
  if (!nsc.multi && nsc.value === 0) nsc = commonNsc();
  const note = {
    id: parseInt(sss[0], 10),
    kind,
    time: f(parseFloat(sss[2])),
    pos: f(parseFloat(sss[3])),
    width: f(parseFloat(sss[4])),
    nsc,
    parent: parseInt(sss[6], 10),
    mode: sss.length > 7 ? parseMode(sss[7].trim()) : AppearMode.None,
    // Mirrors the original exactly, odd as it is: the fake flag is read from field 7.
    isFake: sss.length > 8 ? parseInt(sss[7], 10) === 1 : false,
  };
  if ([note.id, note.kind, note.time, note.pos, note.width, note.parent].some(Number.isNaN)) {
    throw new Error('malformed note');
  }
  return note;
}

export function parseChart(text) {
  const chart = { offset: 0, beat: 1, bpms: [], scs: [], notes: [], fakeNotes: [], noPos: false, ndname: '' };
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line === '' || line === '\r') continue;
    try {
      if (line[0] === '#') {
        const value = (s, prefix) => s.replace(prefix, '').replaceAll(';', '').trim();
        if (line.startsWith('#OFFSET')) chart.offset = f(parseFloat(value(line, '#OFFSET=')));
        else if (line.startsWith('#BEAT')) chart.beat = f(parseFloat(value(line, '#BEAT=')));
        else if (line.startsWith(`#BPM [${chart.bpms.length}]`)) {
          const n = chart.bpms.length;
          chart.bpms.push({
            bpm: f(parseFloat(value(line, `#BPM [${n}]=`))),
            time: f(parseFloat(value(lines[i + 1], `#BPMS[${n}]=`))),
          });
        } else if (line.startsWith(`#SC [${chart.scs.length}]`)) {
          const n = chart.scs.length;
          chart.scs.push({
            sc: f(parseFloat(value(line.trim(), `#SC [${n}]=`))),
            sci: f(parseFloat(value(lines[i + 1].trim(), `#SCI[${n}]=`))),
          });
        } else if (line.startsWith('#NDNAME')) chart.ndname = value(line.trim(), '#NDNAME=');
        else if (line.startsWith('#NOPOS')) chart.noPos = true;
        else if (!/^#(BPM_NUMBER|SCN|SCI\[|BPMS\[)/.test(line)) console.warn('Unknown command:', line);
      } else if (line.startsWith('<')) {
        const note = parseNote(line);
        (note.isFake ? chart.fakeNotes : chart.notes).push(note);
      } else {
        throw new Error('Unknown line');
      }
    } catch (e) {
      throw new Error(`Chart line ${i + 1}: ${e.message}\n${line}`);
    }
  }
  const roundCmp = (a, b) => Math.round(a * 1000 - b * 1000);
  chart.bpms.sort((a, b) => roundCmp(a.time, b.time));
  chart.scs.sort((a, b) => roundCmp(a.sci, b.sci));
  chart.notes.sort((a, b) => a.id - b.id);
  return chart;
}

// --- Timing ---

/** DRBFile.CalculateDRBFileTime (the non-curve build): chart beat position -> milliseconds. */
function makeTimeFn(chart) {
  const segs = chart.bpms.map((b) => ({ start: b.time, end: Infinity, spb: f(60 / b.bpm) }));
  for (let i = 0; i + 1 < segs.length; i++) segs[i].end = segs[i + 1].start;
  const scale = f(1000 * (chart.beat * 4));
  const offsetMs = f(chart.offset * 1000);
  return (time) => {
    let real = 0;
    for (const s of segs) {
      if (time > s.end) real = f(real + f((s.end - s.start) * s.spb));
      else if (time >= s.start) real = f(real + f((time - s.start) * s.spb));
    }
    return f(f(real * scale) + offsetMs);
  };
}

function makeScCurve(chart, T) {
  const scs = chart.scs.length ? chart.scs : [{ sc: 1, sci: 0 }];
  const n = scs.length;
  const SCR = new Array(n + 1);
  SCR[0] = T(scs[0].sci);
  for (let i = 1; i < n; i++) SCR[i] = f(SCR[i - 1] + f((T(scs[i].sci) - T(scs[i - 1].sci)) * scs[i - 1].sc));
  SCR[n] = f(SCR[n - 1] + f((T(10000) - T(scs[n - 1].sci)) * scs[n - 1].sc));
  const keys = [[-10000, -10000]];
  for (let i = 0; i < n; i++) keys.push([T(scs[i].sci), SCR[i]]);
  keys.push([T(10000), SCR[n]]);
  return new LinearCurve(keys);
}

/** TheGameManager.GeneratePositionCurve: sideways camera drift from mover holds. */
function makePositionCurve(notes) {
  const seen = new Set();
  const keys = [[0, 0]];
  let p = 0;
  for (const n of notes) {
    if (!isMover(n.kind)) continue;
    if (!seen.has(n.parent_time)) {
      seen.add(n.parent_time);
      keys.push([n.parent_ms / 1000, p]);
    }
    p += n.pos + n.width * 0.5 - (n.parent_pos + n.parent_width * 0.5);
    keys.push([n.ms / 1000, p]);
  }
  // SortKeyframesByTime: stable sort, then nudge collisions forward by 0.1ms.
  keys.sort((a, b) => a[0] - b[0]);
  for (let i = 1; i < keys.length; i++) {
    if (keys[i][0] <= keys[i - 1][0]) keys[i][0] = keys[i - 1][0] + 0.0001;
  }
  return { curve: new LinearCurve(keys), hasMover: keys.length > 1 };
}

/** TheGameManager.GenerateHeightCurve: lift the camera for notes outside the 16 lanes. */
function makeHeightCurve(notes, enabled) {
  const hgt = new Float64Array(1000);
  if (enabled) {
    const bump = (s, v) => { if (s >= 0 && s < hgt.length) hgt[s] = Math.max(v, hgt[s]); };
    for (const n of notes) {
      const s = Math.trunc(n.ms / 1000);
      if (n.pos < 0) {
        bump(s, n.pos / -16);
        bump(s + 1, n.pos / -16);
        if (n.pos < -8) { bump(s - 1, n.pos / -32); bump(s + 2, n.pos / -32); }
      }
      if (n.pos + n.width > 16) {
        bump(s, (n.pos + n.width - 16) / 16);
        bump(s + 1, (n.pos + n.width - 16) / 16);
        if (n.pos > 24) {
          bump(s - 1, (n.pos + n.width - 16) / 32);
          bump(s + 2, (n.pos + n.width - 16) / 32);
        }
      }
    }
  }
  return new SmoothCurve(Array.from(hgt, (v, i) => [i, v]));
}

function linkParents(list) {
  const indexById = new Map(list.map((n, i) => [n.id, i]));
  for (const n of list) {
    const pi = indexById.get(n.parent);
    if (pi !== undefined) {
      n.parentIndex = pi;
      list[pi].isLast = false;
    } else {
      n.parentIndex = n.parent; // the original keeps the raw id when it is not found
    }
  }
  for (const n of list) {
    if (!isTail(n.kind)) continue;
    const p = list[n.parentIndex];
    if (!p) throw new Error(`note ${n.id}: parent ${n.parent} does not exist`);
    n.parent_time = p.time;
    n.parent_ms = p.ms;
    n.parent_dms = p.dms;
    n.parent_pos = p.pos;
    n.parent_width = p.width;
  }
}

// Integer chart times mark measure boundaries, even across BPM changes.
function makeMeasureLines(notes, timeOf, scCurve) {
  let first = Infinity;
  let last = -Infinity;
  for (const { time } of notes) {
    first = Math.min(first, time);
    last = Math.max(last, time);
  }

  const lines = [];
  for (let measure = Math.floor(first); measure <= Math.ceil(last); measure++) {
    const ms = timeOf(measure);
    lines.push({ ms, distance: scCurve.evaluate(ms) });
  }
  return lines;
}

/**
 * GenerateAttributesOnPlay + the per-note setup TheNote.Ready does, so the renderer only has to
 * evaluate positions each frame.
 */
export function prepareChart(chart) {
  const T = makeTimeFn(chart);
  const scCurve = makeScCurve(chart, T);
  chart.timeOf = T;
  chart.scCurve = scCurve;

  const all = [...chart.notes, ...chart.fakeNotes];
  chart.measureLines = makeMeasureLines(all, T, scCurve);
  for (const n of all) {
    n.ms = T(n.time);
    n.dms = scCurve.evaluate(n.ms);
    n.isLast = true;
    n.parent_time = n.parent_ms = n.parent_dms = n.parent_pos = n.parent_width = 0;
    n.nscSpawnLeadTime = 10000;
    if (n.mode !== AppearMode.Jump && n.nsc.multi && n.nsc.data.length) {
      let first = n.ms;
      for (const d of n.nsc.data) first = Math.min(first, T(f(n.time - d.realValue)));
      n.nscSpawnLeadTime = Math.max(10000, n.ms - first);
    }
  }
  linkParents(chart.notes);
  linkParents(chart.fakeNotes);

  for (const n of all) {
    const tail = isTail(n.kind);
    n.tail = tail;
    n.center = n.pos + n.width * 0.5;
    // TheNote.Ready mutates the shared NoteData: tails lose their NSC, jump notes get the arc.
    let nsc = n.nsc;
    if (tail) nsc = commonNsc();
    if (n.mode === AppearMode.Jump) nsc = parseNsc(JUMP_NSC);
    n.drawNsc = nsc;
    if (nsc.multi) {
      // Unity subtracts chart coordinates as floats before converting to ms.
      const keys = nsc.data
        .map((d) => [T(f(n.time - d.realValue)), T(f(n.time - d.value))]);
      // Motion starts at the first authored key, regardless of chronological order.
      n.maxtime = keys[0][0];
      n.acNSC = makeNscCurve(keys);
    }
  }

  const position = makePositionCurve(chart.notes);
  chart.positionCurve = position.curve;
  chart.heightCurve = makeHeightCurve(chart.notes, !position.hasMover);
  chart.lastNoteTime = all.reduce((m, n) => Math.max(m, n.ms), -1);
  return chart;
}
