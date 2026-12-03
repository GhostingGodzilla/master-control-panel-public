'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const path = require('node:path');
const { createServer } = require('../server');
const { pagePaths } = require('../public/navigation');

async function panel(t, options = {}) {
  const base = path.join(__dirname, '..', '.test-tmp');
  await fs.mkdir(base, { recursive: true });
  const dir = await fs.mkdtemp(path.join(base, 'site-'));
  await fs.mkdir(path.join(dir, 'Game', 'repo', '.git'), { recursive: true });
  await fs.writeFile(path.join(dir, 'Game', 'repo', '.git', 'HEAD'), 'ref: refs/heads/main\n');
  await fs.writeFile(path.join(dir, 'Game', 'repo', '.git', 'config'), '[remote "origin"]\n\turl = git@gitlab.com:me/game.git\n');
  await fs.writeFile(path.join(dir, 'Game', 'repo', 'README.md'), '# Game\n');
  await fs.writeFile(path.join(dir, 'game.log'), 'request served\nERROR boom\n');
  await fs.mkdir(path.join(dir, 'Loose')); await fs.mkdir(path.join(dir, 'Backups'));
  const config = {
    base: dir,
    workspaces: [{ id: 'games', name: 'Games', icon: 'G', label: 'X', description: 'Y' }],
    services: [], logs: [{ id: 'game', name: 'Game log', path: path.join(dir, 'game.log') }],
    projects: [{ id: 'game', workspace: 'games', name: 'Game', path: 'Game/repo', docs: ['README.md', 'MISSING.md'], logs: ['game'] },
      { id: 'loose', workspace: 'games', name: 'Loose', path: 'Loose' }, { id: 'backups', workspace: 'games', name: 'Backups', path: 'Backups', git: false }],
    places: [{ name: 'All', path: '.' }]
  };
  const opened = [];
  const app = await createServer({ addons: [], config, dataDir: path.join(dir, 'data'), open: async (target, how) => { opened.push([target, how]); }, ...options });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await new Promise(resolve => { app.server.close(resolve); app.server.closeAllConnections(); }); await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });
  const origin = `http://127.0.0.1:${app.server.address().port}`;
  const post = (route, body, headers = {}) => fetch(`${origin}${route}`, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  return { ...app, origin, post, opened, dir };
}

test('pages are served with a strict content security policy', async t => {
  const app = await panel(t);
  for (const route of [...pagePaths, '/games', '/games/services', '/games/projects', '/games/logs']) {
    const page = await fetch(`${app.origin}${route}`);
    assert.equal(page.status, 200, `refreshing ${route} should serve the application`);
    const html = await page.text();
    assert.match(html, /Master Control Panel/);
    assert.doesNotMatch(html, /\{\{/);
    assert.match(page.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  }
  for (const asset of ['/app.js', '/navigation.js', '/app.css', '/favicon.svg']) assert.equal((await fetch(`${app.origin}${asset}`)).status, 200);
  for (const route of ['/games/anything', '/games/services/extra', '/rust', '/addons/rust/rust.js', '/unknown']) assert.equal((await fetch(`${app.origin}${route}`)).status, 404);
  assert.equal((await fetch(`${app.origin}/projects.json`)).status, 404);
  assert.equal((await fetch(`${app.origin}/server.js`)).status, 404);
  assert.deepEqual(await (await fetch(`${app.origin}/api/health`)).json(), { app: 'master-control-panel', root: path.resolve(__dirname, '..') });
});

test('requests from other sites or host names are refused', async t => {
  const app = await panel(t);
  const foreign = await app.post('/api/open', { target: 'project:game' }, { Origin: 'https://example.com' });
  assert.equal(foreign.status, 403);
  const plain = await fetch(`${app.origin}/api/open`, { method: 'POST', headers: { Origin: app.origin, 'Content-Type': 'text/plain' }, body: '{"target":"project:game"}' });
  assert.equal(plain.status, 403);
  const rebinding = await new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: app.server.address().port, path: '/api/overview', headers: { Host: 'evil.example:80' } }, res => { res.resume(); resolve(res.statusCode); }).on('error', reject);
  });
  assert.equal(rebinding, 403);
  assert.deepEqual(app.opened, []);
});

test('only registry items can be opened, never raw paths', async t => {
  const app = await panel(t);
  assert.equal((await app.post('/api/open', { target: 'C:\\Windows\\System32\\cmd.exe' })).status, 404);
  assert.equal((await app.post('/api/open', { target: 'project:game:doc:..\\..\\secret.txt' })).status, 404);
  assert.equal((await app.post('/api/open', { target: 'project:game:doc:MISSING.md' })).status, 404);
  assert.equal((await app.post('/api/open', { target: 'project:game', how: 'vscode' })).status, 200);
  assert.equal((await app.post('/api/open', { target: 'place:0' })).status, 200);
  assert.deepEqual(app.opened, [[path.join(app.dir, 'Game', 'repo'), 'vscode'], [app.dir, 'folder']]);
});

test('workspace shows folders, GitLab links and docs; logs tail with colours', async t => {
  const app = await panel(t);
  const ws = await (await fetch(`${app.origin}/api/workspace?id=games`)).json();
  const project = ws.projects[0];
  assert.equal(project.git.branch, 'main');
  assert.equal(project.git.remotes[0].web, 'https://gitlab.com/me/game');
  assert.deepEqual(project.docs.map(d => d.name), ['README.md']);
  assert.deepEqual(ws.logs.map(l => l.id), ['game']);
  const log = await (await fetch(`${app.origin}/api/log?id=game&pos=-1`)).json();
  assert.deepEqual(log.lines, [{ t: 'request served', k: 'normal' }, { t: 'ERROR boom', k: 'error' }]);
  assert.equal((await fetch(`${app.origin}/api/log?id=nope&pos=-1`)).status, 404);
  const repos = await (await fetch(`${app.origin}/api/repos`)).json();
  assert.deepEqual(repos.repos.map(r => [r.rel, r.group, r.remotes[0].provider]), [[path.join('Game', 'repo'), 'Game', 'GitLab.com']]);
  assert.equal((await app.post('/api/open', { target: `repo:${repos.repos[0].id}` })).status, 200);
  // Folders that should be on GitLab but aren't git repos are listed; "git": false folders never are.
  assert.deepEqual(repos.notInGit.map(p => p.name), ['Loose']);
  assert.deepEqual(ws.projects.map(p => [p.id, p.gitExpected]), [['game', true], ['loose', true], ['backups', false]]);
});

test('panel shutdown waits for AI work and app-removal preparation', async t => {
  for (const options of [{localAI: {busy: true}}, {localAI: {job: {running: true}}}, {pcApps: {preparing: true}}, {pcApps: {job: {current: 'Example'}}}]) {
    const app = await panel(t, options);
    const result = await app.post('/api/shutdown', {});
    assert.equal(result.status, 409);
    assert.equal((await fetch(`${app.origin}/api/health`)).status, 200);
  }
});
