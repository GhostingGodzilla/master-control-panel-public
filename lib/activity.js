'use strict';
// The Activity timeline: one list of what the panel did and when (starts, stops, updates, fixes,
// backups, scheduled tasks). Other modules call record(); the newest 1000 entries are kept in
// .mcp-data/activity.json. Saving is batched, so a burst of entries is one write.
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { redact } = require('./log-format');

const LIMIT = 1000;
const LEVELS = ['info', 'ok', 'warn', 'error'];
const SOURCES = Object.freeze({
  panel: 'Panel', services: 'Services', pc: 'My PC', turbo: 'Turbo', repos: 'GitLab & repos', daily: 'Daily Hub', schedule: 'Scheduled tasks', ai: 'Local AI'
});

class ActivityLog {
  constructor({ dataDir, now = Date.now, limit = LIMIT, delay = 1000 } = {}) {
    this.file = path.join(dataDir, 'activity.json'); this.now = now; this.limit = limit; this.delay = delay;
    this.sources = { ...SOURCES }; this.entries = []; this.timer = null; this.saving = Promise.resolve();
    this.ready = fs.readFile(this.file, 'utf8').then(text => {
      const saved = JSON.parse(text);
      if (Array.isArray(saved.entries)) this.entries = [...saved.entries.filter(e => e && typeof e.text === 'string'), ...this.entries].slice(0, this.limit);
    }).catch(() => { });
  }
  // Each add-on is its own source, so entries it wrote stay readable after it is switched off.
  addSource(id, name) { this.sources[id] = name; }
  // source: a key of this.sources; level: info | ok | warn | error; link: an in-panel path such as /pc/updates.
  record({ source = 'panel', text, level = 'info', link = null } = {}) {
    const clean = redact(String(text ?? '')).replace(/\s+/g, ' ').trim().slice(0, 500);
    if (!clean) return null;
    const entry = { id: crypto.randomUUID(), at: this.now(), source: Object.hasOwn(this.sources, source) ? source : 'panel', level: LEVELS.includes(level) ? level : 'info', text: clean, link: typeof link === 'string' && link.startsWith('/') ? link : null };
    this.entries.unshift(entry);
    if (this.entries.length > this.limit) this.entries.length = this.limit;
    this.schedule();
    return entry;
  }
  schedule() {
    if (this.timer) return;
    this.timer = setTimeout(() => { this.timer = null; this.flush().catch(() => { }); }, this.delay);
    this.timer.unref?.();
  }
  flush() {
    clearTimeout(this.timer); this.timer = null;
    const snapshot = JSON.stringify({ entries: this.entries });
    this.saving = this.saving.catch(() => { }).then(async () => {
      await fs.mkdir(path.dirname(this.file), { recursive: true });
      await fs.writeFile(`${this.file}.tmp`, snapshot);
      await fs.rename(`${this.file}.tmp`, this.file);
    });
    return this.saving;
  }
  async view({ source = '', level = '', q = '', limit = 200, since = 0 } = {}) {
    await this.ready;
    const text = String(q || '').trim().toLowerCase();
    const list = this.entries.filter(e => (!source || e.source === source) && (!level || e.level === level) && (!since || e.at >= since) && (!text || e.text.toLowerCase().includes(text)));
    return { entries: list.slice(0, Math.max(1, Math.min(1000, Number(limit) || 200))), total: list.length, sources: this.sources };
  }
}

module.exports = { ActivityLog, SOURCES };
