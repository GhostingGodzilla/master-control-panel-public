'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { RepoTools } = require('../lib/repo-tools');

async function tempDir(t, prefix = 'repo-sizes-') {
  const base = path.join(__dirname, '..', '.test-tmp');
  await fs.mkdir(base, { recursive: true });
  const dir = await fs.mkdtemp(path.join(base, prefix));
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return dir;
}

test('sizes git history, working files and dependencies, then caches the result', async t => {
  const dir = await tempDir(t);
  const repoPath = path.join(dir, 'demo');
  await fs.mkdir(path.join(repoPath, '.git', 'objects'), { recursive: true });
  await fs.mkdir(path.join(repoPath, 'node_modules', 'pkg'), { recursive: true });
  await fs.mkdir(path.join(repoPath, 'src'), { recursive: true });
  await fs.writeFile(path.join(repoPath, '.git', 'objects', 'blob.bin'), Buffer.alloc(130 * 1024 * 1024));
  await fs.writeFile(path.join(repoPath, 'node_modules', 'pkg', 'dep.js'), Buffer.alloc(60 * 1024 * 1024));
  await fs.writeFile(path.join(repoPath, 'src', 'big.bin'), Buffer.alloc(120 * 1024 * 1024));
  const tools = new RepoTools({ dataDir: dir, run: async () => ({ code: 0, stdout: '', stderr: '' }), fetch: async () => ({ ok: true, json: async () => ({}) }), now: () => Date.now() });
  const initial = await tools.sizeReport([{ id: 'repo-1', name: 'demo', path: repoPath }], true);
  assert.equal(initial.running, true, 'the background job returns while it runs');
  const report = await tools.sizeReportPromise;
  assert.equal(report.repos[0].name, 'demo');
  assert.ok(report.repos[0].flag.includes('History is larger than the files'));
  assert.ok(report.repos[0].bigFiles.some(file => file.path.endsWith('big.bin')));
  assert.ok(report.totals.dependencies >= 60 * 1024 * 1024);
  const cached = await tools.sizeReport([{ id: 'repo-1', name: 'demo', path: repoPath }]);
  assert.equal(cached.running, undefined || false, 'cache returns a completed report');
});
