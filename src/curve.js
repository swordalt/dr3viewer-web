const f = Math.fround;

function findSegment(times, t) {
  // Index i such that times[i] <= t < times[i + 1]; callers have already clamped t.
  let lo = 0;
  let hi = times.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (times[mid] <= t) lo = mid;
    else hi = mid;
  }
  return lo;
}

/**
 * A curve whose keys all went through Util.LinearKeyframe: every tangent is the slope of its
 * segment, so Unity's Hermite evaluation reduces exactly to linear interpolation. Outside the key
 * range it clamps, like Unity's default WrapMode.ClampForever.
 */
export class LinearCurve {
  /** @param {Array<[number, number]>} keys [time, value] pairs, already in time order */
  constructor(keys) {
    this.times = Float64Array.from(keys, (k) => f(k[0]));
    this.values = Float64Array.from(keys, (k) => f(k[1]));
  }

  evaluate(t) {
    const { times, values } = this;
    const n = times.length;
    if (n === 0) return 0;
    if (n === 1 || t <= times[0]) return values[0];
    if (t >= times[n - 1]) return values[n - 1];
    const i = findSegment(times, t);
    const dt = times[i + 1] - times[i];
    if (dt <= 0) return values[i];
    return f(values[i] + ((values[i + 1] - values[i]) * (t - times[i])) / dt);
  }
}

/**
 * Compute tangents in authored order before sorting keys by time.
 * Ordered segments therefore stay linear, but a reordered pair can curve.
 */
export function makeNscCurve(keys) {
  if (keys.every(([t], i) => !i || t > keys[i - 1][0])) return new LinearCurve(keys);
  return new ReorderedNscCurve(keys);
}

class ReorderedNscCurve extends LinearCurve {
  constructor(keys) {
    const points = keys.map(([time, value]) => ({ time, value, incoming: 0, outgoing: 0 }));
    for (let i = 1; i < points.length; i++) {
      const a = points[i - 1], b = points[i];
      const dt = b.time - a.time;
      a.outgoing = b.incoming = dt === 0 ? 0 : (b.value - a.value) / dt;
    }
    points.sort((a, b) => a.time - b.time);
    super(points.map(p => [p.time, p.value]));
    this.incoming = Float64Array.from(points, p => p.incoming);
    this.outgoing = Float64Array.from(points, p => p.outgoing);
  }

  evaluate(t) {
    const { times, values } = this;
    const last = times.length - 1;
    if (t <= times[0]) return values[0];
    if (t >= times[last]) return values[last];
    const i = findSegment(times, t);
    const dt = times[i + 1] - times[i];
    const u = (t - times[i]) / dt;
    const v = 1 - u;
    // Cubic Hermite interpolation with the original outgoing/incoming slopes.
    return f(values[i] * v * v * (1 + 2 * u) + values[i + 1] * u * u * (1 + 2 * v)
      + dt * u * v * (v * this.outgoing[i] - u * this.incoming[i + 1]));
  }
}

/**
 * The camera height curve. The game fills an empty AnimationCurve with AddKey(i, HgtList[i]) for
 * i = 0..999, in ascending order. That AddKey overload ("smooth tangents") runs
 * RecalculateSplineSlope on the key it just inserted and on nothing else, and an inserted key is
 * always the last one at that point — so every key's in/out slope is the backward difference to the
 * key before it, the first key (alone when added) keeps slope 0, and no key is revisited when its
 * successor arrives. The result is a curve that overshoots after every rise and dips below zero
 * after every fall, which is what makes the camera swing past its target when notes leave the lanes.
 */
export class SmoothCurve {
  constructor(keys) {
    this.times = Float64Array.from(keys, (k) => f(k[0]));
    this.values = Float64Array.from(keys, (k) => f(k[1]));
    const n = keys.length;
    this.tangents = new Float64Array(n);
    for (let i = 1; i < n; i++) {
      this.tangents[i] = f((this.values[i] - this.values[i - 1]) / (this.times[i] - this.times[i - 1]));
    }
  }

  evaluate(t) {
    const { times, values, tangents } = this;
    const n = times.length;
    if (n === 0) return 0;
    if (n === 1 || t <= times[0]) return values[0];
    if (t >= times[n - 1]) return values[n - 1];
    const i = findSegment(times, t);
    const dt = times[i + 1] - times[i];
    const s = (t - times[i]) / dt;
    const s2 = s * s;
    const s3 = s2 * s;
    return (
      (2 * s3 - 3 * s2 + 1) * values[i] +
      (s3 - 2 * s2 + s) * dt * tangents[i] +
      (-2 * s3 + 3 * s2) * values[i + 1] +
      (s3 - s2) * dt * tangents[i + 1]
    );
  }
}
