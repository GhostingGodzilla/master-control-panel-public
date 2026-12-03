'use strict';
// Things the panel can start and stop. Every service is a fixed entry from projects.json; a
// webpage can only name a service id, never a program or arguments. Started services run
// detached, so closing or stopping the panel never stops them.
const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
const win = require('./winproc');

function httpError(status, message) { return Object.assign(new Error(message), { status }); }
function firstLine(text) { return String(text || '').split(/\r?\n/).map(l => l.trim()).find(Boolean) || ''; }
function ago(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 90) return `${s} s ago`;
  if (s < 5400) return `${Math.round(s / 60)} min ago`;
  if (s < 172800) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} days ago`;
}

// "stop": "task" services are a worker that a Windows scheduled task runs. Start and Stop run that task, so the panel and the task never start
// two workers; the worker's lock supplies its candidate PID and heartbeat, its command line confirms
// that it is the sync worker, and its status file gives the last successful cycle.
const TASK_LOCK_STALE_MS = 10 * 60 * 1000;
const TASK_SLOW_MS = 2 * 60 * 1000;

class Services {
  constructor(list, { resolve, dataDir }) {
    this.dataDir = dataDir;
    this.pidFile = path.join(dataDir, 'services.json');
    this.busy = new Set();
    this.list = list.map(s => {
      const exe = s.exe === 'node' ? process.execPath : resolve(s.exe);
      const cwd = s.cwd ? resolve(s.cwd) : path.dirname(exe);
      return { ...s, exe, cwd, log: s.log ? resolve(s.log) : null, image: (s.image || path.basename(exe)).toLowerCase(), args: s.args || [],
        lock: s.lock ? resolve(s.lock) : null, statusFile: s.statusFile ? resolve(s.statusFile) : null,
        script: s.stop === 'task' && s.args?.[0] ? path.resolve(cwd, s.args[0]) : null };
    });
  }

  // Heartbeat freshness says whether sync is healthy, not whether its worker is alive.
  taskLock(s) {
    try {
      if (!s.lock) return null;
      const stale = Date.now() - fsSync.statSync(s.lock).mtimeMs > TASK_LOCK_STALE_MS;
      const pid = Number(fsSync.readFileSync(s.lock, 'utf8').trim());
      return Number.isInteger(pid) && pid > 0 ? { pid, stale } : null;
    } catch { return null; }
  }

  taskDetail(s, running) {
    let last = null;
    try { last = Date.parse(JSON.parse(fsSync.readFileSync(s.statusFile, 'utf8').replace(/^﻿/, '')).last_success_utc); } catch { /* no status yet */ }
    if (!Number.isFinite(last)) return running ? 'Running; no completed sync yet.' : 'No completed sync on this PC yet.';
    const age = Date.now() - last;
    if (!running) return `Stopped. Last sync ${ago(age)}.`;
    return age > TASK_SLOW_MS ? `Last sync ${ago(age)}: check the log.` : `Last sync ${ago(age)}.`;
  }

  async taskStatus(s) {
    const lock = this.taskLock(s), pid = lock?.pid;
    const list = await win.processList();
    const running = Boolean(pid && (list.get(s.image) || []).includes(pid) && await this.isTaskWorker(s, pid));
    const exists = fsSync.existsSync(s.exe) && (!s.script || fsSync.existsSync(s.script));
    const detail = this.taskDetail(s, running);
    return { ...this.about(s), port: null, running, responding: running, external: false,
      pid: running ? pid : null, busy: this.busy.has(s.id), exists, log: Boolean(s.log),
      detail: running && lock.stale ? `Sync heartbeat is overdue: check the log. ${detail}` : detail };
  }

  // True only when that PID is this service's worker script (a lock can outlive its process and
  // Windows reuses PIDs, so never end a process on the lock file's word alone).
  async isTaskWorker(s, pid) {
    const script = (s.script || '').toLowerCase().replace(/\\/g, '/');
    if (!script) return false;
    return (await win.processDetails(s.image)).some(p => p.Pid === pid
      && String(p.CommandLine || '').toLowerCase().replace(/\\/g, '/').includes(script));
  }
  get(id) {
    const service = this.list.find(s => s.id === id);
    if (!service) throw httpError(404, 'Unknown service.');
    return service;
  }
  pids() { try { return JSON.parse(fsSync.readFileSync(this.pidFile, 'utf8')); } catch { return {}; } }
  savePids(value) { fsSync.mkdirSync(this.dataDir, { recursive: true }); fsSync.writeFileSync(this.pidFile, JSON.stringify(value, null, 2)); }

  about(s) { return { id: s.id, name: s.name, description: s.description, workspace: s.workspace || null, url: s.url || null, confirmStop: s.confirmStop || null }; }
  async status(id) {
    const s = this.get(id);
    if (s.stop === 'task') return this.taskStatus(s);
    const list = await win.processList();
    const pids = list.get(s.image) || [];
    let running, pid = null, external = false;
    if (s.stop === 'pid') {
      const saved = this.pids()[s.id];
      running = Boolean(saved && pids.includes(saved.pid));
      if (running) pid = saved.pid;
    } else running = pids.length > 0;
    const responding = s.port ? await win.portOpen(s.port) : running;
    if (!running && responding && s.stop === 'pid') external = true;   // started outside the panel, e.g. npm start
    return { ...this.about(s), port: s.port || null, running: running || external, responding, external, pid, busy: this.busy.has(s.id), exists: fsSync.existsSync(s.exe), log: Boolean(s.log) };
  }
  statusAll() { return Promise.all(this.list.map(s => this.status(s.id))); }

  async start(id) {
    const s = this.get(id);
    if (this.busy.has(id)) throw httpError(409, `${s.name} is already starting or stopping.`);
    const current = await this.status(id);
    if (current.running) return { message: `${s.name} is already running.` };
    if (!current.exists) throw httpError(400, `${s.name} was not found at ${s.exe}.`);
    if (s.port && current.responding) throw httpError(409, `Port ${s.port} is already in use by another program, so ${s.name} cannot start.`);
    if (s.stop === 'task') return this.startTask(s);
    this.busy.add(id);
    try {
      if (s.log) {
        await fs.mkdir(path.dirname(s.log), { recursive: true });
        await fs.appendFile(s.log, `\n==== started by Master Control Panel ${new Date().toISOString()} ====\n`);
      }
      const child = await win.detached(s.exe, s.args, { cwd: s.cwd, out: s.log });
      if (s.stop === 'pid') this.savePids({ ...this.pids(), [s.id]: { pid: child.pid, startedAt: new Date().toISOString() } });
      for (let i = 0; i < 20; i++) {
        await sleep(300);
        win.forgetProcesses();
        const now = await this.status(id);
        if (now.running && (!s.port || now.responding)) return { message: `${s.name} started.` };
        if (!now.running && i > 4) break;
      }
      const after = await this.status(id);
      if (after.running) return { message: `${s.name} is starting. It may take a few more seconds to answer.` };
      throw httpError(500, `${s.name} did not start. Check its log${s.port ? `; port ${s.port} may be in use` : ''}.`);
    } finally { this.busy.delete(id); win.forgetProcesses(); }
  }

  async stop(id) {
    const s = this.get(id);
    if (this.busy.has(id)) throw httpError(409, `${s.name} is already starting or stopping.`);
    const current = await this.status(id);
    if (!current.running) return { message: `${s.name} is not running.` };
    if (current.external) throw httpError(409, `${s.name} was started outside this panel. Stop it in the window that started it.`);
    this.busy.add(id);
    try {
      if (s.stop === 'task') {
        await win.run('schtasks.exe', ['/End', '/TN', s.task], { timeout: 15000 });
        // Ending the task can leave its node worker behind; end that worker too, but only after
        // checking its command line.
        win.forgetProcesses();
        const left = await this.taskStatus(s);
        if (left.running && left.pid && await this.isTaskWorker(s, left.pid))
          await win.run('taskkill.exe', ['/PID', String(left.pid), '/T', '/F'], { timeout: 15000 });
      } else if (s.stop === 'pid') {
        await win.run('taskkill.exe', ['/PID', String(current.pid), '/T', '/F'], { timeout: 15000 });
        const pids = this.pids(); delete pids[s.id]; this.savePids(pids);
      } else if (s.stop === 'mysql') {
        // Clean shutdown first (XAMPP's root has no password by default); force-stop like XAMPP if that fails.
        const admin = path.join(path.dirname(s.exe), 'mysqladmin.exe');
        const clean = fsSync.existsSync(admin) ? await win.run(admin, ['-u', 'root', 'shutdown'], { timeout: 20000 }) : { code: 1 };
        if (clean.code !== 0) await win.run('taskkill.exe', ['/IM', s.image, '/F'], { timeout: 15000 });
      } else {
        await win.run('taskkill.exe', ['/IM', s.image, '/F'], { timeout: 15000 });
      }
      for (let i = 0; i < 40; i++) {
        win.forgetProcesses();
        if (!(await this.status(id)).running) return { message: `${s.name} stopped.` };
        await sleep(300);
      }
      throw httpError(500, `${s.name} did not stop. Try again or use Task Manager.`);
    } finally { this.busy.delete(id); win.forgetProcesses(); }
  }

  async startTask(s) {
    this.busy.add(s.id);
    try {
      const result = await win.run('schtasks.exe', ['/Run', '/TN', s.task], { timeout: 15000 });
      if (result.code !== 0)
        throw httpError(500, `Windows could not run the "${s.task}" task (${firstLine(result.stderr || result.stdout) || `exit ${result.code}`}). If it is missing, run the website's sync setup again.`);
      for (let i = 0; i < 30; i++) {
        await sleep(300);
        win.forgetProcesses();
        if ((await this.taskStatus(s)).running) return { message: `${s.name} started.` };
      }
      throw httpError(500, `${s.name} did not start. Check its log.`);
    } finally { this.busy.delete(s.id); win.forgetProcesses(); }
  }
}
module.exports = { Services };
