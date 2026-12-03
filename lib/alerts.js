'use strict';
// Notifications & alerts: one view of everything that needs attention. Each part of the panel adds
// a source (server.js wires them up): a function returning its current problems. Nothing here is
// stored except dismissals (.mcp-data/alerts.json): a dismissed alert stays hidden until it
// happens again (its `at` time is newer than the dismissal) or 30 days pass.
const fs = require('node:fs/promises');
const path = require('node:path');

const LEVELS = { error: 0, warn: 1, info: 2 };
const KEEP_DISMISSED_MS = 30 * 86400000;
const fail = (status, message) => Object.assign(new Error(message), { status });

class Alerts {
  constructor({ dataDir, now = Date.now, cacheMs = 5000 } = {}) {
    this.file = path.join(dataDir, 'alerts.json'); this.now = now; this.cacheMs = cacheMs;
    this.sources = new Map(); this.dismissed = {}; this.cache = null; this.pending = null; this.saving = Promise.resolve();
    this.ready = fs.readFile(this.file, 'utf8').then(text => { const saved = JSON.parse(text); if (saved?.dismissed && typeof saved.dismissed === 'object') this.dismissed = saved.dismissed; }).catch(() => { });
  }
  // fn() -> [{ id, level: 'error'|'warn'|'info', title, detail, at, link, workspace }]
  add(name, fn) { this.sources.set(name, fn); }
  async collect() {
    if (this.cache && this.now() - this.cache.at < this.cacheMs) return this.cache.list;
    if (!this.pending) {
      this.pending = (async () => {
        await this.ready;
        const results = await Promise.allSettled([...this.sources].map(async ([source, fn]) => ((await fn()) || []).map(a => ({ source, ...a, id: `${source}:${a.id}` }))));
        const list = [];
        results.forEach((r, i) => {
          if (r.status === 'fulfilled') list.push(...r.value.filter(a => a && a.title && LEVELS[a.level] !== undefined));
          else list.push({ id: `panel:source-${[...this.sources.keys()][i]}`, source: 'panel', level: 'warn', title: `Could not check ${[...this.sources.keys()][i]}`, detail: String(r.reason?.message || r.reason), at: null, link: null });
        });
        list.sort((a, b) => LEVELS[a.level] - LEVELS[b.level] || (b.at || 0) - (a.at || 0));
        this.cache = { at: this.now(), list };
        return list;
      })().finally(() => { this.pending = null; });
    }
    return this.pending;
  }
  isDismissed(alert) {
    const at = this.dismissed[alert.id];
    return Boolean(at) && (!alert.at || alert.at <= at);
  }
  async view({ workspace = '' } = {}) {
    const all = (await this.collect()).filter(a => !workspace || a.workspace === workspace);
    const active = all.filter(a => !this.isDismissed(a)), dismissed = all.filter(a => this.isDismissed(a));
    return { alerts: active, dismissed, counts: { error: active.filter(a => a.level === 'error').length, warn: active.filter(a => a.level === 'warn').length, info: active.filter(a => a.level === 'info').length }, checkedAt: this.cache?.at || this.now() };
  }
  // For the sidebar badge: errors and warnings that are not dismissed.
  async count() { const v = await this.view(); return v.counts.error + v.counts.warn; }
  save() {
    const cutoff = this.now() - KEEP_DISMISSED_MS;
    for (const [id, at] of Object.entries(this.dismissed)) if (at < cutoff) delete this.dismissed[id];
    const snapshot = JSON.stringify({ dismissed: this.dismissed });
    this.saving = this.saving.catch(() => { }).then(async () => {
      await fs.mkdir(path.dirname(this.file), { recursive: true });
      await fs.writeFile(`${this.file}.tmp`, snapshot);
      await fs.rename(`${this.file}.tmp`, this.file);
    });
    return this.saving;
  }
  async act(body) {
    await this.ready;
    if (body.action === 'dismiss' || body.action === 'restore') {
      const id = String(body.id || '');
      if (!/^[\w.:@/-]{1,200}$/.test(id)) throw fail(400, 'Choose an alert.');
      if (body.action === 'dismiss') this.dismissed[id] = this.now(); else delete this.dismissed[id];
      await this.save();
      return { message: body.action === 'dismiss' ? 'Alert dismissed. It comes back if it happens again.' : 'Alert restored.' };
    }
    if (body.action === 'dismiss-all') {
      for (const a of await this.collect()) if (!this.isDismissed(a) && (!body.workspace || a.workspace === body.workspace)) this.dismissed[a.id] = this.now();
      await this.save();
      return { message: 'All alerts dismissed.' };
    }
    if (body.action === 'refresh') { this.cache = null; return { message: 'Alerts checked again.' }; }
    throw fail(400, 'Unknown alert action.');
  }
}

module.exports = { Alerts };
