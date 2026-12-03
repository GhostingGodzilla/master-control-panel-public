'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { WebsiteTools } = require('../lib/websites');

async function tempDir(t, prefix = 'db-sizes-') {
  const base = path.join(__dirname, '..', '..', '..', '.test-tmp');
  await fs.mkdir(base, { recursive: true });
  const dir = await fs.mkdtemp(path.join(base, prefix));
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return dir;
}

function fakeMysql(text) {
  return (file, args, options) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    setImmediate(() => {
      child.stdout.write(text);
      child.stdout.end();
      child.emit('close', 0);
    });
    return child;
  };
}

test('stores database size history and exposes daily deltas', async t => {
  const dir = await tempDir(t);
  const now = Date.UTC(2026, 10, 3, 12, 0, 0);
  const tools = new WebsiteTools({
    registry: { projects: [], logs: new Map() },
    services: { list: [] },
    dataDir: dir,
    phpLogs: [],
    now: () => now,
    run: fakeMysql('forum_x\t104857600\t12\nblog\t20971520\t3\n')
  });
  await tools.act({ action: 'db-sizes' });
  let view = await tools.view();
  assert.equal(view.dbSizes.databases.length, 2);
  assert.equal(view.dbSizes.databases[0].name, 'forum_x');
  assert.equal(view.dbSizes.databases[0].bytes, 104857600);
  assert.equal(view.dbSizes.databases[1].name, 'blog');
  tools.state.dbSizes.byName.forum_x = { history: [{ date: '2026-10-01', bytes: 50 * 1024 * 1024, tables: 8 }, { date: '2026-11-03', bytes: 104857600, tables: 12 }] };
  tools.state.dbSizes.byName.blog = { history: [{ date: '2026-10-01', bytes: 10 * 1024 * 1024, tables: 2 }, { date: '2026-11-03', bytes: 20971520, tables: 3 }] };
  tools.state.dbSizes.checkedAt = now;
  view = await tools.view();
  assert.equal(view.dbSizes.databases[0].change30d, 50 * 1024 * 1024);
  assert.equal(view.dbSizes.databases[1].change30d, 10 * 1024 * 1024);
  assert.ok(view.dbSizes.databases[0].history.at(-1).date.endsWith('11-03'));
  assert.equal(view.dbSizes.databases[0].history.length, 2);
});

test('readings on different days add to the history instead of replacing it', async t => {
  const dir = await tempDir(t);
  let now = Date.UTC(2026, 10, 1, 12, 0, 0), output = 'forum_x\t1000\t5\n';
  const tools = new WebsiteTools({ registry: { projects: [], logs: new Map() }, services: { list: [] }, dataDir: dir, phpLogs: [], now: () => now, run: (...args) => fakeMysql(output)(...args) });
  await tools.act({ action: 'db-sizes' });
  now += 8 * 86400000; output = 'forum_x\t3000\t6\n';
  await tools.act({ action: 'db-sizes' });
  const db = (await tools.view()).dbSizes.databases[0];
  assert.deepEqual(db.history.map(h => h.bytes), [1000, 3000]);
  assert.equal(db.change7d, 2000);
  assert.equal(db.tables, 6);
});
