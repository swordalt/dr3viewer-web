import { AppearMode, isFlick, isTap, NoteKind } from './chart.js';

const GD_MS = 100; // note_judge_range.json[0].G, the default judgement range
const REQUIRED_SPAWN_LEAD_MS = 100;
const PJ_COLOR = [1.0, 0.9, 0.1];

// GlobalSetting defaults
export const DEFAULTS = { noteSpeed: 12, tapSize: 2, flickSize: 3, freeFlickSize: 3, tapAlpha: 3, flickAlpha: 3, freeFlickAlpha: 3 };

// SettingsController "Note Size": the arror size for taps (and multi-taps), directional flicks
// and free flicks. Normal is the GlobalSetting default above.
export const NOTE_SIZES = {
  small: { tapSize: 1, flickSize: 2, freeFlickSize: 2 },
  normal: { tapSize: 2, flickSize: 3, freeFlickSize: 3 },
  large: { tapSize: 3, flickSize: 5, freeFlickSize: 5 },
};

// SettingsController "Note Opacity": every arror kind gets the same alpha, drawn at alpha / 3.
// Multi-tap numerals ignore it (always opaque). The game's Bold (4, i.e. 4/3) is left out: the
// 8-bit sprite vertex colour clamps it to 1, so it looks exactly like Normal.
export const NOTE_OPACITIES = {
  faint: { tapAlpha: 1, flickAlpha: 1, freeFlickAlpha: 1 },
  normal: { tapAlpha: 3, flickAlpha: 3, freeFlickAlpha: 3 },
};

// TheNote.Ready: which arror sprite each kind shows (0 = none).
const ARROR_FOR_KIND = {
  [NoteKind.TAP]: 1, [NoteKind.ExTAP]: 2, [NoteKind.FLICK_LEFT]: 3, [NoteKind.FLICK_RIGHT]: 4,
  [NoteKind.FLICK_UP]: 5, [NoteKind.FLICK_DOWN]: 6, [NoteKind.FLICK]: 7, [NoteKind.MULTI_TAP_2]: 8,
  [NoteKind.MULTI_TAP_3]: 9, [NoteKind.MULTI_TAP_4]: 10,
};

// TheNote._material1.._material6: which tail texture each kind uses (index into manifest.tails).
const TAIL_MATERIAL = {
  [NoteKind.HOLD_END]: 0, [NoteKind.HOLD_CENTER]: 0,
  [NoteKind.SLIDE_CENTER]: 1, [NoteKind.SLIDE_END]: 1,
  [NoteKind.BOOM_CENTER]: 2, [NoteKind.BOOM_END]: 2,
  [NoteKind.HPass_CENTER]: 3, [NoteKind.HPass_END]: 3,
  [NoteKind.LPass_CENTER]: 4, [NoteKind.LPass_END]: 4,
  [NoteKind.MOVER_CENTER]: 5, [NoteKind.MOVER_END]: 5,
};

function decorate(n, settings) {
  // Static per-note draw data (TheNote.Ready).
  n.sortingOrder = isTap(n.kind) ? 3 : isFlick(n.kind) ? 2 : 1;
  n.parentY = isTap(n.kind) ? 0.01 : 0; // NotesUp sits at y = 0.01, NotesDown at 0
  n.alpha = n.tail && n.kind !== NoteKind.BOOM_CENTER && isCenterKind(n.kind) ? 0.01 : 1;
  n.tailMaterial = n.tail ? (TAIL_MATERIAL[n.kind] ?? -1) : -1;
  n.arror = ARROR_FOR_KIND[n.kind] ?? 0;
  if (n.arror) {
    const multi = n.kind >= NoteKind.MULTI_TAP_2 && n.kind <= NoteKind.MULTI_TAP_4;
    let size;
    let alpha;
    if (multi) { size = settings.tapSize; alpha = 1; }
    else if (isTap(n.kind)) { size = settings.tapSize; alpha = settings.tapAlpha / 3; }
    else if (isFlick(n.kind)) { size = settings.flickSize; alpha = settings.flickAlpha / 3; }
    else { size = settings.freeFlickSize; alpha = settings.freeFlickAlpha / 3; }
    // Arror child: local (0,0,-0.3) under a +90° X parent = 0.3 up, then +size*0.6 up in world;
    // localScale = 1 + size*2 on a 0.5-unit sprite, standing upright facing the camera.
    n.arrorOffsetY = 0.3 + size * 0.6;
    n.arrorScale = 1 + size * 2;
    n.arrorAlpha = Math.min(1, alpha);
  }
}

