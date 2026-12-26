// TheGameManager compares the chart clock (NowTime + 123.4) with each SC.
const LEAD_MS = 123.4;
const FADE_MS = 100;
const TINT_ALPHA = 0.1;

// DOTween OutQuad, starting at the opacity reached by the previous tween.
function sample(change, now, out) {
  const t = Math.min(1, (now - change.start) / FADE_MS);
  const remaining = (1 - t) ** 2;
  out.down = change.targetDown + (change.fromDown - change.targetDown) * remaining;
  out.up = change.targetUp + (change.fromUp - change.targetUp) * remaining;
  return out;
}

export function buildSpeedChanges(chart) {
  const changes = [];
  const state = { down: 0, up: 0 };
  let previous = 1;
  for (const { sci, sc } of chart.scs) {
    const start = chart.timeOf(sci) - LEAD_MS;
    if (!Number.isFinite(start) || !Number.isFinite(sc) || sc === previous) continue;
    if (changes.length) sample(changes[changes.length - 1], start, state);
    changes.push({
      start, fromDown: state.down, fromUp: state.up,
      targetDown: sc < 1 ? TINT_ALPHA : 0,
      targetUp: sc > 1 ? TINT_ALPHA : 0,
    });
    previous = sc;
  }
  return changes;
}

// Both images can be visible during a crossfade. Seek and pause use song time.
export function speedChangeAlpha(changes, now, out = {}) {
  let lo = 0, hi = changes.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (changes[mid].start < now) lo = mid + 1;
    else hi = mid;
  }
  if (lo) return sample(changes[lo - 1], now, out);
  out.down = out.up = 0;
  return out;
}
