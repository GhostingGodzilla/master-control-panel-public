'use strict';
// Read-only PC resources and fixed, user-invoked shortcuts. No process is killed or changed here.
const fs = require('node:fs/promises');
const path = require('node:path');
const win = require('./winproc');
const fail = (status, message) => Object.assign(new Error(message), { status });
const clamp = value => Math.min(100, Math.max(0, Number.isFinite(value) ? value : 0));
function summarizeProcesses(processes) {
  const groups = new Map();
  for (const item of Array.isArray(processes) ? processes : []) {
    const pid = Number(item.pid);
    if (!Number.isInteger(pid) || pid <= 0 || typeof item.name !== 'string' || /^(_Total|Idle)$/i.test(item.name)) continue;
    const name = item.name.replace(/#\d+$/, '').slice(0, 100);
    if (!name) continue;
    const key = name.toLowerCase();
    if (!groups.has(key)) groups.set(key, { name, pid, pids: [], processes: 0, cpuPercent: 0, memoryBytes: 0 });
    const row = groups.get(key);
    if (row.pids.includes(pid)) continue;
    row.pids.push(pid); row.processes++;
    row.cpuPercent += clamp(Number(item.cpuPercent));
    row.memoryBytes += Number.isFinite(Number(item.memoryBytes)) ? Math.max(0, Number(item.memoryBytes)) : 0;
  }
  const list = [...groups.values()].map(row => ({ ...row, cpuPercent: Math.round(clamp(row.cpuPercent) * 10) / 10 }));
  return {
    cpuTop: [...list].sort((a, b) => b.cpuPercent - a.cpuPercent || b.memoryBytes - a.memoryBytes).slice(0, 10),
    memoryTop: [...list].sort((a, b) => b.memoryBytes - a.memoryBytes || b.cpuPercent - a.cpuPercent).slice(0, 10)
  };
}
function startupEntries(entries) {
  const unique = new Map();
  for (const item of Array.isArray(entries) ? entries : []) {
    if (!item || typeof item.name !== 'string' || !item.name.trim()) continue;
    const clean = { name: item.name.trim().slice(0, 160), source: item.source === 'Startup folder' ? 'Startup folder' : 'Registry startup entry', scope: item.scope === 'All users' ? 'All users' : 'User account' };
    unique.set(JSON.stringify(clean), clean);
  }
  return [...unique.values()].sort((a, b) => a.name.localeCompare(b.name)).slice(0, 100);
}
class SystemTools {
  constructor({ registry, localAI, turbo, dataDir, run = win.run, open = win.openTarget, openUrl = win.openUrl, launch = win.detached } = {}) {
    this.registry = registry; this.localAI = localAI; this.turbo = turbo; this.run = run; this.open = open; this.openUrl = openUrl; this.launch = launch;
    this.file = path.join(dataDir || path.join(__dirname, '../.mcp-data'), 'system-tools.json');
    this.lastProjectId = null; this.sample = null; this.pending = null; this.startup = null; this.startupAt = 0; this.busy = false;
    this.ready = fs.readFile(this.file, 'utf8').then(text => { const data = JSON.parse(text); if (typeof data.lastProjectId === 'string') this.lastProjectId = data.lastProjectId; }).catch(e => { if (e.code !== 'ENOENT') throw e; });
  }
  projects() {
    return (this.registry?.projects || []).map(project => ({ id: project.id, name: project.name, workspace: project.workspace || '' }));
  }
  async sampleResources(force = false) {
    if (!force && this.sample && Date.now() - this.sample.at < 10000) return this.sample;
    if (this.pending) return this.pending;
    this.pending = (async () => {
      const includeStartup = this.startup === null || Date.now() - this.startupAt >= 300000;
      const args = ['-NoProfile', '-NonInteractive', '-File', path.join(__dirname, '../scripts/system-tools.ps1')];
      if (includeStartup) args.push('-IncludeStartup');
      try {
        const result = await this.run(win.POWERSHELL, args, { timeout: 30000 });
        if (result.code) throw new Error('Windows resource readings could not be read. Try again or open Task Manager.');
        const raw = JSON.parse(result.stdout.replace(/^\uFEFF/, '').trim());
        if (!raw || !Array.isArray(raw.processes)) throw new Error('Windows returned incomplete resource readings.');
        if (includeStartup) {
          this.startup = startupEntries(raw.startup); this.startupAt = Date.now();
          this.startupError = raw.startupError || null;
        }
        return this.sample = { at: Date.now(), logicalProcessors: Math.max(1, Number(raw.logicalProcessors) || 1), ...summarizeProcesses(raw.processes), startup: this.startup || [], startupError: this.startupError || null };
      } catch (error) {
        return this.sample = { at: Date.now(), logicalProcessors: null, cpuTop: [], memoryTop: [], startup: this.startup || [], startupError: this.startupError || null, error: error.message };
      }
    })().finally(() => { this.pending = null; });
    return this.pending;
  }
  async view() { await this.ready; return { ...(await this.sampleResources()), projects: this.projects(), lastProjectId: this.lastProjectId, busy: this.busy }; }
  async rememberProject(id) {
    await fs.mkdir(path.dirname(this.file), { recursive: true });
    const temp = this.file + '.tmp'; await fs.writeFile(temp, JSON.stringify({ lastProjectId: id })); await fs.rename(temp, this.file); this.lastProjectId = id;
  }
  async act(body) {
    await this.ready;
    if (!body || typeof body !== 'object') throw fail(400, 'Choose a system tool.');
    if (this.busy) throw fail(409, 'Wait for the current shortcut to finish.');
    if (body.action === 'refresh') { this.sample = null; this.startupAt = 0; return { message: 'Resource readings will refresh.' }; }
    if (!['open-startup-settings', 'open-task-manager', 'coding', 'gaming'].includes(body.action)) throw fail(400, 'Unknown system tool.');
    this.busy = true;
    try {
      if (body.action === 'open-startup-settings') { await this.openUrl('ms-settings:startupapps'); return { message: 'Opened Windows startup settings. Changes are made there.' }; }
      if (body.action === 'open-task-manager') {
        await this.launch(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'Taskmgr.exe'), [], { gui: true });
        return { message: 'Opened Task Manager.' };
      }
      if (body.action === 'coding') {
        const project = (this.registry?.projects || []).find(item => item.id === body.projectId);
        if (!project) throw fail(400, 'Choose a registered project.');
        let stat; try { stat = await fs.stat(project.path); } catch { throw fail(404, 'That project folder is not available on this computer.'); }
        if (!stat.isDirectory()) throw fail(400, 'Choose a project folder.');
        await this.open(project.path, 'vscode'); await this.rememberProject(project.id);
        return { message: `Opened ${project.name} in VS Code.` };
      }
      if (!this.localAI) throw fail(503, 'The local AI controls are unavailable.');
      const result = await this.localAI.act({ action: 'unload-all' });
      return { message: `${result.message} Continue and other clients may load a model again; pause their suggestions if you want memory to stay free.` };
    } finally { this.busy = false; }
  }
}
module.exports = { SystemTools, summarizeProcesses, startupEntries };
