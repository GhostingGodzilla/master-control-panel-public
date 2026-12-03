'use strict';
// MystNodes Launcher (the Mysterium Network node) on this PC. The launcher is a Microsoft Store
// (MSIX) app; it starts myst.exe from %USERPROFILE%\.mystnodes-new-bin, and myst.exe runs outside
// the app package. Reinstalling the launcher therefore never stops a stuck node, which is why a
// reinstall often changes nothing and a reboot "magically" fixes it. fix() does what the reboot
// does: close both, free the node's ports, start the launcher again. See docs/MYSTNODES.md.
// It also checks the launcher's own settings file before every launch: a Windows crash can leave
// it full of zero bytes, and then the launcher opens to a blank white window and never starts the
// node, no matter how often it is restarted. A damaged file is renamed (never deleted).
const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
const winproc = require('../../../lib/winproc');

const LAUNCHER = 'mystnodes.exe', NODE = 'myst.exe', SUPERVISOR = 'myst_supervisor.exe';
const STUCK_MS = 90000;   // the launcher normally has the node answering within 15 seconds
const MAX_EVENTS = 200;
const ACTIONS = { start: 'Start MystNodes', stop: 'Stop MystNodes', fix: 'Fix MystNodes' };
const SETTINGS = 'shared_preferences.json';   // the launcher's (Flutter) settings, read as JSON when it starts
const WRITING_MS = 10000;   // a settings file changed this recently may be mid-write, so status does not judge it

function httpError(status, message) { return Object.assign(new Error(message), { status }); }

// The launcher's settings file: missing or empty is fine (the launcher writes fresh settings); anything
// else that is not JSON stops the launcher at startup.
async function readSettings(file) {
  let bytes;
  try { bytes = await fs.readFile(file); }
  catch (error) { return { state: error.code === 'ENOENT' ? 'missing' : 'unreadable', file, code: error.code || null }; }
  if (!bytes.length) return { state: 'empty', file };
  try { JSON.parse(bytes.toString('utf8')); return { state: 'ok', file }; }
  catch { return { state: 'damaged', file, size: bytes.length, zeroed: bytes.every(b => b === 0) }; }
}
const damage = s => s.zeroed ? 'is all zero bytes, usually left by a Windows crash or power cut' : 'is not valid';
const FIRST_RUN = 'It started with fresh settings, so it may show a welcome or terms screen; finish that and the node starts.';

// Go duration text from /healthcheck ("20h29m5.74s") -> milliseconds.
function parseUptime(text) {
  const m = /^(?:(\d+)h)?(?:(\d+)m(?!s))?(?:([\d.]+)s)?/.exec(String(text || ''));
  if (!m || !m[0]) return null;
  return ((Number(m[1] || 0) * 60 + Number(m[2] || 0)) * 60 + Number(m[3] || 0)) * 1000;
}
function minutes(ms) { const m = Math.round(ms / 60000); return m < 1 ? 'under a minute' : `${m} minute${m === 1 ? '' : 's'}`; }

