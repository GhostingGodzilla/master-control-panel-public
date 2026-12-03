'use strict';
// Scheduled tasks: recurring jobs that run while the panel runs (it starts at Windows sign-in).
// Job types (Rust restart, MySQL backup, repo check...) are registered by server.js with a run()
// function; the person picks which ones to schedule and when on the Scheduled tasks page.
// A run that was missed while the PC was off is caught up once at the next start, but only for
// types that allow it (backups and checks, never a server restart), and only within 24 hours.
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

const TICK_MS = 30000;
const CATCH_UP_MS = 24 * 3600000;
const HISTORY = 100;
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const fail = (status, message) => Object.assign(new Error(message), { status });

// Next local time after `after` that matches the schedule.
//   { every: 'day', time: 'HH:MM' } | { every: 'week', days: [0-6], time } | { every: 'hours', hours: 1-24 }
function nextRun(schedule, after) {
  if (schedule.every === 'hours') return after + schedule.hours * 3600000;
  const [h, m] = schedule.time.split(':').map(Number);
  const d = new Date(after);
  d.setSeconds(0, 0); d.setHours(h, m);
  for (let i = 0; i < 8; i++) {
    if (d.getTime() > after && (schedule.every === 'day' || schedule.days.includes(d.getDay()))) return d.getTime();
    d.setDate(d.getDate() + 1); d.setHours(h, m, 0, 0);
  }
  return null;
}
function describe(schedule) {
  if (schedule.every === 'hours') return schedule.hours === 1 ? 'Every hour' : `Every ${schedule.hours} hours`;
  if (schedule.every === 'day') return `Every day at ${schedule.time}`;
  const days = [...schedule.days].sort((a, b) => ((a + 6) % 7) - ((b + 6) % 7));
  return `${days.length === 7 ? 'Every day' : days.map(d => DAYS[d]).join(', ')} at ${schedule.time}`;
}
function cleanSchedule(input) {
  const s = input && typeof input === 'object' ? input : {};
  if (s.every === 'hours') {
    const hours = Number(s.hours);
    if (!Number.isInteger(hours) || hours < 1 || hours > 24) throw fail(400, 'Choose every 1 to 24 hours.');
    return { every: 'hours', hours };
  }
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(String(s.time))) throw fail(400, 'Choose a time such as 04:00.');
  if (s.every === 'day') return { every: 'day', time: s.time };
  if (s.every === 'week') {
    const days = [...new Set(Array.isArray(s.days) ? s.days.map(Number) : [])].filter(d => Number.isInteger(d) && d >= 0 && d <= 6).sort();
    if (!days.length) throw fail(400, 'Choose at least one day.');
    return { every: 'week', days, time: s.time };
  }
  throw fail(400, 'Choose daily, weekly or every few hours.');
}

