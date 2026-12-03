'use strict';
// My PC → Disk space:
//  - Drives: size and free space of every drive letter (fs.statfs, instant).
//  - Find big folders: walks one folder or a whole drive in the background and keeps every folder of
//    50 MB or more, so the page can open them one level at a time without walking again, plus the 30
//    largest files. Only reads. The newest 6 scans are saved in .mcp-data/pc-disk.json.
//  - Clean up: caches that Windows and programs rebuild by themselves, with their size first. Clearing
//    deletes only files older than a day (a week for temporary files), skips files in use, never
//    follows links, and never touches anything outside those folders. The Recycle Bin is emptied with
//    Windows' own Clear-RecycleBin.
// No administrator rights: Windows' own temporary folder and Windows Update's downloads need them, so
// the page points to Settings → Storage for those.
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const win = require('./winproc');

const MB = 1024 ** 2, DAY = 86400000;
const KEEP_FOLDER = 50 * MB;
const KEEP_FILES = 30;
const KEEP_SCANS = 6;
const SCAN_LIMIT_MS = 15 * 60000;
const CONCURRENCY = 24;
const fail = (status, message) => Object.assign(new Error(message), { status });
const key = p => path.resolve(p).toLowerCase();
const inside = (child, parent) => { const rel = path.relative(parent, child); return rel === '' || (!!rel && !rel.startsWith('..') && !path.isAbsolute(rel)); };

function cleanupTargets(env = process.env) {
  const local = env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const temp = env.TEMP || os.tmpdir();
  return [
    { id: 'temp', name: 'Temporary files', minAgeDays: 7, paths: [temp],
      what: 'Files programs left behind in your Temp folder. Only files unchanged for 7 days are removed, and anything in use is skipped.' },
    { id: 'shaders', name: 'Graphics shader caches', minAgeDays: 0, paths: [path.join(local, 'NVIDIA', 'DXCache'), path.join(local, 'NVIDIA', 'GLCache'), path.join(local, 'D3DSCache'), path.join(local, 'NVIDIA Corporation', 'NV_Cache')],
      what: 'Shaders NVIDIA and DirectX compiled for your games. Games rebuild them, so the first start of each game afterwards can take longer or stutter briefly. Worth clearing after a driver update or when it has grown very large. Close your games first: files a running game uses are skipped.' },
    { id: 'crash-dumps', name: 'Program crash dumps', minAgeDays: 0, paths: [path.join(local, 'CrashDumps')],
      what: 'Memory copies Windows saved when programs crashed. Only useful to a developer debugging that crash.' },
    { id: 'error-reports', name: 'Windows error reports', minAgeDays: 0, paths: [path.join(local, 'Microsoft', 'Windows', 'WER', 'ReportArchive'), path.join(local, 'Microsoft', 'Windows', 'WER', 'ReportQueue')],
      what: 'Copies of crash reports Windows already sent or was going to send.' },
    { id: 'recycle', name: 'Recycle Bin', recycle: true, paths: [],
      what: 'Files you deleted. Emptying it removes them for good.' },
    { id: 'downloads', name: 'Downloads folder', readOnly: true, paths: [path.join(os.homedir(), 'Downloads')],
      what: 'Never cleared by the panel. Open it to delete installers and files you no longer need.' }
  ];
}

// Runs fn over items with at most n at a time.
function limiter(n) {
  let active = 0; const queue = [];
  const next = () => { if (active >= n || !queue.length) return; active++; const { fn, resolve, reject } = queue.shift(); fn().then(resolve, reject).finally(() => { active--; next(); }); };
  return fn => new Promise((resolve, reject) => { queue.push({ fn, resolve, reject }); next(); });
}

class PCDisk {
  constructor({ dataDir, powershell = win.powershell, open = win.openTarget, openUrl = win.openUrl, now = Date.now, fsp = fs, statfs = fs.statfs, labels = () => ({}), targets = cleanupTargets(), recycleRoots = null }) {
    this.file = path.join(dataDir, 'pc-disk.json');
    this.ps = powershell; this.open = open; this.openUrl = openUrl; this.now = now; this.fs = fsp; this.statfs = statfs; this.labels = labels;
    this.targets = targets; this.recycleRoots = recycleRoots;
    this.data = { scans: [] };
    this.job = null; this.cleanJob = null;
    this.sizes = { at: 0, value: null, pending: null };
    this.ready = fs.readFile(this.file, 'utf8').then(text => { const saved = JSON.parse(text); if (Array.isArray(saved.scans)) this.data.scans = saved.scans; }).catch(() => { });
  }
  async save() {
    const snapshot = JSON.stringify(this.data);
    this.saving = (this.saving || Promise.resolve()).catch(() => { }).then(async () => {
      await fs.mkdir(path.dirname(this.file), { recursive: true });
      await fs.writeFile(`${this.file}.tmp`, snapshot);
      await fs.rename(`${this.file}.tmp`, this.file);
    });
    return this.saving;
  }
  stop() { if (this.job?.running) this.job.cancel = true; }

