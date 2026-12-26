const EQ_CURVE_KEYS = [
  [0.0, 20, 0],
  [0.1, 41, 310],
  [0.2, 82, 620],
  [0.3, 165, 1250],
  [0.4, 332, 2520.0002],
  [0.5, 669, 5109.9995],
  [0.6, 1354, 10295.001],
  [0.7, 2728, 20540],
  [0.8, 5462, 41655.008],
  [0.9, 11059, 82690],
  [1.0, 22000, 109409.98],
];

const clamp = (value, min, max) => Math.max(min, Math.min(max, value));

/**
 * Evaluate the serialized Unity AnimationCurve with cubic Hermite interpolation.
 * Values and tangents are copied from Assets/game.unity.
 */
export function evaluateUnityEQCurve(position) {
  const x = clamp(Number(position), 0, 1);
  const last = EQ_CURVE_KEYS.length - 1;
  if (x <= 0) return EQ_CURVE_KEYS[0][1];
  if (x >= 1) return EQ_CURVE_KEYS[last][1];

  const index = Math.min(last - 1, Math.floor(x * 10));
  const [x0, y0, m0] = EQ_CURVE_KEYS[index];
  const [x1, y1, m1] = EQ_CURVE_KEYS[index + 1];
  const width = x1 - x0;
  const t = (x - x0) / width;
  const t2 = t * t;
  const t3 = t2 * t;

  return (2 * t3 - 3 * t2 + 1) * y0
    + (t3 - 2 * t2 + t) * width * m0
    + (-2 * t3 + 3 * t2) * y1
    + (t3 - t2) * width * m1;
}

export const DEFAULT_FILTER_LEAD_MS = -25;
const CONTROL_RATE = 60;
const KIND_GROUP = new Map([[6, 0], [7, 0], [19, 1], [20, 1], [21, 2], [22, 2]]);

function collectSegments(chart, leadMs) {
  const groups = [[], [], []];
  for (const note of [...(chart.notes ?? []), ...(chart.fakeNotes ?? [])]) {
    const group = KIND_GROUP.get(note.kind);
    if (group === undefined) continue;
    const advance = group === 0 ? 0 : leadMs;
    const start = (Number(note.parent_ms) - advance) / 1000;
    const end = (Number(note.ms) - advance) / 1000;
    const a = (Number(note.parent_pos) + Number(note.parent_width) * 0.5) / 16;
    const b = (Number(note.pos) + Number(note.width) * 0.5) / 16;
    if (![start, end, a, b].every(Number.isFinite) || end <= start) continue;
    groups[group].push({ start, end, a, b });
  }
  return groups;
}

// Sweep only currently active segments. A left-hand limit at an edge is
// needed to avoid interpolating across a sudden start/end of a guide.
function makeSweep(segments) {
  const events = segments.flatMap(segment => [
    { time: segment.start, segment, add: true },
    { time: segment.end, segment, add: false },
  ]).sort((a, b) => a.time - b.time);
  const active = new Set();
  let cursor = 0;
  function average(time) {
    let sum = 0;
    for (const s of active) sum += s.a + (s.b - s.a) * (time - s.start) / (s.end - s.start);
    return active.size ? sum / active.size : null;
  }
  return {
    at(time) {
      while (cursor < events.length && events[cursor].time < time) {
        const e = events[cursor++];
        if (e.add) active.add(e.segment); else active.delete(e.segment);
      }
      const before = average(time);
      while (cursor < events.length && events[cursor].time === time) {
        const e = events[cursor++];
        if (e.add) active.add(e.segment); else active.delete(e.segment);
      }
      return { before, value: average(time) };
    },
  };
}

function controlTimes(duration, segments = []) {
  const times = new Set([0, duration]);
  for (let i = 1; i / CONTROL_RATE < duration; i++) times.add(i / CONTROL_RATE);
  for (const s of segments) {
    if (s.start > 0 && s.start < duration) times.add(s.start);
    if (s.end > 0 && s.end < duration) times.add(s.end);
  }
  return [...times].sort((a, b) => a - b);
}

function compactLane(lane) {
  return lane.filter((point, i) => {
    if (i === 0 || i === lane.length - 1) return true;
    const prev = lane[i - 1], next = lane[i + 1];
    // Keep both sides of each change, but omit redundant stationary samples.
    return !(prev.value === point.before && point.before === point.value && point.value === next.before);
  });
}

function buildPassLane(segments, duration, idle) {
  const sweep = makeSweep(segments);
  return compactLane(controlTimes(duration, segments).map(time => {
    const { before, value } = sweep.at(time);
    return {
      time,
      before: evaluateUnityEQCurve(before ?? idle),
      value: evaluateUnityEQCurve(value ?? idle),
    };
  }));
}