// What is wrong, in plain words, from one status snapshot. level: ok, warn, bad or busy.
function diagnose(f) {
  if (f.job) return { state: 'fixing', level: 'busy', title: `${f.job.label}…`, text: 'Follow the steps in the console below.' };
  if (f.pausedBy && !f.node.answering) return { state: 'paused', level: 'warn', title: `Paused by ${f.pausedBy}`, text: `${f.pausedBy} stopped the node while you play, to free your upload bandwidth. It starts again when ${f.pausedBy} turns off.` };
  const running = f.services.filter(s => s.status === 'Running').length;
  const starting = text => ({ state: 'starting', level: 'busy', title: 'Starting', text });
  if (f.node.pids.length > 1) return { state: 'duplicate', level: 'bad', fix: true, title: 'Two copies running', text: `${f.node.pids.length} copies of myst.exe are running and only one can own the node. Press Fix it.` };
  if (f.node.answering) {
    if (!running) {
      if (f.node.uptimeMs != null && f.node.uptimeMs < 180000) return starting('The node is up and is starting its services.');
      return { state: 'no-services', level: 'warn', fix: true, title: 'No services running', text: 'The node answers but offers no services, so it earns nothing. Press Fix it. If they stay off, open the Node UI; Mysterium’s side may be having trouble.' };
    }
    if (!f.launcher.running) return { state: 'no-launcher', level: 'warn', fix: true, title: 'Running without the launcher', text: 'The node is online, but the launcher is closed, so nothing will update or restart the node if it stops. Fix it restarts both cleanly.' };
    return { state: 'online', level: 'ok', title: 'Online', text: `Serving ${running} service${running === 1 ? '' : 's'}.` };
  }
  if (f.node.running) {
    if (f.node.ageMs != null && f.node.ageMs < STUCK_MS) return starting('myst.exe is starting. Its local API usually answers within a few seconds.');
    return { state: 'hung-node', level: 'bad', fix: true, title: 'Not responding', text: `myst.exe has been running for ${minutes(f.node.ageMs || 0)}, but its local API (port 4050) does not answer. Press Fix it.` };
  }
  if (f.portBusy) return { state: 'port-taken', level: 'bad', fix: true, title: 'Port in use', text: `Another program is using port ${f.portBusy}, which the node needs. Fix it names the program.` };
  if (f.launcherSettings?.state === 'damaged') return { state: 'launcher-data', level: 'bad', fix: true, title: 'Launcher settings damaged', text: `The launcher’s settings file ${damage(f.launcherSettings)}, so the launcher opens to a blank white window and never starts the node. Waiting or restarting Windows does not clear it. Press Fix it: it moves the damaged file aside and starts the launcher with fresh settings. Your node identity is not touched.` };
  if (f.launcher.running) {
    if (f.launcher.ageMs != null && f.launcher.ageMs < STUCK_MS) return starting('The launcher is open and should start the node shortly.');
    return { state: 'stuck-launcher', level: 'bad', fix: true, title: 'Launcher stuck', text: `The launcher has been open for ${minutes(f.launcher.ageMs || 0)} without starting the node. Press Fix it to restart it cleanly.${f.binary ? '' : ' The node program is missing, so the launcher has to download it first.'}` };
  }
  if (f.app.installed === false) return { state: 'not-installed', level: 'bad', title: 'Launcher not installed', text: 'Install MystNodes Launcher again. Your node identity is kept in the .mysterium folder.' };
  return { state: 'stopped', level: 'bad', title: 'Stopped', text: 'Neither the launcher nor the node is running, so the node earns nothing. Press Start.' };
}

class MystNodes {
  constructor(config, { resolve, dataDir, fetch: fetcher = fetch, win = winproc, wait = sleep }) {
    this.app = config.app;   // Start menu id: <package family>!<app id>
    this.packageName = config.package;
    this.api = String(config.api).replace(/\/$/, '');
    this.ports = config.ports || [4050, 4449];
    this.links = { ui: config.ui, dashboard: config.dashboard };
    this.paths = { data: resolve(config.dataDir), bin: resolve(config.binDir), log: resolve(config.log), installer: config.installer ? resolve(config.installer) : null, launcherData: config.launcherData ? resolve(config.launcherData) : null };
    this.settingsCache = null;   // { key: "mtime:size", value } so status only re-reads the settings file when it changes
    this.fixLog = path.join(dataDir, 'logs', 'mystnodes-fix.log');
    this.fetch = fetcher; this.win = win; this.wait = wait;
    this.events = []; this.seq = 0; this.job = null; this.last = null; this.writing = Promise.resolve();
    this.starts = new Map();   // pid -> start time, so "stuck" is measured from when the process started
    this.pausedBy = null;      // set by Turbo while it has the node paused for gaming
    this.appCache = { at: 0, value: null }; this.monitorCache = { at: 0, value: null };
  }

  // Events are the panel lines in the Node console. They are also kept in .mcp-data\logs\mystnodes-fix.log.
  emit(text, kind = 'panel') {
    const at = Date.now();
    this.events.push({ seq: ++this.seq, text, kind, at });
    if (this.events.length > MAX_EVENTS) this.events.splice(0, this.events.length - MAX_EVENTS);
    this.writing = this.writing.then(async () => {
      await fs.mkdir(path.dirname(this.fixLog), { recursive: true });
      await fs.appendFile(this.fixLog, `${new Date(at).toISOString()} ${text}\n`);
    }).catch(() => { });
  }

