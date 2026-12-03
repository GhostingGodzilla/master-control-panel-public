'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { MystExtras } = require('../lib/myst-extras');

async function tempDir(t) {
  const base = path.join(__dirname, '..', '..', '..', '.test-tmp');
  await fs.mkdir(base, { recursive: true });
  const dir = await fs.mkdtemp(path.join(base, 'myst-extras-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return dir;
}
const status = (state, uptimeMs = 1000000, extras = {}) => ({
  diagnosis: { state, title: state }, node: { uptimeMs, answering: false }, ...extras
});

test('check opens and closes outages, records uptime rollback restarts, and emits down alerts', async t => {
  const dir = await tempDir(t); let now = 1000000, current = status('stopped', 500000);
  const extras = new MystExtras({ dataDir: dir, now: () => now, myst: { status: async () => current } });
  await extras.ready;
  await extras.check();
  assert.equal(extras.open().state, 'stopped');
  now += 6 * 60000;
  assert.equal(extras.alerts()[0].level, 'error');
  current = status('stopped', 100000);
  now += 60000;
  await extras.check();
  assert.equal(extras.data.restarts.length, 1);
  current = status('online', 50000);
  now += 60000;
  await extras.check();
  assert.equal(extras.open(), null);
  assert.equal(extras.data.outages[0].end, now);
  assert.equal(extras.data.outages[0].recovered, null);
});

test('automatic recovery observes delay, pause and user stop; stops after three recent attempts', async t => {
  const dir = await tempDir(t); let now = 100 * 60000, actions = [];
  const myst = { last: null, act: ({ action }) => actions.push(action) };
  const extras = new MystExtras({ dataDir: dir, now: () => now, myst });
  await extras.ready;
  extras.data.settings = { autoRecover: true, afterMinutes: 10 };
  extras.data.outages.push({ start: now - 9 * 60000, end: null, state: 'hung-node', title: 'Hung', recovered: null });
  assert.equal(await extras.recover({}, now), false);
  const current = extras.open();
  assert.equal(await extras.recover({ pausedBy: 'Turbo' }, now), false);
  assert.equal(await extras.recover({ job: true }, now), false);
  assert.equal(await extras.recover({}, now), false); // less than the configured threshold
  current.start = now - 11 * 60000;
  assert.equal(await extras.recover({}, now), true);
  assert.deepEqual(actions, ['fix']);
  assert.equal(current.recovered, 'auto');

  current.recovered = null;
  extras.data.fixes = [1, 2, 3].map(i => ({ at: now - i * 20 * 60000 }));
  assert.equal(await extras.recover({}, now), true);
  assert.equal(current.recovered, 'gave-up');
  assert.equal(actions.length, 1);

  const stopped = { start: now - 3600000, end: null, state: 'stopped', title: 'Stopped', recovered: null };
  extras.data.outages.push(stopped);
  myst.last = { label: 'Stop node', ok: true };
  assert.equal(await extras.recover({}, now), false);
  assert.equal(actions.length, 1);
});

test('damaged launcher settings count as down, and automatic recovery runs Fix it for them', async t => {
  const dir = await tempDir(t); let now = 100 * 60000; const actions = [];
  const extras = new MystExtras({ dataDir: dir, now: () => now, myst: { last: null, status: async () => status('launcher-data'), act: ({ action }) => actions.push(action) } });
  await extras.ready;
  extras.data.settings = { autoRecover: true, afterMinutes: 10 };
  await extras.check();
  assert.equal(extras.open().state, 'launcher-data');
  now += 11 * 60000;
  await extras.check();
  assert.deepEqual(actions, ['fix'], 'a damaged-settings outage is repaired by Fix it, not Start');
});

test('settings validation, daily grouping, earnedPerDay, and persistence', async t => {
  const dir = await tempDir(t); let now = new Date(2026, 0, 3, 12).getTime();
  const extras = new MystExtras({ dataDir: dir, now: () => now, myst: {} });
  await extras.ready;
  await assert.rejects(extras.act({ action: 'settings', settings: { afterMinutes: 4 } }), error => error.status === 400);
  await extras.act({ action: 'settings', settings: { autoRecover: true, afterMinutes: 15 } });
  assert.deepEqual(extras.data.settings, { autoRecover: true, afterMinutes: 15 });
  extras.data.earnings = [
    { at: new Date(2026, 0, 1, 9).getTime(), total: 10 },
    { at: new Date(2026, 0, 1, 22).getTime(), total: 11 },
    { at: new Date(2026, 0, 2, 9).getTime(), total: 13 }
  ];
  assert.deepEqual(extras.daily(extras.data.earnings, 'total'), [{ date: '2026-01-01', value: 11 }, { date: '2026-01-02', value: 13 }]);
  const view = await extras.view();
  assert.deepEqual(view.earnedPerDay, [{ date: '2026-01-02', value: 2 }]);
  await extras.save();
  const disk = JSON.parse(await fs.readFile(path.join(dir, 'mystnodes-history.json'), 'utf8'));
  assert.equal(disk.settings.afterMinutes, 15);
});
