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


// The viewer renders chart time on the music clock. Keep the requested 100 ms
// visual lead explicit (do not add it again in the scheduler).
export const DEFAULT_FILTER_LEAD_MS = 100;
const CONTROL_RATE = 60;
const KIND_GROUP = new Map([[6, 0], [7, 0], [19, 1], [20, 1], [21, 2], [22, 2]]);

function collectSegments(chart, leadMs) {
  const groups = [[], [], []];
  for (const note of [...(chart.notes ?? []), ...(chart.fakeNotes ?? [])]) {
    const group = KIND_GROUP.get(note.kind);
    if (group === undefined) continue;
    const start = (Number(note.parent_ms) - leadMs) / 1000;
    const end = (Number(note.ms) - leadMs) / 1000;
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

/**
 * Position averaging precedes the Unity frequency curve. ParamEQ retains the
 * reference's 60 Hz smoothing; pass filters retain exact chart boundaries.
 */
export function buildDR3FilterCurves(chart, duration, level = 7, leadMs = DEFAULT_FILTER_LEAD_MS) {
  const normalizedLevel = clamp(Number.isFinite(Number(level)) ? Number(level) : 7, 0, 10);
  const lead = Number.isFinite(Number(leadMs)) ? Number(leadMs) : DEFAULT_FILTER_LEAD_MS;
  duration = Number.isFinite(Number(duration)) ? Math.max(0, Number(duration)) : 0;
  const [eq, hp, lp] = collectSegments(chart, lead);
  const enabled = normalizedLevel >= 1;
  const sweep = makeSweep(enabled ? eq : []);
  let smoothedCenter = 1;
  let smoothedGain = 1;
  const center = [], gainDb = [];
  // Split at every guide boundary. Integrate up to the left limit so a
  // short guide between two 60 Hz ticks still contributes for its duration.
  // Fractional steps preserve the original 1/3 response per complete tick.
  let previousTime = 0;
  for (const time of controlTimes(duration, enabled ? eq : [])) {
    const { before } = sweep.at(time);
    const frames = (time - previousTime) * CONTROL_RATE;
    const alpha = 1 - (1 - 20 / CONTROL_RATE) ** frames;
    smoothedCenter += ((before ?? 0.5) - smoothedCenter) * alpha;
    smoothedGain += ((before === null ? 1 : 1 + 0.15 * normalizedLevel) - smoothedGain) * alpha;
    previousTime = time;
    const frequency = evaluateUnityEQCurve(smoothedCenter);
    const gain = 40 * Math.log10(smoothedGain);
    center.push({ time, before: frequency, value: frequency });
    gainDb.push({ time, before: gain, value: gain });
  }
  return {
    enabled, center: compactLane(center), gainDb: compactLane(gainDb),
    highpass: buildPassLane(enabled ? hp : [], duration, 0),
    lowpass: buildPassLane(enabled ? lp : [], duration, 1),
  };
}

// Seek into an interval using its left-hand end value, never the value
// after the next discontinuity.
export function sampleFilterLane(lane, time) {
  if (time <= lane[0].time) return lane[0].value;
  for (let i = 1; i < lane.length; i++) {
    const a = lane[i - 1], b = lane[i];
    if (time === b.time) return b.value;
    if (time < b.time) return a.value + (b.before - a.value) * (time - a.time) / (b.time - a.time);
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
    if (point.time <= from || point.time > end) continue;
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

export function scheduleDR3FilterCurves(nodes, curves, context, from, when, duration) {
  scheduleLane(nodes.paramEQ.frequency, curves.center, context, from, when, duration, true);
  scheduleLane(nodes.paramEQ.gain, curves.gainDb, context, from, when, duration);
  scheduleLane(nodes.highpass.frequency, curves.highpass, context, from, when, duration, true);
  for (const node of nodes.lowpass) {
    scheduleLane(node.frequency, curves.lowpass, context, from, when, duration, true);
  }
}
