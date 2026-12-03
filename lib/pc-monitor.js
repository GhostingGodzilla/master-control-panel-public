'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const win = require('./winproc');
const { checkDriver, newer, PAGES } = require('./gpu-driver');
const DAY = 86400000;
const error = (status, message) => Object.assign(new Error(message), { status });
function parseUpgrades(output) {
  const lines = output.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').split(/\r?\n/);
  const separator = lines.findIndex(l => /^-{8,}\s*$/.test(l));
  if (separator < 1) {
    if (/No (available upgrade|installed package)/i.test(output)) return [];
    throw new Error('Could not read WinGet results. Open Installed apps or try again.');
  }
  const header = lines[separator - 1];
  const columns = [...header.matchAll(/\S.*?(?=\s{2,}|$)/g)].map(m => m.index);
  if (columns.length < 4) throw new Error('WinGet returned an unsupported table.');
  const rows = [];
  for (const line of lines.slice(separator + 1)) {
    const fields = columns.map((start, i) => line.slice(start, columns[i + 1]).trim());
    if (fields.length >= 4 && /^[A-Za-z0-9][A-Za-z0-9._+-]+$/.test(fields[1]) && fields[2] && fields[3]) rows.push({ name: fields[0], id: fields[1], installed: fields[2], available: fields[3] });
  }
  return rows;
}
class PCMonitor {
  // backup: { name, folder } watches a folder for recent archives ("backup" in projects.json).
  constructor({ dataDir, localAI, backup = null, run = win.run, powershell = win.powershell, fetcher = fetch }) {
    this.dataDir = dataDir; this.file = path.join(dataDir, 'pc-monitor.json'); this.localAI = localAI; this.backup = backup?.folder ? { name: backup.name || 'Backup folder', folder: backup.folder } : null;
    this.run = run; this.ps = powershell; this.fetch = fetcher;
    this.state = { settings: { daily: true, desktop: true, startup: false }, checks: {}, alerts: [], alertControls: {}, updateHistory: [], personalBackup: null };
    this.job = null; this.install = null; this.healthCache = null;
    this.ready = fs.readFile(this.file, 'utf8').then(async s => {
      const saved = JSON.parse(s);
      this.state = { ...this.state, ...saved, settings: { ...this.state.settings, ...saved.settings }, alertControls: saved.alertControls && typeof saved.alertControls === 'object' && !Array.isArray(saved.alertControls) ? saved.alertControls : {}, updateHistory: Array.isArray(saved.updateHistory) ? saved.updateHistory.slice(0, 50) : [] };
      let recovered = false;
      for (const batch of this.state.updateHistory) if (batch.running || batch.status === 'running') {
        this.interruptBatch(batch, 'The panel restarted before this update queue finished. Review results before retrying.'); recovered = true;
      }
      if (recovered) await this.save();
    }).catch(e => { if (e.code !== 'ENOENT') throw e; });
  }
  async save() { const snapshot = JSON.stringify(this.state, null, 2); const prior = this.saving || Promise.resolve(); this.saving = prior.catch(() => {}).then(async () => { await fs.mkdir(this.dataDir, { recursive: true }); const temp = this.file + '.tmp'; await fs.writeFile(temp, snapshot); await fs.rename(temp, this.file); }); return this.saving; }
  async script(name, timeout = 20000) {
    const file = path.join(__dirname, '../scripts', name);
    const result = await this.run(win.POWERSHELL, ['-NoProfile', '-NonInteractive', '-File', file], { timeout });
    if (result.code) throw new Error(result.stderr.trim() || `${name} failed`);
    return JSON.parse(result.stdout.replace(/^\uFEFF/, '').trim());
  }
  async health() {
    if (this.healthCache && Date.now() - this.healthCache.at < 15000) return this.healthCache;
    if (this.healthPending) return this.healthPending;
    this.healthPending = (async () => {
      const results = await Promise.allSettled([this.script('pc-health.ps1'), this.run('nvidia-smi', ['--query-gpu=name,driver_version,temperature.gpu,utilization.gpu,memory.total,memory.used', '--format=csv,noheader,nounits'], { timeout: 5000 })]);
      const system = results[0].status === 'fulfilled' ? results[0].value : { error: results[0].reason.message };
      let gpu = null;
      if (results[1].status === 'fulfilled' && results[1].value.code === 0) {
        const p = results[1].value.stdout.trim().split('\n')[0].split(',').map(x => x.trim());
        gpu = { name: p[0], driver: p[1], temperature: Number(p[2]), utilization: Number(p[3]), totalMB: Number(p[4]), usedMB: Number(p[5]) };
      }
      return this.healthCache = { at: Date.now(), ...system, gpu };
    })().finally(() => { this.healthPending = null; });
    return this.healthPending;
  }
  async view() { await this.ready; const health = await this.health(); return { ...this.state, ...this.notificationState(), job: this.job, install: this.install, health }; }
  notificationState(now = Date.now()) {
    const allAlerts = this.state.alerts.map(alert => {
      const control = this.state.alertControls[alert.id] || {};
      const snoozed = Number.isFinite(control.snoozedUntil) && control.snoozedUntil > now;
      const read = Boolean(control.acknowledgedAt);
      return { ...alert, read, acknowledgedAt: control.acknowledgedAt || null, snoozedUntil: control.snoozedUntil || null, status: snoozed ? 'snoozed' : read ? 'read' : 'active' };
    });
    const alerts = allAlerts.filter(alert => alert.status === 'active');
    return { alerts, allAlerts, counts: { total: allAlerts.length, visible: alerts.length, read: allAlerts.filter(a => a.status === 'read').length, snoozed: allAlerts.filter(a => a.status === 'snoozed').length } };
  }
  async notificationsView() { await this.ready; return this.notificationState(); }
  pruneAlertControls() {
    const ids = new Set(this.state.alerts.map(alert => alert.id));
    for (const id of Object.keys(this.state.alertControls)) if (!ids.has(id)) delete this.state.alertControls[id];
  }
  async releaseSnoozedAlerts(now = Date.now()) {
    const expired = this.state.alerts.filter(alert => {
      const until = this.state.alertControls[alert.id]?.snoozedUntil;
      return Number.isFinite(until) && until <= now;
    });
    if (!expired.length) return;
    for (const alert of expired) delete this.state.alertControls[alert.id];
    await this.save(); if (this.state.settings.desktop) await this.notify();
  }
  interruptBatch(batch, message) {
    const recorded = new Set((batch.results || []).map(result => result.id));
    batch.results ||= [];
    for (const item of batch.items || []) if (!recorded.has(item.id)) batch.results.push({ ...item, ok: false, interrupted: true, message: 'Completion was not confirmed before the panel stopped.', output: '' });
    batch.running = false; batch.status = 'interrupted'; batch.finishedAt = Date.now(); batch.current = null; batch.currentId = null; batch.failed = true; batch.message = message;
    batch.completed = batch.results.length;
  }
  async recordInstall() {
    if (!this.install?.id) return;
    const snapshot = JSON.parse(JSON.stringify(this.install));
    this.state.updateHistory = [snapshot, ...this.state.updateHistory.filter(batch => batch.id !== snapshot.id)].slice(0, 50);
    await this.save();
  }
  async historyView() {
    await this.ready;
    const fresh = this.state.checks.apps && Number.isFinite(this.state.checks.apps.at) && Date.now() - this.state.checks.apps.at <= DAY;
    const available = new Set(fresh ? (this.state.checks.apps.items || []).map(item => item.id) : []);
    const batches = this.state.updateHistory.map(batch => ({ ...batch, retryableIds: (batch.results || []).filter(result => !result.ok && available.has(result.id)).map(result => result.id) }));
    return { batches, install: this.install, catalogFresh: Boolean(fresh), limit: 50 };
  }
  healthAlerts(health) {
    const alerts = [];
    for (const d of health.disks || []) if (d.total && d.free / d.total < .1) alerts.push({ id: `disk:${d.drive}`, text: `${d.drive} has less than 10% free space`, kind: 'disk' });
    if (health.gpu?.temperature >= 85) alerts.push({ id: 'gpu-hot', text: 'GPU temperature is at least 85 degrees C', kind: 'health' });
    return alerts;
  }
  async monitorHealth() {
    const fresh = this.healthAlerts(await this.health());
    if (this.job?.running) return;
    const current = this.state.alerts.filter(a => !['disk','health'].includes(a.kind));
    const old = this.state.alerts.filter(a => ['disk','health'].includes(a.kind));
    if (JSON.stringify(old) !== JSON.stringify(fresh)) {
      this.state.alerts = [...current, ...fresh]; this.pruneAlertControls(); await this.save();
      if (this.state.settings.desktop && this.notificationState().alerts.some(a => ['disk','health'].includes(a.kind) && !old.some(b => b.id === a.id))) await this.notify();
    }
  }
  start() {
    const tick = async () => { try { await this.ready; await this.releaseSnoozedAlerts(); if (!this.job?.running) await this.monitorHealth(); if (this.state.settings.daily && !this.deferChecks?.() && (!this.state.checkedAt || Date.now() - this.state.checkedAt >= DAY)) this.check(); } catch (e) { this.job = { running: false, error: e.message }; } };
    this.timer = setInterval(tick, 60000); this.timer.unref(); tick();
  }
  stop() { clearInterval(this.timer); }
  check() {
    if (this.install?.running) return { running: false, message: 'Wait for the installer to finish.' };
    if (this.job?.running) return this.job;
    this.job = { running: true, message: 'Checking programs, drivers, Windows and backups...' };
    this.checkPromise = this.performCheck().catch(e => { this.job = { running: false, error: e.message }; });
    return this.job;
  }
  async performCheck() {
    await this.ready;
    const previous = new Set(this.notificationState().alerts.map(a => a.id));
    const checks = {};
    const capture = async (key, fn) => { try { checks[key] = { at: Date.now(), ...(await fn()) }; } catch (e) { checks[key] = { at: Date.now(), error: e.message }; } };
    await Promise.all([
      capture('apps', async () => {
        const r = await this.run('winget.exe', ['upgrade', '--source', 'winget', '--accept-source-agreements', '--disable-interactivity'], { timeout: 120000 });
        if (r.code && !/No (available upgrade|installed package)/i.test(r.stdout)) throw new Error(r.stderr || r.stdout || 'WinGet unavailable');
        return { items: parseUpgrades(r.stdout), note: 'Only programs recognized by the WinGet community source are listed.' };
      }),
      capture('windows', () => this.script('pc-updates.ps1', 120000)),
      capture('driver', async () => checkDriver({ smi: (await this.health()).gpu, fetch: this.fetch, powershell: this.ps })),
      this.backup && capture('backup', async () => {
        const { name, folder } = this.backup; let entries;
        try { entries = await fs.readdir(folder, { withFileTypes: true }); } catch (e) { if (e.code !== 'ENOENT') throw e; entries = []; }
        let archives = [];
        for (const entry of entries) {
          if (entry.isFile() && /\.(zip|7z|gz|bak)$/i.test(entry.name)) { const stat = await fs.stat(path.join(folder, entry.name)); archives.push({ name: entry.name, at: stat.mtimeMs, bytes: stat.size }); }
        }
        archives.sort((a, b) => b.at - a.at);
        let lastResult = null;
        try {
          const handle = await fs.open(path.join(folder, 'backup.log'), 'r');
          try {
            const stat = await handle.stat(); const buffer = Buffer.alloc(Math.min(stat.size, 65536));
            await handle.read(buffer, 0, buffer.length, Math.max(0, stat.size - buffer.length));
            const lines = buffer.toString('utf8').split(/\r?\n/).filter(l => /^\d{4}-\d{2}-\d{2}.*\s(ok:|error|failed)/i.test(l));
            const last = lines.at(-1); if (last) lastResult = { status: /\sok:/i.test(last) ? 'success' : 'failed', timestamp: last.slice(0,19) };
          } finally { await handle.close(); }
        } catch (e) { if (e.code !== 'ENOENT') throw e; }
        return { name, folder, lastResult, latestArchive: archives[0] || null, note: 'Archive timestamps do not verify backup integrity or completeness.' };
      })
    ]);
    const health = await this.health(); const alerts = [];
    if (checks.apps.items?.length) alerts.push({ id: 'apps:' + checks.apps.items.map(i => `${i.id}@${i.available}`).sort().join('|'), text: `${checks.apps.items.length} program updates available`, kind: 'updates' });
    if (checks.driver.updateAvailable) alerts.push({ id: 'driver:' + checks.driver.available, text: `${checks.driver.vendor} driver ${checks.driver.available} is available`, kind: 'driver' });
    if (checks.windows.items?.length) alerts.push({ id: 'windows:' + checks.windows.items.map(i => i.title).sort().join('|'), text: `${checks.windows.items.length} Windows updates available`, kind: 'windows' });
    if (checks.windows.rebootRequired) alerts.push({ id: 'reboot', text: 'Windows reports that a restart is required', kind: 'windows' });
    alerts.push(...this.healthAlerts(health));
    if (!this.state.personalBackup || Date.now() - this.state.personalBackup > 7 * DAY) alerts.push({ id: 'personal-backup', text: 'Personal backup reminder: no backup confirmed in the last 7 days', kind: 'backup' });
    if (checks.backup?.lastResult?.status === 'failed') alerts.push({ id: 'backup-failed:' + checks.backup.lastResult.timestamp, text: `The latest ${this.backup.name} backup log result reports a failure`, kind: 'backup' });
    if (checks.backup && !checks.backup.error && (!checks.backup.latestArchive || Date.now() - checks.backup.latestArchive.at > 2 * DAY)) alerts.push({ id: 'server-backup', text: `No recent ${this.backup.name} backup archive found (last 48 hours)`, kind: 'backup' });
    for (const [key, value] of Object.entries(checks)) if (value.error) alerts.push({ id: 'check:' + key, text: `${key} check unavailable: ${value.error.slice(0, 180)}`, kind: 'error' });
    this.state.checks = checks; this.state.alerts = alerts; this.pruneAlertControls(); this.state.checkedAt = Date.now();
    await this.save(); this.job = { running: false, message: 'Checks complete.' };
    if (this.state.settings.desktop && this.notificationState().alerts.some(a => !previous.has(a.id))) await this.notify();
  }
  async notify() {
    // Fixed text only; no package names or other external values become PowerShell code.
    const result = await this.ps(`$ErrorActionPreference='Stop'; [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] > $null; [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] > $null; $xml=New-Object Windows.Data.Xml.Dom.XmlDocument; $xml.LoadXml('<toast><visual><binding template="ToastGeneric"><text>Master Control Panel</text><text>New PC updates or maintenance alerts. Open My PC in your control panel to review.</text></binding></visual></toast>'); $toast=[Windows.UI.Notifications.ToastNotification]::new($xml); [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('Microsoft.Windows.PowerShell') .Show($toast)`.replace(") .Show", ").Show"), { timeout: 10000 });
    this.state.notificationError = result.code ? 'Windows notifications could not be delivered. Review alerts in My PC.' : null;
    await this.save();
  }
  async configureStartup(enabled) {
    const file = path.join(process.env.APPDATA, 'Microsoft/Windows/Start Menu/Programs/Startup/Master Control Panel.vbs');
    if (enabled) {
      const quote = s => s.replaceAll('"', '""');
      const command = `"${process.execPath}" "${path.join(__dirname, '../scripts/launch.js')}" --no-browser`;
      await fs.writeFile(file, `Set shell = CreateObject("WScript.Shell")\r\nshell.Run "${quote(command)}", 0, False\r\n`);
    } else await fs.rm(file, { force: true });
  }
  async runUpdates(items) {
    const install = this.install;
    try {
      // Persist before each installer starts and after every recorded result.
      for (let index = 0; index < items.length; index++) {
        const item = items[index];
        install.current = item.name; install.currentId = item.id;
        install.message = `Updating ${item.name} (${index + 1} of ${items.length}). The installer may ask you to close the app or approve elevation.`;
        await this.recordInstall();
        let result;
        try {
          const response = await this.run('winget.exe', ['upgrade', '--id', item.id, '--exact', '--source', 'winget', '--accept-source-agreements', '--disable-interactivity'], { timeout: 1800000 });
          const ok = response.code === 0;
          result = { ...item, ok, code: response.code, message: ok ? 'Update command completed.' : 'Update did not complete.', output: (String(response.stdout || '') + '\n' + String(response.stderr || '')).trim().slice(-8000) };
        } catch (failure) {
          result = { ...item, ok: false, message: failure.message || 'Installer failed to start.', output: String(failure.message || failure).slice(-8000) };
        }
        install.results.push(result); install.completed = index + 1;
        install.output = install.results.map(entry => `${entry.name}: ${entry.message}\n${entry.output}`).join('\n\n').slice(-16000);
        await this.recordInstall();
      }
      const failed = install.results.filter(result => !result.ok).length;
      install.running = false; install.status = failed ? 'failed' : 'completed'; install.finishedAt = Date.now(); install.current = null; install.currentId = null; install.failed = failed > 0;
      install.message = items.length === 1 ? `${items[0].name}: ${failed ? 'update did not complete.' : 'update command completed.'}` : `Selected updates finished: ${items.length - failed} completed, ${failed} failed.`;
      await this.recordInstall();
    } catch (failure) {
      this.interruptBatch(install, 'Update queue stopped because its history could not be saved. Review results before retrying.');
      install.historyError = failure.message;
      try { await this.recordInstall(); } catch { /* Keep the in-memory failure visible if storage remains unavailable. */ }
    }
    // One refreshed catalog after all selected apps finish, never between apps.
    this.check();
  }
  async act(body) {
    await this.ready;
    if (['alert-acknowledge', 'alert-snooze', 'alert-restore'].includes(body.action)) {
      if (typeof body.id !== 'string' || !this.state.alerts.some(alert => alert.id === body.id)) throw error(400, 'Choose a current notification.');
      if (body.action === 'alert-restore') delete this.state.alertControls[body.id];
      else if (body.action === 'alert-acknowledge') this.state.alertControls[body.id] = { acknowledgedAt: Date.now() };
      else {
        if (![3600000, DAY, 7 * DAY].includes(body.duration)) throw error(400, 'Snooze for one hour, one day, or seven days.');
        this.state.alertControls[body.id] = { snoozedUntil: Date.now() + body.duration };
      }
      await this.save(); return { message: body.action === 'alert-restore' ? 'Notification restored.' : body.action === 'alert-snooze' ? 'Notification snoozed.' : 'Notification marked as read.', ...this.notificationState() };
    }
    if (body.action === 'retry-failed') {
      if (this.job?.running || this.install?.running) throw error(409, 'Wait for the current operation to finish.');
      const batch = this.state.updateHistory.find(item => item.id === body.batchId);
      if (!batch) throw error(400, 'Choose a batch from update history.');
      const failed = [...new Set((batch.results || []).filter(result => !result.ok).map(result => result.id))];
      if (!failed.length) return { message: 'This batch has no failed apps to retry.', skipped: [] };
      const catalog = this.state.checks.apps;
      if (!Number.isFinite(catalog?.at) || Date.now() - catalog.at > DAY || catalog.error) throw error(409, 'Run a fresh update check before retrying failed apps.');
      const available = new Set((catalog.items || []).map(item => item.id));
      const ids = failed.filter(id => available.has(id)), skipped = failed.filter(id => !available.has(id));
      if (!ids.length) return { message: 'None of the failed apps still appears in the current available-updates list. No installers were started.', skipped };
      const result = await this.act({ action: 'update-apps', ids, retryOf: batch.id });
      return { ...result, skipped, message: result.message + (skipped.length ? ` ${skipped.length} app(s) no longer appear in available updates and were skipped.` : '') };
    }
    if (body.action === 'test-notification') { await this.notify(); return { message: this.state.notificationError || 'Windows notification submitted. Windows notification settings and Do Not Disturb can hide banners.' }; }
    if (body.action === 'check') return { job: this.check() };
    if (body.action === 'settings') {
      if (typeof body.daily !== 'boolean' || typeof body.desktop !== 'boolean') throw error(400, 'Invalid notification settings');
      if (typeof body.startup === 'boolean') await this.configureStartup(body.startup);
      this.state.settings = { ...this.state.settings, daily: body.daily, desktop: body.desktop, ...(typeof body.startup === 'boolean' ? { startup: body.startup } : {}) }; await this.save(); return { message: 'Preferences saved.' };
    }
    if (body.action === 'backup-confirm') { this.state.personalBackup = Date.now(); this.state.alerts = this.state.alerts.filter(a => a.id !== 'personal-backup'); this.pruneAlertControls(); await this.save(); return { message: 'Backup reminder reset. No files were backed up by this button.' }; }
    if (body.action === 'open') {
      const urls = { windows: 'ms-settings:windowsupdate', apps: 'ms-settings:appsfeatures', drivers: PAGES[this.state.checks.driver?.vendor] || PAGES.NVIDIA, backup: 'ms-settings:backup' };
      if (!urls[body.target]) throw error(400, 'Unknown destination'); await win.openUrl(urls[body.target]); return { message: 'Opened.' };
    }
    if (body.action === 'update-app' || body.action === 'update-apps') {
      if (this.job?.running || this.install?.running) throw error(409, 'Wait for the current operation to finish.');
      const requested = body.action === 'update-app' ? [body.id] : body.ids;
      if (!Array.isArray(requested) || !requested.length || requested.length > 100 || requested.some(id => typeof id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._+-]+$/.test(id))) throw error(400, 'Choose between 1 and 100 apps from the last update check.');
      // Deduplicate while preserving the order chosen by the user. Validate the
      // entire list before starting any installer; one invalid id rejects all.
      const ids = [...new Set(requested)];
      const catalog = this.state.checks.apps;
      const items = ids.map(id => catalog?.items?.find(item => item.id === id));
      if (items.some(item => !item)) throw error(400, 'Choose apps from the last update check.');
      if (!Number.isFinite(catalog.at) || Date.now() - catalog.at > DAY) throw error(409, 'Run a fresh update check first.');
      const queue = items.map(item => ({ id: item.id, name: item.name, installed: item.installed, available: item.available }));
      this.install = { id: crypto.randomUUID(), startedAt: Date.now(), status: 'running', ...(typeof body.retryOf === 'string' ? { retryOf: body.retryOf } : {}), running: true, total: queue.length, completed: 0, current: null, currentId: null, items: queue, queue, results: [], output: '', message: `Preparing ${queue.length} software update${queue.length === 1 ? '' : 's'}...` };
      try { await this.recordInstall(); } catch (failure) { const id = this.install.id; this.install = null; this.state.updateHistory = this.state.updateHistory.filter(batch => batch.id !== id); throw error(503, 'Could not save update history. No installers were started.'); }
      this.installPromise = this.runUpdates(queue);
      return { message: queue.length === 1 ? 'Update started.' : `Started ${queue.length} selected updates. Installers run one at a time.`, install: this.install };
    }
    throw error(400, 'Unknown PC action');
  }
}
module.exports = { PCMonitor, parseUpgrades, newer };