function isCenterKind(k) {
  return k === NoteKind.SLIDE_CENTER || k === NoteKind.HOLD_CENTER || k === NoteKind.BOOM_CENTER ||
    k === NoteKind.HPass_CENTER || k === NoteKind.LPass_CENTER || k === NoteKind.MOVER_CENTER;
}

const judgePlace = {};

export class Playfield {
  constructor(chart, settings = DEFAULTS) {
    this.chart = chart;
    this.settings = { ...settings };
    this.realNoteSpeed = settings.noteSpeed;
    this.lists = [chart.notes, chart.fakeNotes];
    for (const list of this.lists) for (const n of list) decorate(n, this.settings);
    this.created = this.lists.map((l) => new Uint8Array(l.length));
    this.cursors = [0, 0];
    this.active = [];
    this.distance = 0;
    this.now = 0;
    this.beamAlpha = new Float32Array(16);
    this.beamColor = Array.from({ length: 16 }, () => [1, 1, 1]);
    this.camera = { x: 0, y: 9, z: -7, pitch: 30, yaw: 0, roll: 0 };
    this.railAngleZ = 0;
    this.stats = { spawned: 0, active: 0 };
  }

  setNoteSpeed(speed) {
    this.realNoteSpeed = speed;
  }

  /** Changes the arror size / alpha settings (tapSize, flickAlpha, ...) of every note, live. */
  setArrorStyle(style) {
    Object.assign(this.settings, style);
    for (const list of this.lists) for (const n of list) decorate(n, this.settings);
  }

  /** Jump the simulation to `nowMs`: rebuild which notes exist and snap the camera. */
  seek(nowMs) {
    this.now = nowMs;
    this.active.length = 0;
    this.beamAlpha.fill(0);
    for (let li = 0; li < this.lists.length; li++) {
      const list = this.lists[li];
      const created = this.created[li];
      created.fill(0);
      let cursor = 0;
      for (let i = 0; i < list.length; i++) {
        // Anything already judged by now stays gone.
        if (list[i].ms <= nowMs) created[i] = 1;
      }
      while (cursor < list.length && created[cursor]) cursor++;
      this.cursors[li] = cursor;
    }
    this.distance = this.chart.scCurve.evaluate(nowMs);
    this.spawn(nowMs);
    const target = this.cameraTarget(nowMs);
    Object.assign(this.camera, target);
    this.railAngleZ = this.angleTarget(nowMs) ?? 0;
    this.camera.roll = this.railAngleZ;
  }

  cameraTarget(nowMs) {
    if (this.chart.noPos) return { x: this.camera.x, y: this.camera.y, z: this.camera.z };
    const t = nowMs / 1000;
    const h = this.chart.heightCurve.evaluate(t);
    return { x: this.chart.positionCurve.evaluate(t), y: 9 + 18 * h, z: -7 - 14 * h };
  }

  /** TheNote.Update's AddAngel, averaged: the rail leans toward active holds. */
  angleTarget(nowMs) {
    let sum = 0;
    let count = 0;
    for (const n of this.active) {
      if (!n.tail || nowMs < n.parent_ms || nowMs >= n.ms) continue;
      const p = (nowMs - n.parent_ms) / (n.ms - n.parent_ms);
      const a0 = (n.parent_pos + n.parent_width * 0.5 - 8) / 4;
      const a1 = (n.pos + n.width * 0.5 - 8) / 4;
      sum += a0 + (a1 - a0) * p;
      count++;
    }
    return count ? sum / count : null;
  }