  async drives() {
    const labels = await Promise.resolve(this.labels()).catch(() => ({}));
    const out = [];
    for (const letter of 'CDEFGHIJKLMNOPQRSTUVWXYZ') {
      const root = `${letter}:\\`;
      try {
        const s = await this.statfs(root);
        const total = Number(s.blocks) * Number(s.bsize), free = Number(s.bavail) * Number(s.bsize);
        if (total > 0) out.push({ drive: `${letter}:`, root, label: labels[`${letter}:`] || '', total, free, used: total - free });
      } catch { /* no drive, or a card reader / DVD drive without a disc */ }
    }
    return out;
  }

  // ---------- big folders ----------
  async startScan(target) {
    await this.ready;
    if (this.job?.running) throw fail(409, 'A scan is already running. Wait for it or cancel it.');
    if (typeof target !== 'string' || !target.trim()) throw fail(400, 'Choose a drive or folder to scan.');
    let root = target.trim();
    if (/^[a-z]:$/i.test(root)) root += '\\';
    if (!/^[a-z]:[\\/]/i.test(root)) throw fail(400, 'Use a full folder path on this PC, such as C:\\ or D:\\Games.');
    root = path.resolve(root);
    let stat;
    try { stat = await this.fs.stat(root); } catch { throw fail(404, 'That folder does not exist.'); }
    if (!stat.isDirectory()) throw fail(400, 'That is a file, not a folder.');
    const job = this.job = { running: true, root, startedAt: this.now(), files: 0, folders: 0, bytes: 0, skipped: 0, current: root, cancel: false, error: null };
    this.walk(job).catch(error => { job.error = error.message; }).finally(() => { job.running = false; job.finishedAt = this.now(); });
    return { message: `Scanning ${root}…`, job: this.jobView() };
  }
  async walk(job) {
    const limit = limiter(CONCURRENCY), kept = [], files = [];
    const deadline = job.startedAt + SCAN_LIMIT_MS;
    const keepFile = (p, bytes) => {
      if (files.length < KEEP_FILES) { files.push({ path: p, bytes }); files.sort((a, b) => b.bytes - a.bytes); }
      else if (bytes > files[files.length - 1].bytes) { files[files.length - 1] = { path: p, bytes }; files.sort((a, b) => b.bytes - a.bytes); }
    };
    const visit = async dir => {
      if (job.cancel || this.now() > deadline) return { bytes: 0, files: 0 };
      let entries;
      try { entries = await limit(() => this.fs.readdir(dir, { withFileTypes: true })); } catch { job.skipped++; return { bytes: 0, files: 0 }; }
      job.folders++; job.current = dir;
      let bytes = 0, count = 0;
      const subdirs = [];
      await Promise.all(entries.map(async e => {
        const full = path.join(dir, e.name);
        if (e.isSymbolicLink()) return;             // junctions and links: their target is counted where it lives
        if (e.isDirectory()) { subdirs.push(full); return; }
        if (!e.isFile()) return;
        try { const s = await limit(() => this.fs.lstat(full)); bytes += s.size; count++; job.files++; job.bytes += s.size; keepFile(full, s.size); } catch { job.skipped++; }
      }));
      const results = await Promise.all(subdirs.map(visit));
      for (const r of results) { bytes += r.bytes; count += r.files; }
      if (bytes >= KEEP_FOLDER || dir === job.root) kept.push({ path: dir, bytes, files: count });
      return { bytes, files: count };
    };
    const total = await visit(job.root);
    const scan = {
      root: job.root, at: this.now(), durationMs: this.now() - job.startedAt, bytes: total.bytes, files: total.files,
      folders: kept.sort((a, b) => b.bytes - a.bytes), largestFiles: files, skipped: job.skipped,
      partial: job.cancel || this.now() > deadline
    };
    this.data.scans = [scan, ...this.data.scans.filter(s => key(s.root) !== key(scan.root))].slice(0, KEEP_SCANS);
    await this.save();
  }
  jobView() {
    const j = this.job;
    return j ? { running: j.running, root: j.root, startedAt: j.startedAt, finishedAt: j.finishedAt || null, files: j.files, folders: j.folders, bytes: j.bytes, skipped: j.skipped, current: j.current, error: j.error, cancelled: j.cancel } : null;
  }
  // One level of a saved scan: the folders directly inside `dir` that were big enough to keep, and what
  // is left over (files directly in it plus smaller folders).
  async folder({ root, dir } = {}) {
    await this.ready;
    const scan = this.data.scans.find(s => key(s.root) === key(root || ''));
    if (!scan) throw fail(404, 'No scan of that folder yet.');
    const here = dir ? path.resolve(dir) : scan.root;
    if (!inside(here, scan.root)) throw fail(400, 'That folder is not part of this scan.');
    const self = scan.folders.find(f => key(f.path) === key(here));
    const children = scan.folders.filter(f => key(path.dirname(f.path)) === key(here) && key(f.path) !== key(here));
    const listed = children.reduce((n, c) => n + c.bytes, 0);
    return {
      root: scan.root, dir: here, at: scan.at, partial: scan.partial, bytes: self?.bytes ?? null, files: self?.files ?? null,
      parent: key(here) === key(scan.root) ? null : path.dirname(here),
      children, rest: self ? Math.max(0, self.bytes - listed) : null,
      largestFiles: scan.largestFiles.filter(f => inside(f.path, here)).slice(0, 15),
      skipped: scan.skipped, durationMs: scan.durationMs
    };
  }