// Align isolated onsets on the measured mixer grid, keeping guide ends fixed.
function alignHighpassStarts(segments) {
  const blockDuration = 1024 / 48000;
  const phaseOffset = 128 / 48000;
  const ordered = segments.sort((a, b) => a.start - b.start);
  let previousEnd = -Infinity;

  for (let i = 0; i < ordered.length; i++) {
    const segment = ordered[i];
    const nextStart = ordered[i + 1]?.start ?? Infinity;
    const alignedStart = phaseOffset +
      Math.ceil((segment.start - .007 - phaseOffset) / blockDuration) * blockDuration;
    const canAlign = segment.start > 0 &&
      alignedStart > 0 &&
      segment.start > previousEnd &&
      alignedStart > previousEnd &&
      segment.end - segment.start >= blockDuration &&
      segment.end <= nextStart &&
      evaluateUnityEQCurve(segment.a) >= 120;

    if (canAlign) segment.start = alignedStart;
    previousEnd = Math.max(previousEnd, segment.end);
  }
}

function interpolateLane(a, b, time) {
  return a.value + (b.before - a.value) * (time - a.time) / (b.time - a.time);
}

// A sustained cut can settle over 60 ms only if no other edge intervenes.
function findDeepCutTail(lane, startIndex, endTime) {
  const finish = endTime + .060;
  let nextIndex = startIndex + 1;

  while (nextIndex < lane.length && lane[nextIndex].time < finish) {
    const point = lane[nextIndex];
    if (point.before !== point.value || point.value > 25) return null;
    nextIndex++;
  }

  if (nextIndex === lane.length) return null;

  const last = interpolateLane(lane[nextIndex - 1], lane[nextIndex], finish);

  if (last > 25) return null;
  return { finish, last, nextIndex };
}

function buildDeepCutShape(lane, index) {
  const point = lane[index];
  if (point.before < 16000 || point.value > 40) return null;

  const extendedEnd = point.time + .00725;
  const tail = point.value <= 25 && findDeepCutTail(lane, index, extendedEnd);
  const end = tail ? extendedEnd : point.time + .006;
  let nextIndex = index + 1;

  while (nextIndex < lane.length &&
         lane[nextIndex].time < end &&
         lane[nextIndex].before <= 40 &&
         lane[nextIndex].value <= 40) {
    nextIndex++;
  }

  if (nextIndex >= lane.length ||
      lane[nextIndex].time < end ||
      lane[nextIndex].before > 40) {
    return null;
  }

  const target = interpolateLane(lane[nextIndex - 1], lane[nextIndex], end);
  const points = [{ time: point.time, before: point.before, value: point.before }];
  const floor = tail ? 1.5 * target : target;
  const hold = tail ? .00325 : .002;

  for (let step = 0; step <= 32; step++) {
    const glide = point.before * (target / point.before) ** (step / 32);
    const value = tail ? Math.max(floor, glide) : glide;
    const time = step === 32 ? end : point.time + hold + .004 * step / 32;
    points.push({ time, before: value, value });
  }

  if (tail) {
    const span = tail.finish - end;
    while (nextIndex < tail.nextIndex) {
      const time = lane[nextIndex].time;
      if (time > end) {
        const value = lane[nextIndex].value *
          (1 + .5 * (tail.finish - time) / span);
        points.push({ time, before: value, value });
      }
      nextIndex++;
    }

    if (lane[nextIndex].time > tail.finish) {
      points.push({ time: tail.finish, before: tail.last, value: tail.last });
    }
  }

  if (!tail && lane[nextIndex].time === end) points.pop();
  return { points, nextIndex };
}

function shapeDeepCuts(lane) {
  const result = [];

  for (let i = 0; i < lane.length; i++) {
    const shape = buildDeepCutShape(lane, i);
    if (!shape) {
      result.push(lane[i]);
      continue;
    }

    for (const point of shape.points) result.push(point);
    i = shape.nextIndex - 1;
  }

  return result;
}