  update(nowMs, dt) {
    const backwards = nowMs < this.now - 1;
    if (backwards) {
      this.seek(nowMs);
      return;
    }
    this.now = nowMs;

    // UpdateCentralJudgeLoop under autoplay: release whatever the clock has reached.
    for (let i = this.active.length - 1; i >= 0; i--) {
      const n = this.active[i];
      if (nowMs < n.ms) continue;
      if (isTap(n.kind)) this.lightBeams(n.pos, n.pos + n.width, PJ_COLOR);
      // Judge(): the judgement sprite and hit effect appear at the note's x on the judge line.
      if (this.onJudge) this.onJudge(n, this.place(n, judgePlace).x);
      this.active.splice(i, 1);
    }

    // UpdateRailAngle (EnableUnwrappedRailAngle = true, the default).
    const target = this.angleTarget(nowMs);
    const angle = target === null ? 360 * Math.round(this.railAngleZ / 360) : target;
    const ease = target === null ? 20 : 10;
    this.railAngleZ -= (this.railAngleZ - angle) * ease * dt;
    this.camera.roll = this.railAngleZ;

    // Camera height / sideways mover curves, eased framerate-independently.
    if (!this.chart.noPos) {
      const c = this.cameraTarget(nowMs);
      const tYZ = 1 - Math.exp(-20 * dt);
      const tX = 1 - Math.exp(-30 * dt);
      this.camera.y += (c.y - this.camera.y) * tYZ;
      this.camera.z += (c.z - this.camera.z) * tYZ;
      this.camera.x += (c.x - this.camera.x) * tX;
    }

    // InputManager beam fade.
    for (let i = 0; i < 16; i++) this.beamAlpha[i] = Math.max(0, this.beamAlpha[i] - dt * 6);

    this.distance = this.chart.scCurve.evaluate(nowMs);
    this.spawn(nowMs);
    this.stats.active = this.active.length;
  }

  lightBeams(start, end, color) {
    for (let i = Math.floor(start); i < Math.ceil(end); i++) {
      if (i >= 0 && i < 16) {
        this.beamColor[i] = color;
        this.beamAlpha[i] = 1;
      }
    }
  }

  /** SpawnPendingNotes, without the per-frame budget (it only throttles notes that are early). */
  spawn(nowMs) {
    const distance = this.distance;
    const speed = this.realNoteSpeed;
    for (let li = 0; li < this.lists.length; li++) {
      const list = this.lists[li];
      const created = this.created[li];
      let cursor = this.cursors[li];
      for (let i = cursor; i < list.length; i++) {
        if (created[i]) continue;
        const n = list[i];
        const judgeWindowOpens = n.ms - GD_MS;
        const requiredBy = (n.tail ? Math.min(n.parent_ms, judgeWindowOpens) : judgeWindowOpens) - REQUIRED_SPAWN_LEAD_MS;
        const near = nowMs >= requiredBy ||
          0.01 * ((n.tail ? n.parent_dms : n.dms) - distance) * n.nsc.value * speed < 150 ||
          n.ms - nowMs < 1000 ||
          ((n.nsc.multi || n.mode === AppearMode.Jump) && n.ms - nowMs < 10000);
        if (!near) continue;
        created[i] = 1;
        this.active.push(n);
        this.stats.spawned++;
        if (i === cursor) while (cursor < list.length && created[cursor]) cursor++;
      }
      this.cursors[li] = cursor;
    }
  }

  /** TheNote.LateUpdate: where a live note (and its tail) is this frame. Writes into `out`. */
  place(n, out) {
    const now = this.now;
    const speed = this.realNoteSpeed;
    const nsc = n.drawNsc;
    let z;
    let pz;
    if (nsc.multi) {
      z = n.maxtime > now ? 300 : 0.01 * (n.ms - n.acNSC.evaluate(now)) * speed;
      pz = 0.01 * (n.parent_dms - this.distance); // the original omits the speed factor here
    } else {
      z = 0.01 * (n.dms - this.distance) * nsc.value * speed;
      pz = 0.01 * (n.parent_dms - this.distance) * speed;
    }
    const center = n.center - 8;
    out.x = n.mode === AppearMode.Left ? center - z * 0.2 : n.mode === AppearMode.Right ? center + z * 0.2 : center;
    out.y = n.parentY + (n.tail ? 0 : n.mode === AppearMode.High ? 0.1 + z * 0.1 : 0.1);
    out.z = z;
    out.pz = pz;
    out.depth = 2 * (1 + z / 80); // sprite size y = 1 + z/80, prefab scale y = 2
    return out;
  }
}