  // ---------- clean up ----------
  async recycleBins() {
    if (this.recycleRoots) return this.recycleRoots;
    const sid = await this.ps('[Security.Principal.WindowsIdentity]::GetCurrent().User.Value', { timeout: 15000 }).then(r => String(r.stdout).trim()).catch(() => '');
    if (!/^S-1-[\d-]+$/.test(sid)) return [];
    this.recycleRoots = (await this.drives()).map(d => path.join(d.root, '$Recycle.Bin', sid));
    return this.recycleRoots;
  }
  // The Recycle Bin keeps, for every deleted item, a small $I file whose bytes 8–15 hold the item's
  // original size (a whole folder's size for a deleted folder), so its size needs no walk of the
  // deleted files themselves (a full bin can hold hundreds of thousands).
  async measureRecycle(dir) {
    const total = { bytes: 0, files: 0, eligibleBytes: 0, eligibleFiles: 0 }, limit = limiter(CONCURRENCY);
    let entries;
    try { entries = await this.fs.readdir(dir, { withFileTypes: true }); } catch { return total; }
    await Promise.all(entries.filter(e => e.isFile() && /^\$I/i.test(e.name)).map(e => limit(async () => {
      try {
        const buffer = await this.fs.readFile(path.join(dir, e.name));
        if (buffer.length < 16) return;
        const size = Number(buffer.readBigInt64LE(8));
        if (size >= 0) { total.bytes += size; total.files++; }
      } catch { }
    })));
    total.eligibleBytes = total.bytes; total.eligibleFiles = total.files;
    return total;
  }
  // Size of a folder: every file, and the files old enough to clear.
  async measure(dir, minAgeDays = 0) {
    const cutoff = this.now() - minAgeDays * DAY, limit = limiter(CONCURRENCY);
    const total = { bytes: 0, files: 0, eligibleBytes: 0, eligibleFiles: 0 };
    const visit = async d => {
      let entries;
      try { entries = await limit(() => this.fs.readdir(d, { withFileTypes: true })); } catch { return; }
      await Promise.all(entries.map(async e => {
        const full = path.join(d, e.name);
        if (e.isSymbolicLink()) return;
        if (e.isDirectory()) return visit(full);
        if (!e.isFile()) return;
        try {
          const s = await limit(() => this.fs.lstat(full));
          total.bytes += s.size; total.files++;
          if (s.mtimeMs <= cutoff) { total.eligibleBytes += s.size; total.eligibleFiles++; }
        } catch { }
      }));
    };
    await visit(dir);
    return total;
  }
  async cleanup({ refresh = false } = {}) {
    const cache = this.sizes;
    if (!refresh && cache.value && this.now() - cache.at < 120000) return cache.value;
    if (cache.pending) return cache.pending;
    cache.pending = (async () => {
      const recycle = await this.recycleBins();
      const items = await Promise.all(this.targets.map(async t => {
        const paths = t.recycle ? recycle : t.paths;
        const sizes = await Promise.all(paths.map(p => t.recycle ? this.measureRecycle(p) : this.measure(p, t.readOnly ? 0 : t.minAgeDays)));
        const sum = k => sizes.reduce((n, s) => n + s[k], 0);
        return { id: t.id, name: t.name, what: t.what, readOnly: Boolean(t.readOnly), minAgeDays: t.minAgeDays || 0, folder: t.recycle ? null : paths.find(Boolean) || null,
          bytes: sum('bytes'), files: sum('files'), clearable: t.readOnly ? 0 : sum('eligibleBytes'), clearableFiles: t.readOnly ? 0 : sum('eligibleFiles') };
      }));
      const value = { at: this.now(), items, job: this.cleanJob };
      this.sizes = { at: this.now(), value, pending: null };
      return value;
    })().finally(() => { this.sizes.pending = null; });
    return cache.pending;
  }
  // Deletes files older than the target's age inside its folders; then removes folders left empty
  // (never the target folder itself).
  async clear(id) {
    const t = this.targets.find(x => x.id === id);
    if (!t) throw fail(400, 'Unknown clean-up item.');
    if (t.readOnly) throw fail(400, `${t.name} is never cleared by the panel. Open it and choose what to delete.`);
    if (this.cleanJob?.running) throw fail(409, 'A clean-up is already running.');
    const before = (await this.cleanup({ refresh: true })).items.find(x => x.id === id);
    this.cleanJob = { running: true, id, name: t.name, startedAt: this.now() };
    try {
      if (t.recycle) {
        const r = await this.ps("$ErrorActionPreference = 'Stop'; Clear-RecycleBin -Force", { timeout: 300000 });
        if (r.code && !/empty|nothing/i.test(r.stderr || '')) throw fail(502, 'Windows could not empty the Recycle Bin.');
        this.sizes.at = 0;
        const message = `Emptied the Recycle Bin (${(before.bytes / 1024 ** 3).toFixed(2)} GB).`;
        this.cleanJob = { running: false, id, name: t.name, at: this.now(), freed: before.bytes, skipped: 0, message };
        return { message };
      }
      const cutoff = this.now() - (t.minAgeDays || 0) * DAY, limit = limiter(8);
      let freed = 0, removed = 0, skipped = 0;
      const visit = async (dir, isRoot) => {
        let entries;
        try { entries = await this.fs.readdir(dir, { withFileTypes: true }); } catch { return; }
        await Promise.all(entries.map(async e => {
          const full = path.join(dir, e.name);
          if (!t.paths.some(p => inside(full, p))) return;   // never leave the target folders
          if (e.isSymbolicLink()) return;
          if (e.isDirectory()) return visit(full, false);
          if (!e.isFile()) return;
          await limit(async () => {
            try {
              const s = await this.fs.lstat(full);
              if (s.mtimeMs > cutoff) return;
              await this.fs.unlink(full); freed += s.size; removed++;
            } catch { skipped++; }
          });
        }));
        if (!isRoot) await this.fs.rmdir(dir).catch(() => { });   // only succeeds when empty
      };
      for (const p of t.paths) await visit(p, true);
      this.sizes.at = 0;
      const gb = freed >= 1024 ** 3 ? `${(freed / 1024 ** 3).toFixed(2)} GB` : `${(freed / MB).toFixed(1)} MB`;
      const message = `Cleared ${gb} from ${t.name} (${removed.toLocaleString()} files).${skipped ? ` ${skipped.toLocaleString()} files in use were skipped.` : ''}`;
      this.cleanJob = { running: false, id, name: t.name, at: this.now(), freed, removed, skipped, message };
      return { message };
    } catch (error) {
      this.cleanJob = { running: false, id, name: t.name, at: this.now(), error: error.message };
      throw error;
    }
  }