// Sample the guide on the song clock, then shift the output for calibration.
function buildPeakLanes(segments, duration, level, lead) {
  const sweep = makeSweep(segments);
  let smoothedCenter = 1;
  let smoothedGain = 1;
  const center = [], gainDb = [];
  const dt = 1 / CONTROL_RATE;
  const shift = lead / 1000;
  if (shift < 0) {
    center.push({ time: 0, before: 22000, value: 22000 });
    gainDb.push({ time: 0, before: 0, value: 0 });
  }
  const lastFrame = Math.ceil((duration + Math.min(shift, duration)) * CONTROL_RATE);
  let active = false;
  for (let frame = 0; frame <= lastFrame; frame++) {
    const tick = frame / CONTROL_RATE;
    const time = tick - shift;
    const position = sweep.at(tick).value;
    const targetGain = position === null ? 1 : 1 + 0.15 * level;
    smoothedCenter += ((position ?? 0.5) - smoothedCenter) * 20 * dt;
    smoothedGain += (targetGain - smoothedGain) * 20 * dt;
    const frequency = evaluateUnityEQCurve(smoothedCenter);
    const gain = 40 * Math.log10(smoothedGain);
    const onset = !active && position !== null;
    center.push({ time, before: onset ? (center.at(-1)?.value ?? frequency) : frequency, value: frequency });
    gainDb.push({ time, before: onset ? (gainDb.at(-1)?.value ?? 0) : gain, value: gain });
    active = position !== null;
  }
  return { center: compactLane(center), gainDb: compactLane(gainDb) };
}

/**
 * Average positions before applying the Unity curve. Model a 60 fps run
 * for EQ. HPFreq and LPFreq are assigned directly at guide boundaries.
 * Only the sub-bass plunge retains the measured transient protection.
 */
export function buildDR3FilterCurves(chart, duration, level = 7, leadMs = DEFAULT_FILTER_LEAD_MS) {
  const normalizedLevel = clamp(Number.isFinite(Number(level)) ? Number(level) : 7, 0, 10);
  const lead = Number.isFinite(Number(leadMs)) ? Number(leadMs) : DEFAULT_FILTER_LEAD_MS;
  duration = Number.isFinite(Number(duration)) ? Math.max(0, Number(duration)) : 0;
  const [eq, hp, lp] = collectSegments(chart, lead);
  const enabled = normalizedLevel >= 1;
  if (enabled) alignHighpassStarts(hp);
  const { center, gainDb } = buildPeakLanes(enabled ? eq : [], duration, normalizedLevel, lead);
  const lowpass = buildPassLane(enabled ? lp : [], duration, 1);
  return {
    enabled, center, gainDb,
    highpass: buildPassLane(enabled ? hp : [], duration, 0),
    lowpass: shapeDeepCuts(lowpass),
  };
}

// Seek into an interval using its left-hand end value, never the value
// after the next discontinuity.
export function sampleFilterLane(lane, time) {
  if (time <= lane[0].time) return lane[0].value;
  for (let i = 1; i < lane.length; i++) {
    const a = lane[i - 1], b = lane[i];
    if (time === b.time) return b.value;
    if (time < b.time) return interpolateLane(a, b, time);
  }
  return lane[lane.length - 1].value;
}

function scheduleLane(param, lane, context, from, when, duration, frequency = false) {
  // Clear the whole previous timeline, including a ramp spanning a seek.
  param.cancelScheduledValues(0);
  const map = value => frequency ? clamp(value, 0, context.sampleRate * 0.5) : value;
  const initial = map(sampleFilterLane(lane, from));
  param.setValueAtTime(initial, when);
  let previous = initial;
  let previousTime = when;
  const end = from + duration;
  const oneSample = 1 / context.sampleRate;
  for (const point of lane) {
    if (point.time <= from) continue;
    if (point.time > end) {
      const final = map(sampleFilterLane(lane, end));
      if (end > from && final !== previous) param.linearRampToValueAtTime(final, when + duration);
      break;
    }
    const at = when + point.time - from;
    const before = map(point.before), value = map(point.value);
    const jumps = Math.abs(before - value) > 1e-6;
    if (before !== previous) {
      // End a moving sweep immediately before the discontinuity.
      const rampEnd = jumps ? Math.max(previousTime, at - oneSample) : at;
      if (rampEnd > previousTime) param.linearRampToValueAtTime(before, rampEnd);
    } else {
      // Anchor stationary sections so the next ramp cannot start too early.
      param.setValueAtTime(before, jumps ? Math.max(previousTime, at - oneSample) : at);
    }
    if (jumps) param.setValueAtTime(value, at);
    previous = value;
    previousTime = at;
  }
}

export function scheduleDR3FilterCurves(params, curves, context, from, when, duration) {
  scheduleLane(params.get('center'), curves.center, context, from, when, duration, true);
  scheduleLane(params.get('gainDb'), curves.gainDb, context, from, when, duration);
  scheduleLane(params.get('highpass'), curves.highpass, context, from, when, duration, true);
  scheduleLane(params.get('frequency'), curves.lowpass, context, from, when, duration, true);
}
