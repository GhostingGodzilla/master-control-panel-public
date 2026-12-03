'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { syncRepo, RepoSync } = require('../lib/sync');

function git(dir, ...args) { return execFileSync('git', ['-C', dir, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }); }

// A bare "GitLab" repo, this PC's clone, and someone else's clone that pushes new work.
async function setup(t) {
  const base = path.join(__dirname, '..', '.test-tmp');
  await fs.mkdir(base, { recursive: true });
  const dir = await fs.mkdtemp(path.join(base, 'sync-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch(() => { }));
  const remote = path.join(dir, 'remote.git'), mine = path.join(dir, 'mine'), theirs = path.join(dir, 'theirs');
  execFileSync('git', ['init', '--bare', '-b', 'main', remote]);
  execFileSync('git', ['clone', '-q', remote, theirs], { stdio: 'ignore' });
  await fs.writeFile(path.join(theirs, 'a.txt'), 'one\n');
  git(theirs, 'add', '.'); git(theirs, 'commit', '-qm', 'first'); git(theirs, 'push', '-q', 'origin', 'HEAD:main');
  execFileSync('git', ['clone', '-q', remote, mine], { stdio: 'ignore' });
  const push = async (file, text) => { await fs.writeFile(path.join(theirs, file), text); git(theirs, 'add', '.'); git(theirs, 'commit', '-qm', file); git(theirs, 'push', '-q', 'origin', 'HEAD:main'); };
  const repo = { id: 'mine', path: mine, remotes: [{ name: 'origin', url: remote }] };
  return { mine, theirs, push, repo };
}

test('check reports new commits without changing anything; update fast-forwards', async t => {
  const { mine, push, repo } = await setup(t);
  assert.equal((await syncRepo(repo, false)).state, 'current');
  await push('b.txt', 'two\n');
  const before = git(mine, 'rev-parse', 'HEAD');
  const checked = await syncRepo(repo, false);
  assert.equal(checked.state, 'behind'); assert.equal(checked.behind, 1);
  assert.equal(git(mine, 'rev-parse', 'HEAD'), before);
  const updated = await syncRepo(repo, true);
  assert.equal(updated.state, 'updated');
  assert.equal((await fs.readFile(path.join(mine, 'b.txt'), 'utf8')).trim(), 'two');   // autocrlf may add \r
});

test('local work is never overwritten: uncommitted changes and unpushed commits are skipped', async t => {
  const { mine, push, repo } = await setup(t);
  await push('b.txt', 'two\n');
  await fs.writeFile(path.join(mine, 'a.txt'), 'my edit\n');
  const dirty = await syncRepo(repo, true);
  assert.equal(dirty.state, 'dirty');
  assert.equal((await fs.readFile(path.join(mine, 'a.txt'), 'utf8')).trim(), 'my edit');
  git(mine, 'commit', '-qam', 'mine');
  const head = git(mine, 'rev-parse', 'HEAD');
  const diverged = await syncRepo(repo, true);
  assert.equal(diverged.state, 'diverged');
  assert.equal(git(mine, 'rev-parse', 'HEAD'), head);
});

test('repos without a remote or upstream are reported, and one job runs at a time', async t => {
  const { mine, repo } = await setup(t);
  assert.equal((await syncRepo({ ...repo, remotes: [] }, true)).state, 'no-remote');
  git(mine, 'checkout', '-qb', 'local-only');
  assert.equal((await syncRepo(repo, true)).state, 'no-upstream');
  let release;
  const sync = new RepoSync(() => new Promise(resolve => { release = () => resolve({ code: 1, stdout: '', stderr: '' }); }));
  sync.start([repo], false);
  assert.throws(() => sync.start([repo], true), /already running/);
  release();
});
