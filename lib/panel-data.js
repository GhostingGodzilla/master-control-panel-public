'use strict';
// Export and restore the panel's own state (.mcp-data\*.json). Only known data files are included:
// logs, caches and anything not on the list are never read or written. A restore first writes a
// timestamped safety copy of what it replaces, so a bad restore can be undone by hand.
const fs = require('node:fs/promises');
const path = require('node:path');

const APP = 'master-control-panel';
const VERSION = 1;
// Data the panel owns and can safely back up and put back. Add-ons list theirs in addon.json ("data").
// Deliberately excludes services.json (live PIDs), every log file, and addons.json and setup.json: which
// add-ons run, and from which folders, must be chosen on each PC and never arrive in a backup file.
const FILES = Object.freeze([
  'activity.json', 'alerts.json', 'local-ai.json', 'panel-settings.json', 'pc-apps.json', 'pc-disk.json',
  'pc-hardware.json', 'pc-monitor.json', 'pc-network.json', 'pc-performance.json',
  'pc-specs.json', 'pc-stability.json', 'schedule.json', 'turbo.json'
]);
const NEVER = new Set(['addons.json', 'setup.json', 'services.json']);
const MAX_FILE_BYTES = 8 * 1024 * 1024;
const fail = (status, message) => Object.assign(new Error(message), { status });

// A backup must never restore authority to upload or start queued processing. The original PC's
// DPAPI vault may still contain a valid signing key, so signatures alone do not prevent replay.
function backupValue(name, value) {
  if (name !== 'video-manager.json' || !value || typeof value !== 'object') return value;
  const copy = structuredClone(value);
  copy.realUploads = null;
  copy.paused = true;
  copy.account = { clientConfigured: false, connected: false, scopes: [] };
  for (const media of Object.values(copy.media || {})) {
    if (media && typeof media === 'object') { media.approval = null; media.dryRun = null; }
  }
  for (const job of Array.isArray(copy.jobs) ? copy.jobs : []) {
    if (['upload', 'youtube-thumbnail'].includes(job?.type) && ['running', 'queued', 'blocked'].includes(job.status)) {
      job.status = 'cancelled'; job.message = 'Backup restored: run a new dry run and approve before uploading.';
    }
  }
  return copy;
}

class PanelData {
  constructor({ dataDir, files = [], now = Date.now, beforeWrite, onRestore } = {}) {
    this.files = [...new Set([...FILES, ...files])].filter(name => !NEVER.has(name));
    this.dir = dataDir; this.now = now; this.beforeWrite = beforeWrite; this.onRestore = onRestore;
  }
  // Every known file that exists and parses, as one backup object. Missing, unreadable or oversized
  // files are skipped rather than failing the whole export.
  async export() {
    const files = {};
    for (const name of this.files) {
      try {
        const text = await fs.readFile(path.join(this.dir, name), 'utf8');
        if (text.length > MAX_FILE_BYTES) continue;
        files[name] = backupValue(name, JSON.parse(text));
      } catch { }
    }
    return { app: APP, version: VERSION, exportedAt: this.now(), count: Object.keys(files).length, files };
  }
  // Validate the whole payload first, then write. Nothing is changed unless every file is valid.
  async restore(payload) {
    if (!payload || typeof payload !== 'object' || !payload.files || typeof payload.files !== 'object' || Array.isArray(payload.files)) {
      throw fail(400, 'That file is not a panel backup.');
    }
    const entries = Object.entries(payload.files);
    if (!entries.length) throw fail(400, 'That backup has no data files.');
    for (const name of Object.keys(payload.files)) if (!this.files.includes(name)) throw fail(400, `That backup contains a file the panel does not manage: ${name}.`);
    const parsed = [];
    for (const [name, value] of entries) {
      try {
        const text = JSON.stringify(value);
        if (Buffer.byteLength(text, 'utf8') > MAX_FILE_BYTES) throw new Error('too large');
        parsed.push([name, backupValue(name, JSON.parse(text))]);
      }
      catch { throw fail(400, `The backup's ${name} is not valid data.`); }
    }
    await fs.mkdir(this.dir, { recursive: true });
    const names = parsed.map(([name]) => name);
    // Pause the panel's background writers first: they keep saving their in-memory state, which would
    // otherwise overwrite the restored files (and the safety copy) before the panel is restarted.
    if (this.beforeWrite) await this.beforeWrite(names).catch(() => { });
    const stamp = new Date(this.now()).toISOString().replace(/[:.]/g, '-');
    const backupName = `restore-backup-${stamp}.json`;
    const safety = {};
    for (const name of this.files) {
      try { safety[name] = JSON.parse(await fs.readFile(path.join(this.dir, name), 'utf8')); } catch { }
    }
    if (Object.keys(safety).length) {
      await fs.writeFile(path.join(this.dir, backupName), JSON.stringify({ app: APP, version: VERSION, restoredAt: this.now(), files: safety }));
    }
    for (const [name, value] of parsed) {
      const target = path.join(this.dir, name);
      await fs.writeFile(`${target}.tmp`, JSON.stringify(value));
      await fs.rename(`${target}.tmp`, target);
    }
    if (this.onRestore) await this.onRestore(names).catch(() => { });
    return {
      message: `Restored ${parsed.length} data file${parsed.length === 1 ? '' : 's'}. A copy of what was replaced is in ${backupName}.`,
      files: names, backup: backupName
    };
  }
}

module.exports = { PanelData, FILES };
