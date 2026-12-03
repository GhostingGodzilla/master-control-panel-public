'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { ActivityLog } = require('../lib/activity');

async function tempDir(t) {
  const base = path.join(__dirname, '..', '.test-tmp');
  await fs.mkdir(base, { recursive: true });
  const dir = await fs.mkdtemp(path.join(base, 'activity-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return dir;
}

test('record redacts secrets, normalizes values, and limits stored entries and text', async t => {
  const dir = await tempDir(t), log = new ActivityLog({ dataDir: dir, now: () => 123, limit: 2, delay: 60000 });
  log.addSource('rust', 'Rust');
  t.after(() => log.flush());
  const first = log.record({ source: 'rust', level: 'ok', link: '/rust/server', text: 'password=abc glpat-abcdefghijklmnop   done' });
  assert.match(first.text, /password=\[REDACTED\]/);
  assert.match(first.text, /\[REDACTED\]/);
  assert.doesNotMatch(first.text, /abc|glpat-/);
  assert.equal(first.source, 'rust');
  assert.equal(log.record({ text: '   ' }), null);
  log.record({ source: 'unknown', level: 'invalid', link: 'https://bad', text: 'x'.repeat(600) });
  log.record({ text: 'newest' });
  assert.equal(log.entries.length, 2);
  assert.equal(log.entries[0].text, 'newest');
  assert.equal(log.entries[1].text.length, 500);
  assert.equal(log.entries[1].source, 'panel');
  assert.equal(log.entries[1].level, 'info');
  assert.equal(log.entries[1].link, null);
});

test('view filters by source, level, query and time, clamps limit, and persists flushes', async t => {
  const dir = await tempDir(t);
  let now = 1000;
  const log = new ActivityLog({ dataDir: dir, now: () => now, delay: 60000 });
  log.addSource('rust', 'Rust');
  t.after(() => log.flush());
  await log.ready;
  log.record({ source: 'rust', level: 'error', text: 'RCON failed' });
  now += 1;
  log.record({ source: 'pc', level: 'ok', text: 'Drive healthy' });
  now += 1;
  log.record({ source: 'rust', level: 'error', text: 'RCON timeout' });
  const view = await log.view({ source: 'rust', level: 'error', q: 'rcon', since: 1001, limit: 1 });
  assert.equal(view.total, 1);
  assert.equal(view.entries.length, 1);
  assert.equal(view.entries[0].text, 'RCON timeout');
  assert.equal(view.sources.rust, 'Rust');
  assert.equal((await log.view({ limit: 0 })).entries.length, 3);
  await log.flush();
  const disk = JSON.parse(await fs.readFile(path.join(dir, 'activity.json'), 'utf8'));
  assert.equal(disk.entries.length, 3);
  assert.equal(disk.entries[0].text, 'RCON timeout');
});