  async call(route, { method = 'GET', timeout = 2500 } = {}) {
    try {
      const response = await this.fetch(`${this.api}${route}`, { method, signal: AbortSignal.timeout(timeout) });
      if (!response.ok) return null;
      return await response.json().catch(() => ({}));
    } catch { return null; }
  }
  async pids(image) { this.win.forgetProcesses(); return (await this.win.processList()).get(image) || []; }
  async waitFor(check, ms, every = 500) {
    for (let i = 0; i <= ms / every; i++) { if (await check()) return true; await this.wait(every); }
    return false;
  }
  async startedAt(image, pids) {
    if (pids.some(pid => !this.starts.has(pid))) {
      for (const p of await this.win.processDetails(image)) if (p.Start) this.starts.set(p.Pid, Date.parse(p.Start));
      for (const pid of pids) if (!this.starts.has(pid)) this.starts.set(pid, Date.now());
    }
    return Math.min(...pids.map(pid => this.starts.get(pid)));
  }
  async appInfo(fresh = false) {
    if (!fresh && this.appCache.value && Date.now() - this.appCache.at < 300000) return this.appCache.value;
    const name = String(this.packageName).replace(/'/g, "''");
    const r = await this.win.powershell(`$p = Get-AppxPackage -Name '${name}' | Select-Object -First 1; if ($p) { [pscustomobject]@{ Version = [string]$p.Version; Status = [string]$p.Status } | ConvertTo-Json -Compress }`, { timeout: 15000 });
    let value = { installed: r.code === 0 ? false : null };
    try { const p = JSON.parse(r.stdout.trim()); value = { installed: true, version: p.Version, status: p.Status }; } catch { }
    this.appCache = { at: Date.now(), value };
    return value;
  }
  // Mysterium's reachability check, cached for a minute so the panel adds no load to the node.
  async monitoring() {
    if (Date.now() - this.monitorCache.at < 60000) return this.monitorCache.value;
    const result = await this.call('/node/monitoring-status');
    this.monitorCache = { at: Date.now(), value: result?.status || null };
    return this.monitorCache.value;
  }
  // The launcher's settings file, for the status banner. Read only when its time or size changes, and
  // not judged while it may still be being written.
  async launcherSettings() {
    if (!this.paths.launcherData) return null;
    const file = path.join(this.paths.launcherData, SETTINGS);
    let stat;
    try { stat = await fs.stat(file); }
    catch (error) { return { state: error.code === 'ENOENT' ? 'missing' : 'unreadable', file, code: error.code || null }; }
    if (Date.now() - stat.mtimeMs < WRITING_MS) return { state: 'writing', file };
    const key = `${stat.mtimeMs}:${stat.size}`;
    if (this.settingsCache?.key !== key) this.settingsCache = { key, value: await readSettings(file) };
    return this.settingsCache.value;
  }

  async status() {
    const list = await this.win.processList();
    const launcher = list.get(LAUNCHER) || [], node = list.get(NODE) || [];
    const health = await this.call('/healthcheck');
    const [services, monitoring, app, launcherSettings] = await Promise.all([health ? this.call('/services') : null, health ? this.monitoring() : null, this.appInfo(), health ? null : this.launcherSettings()]);
    const facts = {
      job: this.job, pausedBy: this.pausedBy,
      launcher: { running: launcher.length > 0, pids: launcher, ageMs: null },
      node: { running: node.length > 0, pids: node, answering: Boolean(health), version: health?.version || null, uptimeMs: parseUptime(health?.uptime), ageMs: null },
      supervisor: (list.get(SUPERVISOR) || []).length > 0,
      services: Array.isArray(services) ? services.map(s => ({ type: String(s.type), status: String(s.status) })) : [],
      monitoring, app, launcherSettings, binary: fsSync.existsSync(path.join(this.paths.bin, NODE)), portBusy: null
    };
    if (launcher.length && !node.length) facts.launcher.ageMs = Date.now() - await this.startedAt(LAUNCHER, launcher);
    if (node.length && !health) facts.node.ageMs = Date.now() - await this.startedAt(NODE, node);
    if (!node.length && !health) for (const port of this.ports) if (await this.win.portOpen(port)) { facts.portBusy = port; break; }
    for (const pid of this.starts.keys()) if (!launcher.includes(pid) && !node.includes(pid)) this.starts.delete(pid);
    return { ...facts, diagnosis: diagnose(facts), last: this.last, links: this.links, paths: this.paths, ports: this.ports };
  }
  view(since = 0) { return { seq: this.seq, events: this.events.filter(e => e.seq > since).slice(since ? -MAX_EVENTS : -40) }; }

  // Start, stop and fix run in the background; the Node page follows them through the events.
  act(body) {
    const action = String(body.action);
    if (!Object.hasOwn(ACTIONS, action)) throw httpError(400, 'Unknown MystNodes action.');
    if (this.job) throw httpError(409, `Wait for "${this.job.label}" to finish first.`);
    const label = ACTIONS[action];
    this.job = { label, action };
    this.emit(`[panel] ${label}…`);
    this[action]().then(
      message => { this.emit(`[panel] ${message}`, 'load'); this.last = { label, ok: true, message, at: Date.now() }; },
      error => { this.emit(`[panel] ${label} failed: ${error.message}`, 'error'); this.last = { label, ok: false, message: error.message, at: Date.now() }; }
    ).finally(() => { this.job = null; this.win.forgetProcesses(); });
    return { started: true, message: `${label} started.` };
  }

  async start() {
    const launcher = await this.pids(LAUNCHER), health = await this.call('/healthcheck');
    if (launcher.length && health) return 'MystNodes is already running.';
    let fresh = false;
    if (!launcher.length) {
      if (!(await this.pids(NODE)).length && !health) await this.freePorts();
      fresh = await this.launch();
    } else this.emit('  The launcher is already open.');
    return this.waitOnline({ fresh });
  }
  async stop() {
    await this.closeLauncher();
    await this.stopNode();
    return 'MystNodes is stopped. It earns nothing until you start it again (or until Windows next signs you in).';
  }
  async fix() {
    await this.closeLauncher();
    await this.stopNode();
    await this.freePorts();
    await this.checkBinary();
    const fresh = await this.launch();
    return this.waitOnline({ fresh });
  }

  // No /T: that would also kill myst.exe before it is asked to stop cleanly.
  async closeLauncher() {
    if (!(await this.pids(LAUNCHER)).length) return this.emit('  The launcher is not open.');
    this.emit('  Closing the launcher…');
    await this.win.run('taskkill.exe', ['/IM', LAUNCHER, '/F'], { timeout: 15000 });
    if (!(await this.waitFor(async () => !(await this.pids(LAUNCHER)).length, 10000))) throw new Error('The launcher would not close. Quit it from its tray icon or Task Manager, then try again.');
    this.emit('  Launcher closed.');
  }
  async stopNode() {
    if (!(await this.pids(NODE)).length && !(await this.pids(SUPERVISOR)).length) return this.emit('  The node is not running.');
    if (await this.call('/stop', { method: 'POST', timeout: 5000 })) {
      this.emit('  Asked the node to stop…');
      await this.waitFor(async () => !(await this.pids(NODE)).length, 20000);
    }
    for (const image of [NODE, SUPERVISOR]) {
      if (!(await this.pids(image)).length) continue;
      this.emit(`  Ending ${image}…`);
      await this.win.run('taskkill.exe', ['/IM', image, '/T', '/F'], { timeout: 15000 });
    }
    if (!(await this.waitFor(async () => !(await this.pids(NODE)).length && !(await this.pids(SUPERVISOR)).length, 10000))) throw new Error('myst.exe would not stop. Restart Windows; that always clears it.');
    this.emit('  Node stopped.');
  }
  async freePorts() {
    for (const port of this.ports) {
      if (await this.waitFor(async () => !(await this.win.portOpen(port)), 10000)) continue;
      const r = await this.win.powershell(`$c = Get-NetTCPConnection -State Listen -LocalPort ${Number(port)} -ErrorAction SilentlyContinue | Select-Object -First 1; if ($c) { $p = Get-Process -Id $c.OwningProcess -ErrorAction SilentlyContinue; "$($p.ProcessName).exe (PID $($c.OwningProcess))" }`, { timeout: 15000 });
      const owner = r.stdout.trim();
      throw new Error(`Port ${port} is still in use${owner ? ` by ${owner}` : ''}, and the node needs it. Close that program or restart Windows, then press Fix it again.`);
    }
    this.emit(`  Ports ${this.ports.join(' and ')} are free.`);
  }
  async checkBinary() {
    const exe = path.join(this.paths.bin, NODE);
    if (!fsSync.existsSync(exe)) return this.emit(`  The node program is missing (${exe}). The launcher downloads it when it starts, which needs the internet and Mysterium’s servers.`, 'warning');
    const r = await this.win.run(exe, ['version'], { timeout: 20000 });
    const version = /Version:\s*(\S+)/.exec(r.stdout)?.[1];
    if (r.code === 0 && version) this.emit(`  Node program OK (myst ${version}).`);
    else this.emit(`  The node program did not run (${exe}). If the node stays down, rename the .mystnodes-new-bin folder so the launcher downloads a fresh copy.`, 'warning');
  }
  async launch() {
    const app = await this.appInfo(true);
    if (app.installed === false) {
      const installer = this.paths.installer && fsSync.existsSync(this.paths.installer) ? this.paths.installer : 'mystnodes.com';
      throw new Error(`MystNodes Launcher is not installed. Install it from ${installer}. Your node identity in the .mysterium folder is kept.`);
    }
    const fresh = await this.repairLauncherData();
    this.emit('  Starting the launcher…');
    await this.win.detached('explorer.exe', [`shell:AppsFolder\\${this.app}`], { gui: true });
    return fresh;
  }
  // Callers only get here with the launcher closed, so nothing is writing the file. Returns true when
  // the damaged file was moved aside, so the launcher starts with fresh settings.
  async repairLauncherData() {
    if (!this.paths.launcherData) return false;
    const s = await readSettings(path.join(this.paths.launcherData, SETTINGS));
    if (s.state === 'ok') { this.emit('  Launcher settings OK.'); return false; }
    if (s.state === 'missing' || s.state === 'empty') { this.emit('  No launcher settings yet; the launcher creates them.'); return false; }
    if (s.state === 'unreadable') { this.emit(`  Could not read the launcher settings (${s.code || 'unknown error'}): ${s.file}. Starting the launcher anyway.`, 'warning'); return false; }
    let aside = `${s.file}.damaged-${new Date().toISOString().replace(/[:.]/g, '-')}`;
    for (let n = 2; fsSync.existsSync(aside); n++) aside = aside.replace(/(-\d+)?$/, `-${n}`);
    try { await fs.rename(s.file, aside); }
    catch (error) {
      throw new Error(`The launcher’s settings file ${damage(s)}, which keeps the launcher on a blank white window, and it could not be moved aside (${error.code || error.message}). Make sure MystNodes Launcher is closed, rename this file yourself, then press Start: ${s.file}. Your node identity is not stored there.`);
    }
    this.settingsCache = null;
    this.emit(`  The launcher’s settings file (${s.size} bytes) ${damage(s)}. That leaves the launcher on a blank white window. Moved it aside to ${path.basename(aside)} so the launcher starts with fresh settings. Your node identity in .mysterium is untouched.`, 'warning');
    return true;
  }
  async waitOnline({ fresh = false } = {}) {
    this.emit('  Waiting for the node to come online (up to 2 minutes)…');
    let health = null;
    for (let i = 0; i < 60 && !(health = await this.call('/healthcheck')); i++) await this.wait(2000);
    if (!health) {
      if (!(await this.pids(LAUNCHER)).length) throw new Error('The launcher closed without starting the node. Press Fix it again; if that fails too, restart Windows.');
      if (fresh) throw new Error(`The launcher is open but has not started the node after 2 minutes. ${FIRST_RUN} If its window is still blank white, restart Windows, then press Start.`);
      throw new Error('The launcher is open but has not started the node after 2 minutes. Look at its window. If it is waiting on a welcome or terms screen, finish it. If it shows an update or download, leave it open for 15 to 30 minutes, then press Fix it again. If it is blank white or not responding, restart Windows, then press Start; if it is still blank, reinstall the launcher (your node identity in .mysterium is kept).');
    }
    this.emit(`  Node answering (myst ${health.version}). Waiting for its services…`);
    let running = 0;
    for (let i = 0; i < 30; i++) {
      const services = await this.call('/services');
      running = Array.isArray(services) ? services.filter(s => s.status === 'Running').length : 0;
      if (running) break;
      await this.wait(3000);
    }
    const note = fresh ? ' The launcher started with fresh settings after its damaged settings file was moved aside.' : '';
    return running ? `MystNodes is online: myst ${health.version}, ${running} service${running === 1 ? '' : 's'} running.${note}`
      : `The node is up (myst ${health.version}), but no services have started yet. Give it a few minutes, then check the Node UI.${note}`;
  }
}
module.exports = { MystNodes, diagnose, parseUptime, readSettings, STUCK_MS };