  async view() {
    await this.ready;
    return {
      drives: await this.drives(), job: this.jobView(), cleanJob: this.cleanJob,
      scans: this.data.scans.map(s => ({ root: s.root, at: s.at, bytes: s.bytes, files: s.files, partial: s.partial, durationMs: s.durationMs }))
    };
  }
  async act(body = {}) {
    await this.ready;
    if (body.action === 'scan') return this.startScan(body.path);
    if (body.action === 'cancel') { if (this.job?.running) this.job.cancel = true; return { message: 'Stopping the scan. What was counted so far is kept.' }; }
    if (body.action === 'clear') return this.clear(body.id);
    if (body.action === 'storage-settings') { await this.openUrl('ms-settings:storagesense'); return { message: 'Opened Settings → Storage.' }; }
    if (body.action === 'open') {
      const target = typeof body.path === 'string' ? path.resolve(body.path) : '';
      const known = this.data.scans.some(s => inside(target, s.root)) || this.targets.some(t => t.paths.some(p => key(p) === key(target)));
      if (!target || !known) throw fail(400, 'Only folders from a scan or the clean-up list can be opened.');
      await this.open(target, 'folder');
      return { message: `Opened ${target}.` };
    }
    throw fail(400, 'Unknown disk action.');
  }
}

module.exports = { PCDisk, cleanupTargets, limiter, inside };
