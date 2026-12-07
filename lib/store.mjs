import fs from 'node:fs/promises';
import path from 'node:path';

/**
 * Tiny JSON persistence for check history, probe results and local key overrides.
 * Keys live only on this machine (data/ is gitignored).
 */
export class Store {
  constructor(dir) {
    this.dir = dir;
    this.file = path.join(dir, 'state.json');
    this.state = { checks: {}, probes: {}, keys: {}, createdAt: new Date().toISOString() };
    this._timer = null;
    this._writing = Promise.resolve();
  }

  async load() {
    try {
      const parsed = JSON.parse(await fs.readFile(this.file, 'utf8'));
      this.state = {
        ...this.state,
        ...parsed,
        checks: parsed.checks || {},
        probes: parsed.probes || {},
        keys: parsed.keys || {},
      };
    } catch {
      /* first run */
    }
    return this;
  }

  async save() {
    await fs.mkdir(this.dir, { recursive: true });
    const tmp = `${this.file}.tmp`;
    const body = JSON.stringify(this.state, null, 2);
    this._writing = this._writing.then(() => fs.writeFile(tmp, body).then(() => fs.rename(tmp, this.file)));
    return this._writing;
  }

  saveSoon() {
    if (this._timer) clearTimeout(this._timer);
    this._timer = setTimeout(() => {
      this._timer = null;
      this.save().catch(() => {});
    }, 200);
    this._timer.unref?.();
  }

  getCheck(id) {
    return this.state.checks[id] || null;
  }

  setCheck(id, result) {
    const prev = this.state.checks[id];
    const history = Array.isArray(prev?.history) ? prev.history.slice(-47) : [];
    history.push({ t: result.checkedAt, ok: result.status === 'live', ms: result.latencyMs ?? null });
    this.state.checks[id] = { ...result, history };
    this.saveSoon();
    return this.state.checks[id];
  }

  setProbe(providerId, model, result) {
    this.state.probes[`${providerId}::${model}`] = result;
    this.saveSoon();
  }

  keyFor(id) {
    const k = this.state.keys[id];
    return typeof k === 'string' && k.length > 0 ? k : null;
  }

  keySource(id) {
    return this.keyFor(id) ? 'override' : 'config';
  }

  setKey(id, key) {
    if (key) this.state.keys[id] = key;
    else delete this.state.keys[id];
    this.saveSoon();
  }
}
