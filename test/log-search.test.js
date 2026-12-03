'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { LogSearch, lineDate } = require('../lib/log-search');

async function tempDir(t) {
  const base = path.join(__dirname, '..', '.test-tmp');
  await fs.mkdir(base, { recursive: true });
  const dir = await fs.mkdtemp(path.join(base, 'log-search-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return dir;
}

test('lineDate recognizes ISO, Apache error/access, MySQL and Rust timestamps', () => {
  assert.equal(lineDate('2026-11-03T12:00:00Z error'), '2026-11-03');
  assert.equal(lineDate('[Tue Nov 03 12:00:00.1 2026] [error] failed'), '2026-11-03');
  assert.equal(lineDate('[03/Nov/2026:12:00:00 +0000] GET /'), '2026-11-03');
  assert.equal(lineDate('2026-11-03 12:00:00 ready for connections'), '2026-11-03');
  assert.equal(lineDate('11/03/2026 12:00:00 [Info] startup'), '2026-11-03');
  assert.equal(lineDate('no date here'), null);
});

test('search filters query, selected logs, workspace, dates and classified level; matching text is redacted', async t => {
  const dir = await tempDir(t);
  const a = path.join(dir, 'a.log'), b = path.join(dir, 'b.log');
  await fs.writeFile(a, [
    '2026-11-01T10:00:00Z error token=secret glpat-abcdefghijklmnop',
    '2026-11-02T10:00:00Z warning token=another',
    '2026-11-03T10:00:00Z ERROR password=hunter2'
  ].join('\n'));
  await fs.writeFile(b, '2026-11-03T11:00:00Z error token=other\n');
  const logs = [
    { id: 'a', name: 'A', path: a, workspace: 'rust' },
    { id: 'b', name: 'B', path: b, workspace: 'pc' },
    { id: 'gone', name: 'Gone', path: path.join(dir, 'gone.log'), workspace: 'rust' }
  ];
  const search = new LogSearch({ logs: async () => logs });
  const result = await search.search({ q: 'error', workspace: 'rust', from: '2026-11-02', to: '2026-11-03', level: 'error' });
  assert.equal(result.results.length, 1);
  assert.equal(result.results[0].date, '2026-11-03');
  assert.equal(result.results[0].line, 3);
  assert.match(result.results[0].text, /password=\[REDACTED\]/);
  assert.doesNotMatch(result.results[0].text, /hunter2/);
  assert.equal(result.files[1].missing, true);
  assert.equal((await search.list())[0].exists, true);
  assert.equal((await search.search({ q: 'error', logs: ['b'] })).results.length, 1);
  for (const q of ['', 'x', 'x'.repeat(201)]) await assert.rejects(search.search({ q }), error => error.status === 400);
  await assert.rejects(search.search({ q: 'ok', from: '11/03/2026' }), error => error.status === 400);
});

test('search caps a busy log at 200 matching lines and redacts every returned match', async t => {
  const dir = await tempDir(t), file = path.join(dir, 'busy.log');
  await fs.writeFile(file, Array.from({ length: 205 }, (_, i) => `2026-11-03T12:00:00Z error token=secret${i}`).join('\n'));
  const search = new LogSearch({ logs: async () => [{ id: 'busy', name: 'Busy', path: file }] });
  const result = await search.search({ q: 'error' });
  assert.equal(result.results.length, 200);
  assert.equal(result.files[0].hits, 205);
  assert.equal(result.truncated, true);
  assert.ok(result.results.every(row => !row.text.includes('secret')));
});
