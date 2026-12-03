'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { Alerts } = require('../lib/alerts');

async function tempDir(t) {
  const base = path.join(__dirname, '..', '.test-tmp');
  await fs.mkdir(base, { recursive: true });
  const dir = await fs.mkdtemp(path.join(base, 'alerts-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return dir;
}

test('collect combines valid sources, sorts severity, and converts thrown sources to warnings', async t => {
  const dir = await tempDir(t), alerts = new Alerts({ dataDir: dir, now: () => 1000 });
  alerts.add('rust', async () => [{ id: 'crash', level: 'error', title: 'Crashed', at: 5 }, { id: 'invalid', level: 'bogus', title: 'Ignore' }]);
  alerts.add('pc', async () => [{ id: 'drive', level: 'warn', title: 'Disk warning', at: 9 }]);
  alerts.add('myst', async () => { throw new Error('status unavailable'); });
  const result = await alerts.view();
  assert.deepEqual(result.alerts.map(a => a.id), ['rust:crash', 'pc:drive', 'panel:source-myst']);
  assert.equal(result.alerts[2].level, 'warn');
  assert.match(result.alerts[2].detail, /status unavailable/);
  assert.deepEqual(result.counts, { error: 1, warn: 2, info: 0 });
  assert.equal(await alerts.count(), 3);
});

test('dismiss hides through the current timestamp, but a newer occurrence returns', async t => {
  const dir = await tempDir(t);
  let now = 100, at = 90;
  const alerts = new Alerts({ dataDir: dir, now: () => now, cacheMs: 0 });
  alerts.add('rust', () => [{ id: 'same', level: 'error', title: 'Problem', at }]);
  await alerts.act({ action: 'dismiss', id: 'rust:same' });
  assert.equal((await alerts.view()).alerts.length, 0);
  assert.equal((await alerts.view()).dismissed.length, 1);
  at = 101; now = 102;
  await alerts.act({ action: 'refresh' });
  assert.equal((await alerts.view()).alerts.length, 1);
  await alerts.act({ action: 'restore', id: 'rust:same' });
  assert.equal((await alerts.view()).dismissed.length, 0);
});

test('dismiss-all respects workspace, refresh invalidates the cache, and save prunes 30-day-old dismissals', async t => {
  const dir = await tempDir(t);
  let now = 40 * 86400000, generated = 0;
  const alerts = new Alerts({ dataDir: dir, now: () => now, cacheMs: 5000 });
  alerts.add('source', () => [
    { id: 'a', level: 'error', title: `A${generated}`, workspace: 'rust', at: now },
    { id: 'b', level: 'info', title: `B${generated}`, workspace: 'pc', at: now }
  ]);
  await alerts.ready;
  alerts.dismissed['stale:item'] = now - 31 * 86400000;
  await alerts.act({ action: 'dismiss-all', workspace: 'rust' });
  assert.equal((await alerts.view({ workspace: 'rust' })).alerts.length, 0);
  assert.equal((await alerts.view({ workspace: 'pc' })).alerts.length, 1);
  generated++; now++;
  await alerts.act({ action: 'refresh' });
  assert.match((await alerts.view({ workspace: 'rust' })).alerts[0].title, /A1/);
  const saved = JSON.parse(await fs.readFile(path.join(dir, 'alerts.json'), 'utf8'));
  assert.equal(Object.hasOwn(saved.dismissed, 'stale:item'), false);
  assert.equal(await alerts.count(), 1);
});
