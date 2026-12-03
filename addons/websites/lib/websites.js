'use strict';
const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { pipeline } = require('node:stream/promises');
const zlib = require('node:zlib');
const win = require('../../../lib/winproc');
const fail = (status, message) => Object.assign(new Error(message), { status });
const basename = value => path.win32.basename(value);
const DAY_MS = 24 * 60 * 60 * 1000;
const MARKER = '.mcp-mysql-backup';
const MAX_LOG = 4 * 1024 * 1024;
const DATABASE_SYSTEM_SCHEMAS = new Set(['information_schema', 'performance_schema', 'mysql', 'sys', 'phpmyadmin', 'test']);
const toDateKey = value => {
  const date = new Date(Number(value) || Date.now());
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60000);
  return local.toISOString().slice(0, 10);
};

// Pure parser: accepts text and a log name, or [{ name, text }] for several logs.
function parsePhpErrors(input, name = 'php_error_log') {
  const groups = new Map();
  for (const log of typeof input === 'string' ? [{ name, text: input }] : input || []) {
    for (const line of String(log.text || '').split(/\r?\n/)) {
      const php = /\bPHP\s+(Fatal error|Warning|Notice|Parse error|Deprecated)\s*:/i.exec(line);
      const apache = /\[php\d*:(error|warn|notice)\]/i.exec(line);
      if (!php && !apache) continue;
      let message = line.replace(/^(?:\s*\[[^\]]*\])+\s*/, '').replace(/,?\s+referer:.*$/i, '').trim();
      if (!message) continue;
      // Apache escapes literal backslashes; leave the actual PHP text and source location intact.
      const level = php ? php[1].toLowerCase().replace(' error', '') : apache[1].toLowerCase() === 'warn' ? 'warning' : apache[1].toLowerCase();
      const date = /^\s*\[([^\]]+)\]/.exec(line)?.[1];
      const parsed = date ? Date.parse(date.replace(/(\d{2}:\d{2}:\d{2}\.\d{3})\d+/, '$1')) : NaN;
      const at = Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
      const key = level + '\n' + message;
      let group = groups.get(key);
      if (!group) { group = { level, message, count: 0, first: null, last: null, files: [] }; groups.set(key, group); }
      group.count++;
      if (at && (!group.first || at < group.first)) group.first = at;
      if (at && (!group.last || at > group.last)) group.last = at;
      const file = basename(log.name || name);
      if (!group.files.includes(file)) group.files.push(file);
    }
  }
  return [...groups.values()].sort((a, b) => b.count - a.count || a.message.localeCompare(b.message)).slice(0, 100);
}

