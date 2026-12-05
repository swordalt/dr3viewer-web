import { observeImageLoads } from './ui-canvas.js';

/**
 * The startup log under the "Loading…" overlay: one line per loading step (pending / done /
 * failed), the image currently downloading, and a running file count. Also mirrored to the console.
 */
export class LoadLog {
  constructor(el) {
    this.el = el;
    this.steps = [];
    this.files = { started: 0, done: 0, current: [] };
    this.t0 = performance.now();
    this.frame = 0;
    observeImageLoads((url, done) => {
      const f = this.files;
      if (done) {
        f.done++;
        f.current = f.current.filter((u) => u !== url);
      } else {
        f.started++;
        f.current.push(url);
      }
      this.render();
    });
    this.el.hidden = false;
  }

  /** Shows `label` as pending until `promise` settles; returns the promise's result. */
  async step(label, promise) {
    const s = { label, state: 'pending', ms: 0 };
    this.steps.push(s);
    this.render();
    const t = performance.now();
    try {
      const result = await promise;
      s.state = 'done';
      return result;
    } catch (e) {
      s.state = 'failed';
      throw e;
    } finally {
      s.ms = performance.now() - t;
      console.info(`[load] ${label}: ${s.state} in ${s.ms.toFixed(0)} ms`);
      this.render();
    }
  }

  /** Loading is over: stop counting images and clear the log. */
  finish() {
    observeImageLoads(null);
    console.info(`[load] ready in ${(performance.now() - this.t0).toFixed(0)} ms`);
    cancelAnimationFrame(this.frame);
    this.frame = 0;
    this.el.hidden = true;
    this.el.textContent = '';
  }

  /** Batches DOM updates to one per animation frame. */
  render() {
    if (this.frame) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      const icon = { pending: '…', done: '✓', failed: '✗' };
      const lines = this.steps.map((s) => `${icon[s.state]} ${s.label}${s.state === 'done' ? `  ${s.ms.toFixed(0)} ms` : ''}`);
      const f = this.files;
      if (f.started) {
        const name = f.current.length ? `  ${decodeURI(f.current[0]).replace(/^.*?assets\//, '')}` : '';
        lines.push('', `images ${f.done}/${f.started}${name}`);
      }
      this.el.textContent = lines.join('\n');
    });
  }
}
