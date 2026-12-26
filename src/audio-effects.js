/**
 * Owns a serial chain of Web Audio effects.
 *
 * Nodes registered with this rack are owned by the rack. Do not connect
 * them independently or share them with another audio graph.
 */
export class AudioEffectRack {
  constructor(context) {
    this.context = context;
    this.input = context.createGain();
    this.output = context.createGain();
    this.effects = new Map();
    this.rebuild();
  }

  add(id, node, { enabled = true } = {}) {
    if (typeof id !== 'string' || !id.trim()) {
      throw new TypeError('Effect id must be a non-empty string.');
    }
    if (!node || typeof node.connect !== 'function' || node.context !== this.context) {
      throw new TypeError('Effect must be an AudioNode from this AudioContext.');
    }
    if (this.effects.has(id)) {
      throw new Error(`Effect "${id}" is already registered.`);
    }

    this.effects.set(id, { node, enabled: Boolean(enabled) });
    this.rebuild();
    return node;
  }

  remove(id) {
    this.getEntry(id).node.disconnect();
    this.effects.delete(id);
    this.rebuild();
  }

  setEnabled(id, enabled) {
    const entry = this.getEntry(id);
    enabled = Boolean(enabled);
    if (entry.enabled === enabled) return;
    entry.enabled = enabled;
    this.rebuild();
  }

  isEnabled(id) {
    return this.getEntry(id).enabled;
  }

  getEntry(id) {
    const entry = this.effects.get(id);
    if (!entry) throw new Error(`Unknown audio effect: "${id}".`);
    return entry;
  }

  rebuild() {
    this.input.disconnect();
    // The output belongs to the external graph; keep its connections on rebuild.
    for (const { node } of this.effects.values()) node.disconnect();

    let previous = this.input;
    for (const { node, enabled } of this.effects.values()) {
      if (!enabled) continue;
      previous.connect(node);
      previous = node;
    }
    previous.connect(this.output);
  }
}