// run(file, args, options) returns a ChildProcess with stdout/stderr and error/close events.
const spawnRun = (file, args, options) => spawn(file, args, { ...options, windowsHide: true, shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
class WebsiteTools {
  constructor({ registry, services, dataDir, fetch = globalThis.fetch, run = spawnRun, open = target => win.openTarget(target, 'folder'), now = Date.now, phpLogs, xampp = null, mysqlBin = xampp ? path.join(xampp, 'mysql', 'bin') : '', backupRoot = path.join(dataDir, 'mysql-backups') }) {
    Object.assign(this, { registry, services, dataDir, fetch, run, open, now, mysqlBin, backupRoot });
    this.file = path.join(dataDir, 'site-health.json');
    this.phpLogs = [...new Set((phpLogs || [registry.logs?.get('apache-error')?.path, ...[...(registry.logs?.values?.() || [])].filter(l => l.php).map(l => l.path), xampp && path.join(xampp, 'php', 'logs', 'php_error_log')]).filter(Boolean))];
    this.state = { results: {}, events: [], checkedAt: null, keep: 7, last: null, dbSizes: { checkedAt: null, stopped: false, byName: {} } };
    this.queue = Promise.resolve(); this.checking = null; this.job = null; this.digestCache = null;
    this.ready = fs.readFile(this.file, 'utf8').then(text => {
      const saved = JSON.parse(text);
      this.state = { ...this.state, ...saved, keep: Number.isInteger(saved.keep) && saved.keep >= 1 && saved.keep <= 60 ? saved.keep : 7 };
      this.state.dbSizes = { checkedAt: null, stopped: false, byName: {}, ...(saved.dbSizes || {}) };
      if (!this.state.dbSizes.byName) this.state.dbSizes.byName = {};
      this.state.events = (this.state.events || []).slice(-200);
      for (const url of Object.keys(this.state.results)) this.state.results[url] = this.state.results[url].slice(-48);
    }).catch(error => { if (error.code !== 'ENOENT') throw error; });
  }
  save() {
    const pending = this.queue.catch(() => {}).then(async () => {
      await this.ready; await fs.mkdir(this.dataDir, { recursive: true });
      await fs.writeFile(this.file + '.tmp', JSON.stringify(this.state, null, 2));
      await fs.rename(this.file + '.tmp', this.file);
    });
    this.queue = pending; return pending;
  }
  sites() {
    // One row per address: a project link and a service often name the same page
    // (the 5v5 site, Apache). The project link comes first and keeps its clearer name.
    const sites = [], seen = new Set();
    const add = (url, site) => { if (!seen.has(url.href)) { seen.add(url.href); sites.push(site); } };
    for (const project of this.registry.projects || []) for (const item of project.urls || []) {
      if (item.internal) continue;
      try {
        const url = new URL(item.url), host = url.hostname.toLowerCase();
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || !(host === 'localhost' || host === '127.0.0.1' || host.endsWith('.local'))) continue;
        add(url, { project: project.id, workspace: project.workspace, name: item.name || project.name, url: item.url });
      } catch { /* Invalid registry URLs are not health targets. */ }
    }
    for (const service of this.services?.list || []) if (service.url) {
      try {
        const url = new URL(service.url);
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) continue;
        const project = this.registry.projects?.find(p => p.services?.includes(service.id));
        add(url, { project: project?.id || service.id, workspace: project?.workspace || service.workspace || 'websites', name: service.name, url: service.url });
      } catch { /* Invalid service URL. */ }
    }
    return sites;
  }
  start() {
    if (this.timer) return;
    this.timer = setInterval(() => this.check().catch(() => {}), 5 * 60 * 1000); this.timer.unref();
    this.check().catch(() => {});
  }
  stop() { clearInterval(this.timer); this.timer = null; }
  check() {
    if (this.checking) return this.checking;
    this.checking = (async () => {
      await this.ready;
      const targets = new Map(this.sites().map(site => [site.url, site]));
      await Promise.all([...targets.values()].map(async site => {
        const began = this.now(); let status = null, error = null, ok = false;
        const controller = new AbortController();
        let timeout;
        try {
          const response = await Promise.race([
            this.fetch(site.url, { method: 'GET', signal: controller.signal, redirect: 'manual' }),
            new Promise((resolve, reject) => { timeout = setTimeout(() => { controller.abort(); reject(new Error('Health check timed out after 5 seconds.')); }, 5000); })
          ]);
          status = response.status;
          // Redirects and login gates are reachable; missing pages and other errors are not healthy sites.
          ok = (status >= 200 && status < 400) || status === 401 || status === 403;
          if (response.body) response.body.cancel().catch(() => {});
        } catch (caught) { error = caught.message || 'Network error.'; }
        finally { clearTimeout(timeout); }
        const result = { url: site.url, ok, status, ms: Math.max(0, this.now() - began), error, checkedAt: this.now() };
        const history = this.state.results[site.url] || [], previous = history.at(-1);
        if (previous && previous.ok !== ok) this.state.events.push({ at: result.checkedAt, url: site.url, name: site.name, kind: ok ? 'up' : 'down', detail: error || 'HTTP ' + status });
        this.state.results[site.url] = [...history, result].slice(-48);
      }));
      const dbSizes = await this.recordDatabaseSizes();
      this.state.events = this.state.events.slice(-200); this.state.checkedAt = this.now();
      if (dbSizes && dbSizes.checkedAt && this.state.dbSizes && !this.state.dbSizes.checkedAt) this.state.dbSizes.checkedAt = dbSizes.checkedAt;
      await this.save();
      return { message: 'Sites checked.' };
    })().finally(() => { this.checking = null; });
    return this.checking;
  }
  async digest(force = false) {
    if (!force && this.digestCache && this.now() - this.digestCache.readAt < 60000) return this.digestCache;
    if (this.digestPending) return this.digestPending;
    this.digestPending = (async () => {
      const logs = [], files = [];
      for (const file of this.phpLogs) {
        let handle;
        try {
          handle = await fs.open(file, 'r'); const stat = await handle.stat();
          files.push({ name: basename(file), exists: true, size: stat.size });
          const length = Math.min(stat.size, MAX_LOG), buffer = Buffer.alloc(length);
          const { bytesRead } = await handle.read(buffer, 0, length, stat.size - length);
          let text = buffer.subarray(0, bytesRead).toString('utf8');
          if (stat.size > MAX_LOG) { const newline = text.indexOf('\n'); text = newline === -1 ? '' : text.slice(newline + 1); }
          logs.push({ name: basename(file), text });
        } catch (error) {
          if (error.code !== 'ENOENT') throw fail(500, 'Could not read PHP log ' + basename(file) + '.');
          files.push({ name: basename(file), exists: false, size: 0 });
        } finally { await handle?.close(); }
      }
      this.digestCache = { groups: parsePhpErrors(logs), files, readAt: this.now() }; return this.digestCache;
    })().finally(() => { this.digestPending = null; });
    return this.digestPending;
  }
  async readDatabaseSizes() {
    const skip = [...DATABASE_SYSTEM_SCHEMAS].map(schema => `'${schema.replace(/'/g, "''")}'`).join(',');
    const sql = `SELECT table_schema, SUM(data_length + index_length), COUNT(*) FROM information_schema.tables WHERE table_schema NOT IN (${skip}) GROUP BY table_schema`;
    try {
      const text = await this.capture(path.join(this.mysqlBin, 'mysql.exe'), ['--user=root', '--host=127.0.0.1', '--port=3306', '--connect-timeout=5', '-N', '-B', '-e', sql], { ...(await this.mysqlOptions()), timeout: 15000 });
      if (!text || !text.trim()) return [];
      const rows = [];
      for (const line of text.split(/\r?\n/)) {
        const [name, bytes, tables] = line.split(/\t/);
        if (!name || !name.trim()) continue;
        const size = Number(bytes) || 0;
        const count = Number(tables) || 0;
        if (size <= 0) continue;
        rows.push({ name: String(name).trim(), bytes: size, tables: count });
      }
      return rows;
    } catch {
      return null;
    }
  }
  async recordDatabaseSizes(force = false) {
    const byName = this.state.dbSizes?.byName || {};
    const today = toDateKey(this.now());
    const checked = this.state.dbSizes?.checkedAt ? toDateKey(this.state.dbSizes.checkedAt) : null;
    if (!force && checked === today) return this.databaseSizeSummary();
    // While MySQL is stopped, try again every 30 minutes, not on every 5-minute site check.
    if (!force && this.state.dbSizes?.stopped && this.now() - (this.dbSizeAttempt || 0) < 30 * 60000) return this.databaseSizeSummary();
    this.dbSizeAttempt = this.now();
    const snapshot = await this.readDatabaseSizes();
    if (!snapshot) {
      this.state.dbSizes = { checkedAt: this.state.dbSizes?.checkedAt || null, stopped: true, byName };
      return this.databaseSizeSummary();
    }
    const next = {};
    for (const row of snapshot) {
      // Start from the saved history so each day adds a value instead of replacing the trend.
      const existing = next[row.name] || { name: row.name, history: [...(byName[row.name]?.history || [])] };
      const date = today;
      const record = { date, bytes: Number(row.bytes) || 0, tables: Number(row.tables) || 0 };
      const current = (existing.history || []).find(item => item.date === date);
      if (current) Object.assign(current, record); else existing.history.push(record);
      existing.history = existing.history.filter(item => item.date).sort((a, b) => a.date.localeCompare(b.date)).slice(-400);
      next[row.name] = existing;
    }
    const merged = { ...byName, ...next };
    for (const [name, item] of Object.entries(merged)) {
      if (!item || !Array.isArray(item.history)) continue;
      item.history = item.history.filter(entry => entry && entry.date).sort((a, b) => a.date.localeCompare(b.date)).slice(-400);
      if (!item.history.length) delete merged[name];
    }
    this.state.dbSizes = { checkedAt: this.now(), stopped: false, byName: merged };
    return this.databaseSizeSummary();
  }
  databaseSizeSummary() {
    const byName = this.state.dbSizes?.byName || {};
    const delta = (history, days) => {
      if (!Array.isArray(history) || !history.length) return null;
      const latest = history.at(-1)?.bytes ?? 0;
      const target = toDateKey(this.now() - days * DAY_MS);
      let previous = null;
      for (const item of history) {
        if (item.date <= target) previous = item.bytes;
      }
      return previous == null ? null : latest - previous;
    };
    const databases = Object.keys(byName).map(name => {
      const item = byName[name] || {};
      const history = (item.history || []).map(entry => ({ date: String(entry.date), bytes: Number(entry.bytes) || 0, tables: Number(entry.tables) || 0 })).filter(entry => entry.date).sort((a, b) => a.date.localeCompare(b.date)).slice(-90);
      if (!history.length) return null;
      const latest = history.at(-1) || { bytes: 0, tables: 0 };
      return {
        name,
        bytes: latest.bytes,
        tables: latest.tables,
        change7d: delta(history, 7),
        change30d: delta(history, 30),
        history: history.map(({ date, bytes }) => ({ date, bytes }))
      };
    }).filter(Boolean).sort((a, b) => b.bytes - a.bytes || a.name.localeCompare(b.name));
    return { checkedAt: this.state.dbSizes?.checkedAt || null, stopped: Boolean(this.state.dbSizes?.stopped), databases };
  }
  // Never include raw child errors/output in API errors: MySQL diagnostics can contain credentials.
  capture(file, args, options) {
    return new Promise((resolve, reject) => {
      let child;
      try { child = this.run(file, args, options); } catch { reject(fail(500, 'Could not start MySQL tools.')); return; }
      let stdout = '', overflow = false;
      child.stdout.on('data', chunk => { if (stdout.length + chunk.length <= 1024 * 1024) stdout += chunk; else { overflow = true; child.kill(); } });
      child.stderr?.resume();
      child.once('error', () => reject(fail(500, 'Could not start MySQL tools.')));
      child.once('close', code => code === 0 && !overflow ? resolve(stdout) : reject(fail(500, 'MySQL command failed.')));
    });
  }
  async password() {
    if (process.env.MCP_MYSQL_PASSWORD) return process.env.MCP_MYSQL_PASSWORD;
    try {
      const text = await this.capture('reg.exe', ['query', 'HKCU\\Environment', '/v', 'MCP_MYSQL_PASSWORD'], { env: win.childEnv(), timeout: 5000 });
      return /^\s*MCP_MYSQL_PASSWORD\s+REG_(?:EXPAND_)?SZ\s+(.*?)\r?$/im.exec(text)?.[1] || '';
    } catch { return ''; }
  }
  async mysqlOptions() {
    const env = win.childEnv({ MYSQL_PWD: await this.password() });
    delete env.MCP_MYSQL_PASSWORD;
    return { env, windowsHide: true, shell: false };
  }
  async listDatabases(options) {
    try {
      const text = await this.capture(path.join(this.mysqlBin, 'mysql.exe'), ['--user=root', '--host=127.0.0.1', '--port=3306', '--connect-timeout=5', '-N', '-B', '-e', 'SHOW DATABASES'], { ...(options || await this.mysqlOptions()), timeout: 15000 });
      return [...new Set(text.split(/\r?\n/).map(v => v.trim()).filter(v => v && !/^(information_schema|performance_schema|mysql|sys|phpmyadmin|test)$/i.test(v)))];
    } catch { throw fail(409, 'MySQL is unavailable. Start MySQL on the Websites Services page, then try again.'); }
  }
  async dump(database, destination, options) {
    let child, closed, compressed, gzip, output;
    try {
      child = this.run(path.join(this.mysqlBin, 'mysqldump.exe'), ['--user=root', '--host=127.0.0.1', '--port=3306', '--single-transaction', '--routines', '--events', '--default-character-set=utf8mb4', '--', database], options);
      closed = new Promise((resolve, reject) => { child.once('error', () => reject(new Error('Could not start mysqldump.'))); child.once('close', code => code === 0 ? resolve() : reject(new Error('mysqldump failed. Check MySQL permissions and available disk space.'))); });
      child.stderr?.resume();
      gzip = zlib.createGzip(); output = fsSync.createWriteStream(destination, { flags: 'wx' });
      compressed = pipeline(child.stdout, gzip, output);
      // A nonzero child exit can precede gzip's final flush. Close both before removing a partial file.
      await Promise.all([closed, compressed]);
      return { name: database, ok: true, bytes: (await fs.stat(destination)).size, error: null };
    } catch {
      child?.kill();
      const aborted = new Error('Database dump interrupted.');
      child?.stdout?.destroy(aborted); gzip?.destroy(aborted); output?.destroy(aborted);
      await Promise.allSettled([closed, compressed].filter(Boolean));
      await fs.rm(destination, { force: true });
      return { name: database, ok: false, bytes: 0, error: 'Database dump failed. Check MySQL permissions and available disk space.' };
    }
  }
  async sets() {
    const sets = [];
    let entries; try { entries = await fs.readdir(this.backupRoot, { withFileTypes: true }); } catch (error) { if (error.code === 'ENOENT') return sets; throw error; }
    for (const entry of entries) {
      if (!entry.isDirectory() || !/^\d{4}-\d{2}-\d{2}_\d{4}(?:-\d+)?$/.test(entry.name)) continue;
      const folder = path.join(this.backupRoot, entry.name);
      try {
        if (!(await fs.lstat(path.join(folder, MARKER))).isFile()) continue;
        const metadata = JSON.parse(await fs.readFile(path.join(folder, MARKER), 'utf8'));
        const databases = Array.isArray(metadata.databases) ? metadata.databases.map(({ name, bytes, ok }) => ({ name, bytes, ok })) : [];
        sets.push({ name: entry.name, at: metadata.at || (await fs.stat(folder)).mtimeMs, databases, totalBytes: databases.reduce((sum, db) => sum + (db.bytes || 0), 0) });
      } catch { /* A marker without metadata still marks an owned backup folder. */
        if (await fs.lstat(path.join(folder, MARKER)).then(s => s.isFile()).catch(() => false)) sets.push({ name: entry.name, at: (await fs.stat(folder)).mtimeMs, databases: [], totalBytes: 0 });
      }
    }
    return sets.sort((a, b) => b.at - a.at || b.name.localeCompare(a.name, undefined, { numeric: true }));
  }
  async prune() {
    const root = await fs.realpath(this.backupRoot);
    for (const set of (await this.sets()).slice(this.state.keep)) {
      const target = path.resolve(this.backupRoot, set.name);
      const real = await fs.realpath(target);
      if (path.dirname(real) !== root || !(await fs.lstat(target)).isDirectory() || (await fs.lstat(target)).isSymbolicLink()) continue;
      if (!(await fs.lstat(path.join(target, MARKER))).isFile()) continue;
      await fs.rm(target, { recursive: true });
    }
  }
  launchBackup() {
    if (this.job) throw fail(409, 'A MySQL backup is already running.');
    const job = this.job = { running: true, at: this.now(), current: null, done: 0, total: 0, databases: [] };
    let startedResolve, startedReject;
    const started = new Promise((resolve, reject) => { startedResolve = resolve; startedReject = reject; });
    started.catch(() => {});
    const finished = (async () => {
      let folder;
      try {
        await this.ready;
        const options = await this.mysqlOptions(), databases = await this.listDatabases(options);
        job.total = databases.length;
        await fs.mkdir(this.backupRoot, { recursive: true });
        const date = new Date(this.now()), pad = n => String(n).padStart(2, '0');
        const name = date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate()) + '_' + pad(date.getHours()) + pad(date.getMinutes());
        for (let i = 0; ; i++) {
          folder = path.join(this.backupRoot, name + (i ? '-' + i : ''));
          try { await fs.mkdir(folder); break; } catch (error) { if (error.code !== 'EEXIST') throw error; }
        }
        job.name = path.basename(folder);
        await fs.writeFile(path.join(folder, MARKER), JSON.stringify({ at: job.at, databases: [] }));
        startedResolve();
        for (const database of databases) {
          job.current = database;
          // Hex encoding handles Windows-invalid/reserved names without allowing traversal or collisions.
          const stem = /^[a-zA-Z0-9_-]+$/.test(database) && !/^(con|prn|aux|nul|com\d|lpt\d)$/i.test(database) ? database : '~' + Buffer.from(database).toString('hex');
          job.databases.push(await this.dump(database, path.join(folder, stem + '.sql.gz'), options));
          job.done++;
          await fs.writeFile(path.join(folder, MARKER), JSON.stringify({ at: job.at, databases: job.databases }));
        }
        job.ok = job.databases.every(db => db.ok);
        await this.prune();
      } catch (error) {
        const safe = error.status === 409 ? error : fail(500, 'MySQL backup failed. Check the backup folder and available disk space.');
        job.ok = false; job.error = safe.message; startedReject(safe); throw safe;
      } finally {
        job.current = null; job.running = false; job.finishedAt = this.now();
        this.state.last = structuredClone(job);
        try { await this.save(); } finally { this.job = null; }
      }
      return structuredClone(job);
    })();
    finished.catch(() => {});
    return { started, finished };
  }
  async backupNow() { return this.launchBackup().finished; }
  async view() {
    await this.ready;
    const sites = this.sites().map(site => {
      const results = this.state.results[site.url] || [], recent = results.filter(r => r.checkedAt >= this.now() - 86400000);
      return { ...site, last: results.at(-1) || null, history: results.map(({ ok, ms }) => ({ ok, ms })), uptime24h: recent.length ? recent.filter(r => r.ok).length / recent.length * 100 : null };
    });
    return { sites, events: [...this.state.events].reverse().slice(0, 50), checkedAt: this.state.checkedAt, checking: Boolean(this.checking), digest: await this.digest(), dbSizes: this.databaseSizeSummary(), backups: { root: this.backupRoot, keep: this.state.keep, sets: await this.sets(), job: this.job ? structuredClone(this.job) : null, last: this.state.last } };
  }
  async act(body) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw fail(400, 'Invalid Websites action.');
    if (body.action === 'check-now') return this.check();
    if (body.action === 'db-sizes') {
      const summary = await this.recordDatabaseSizes(true);
      await this.save();
      return { message: summary && summary.databases?.length ? 'Database sizes checked.' : 'MySQL is stopped, so no database sizes were measured.' };
    }
    if (body.action === 'backup-now') { const task = this.launchBackup(); await task.started; return { message: 'MySQL backup started.' }; }
    if (body.action === 'keep') {
      if (!Number.isInteger(body.keep) || body.keep < 1 || body.keep > 60) throw fail(400, 'Keep must be a whole number from 1 to 60.');
      await this.ready; this.state.keep = body.keep; await this.save(); return { message: 'Backup retention saved.' };
    }
    if (body.action === 'open-backups') { await fs.mkdir(this.backupRoot, { recursive: true }); await this.open(this.backupRoot); return { message: 'Backup folder opened.' }; }
    if (body.action === 'refresh-digest') { await this.digest(true); return { message: 'PHP errors refreshed.' }; }
    throw fail(400, 'Unknown Websites action.');
  }
}
module.exports = { WebsiteTools, parsePhpErrors };
