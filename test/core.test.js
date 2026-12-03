'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { nameHosts, describeRemote, parseRemotes, readGit } = require('../lib/repos');
const { tail } = require('../lib/tail');

async function tempDir(t, name) {
  const base = path.join(__dirname, '..', '.test-tmp');
  await fs.mkdir(base, { recursive: true });
  const dir = await fs.mkdtemp(path.join(base, `${name}-`));
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return dir;
}

test('git remotes become GitLab and GitHub web links without credentials', () => {
  assert.deepEqual(describeRemote('git@gitlab.com:my-group/tools/app.git'), { url: 'git@gitlab.com:my-group/tools/app.git', web: 'https://gitlab.com/my-group/tools/app', provider: 'GitLab.com', path: 'my-group/tools/app' });
  nameHosts({ 'gitlab.example.com': 'Work GitLab' });
  const eg = describeRemote('git@ssh.gitlab.example.com:team/project.git');
  assert.equal(eg.web, 'https://gitlab.example.com/team/project');
  assert.equal(eg.provider, 'Work GitLab');
  assert.equal(describeRemote('ssh://git@gitlab.com:2222/a/b.git').web, 'https://gitlab.com/a/b');
  const gh = describeRemote('https://user:secret-token@github.com/someone/site.git');
  assert.equal(gh.web, 'https://github.com/someone/site');
  assert.equal(gh.provider, 'GitHub');
  assert.doesNotMatch(JSON.stringify(gh), /secret-token/);
  assert.equal(describeRemote('C:/repos/local.git').web, null);
  const links = parseRemotes('[core]\n\tbare = false\n[remote "origin"]\n\turl = git@gitlab.com:me/bf.git\n\tpushurl = git@gitlab.com:me/bf.git\n\tpushurl = git@ssh.gitlab.example.com:rust/bf.git\n[branch "main"]\n\tremote = origin\n');
  assert.deepEqual(links.map(l => l.web), ['https://gitlab.com/me/bf', 'https://gitlab.example.com/rust/bf']);
});

test('readGit finds the branch and remotes of normal checkouts and worktrees', async t => {
  const dir = await tempDir(t, 'git');
  const repo = path.join(dir, 'repo'), tree = path.join(dir, 'tree');
  await fs.mkdir(path.join(repo, '.git', 'worktrees', 'tree'), { recursive: true });
  await fs.writeFile(path.join(repo, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  await fs.writeFile(path.join(repo, '.git', 'config'), '[remote "origin"]\n\turl = git@gitlab.com:me/repo.git\n');
  await fs.writeFile(path.join(repo, '.git', 'worktrees', 'tree', 'HEAD'), 'ref: refs/heads/feature/x\n');
  await fs.writeFile(path.join(repo, '.git', 'worktrees', 'tree', 'commondir'), '../..\n');
  await fs.mkdir(tree);
  await fs.writeFile(path.join(tree, '.git'), `gitdir: ${path.join(repo, '.git', 'worktrees', 'tree')}\n`);
  const main = await readGit(repo);
  assert.equal(main.branch, 'main'); assert.equal(main.worktree, false); assert.equal(main.remotes[0].web, 'https://gitlab.com/me/repo');
  const wt = await readGit(tree);
  assert.equal(wt.branch, 'feature/x'); assert.equal(wt.worktree, true); assert.equal(wt.remotes[0].web, 'https://gitlab.com/me/repo');
  assert.equal(await readGit(dir), null);
});

test('tail returns recent complete lines, then only new ones, and notices a rewritten log', async t => {
  const dir = await tempDir(t, 'tail');
  const file = path.join(dir, 'server.log');
  assert.equal((await tail(file, -1)).missing, true);
  await fs.writeFile(file, Array.from({ length: 500 }, (_, i) => `line ${i}`).join('\n') + '\npartial');
  const first = await tail(file, -1);
  assert.equal(first.lines.length, 300);
  assert.equal(first.lines.at(-1), 'line 499');
  await fs.appendFile(file, ' done\nnext\n');
  const second = await tail(file, first.pos);
  assert.deepEqual(second.lines, ['partial done', 'next']);
  assert.deepEqual((await tail(file, second.pos)).lines, []);
  await fs.writeFile(file, 'fresh boot\n');
  const third = await tail(file, second.pos);
  assert.equal(third.reset, true);
  assert.deepEqual(third.lines, ['fresh boot']);
  await fs.appendFile(file, 'Saving complete\r\r\nConfig Saved\r\n');   // Rust's own line endings
  assert.deepEqual((await tail(file, third.pos)).lines, ['Saving complete', 'Config Saved']);
});

test('programs the panel starts never inherit VS Code settings that break Code.exe', async t => {
  const win = require('../lib/winproc');
  const saved = { ...process.env };
  t.after(() => { for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]; Object.assign(process.env, saved); });
  Object.assign(process.env, { ELECTRON_RUN_AS_NODE: '1', VSCODE_PID: '123', VSCODE_IPC_HOOK: 'x', KEEP_ME: 'yes' });
  const env = win.childEnv({ EXTRA: '1' });
  assert.equal(env.ELECTRON_RUN_AS_NODE, undefined);
  assert.equal(env.VSCODE_PID, undefined);
  assert.equal(env.KEEP_ME, 'yes');
  assert.equal(env.EXTRA, '1');
  // A started program really receives the cleaned settings. Node stands in for Code.exe: starting
  // the real Code.exe here opened a new, empty VS Code window on every test run (owner, 2026-11-17).
  const seen = await win.run(process.execPath, ['-e', 'console.log([process.env.ELECTRON_RUN_AS_NODE, process.env.VSCODE_PID, process.env.KEEP_ME].map(v => v === undefined ? "-" : v).join(","))']);
  assert.equal(seen.stdout.trim(), '-,-,yes');
  // To check the real Code.exe by hand (it opens a VS Code window): set MCP_TEST_REAL_VSCODE=1.
  // With ELECTRON_RUN_AS_NODE, Code.exe acts as Node and answers --version with a Node version (v24.x).
  if (process.env.MCP_TEST_REAL_VSCODE === '1' && require('node:fs').existsSync(win.VSCODE)) {
    const result = await win.run(win.VSCODE, ['--version'], { timeout: 30000 });
    assert.doesNotMatch(result.stdout.trim(), /^v\d+\.\d+\.\d+$/);
  }
});
