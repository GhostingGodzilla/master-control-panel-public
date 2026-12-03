'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { Scheduler, nextRun, describe, cleanSchedule } = require('../lib/scheduler');

async function tempDir(t) {
  const base = path.join(__dirname, '..', '.test-tmp');
  await fs.mkdir(base, { recursive: true });
  const dir = await fs.mkdtemp(path.join(base, 'scheduler-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return dir;
}
const local = (y, m, d, h = 0, min = 0) => new Date(y, m, d, h, min).getTime();

test('nextRun follows daily, weekly, and hourly schedules across day and week boundaries', () => {
  const monday = local(2026, 10, 2, 9); // Monday
  assert.equal(new Date(nextRun({ every: 'day', time: '08:00' }, monday)).getDate(), 3);
  assert.equal(new Date(nextRun({ every: 'day', time: '10:00' }, monday)).getHours(), 10);
  const fri = local(2026, 10, 6, 20); // Friday
  const nextThu = nextRun({ every: 'week', days: [4], time: '14:00' }, fri);
  assert.equal(new Date(nextThu).getDay(), 4);
  assert.equal(new Date(nextThu).getDate(), 12);
  assert.equal(nextRun({ every: 'hours', hours: 3 }, fri), fri + 3 * 3600000);
  assert.equal(describe({ every: 'week', days: [1, 0, 6], time: '12:30' }), 'Mon, Sat, Sun at 12:30');
});

test('cleanSchedule normalizes valid schedules and reports validation errors', () => {
  assert.deepEqual(cleanSchedule({ every: 'hours', hours: '4' }), { every: 'hours', hours: 4 });
  assert.deepEqual(cleanSchedule({ every: 'week', days: ['5', 1, 5, 9], time: '07:05' }), { every: 'week', days: [1, 5], time: '07:05' });
  for (const input of [{ every: 'hours', hours: 0 }, { every: 'hours', hours: 25 }, { every: 'day', time: '24:00' }, { every: 'week', days: [], time: '08:00' }, { every: 'year', time: '08:00' }]) {
    assert.throws(() => cleanSchedule(input), error => error.status === 400);
  }
});

test('start catches up eligible recent work once and skips stale or non-catch-up work', async t => {
  const dir = await tempDir(t), now = local(2026, 10, 2, 10);
  const scheduler = new Scheduler({ dataDir: dir, now: () => now });
  t.after(() => scheduler.stop());
  await scheduler.ready;
  const ran = [];
  scheduler.register('backup', { catchUp: true, run: async () => { ran.push('backup'); return 'saved'; } });
  scheduler.register('restart', { catchUp: false, run: async () => { ran.push('restart'); } });
  const schedule = { every: 'hours', hours: 1 };
  scheduler.tasks = [
    { id: 'recent', type: 'backup', schedule, options: {}, enabled: true, nextAt: now - 1000 },
    { id: 'missed', type: 'restart', schedule, options: {}, enabled: true, nextAt: now - 1000 },
    { id: 'old', type: 'backup', schedule, options: {}, enabled: true, nextAt: now - 25 * 3600000 }
  ];
  scheduler.start();
  await new Promise(resolve => setImmediate(resolve));
  await scheduler.ready;
  await Promise.all([scheduler.save(), ...Array.from(scheduler.running.keys(), id => scheduler.execute(scheduler.tasks.find(task => task.id === id)))]);
  // The immediate tick launches the catch-up task asynchronously.
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(ran, ['backup']);
  assert.equal(scheduler.tasks.find(task => task.id === 'missed').last.skipped, true);
  assert.equal(scheduler.tasks.find(task => task.id === 'old').last.skipped, true);
  assert.equal(scheduler.history.filter(entry => entry.task === 'recent').length, 1);
});

test('execute records success/failure and only notifies for failed scheduled runs', async t => {
  const dir = await tempDir(t), messages = [], activity = [];
  const scheduler = new Scheduler({ dataDir: dir, now: () => 1000, notify: (...args) => messages.push(args), activity: { record: entry => activity.push(entry) } });
  await scheduler.ready;
  scheduler.register('job', { label: 'Backup', run: async options => { if (options.fail) throw new Error('disk failed'); return 'OK'; } });
  const task = { id: 'a', type: 'job', schedule: { every: 'hours', hours: 2 }, options: {}, enabled: true };
  assert.deepEqual(await scheduler.execute(task), { ok: true, message: 'OK', ms: 0 });
  task.options.fail = true;
  assert.equal((await scheduler.execute(task)).ok, false);
  assert.equal(messages.length, 1);
  assert.match(messages[0][1], /disk failed/);
  assert.equal((await scheduler.execute(task, true)).ok, false);
  assert.equal(messages.length, 1);
  assert.equal(task.last.ok, false);
  assert.equal(scheduler.history.length, 3);
  assert.equal(activity.length, 3);
  assert.equal(scheduler.history[0].manual, true);
  await scheduler.save();
});

test('act adds, updates, toggles, runs, removes, and enforces the task limit', async t => {
  const dir = await tempDir(t), scheduler = new Scheduler({ dataDir: dir, now: () => local(2026, 10, 2, 9) });
  await scheduler.ready;
  scheduler.register('job', { label: 'Job', options: value => ({ value: String(value.value || '') }), run: async options => options.value || 'ran' });
  const added = await scheduler.act({ action: 'add', type: 'job', schedule: { every: 'day', time: '10:00' }, options: { value: 'first' }, label: '  sample  ' });
  let task = scheduler.tasks[0];
  assert.equal(task.label, 'sample');
  assert.equal((await scheduler.act({ action: 'update', id: added.id, schedule: { every: 'hours', hours: 2 }, options: { value: 'updated' } })).message, 'Task updated.');
  assert.equal(task.options.value, 'updated');
  await scheduler.act({ action: 'toggle', id: added.id, enabled: false });
  assert.equal(task.enabled, false);
  await scheduler.act({ action: 'toggle', id: added.id, enabled: true });
  assert.equal((await scheduler.act({ action: 'run', id: added.id })).message, 'updated');
  while (scheduler.tasks.length < 50) await scheduler.act({ action: 'add', type: 'job', schedule: { every: 'hours', hours: 1 } });
  await assert.rejects(scheduler.act({ action: 'add', type: 'job', schedule: { every: 'hours', hours: 1 } }), error => error.status === 409);
  await scheduler.act({ action: 'remove', id: added.id });
  assert.equal(scheduler.tasks.length, 49);
  await scheduler.save();
  const stored = JSON.parse(await fs.readFile(path.join(dir, 'schedule.json'), 'utf8'));
  assert.equal(stored.tasks.length, 49);
});