class Scheduler {
  constructor({ dataDir, now = Date.now, activity = null, notify = null } = {}) {
    this.file = path.join(dataDir, 'schedule.json'); this.now = now; this.activity = activity; this.notify = notify;
    this.types = new Map(); this.tasks = []; this.history = []; this.running = new Map(); this.timer = null;
    this.queue = Promise.resolve();
    this.ready = fs.readFile(this.file, 'utf8').then(text => {
      const saved = JSON.parse(text);
      this.tasks = Array.isArray(saved.tasks) ? saved.tasks : [];
      this.history = Array.isArray(saved.history) ? saved.history.slice(0, HISTORY) : [];
    }).catch(() => { });
  }
  // type: { label, description, source, link, catchUp, defaults: { schedule, options }, options(input) -> clean options, run(options, task) -> message }
  register(id, type) { this.types.set(id, { catchUp: false, source: 'schedule', options: () => ({}), ...type }); }
  save() {
    const snapshot = JSON.stringify({ tasks: this.tasks, history: this.history }, null, 1);
    this.queue = this.queue.catch(() => { }).then(async () => {
      await fs.mkdir(path.dirname(this.file), { recursive: true });
      await fs.writeFile(`${this.file}.tmp`, snapshot);
      await fs.rename(`${this.file}.tmp`, this.file);
    });
    return this.queue;
  }
  start() {
    if (this.timer || this.starting) return;
    this.starting = true; this.stopped = false;
    this.ready.then(() => {
      this.starting = false;
      if (this.stopped) return;
      // Missed while the panel was off: catch up once (if allowed and recent), otherwise move on.
      const now = this.now();
      for (const task of this.tasks) {
        if (!task.enabled || !task.nextAt || task.nextAt > now) continue;
        const type = this.types.get(task.type);
        if (!(type?.catchUp && now - task.nextAt < CATCH_UP_MS)) {
          this.log(task, { ok: true, skipped: true, message: 'Skipped: the panel was not running at the scheduled time.' });
          task.nextAt = nextRun(task.schedule, now);
        }
      }
      this.save().catch(() => { });
      this.timer = setInterval(() => this.tick().catch(() => { }), TICK_MS);
      this.timer.unref?.();
      this.tick().catch(() => { });
    });
  }
  stop() { this.stopped = true; clearInterval(this.timer); this.timer = null; }
  async tick() {
    await this.ready;
    const now = this.now();
    for (const task of this.tasks) if (task.enabled && task.nextAt && task.nextAt <= now && !this.running.has(task.id)) this.execute(task).catch(() => { });
  }
  log(task, result) {
    const type = this.types.get(task.type);
    const entry = { id: crypto.randomUUID(), task: task.id, type: task.type, label: task.label || type?.label || task.type, at: this.now(), ...result };
    this.history.unshift(entry);
    this.history.length = Math.min(this.history.length, HISTORY);
    task.last = { at: entry.at, ok: result.ok, skipped: Boolean(result.skipped), message: result.message };
    this.activity?.record({ source: type?.source || 'schedule', level: result.ok ? (result.skipped ? 'info' : 'ok') : 'error', text: `Scheduled: ${entry.label} - ${result.message}`, link: '/schedule' });
    return entry;
  }
  async execute(task, manual = false) {
    const type = this.types.get(task.type);
    if (!type) throw fail(400, 'This kind of task is no longer available.');
    if (this.running.has(task.id)) throw fail(409, 'This task is already running.');
    const started = this.now();
    this.running.set(task.id, started);
    if (!manual) task.nextAt = nextRun(task.schedule, Math.max(started, task.nextAt || 0));
    let result;
    try {
      const message = await type.run(task.options || {}, task);
      result = { ok: true, message: String(message || 'Done.').slice(0, 500) };
    } catch (error) {
      result = { ok: false, message: String(error.message || error).slice(0, 500) };
      if (!manual) this.notify?.(`${task.label || type.label} failed`, result.message);
    } finally { this.running.delete(task.id); }
    result.ms = this.now() - started;
    if (manual) result.manual = true;
    this.log(task, result);
    await this.save();
    return result;
  }
  view() {
    const now = this.now();
    return {
      now,
      types: [...this.types].map(([id, t]) => ({ id, label: t.label, description: t.description, link: t.link || null, catchUp: t.catchUp, defaults: t.defaults || null, optionsHelp: t.optionsHelp || null })),
      tasks: this.tasks.map(t => ({ ...t, label: t.label || this.types.get(t.type)?.label || t.type, when: describe(t.schedule), running: this.running.has(t.id), missingType: !this.types.has(t.type) })),
      history: this.history.slice(0, 50)
    };
  }
  async act(body) {
    await this.ready;
    const find = () => { const task = this.tasks.find(t => t.id === body.id); if (!task) throw fail(404, 'Task not found.'); return task; };
    if (body.action === 'add' || body.action === 'update') {
      const existing = body.action === 'update' ? find() : null;
      const typeId = existing ? existing.type : String(body.type || '');
      const type = this.types.get(typeId);
      if (!type) throw fail(400, 'Choose what the task should do.');
      if (!existing && this.tasks.length >= 50) throw fail(409, 'Keep up to 50 scheduled tasks.');
      const schedule = cleanSchedule(body.schedule);
      const options = type.options(body.options || {});
      const label = typeof body.label === 'string' && body.label.trim() ? body.label.trim().slice(0, 80) : '';
      const task = existing || { id: crypto.randomUUID(), type: typeId, createdAt: this.now(), last: null };
      Object.assign(task, { label, schedule, options, enabled: body.enabled !== false, nextAt: nextRun(schedule, this.now()) });
      if (!existing) this.tasks.push(task);
      await this.save();
      return { message: existing ? 'Task updated.' : `Task scheduled: ${describe(schedule)}.`, id: task.id };
    }
    if (body.action === 'toggle') {
      const task = find();
      task.enabled = Boolean(body.enabled);
      task.nextAt = task.enabled ? nextRun(task.schedule, this.now()) : null;
      await this.save();
      return { message: task.enabled ? 'Task turned on.' : 'Task paused.' };
    }
    if (body.action === 'remove') {
      const task = find();
      if (this.running.has(task.id)) throw fail(409, 'Wait for this task to finish first.');
      this.tasks = this.tasks.filter(t => t.id !== task.id);
      await this.save();
      return { message: 'Task removed.' };
    }
    if (body.action === 'run') {
      const task = find();
      const result = await this.execute(task, true);
      if (!result.ok) throw fail(502, result.message);
      return { message: result.message };
    }
    throw fail(400, 'Unknown schedule action.');
  }
}

module.exports = { Scheduler, nextRun, describe, cleanSchedule };
