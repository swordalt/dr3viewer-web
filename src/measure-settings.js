// Levels index render values. Labels are relative to each slider's maximum.
function createScale(values, legacyMax, defaultLevel = 1) {
  const maxLevel = values.length - 1;
  return {
    maxLevel,
    value: level => values[level],
    label: level => Math.round(100 * values[level] / values[maxLevel]) + '%',
    load(current, legacy) {
      if (Number.isInteger(current)) return Math.max(0, Math.min(current, maxLevel));
      if (!Number.isFinite(legacy)) return defaultLevel;
      if (legacy <= 0) return 0;

      // Reserve level zero for explicitly hidden lines.
      const target = legacy / legacyMax;
      let best = 1;
      for (let i = 2; i <= maxLevel; i++) {
        if (Math.abs(values[i] - target) < Math.abs(values[best] - target)) best = i;
      }
      return best;
    },
  };
}

export const thickness = createScale([0, 0.10, 0.25, 0.35], 10);
export const opacity = createScale([0, 0.25, 0.50, 0.75], 100);
