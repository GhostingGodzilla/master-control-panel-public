'use strict';
// Tests for the planned additions wired into existing modules: Turbo (turn on by itself, per-game
// profiles, session history), Daily Hub (repeating tasks, notes archive), repo tools (stale branches,
// GitLab setup) and the new server routes.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { Turbo, PRIORITY } = require('../lib/turbo');
const { DailyHub } = require('../lib/daily-hub');
const { RepoTools, parseBranches, slug, cleanHost } = require('../lib/repo-tools');
const { createServer } = require('../server');

async function tempDir(t, name = 'additions-') {
  const base = path.join(__dirname, '..', '.test-tmp');
  await fs.mkdir(base, { recursive: true });
  const dir = await fs.mkdtemp(path.join(base, name));
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return dir;
}

// ---------- Turbo ----------
function fakeTurbo(dir, procs, extra = {}) {
  const prios = new Map(), sets = [];
  const list = new Map(Object.entries(procs));
  const win = {
    forgetProcesses() { }, async processList() { return new Map([...list].map(([k, v]) => [k, [...v]])); },
    async run(file, args) {
      if (file === 'powercfg.exe') return { code: 0, stdout: 'Power Scheme GUID: 8c5e7fda-e8bf-4a96-9a85-a6e23a8c635c  (High performance) *' };
      if (file === 'reg.exe') return { code: 0, stdout: '    AutoGameModeEnabled    REG_DWORD    0x1\r\n' };
      return { code: 1, stdout: '' };
    }
  };
  const priority = { get: pid => prios.get(pid) ?? PRIORITY.normal, set: (pid, p) => { sets.push([pid, p]); prios.set(pid, p); } };
  const events = [];
  const turbo = new Turbo({ dataDir: dir, win, priority, fetch: async () => Response.json({ models: [] }), roots: [], selfPid: 1, onEvent: e => events.push(e), ...extra });
  turbo.gameExes = async () => new Map([['cs2.exe', { exe: 'cs2.exe', name: 'Counter-Strike 2' }], ['rustclient.exe', { exe: 'RustClient.exe', name: 'Rust' }]]);
  return { turbo, list, sets, prios, events };
}

test('Turbo turns itself on for a game, but not again for a game you turned it off during', async t => {
  const dir = await tempDir(t);
  const { turbo, list, events } = fakeTurbo(dir, { 'explorer.exe': [10] });
  t.after(() => { turbo.unwatch(); turbo.stop(); });
  await turbo.act({ action: 'settings', settings: { autoOn: true } });
  assert.equal(await turbo.lookForGame(), null, 'no game running: stays off');
  list.set('cs2.exe', [20]);
  await turbo.lookForGame();
  assert.equal(turbo.state.on, true);
  assert.equal(turbo.view().auto, 'Counter-Strike 2');
  assert.match(events[0].text, /turned itself on: Counter-Strike 2/);
  await turbo.act({ action: 'off' });
  assert.equal(turbo.state.on, false);
  await turbo.lookForGame();
  assert.equal(turbo.state.on, false, 'the game you turned it off during does not switch it back on');
  list.delete('cs2.exe');
  await turbo.lookForGame();
  list.set('cs2.exe', [21]);
  await turbo.lookForGame();
  assert.equal(turbo.state.on, true, 'once that game closed, the next launch turns it on again');
  await turbo.act({ action: 'off' });
  const view = turbo.view();
  assert.equal(view.history.length, 2, 'both sessions are in the history');
  assert.equal(view.history[0].auto, 'Counter-Strike 2');
  await turbo.act({ action: 'settings', settings: { autoOn: false } });
  assert.equal(turbo.watchTimer, null, 'switching the setting off stops the watcher');
});

test('a per-game profile sets that game’s priority and can pause MystNodes for it', async t => {
  const dir = await tempDir(t);
  const myst = { pausedBy: null, actions: [], async status() { return { node: { running: true, answering: true } }; }, act(b) { this.actions.push(b.action); return {}; } };
  const { turbo, prios } = fakeTurbo(dir, { 'cs2.exe': [30], 'rustclient.exe': [31] }, { mystnodes: myst });
  t.after(() => { turbo.unwatch(); turbo.stop(); });
  await turbo.act({ action: 'settings', settings: { profiles: { 'Counter-Strike 2': { gamePriority: 'above', pauseMyst: true }, '': { gamePriority: 'high' }, Bad: { gamePriority: 'realtime' } } } });
  assert.deepEqual(turbo.settings.profiles, { 'Counter-Strike 2': { gamePriority: 'above', pauseMyst: true } }, 'invalid profiles are dropped');
  await turbo.act({ action: 'on' });
  assert.equal(prios.get(30), PRIORITY.above, 'Counter-Strike 2 uses its profile');
  assert.equal(prios.get(31), PRIORITY.high, 'Rust uses the main setting');
  assert.deepEqual(myst.actions, ['stop'], 'the profile paused MystNodes');
  assert.equal(turbo.state.myst.by, 'Counter-Strike 2');
  await turbo.act({ action: 'off' });
  assert.equal(turbo.view().history[0].mystPaused, true);
  const saved = JSON.parse(await fs.readFile(path.join(dir, 'turbo.json'), 'utf8'));
  assert.equal(saved.history.length, 1, 'history is saved');
  assert.equal(saved.settings.profiles['Counter-Strike 2'].gamePriority, 'above');
});

// ---------- Daily Hub ----------
test('completing a repeating task schedules the next one in the future', async t => {
  const dir = await tempDir(t);
  const hub = new DailyHub({ dataDir: dir, notify: async () => { } });
  const yesterday = Date.now() - 86400000 - 60000;
  await assert.rejects(hub.act({ action: 'task-add', text: 'Check backups', repeat: 'daily' }), /needs a reminder time/);
  await assert.rejects(hub.act({ action: 'task-add', text: 'Check backups', repeat: 'hourly', dueAt: Date.now() }), /daily, weekly or monthly/);
  await hub.act({ action: 'task-add', text: 'Check backups', repeat: 'daily', dueAt: yesterday });
  const first = (await hub.view()).tasks[0];
  await hub.act({ action: 'task-toggle', id: first.id, done: true });
  const tasks = (await hub.view()).tasks;
  assert.equal(tasks.length, 2);
  const next = tasks.find(x => !x.done);
  assert.equal(next.text, 'Check backups');
  assert.equal(next.repeat, 'daily');
  assert.ok(next.dueAt > Date.now() && next.dueAt <= Date.now() + 86400000, 'moved forward past today, at most one day ahead');
  assert.equal(new Date(next.dueAt).getMinutes(), new Date(yesterday).getMinutes(), 'same time of day');
  await hub.act({ action: 'task-toggle', id: first.id, done: false });
  await hub.act({ action: 'task-toggle', id: first.id, done: true });
  assert.equal((await hub.view()).tasks.length, 2, 're-completing the same task does not add another');
});

test('saved notes are archived once per day and can be searched', async t => {
  const dir = await tempDir(t);
  const hub = new DailyHub({ dataDir: dir, notify: async () => { } });
  await hub.act({ action: 'notes-save', text: 'Draft about the wipe' });
  await hub.act({ action: 'notes-save', text: 'Final note: wipe on Thursday, backup first' });
  const view = await hub.view();
  assert.equal(view.archive.length, 1, 'one copy per day: the last save wins');
  assert.match(view.archive[0].preview, /Final note/);
  assert.equal(view.notesArchive, undefined, 'the full archive is not sent with every page load');
  const found = await hub.archive({ q: 'thursday' });
  assert.equal(found.results.length, 1);
  assert.match(found.results[0].snippet, /Thursday/);
  assert.equal((await hub.archive({ date: view.archive[0].date })).text, 'Final note: wipe on Thursday, backup first');
  await assert.rejects(hub.archive({ q: 'x' }), /2 to 200/);
  await assert.rejects(hub.archive({ date: '2000-01-01' }), /No notes/);
  await hub.act({ action: 'notes-save', text: '   ' });
  assert.equal((await hub.view()).archive.length, 0, 'clearing the notes clears that day’s copy');
});

// ---------- repo tools ----------
test('stale branches: old and gone branches, never the current one', async t => {
  const now = Date.UTC(2026, 10, 3);
  const lines = [`main|${now / 1000 - 400 * 86400}||`, `old-feature|${now / 1000 - 90 * 86400}|origin/old-feature|[gone]`, `fresh|${now / 1000 - 3 * 86400}|origin/fresh|`, `deleted|${now / 1000 - 5 * 86400}|origin/deleted|[gone]`].join('\n');
  assert.deepEqual(parseBranches(lines, now, 60).map(b => [b.name, b.days, b.stale, b.gone]), [['main', 400, true, false], ['old-feature', 90, true, true], ['fresh', 3, false, false], ['deleted', 5, false, true]]);
  const dir = await tempDir(t);
  const tools = new RepoTools({ dataDir: dir, now: () => now, run: async () => ({ code: 0, stdout: lines, stderr: '' }), env: {} });
  const report = await tools.staleBranches([{ id: 'a', name: 'repo', rel: 'repo', path: dir, branch: 'main' }]);
  assert.deepEqual(report.repos[0].branches.map(b => b.name), ['old-feature', 'deleted'], 'main is current, fresh is recent');
  assert.equal(slug('My Cool Site!'), 'my-cool-site');
  assert.equal(cleanHost('https://gitlab.com/'), 'https://gitlab.com');
  assert.throws(() => cleanHost('http://gitlab.com'), /https/);
  assert.throws(() => cleanHost('https://gitlab.com/group'), /no path/);
});

test('GitLab setup creates a private project, adds the remote, and only then pushes', async t => {
  const dir = await tempDir(t);
  const runs = [], requests = [];
  const run = async (file, args) => { runs.push([file, ...args].join(' ')); return { code: 0, stdout: '', stderr: '' }; };
  const fetcher = async (url, options) => {
    requests.push({ url, method: options.method || 'GET', token: options.headers['PRIVATE-TOKEN'], body: options.body && JSON.parse(options.body) });
    if (url.endsWith('/user')) return Response.json({ username: 'me', name: 'Me' });
    if (url.includes('/namespaces')) return Response.json([{ id: 7, full_path: 'my-group' }]);
    return Response.json({ path_with_namespace: 'my-group/site', web_url: 'https://gitlab.com/my-group/site', http_url_to_repo: 'https://gitlab.com/my-group/site.git', ssh_url_to_repo: 'git@gitlab.com:my-group/site.git' });
  };
  const tools = new RepoTools({ dataDir: dir, run, fetch: fetcher, env: { GITLAB_TOKEN: 'glpat-abcdefghijklmnopqrst' } });
  assert.equal((await tools.status()).user.username, 'me');
  await tools.saveSettings({ namespace: 'my-group', protocol: 'ssh' });
  const repo = { id: 'r1', name: 'Site', path: dir, branch: 'main', remotes: [{ name: 'origin', provider: 'GitHub' }] };
  const created = await tools.createProject(repo, { name: 'Site' });
  const post = requests.find(r => r.method === 'POST');
  assert.deepEqual(post.body, { name: 'Site', path: 'site', visibility: 'private', namespace_id: 7 });
  assert.ok(requests.every(r => r.url.startsWith('https://gitlab.com/api/v4') && r.token === 'glpat-abcdefghijklmnopqrst'), 'the token only goes to the chosen GitLab');
  assert.equal(created.remote, 'gitlab', 'origin (GitHub) stays; GitLab is added beside it');
  assert.ok(runs.some(r => r.endsWith('remote add gitlab git@gitlab.com:my-group/site.git')));
  assert.ok(!runs.some(r => r.includes(' push ')), 'nothing is pushed until asked');
  await assert.rejects(tools.push({ ...repo, remotes: [...repo.remotes] }, 'gitlab'), /only for the GitLab remote/);
  await tools.push({ ...repo, remotes: [...repo.remotes, { name: 'gitlab', provider: 'GitLab.com' }] }, 'gitlab');
  assert.ok(runs.some(r => r.endsWith('push -u gitlab main')));
  await assert.rejects(tools.createProject({ ...repo, remotes: [{ name: 'origin', provider: 'GitLab.com' }] }), /already has a GitLab remote/);
  const noToken = new RepoTools({ dataDir: dir, run: async () => ({ code: 1, stdout: '' }), fetch: fetcher, env: {} });
  await assert.rejects(noToken.createProject(repo), error => error.status === 428);
  assert.equal(RepoTools.summary({ a: { state: 'behind' }, b: { state: 'ahead' }, c: { state: 'current' } }, [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }, { id: 'c', name: 'C' }]).text,
    '3 repos checked, 1 behind GitLab (A), 1 with unpushed commits (B).');
});

// ---------- server routes ----------
test('new panel routes: schedule, alerts, activity, log search and the search index', async t => {
  const dir = await tempDir(t, 'routes-');
  await fs.writeFile(path.join(dir, 'site.log'), '[Tue Nov 03 10:00:00.1 2026] [php:error] PHP Fatal error: boom in x.php on line 3\nnothing here\npassword=hunter2 failed boom\n');
  const config = { base: dir, workspaces: [{ id: 'websites', name: 'Websites', icon: 'W', label: 'X', description: 'Y' }], services: [], logs: [{ id: 'site', name: 'Site errors', path: path.join(dir, 'site.log') }],
    projects: [{ id: 'site', workspace: 'websites', name: 'Site', path: '.', logs: ['site'] }], places: [] };
  const notes = [];
  const app = await createServer({ addons: [], config, dataDir: path.join(dir, 'data'), notify: (title, text) => notes.push([title, text]) });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { app.server.close(resolve); app.server.closeAllConnections(); }));
  const origin = `http://127.0.0.1:${app.server.address().port}`;
  const post = (route, body) => fetch(`${origin}${route}`, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const get = async route => (await fetch(`${origin}${route}`)).json();

  const schedule = await get('/api/schedule');
  assert.ok(schedule.types.some(x => x.id === 'repo-check'));
  app.scheduler.register('test-job', { label: 'Test job', description: 'A job for the test.', run: async () => { throw new Error('it broke'); } });
  const added = await (await post('/api/schedule', { action: 'add', type: 'test-job', schedule: { every: 'day', time: '05:00' } })).json();
  assert.match(added.message, /Every day at 05:00/);
  const run = await post('/api/schedule', { action: 'run', id: added.id });
  assert.equal(run.status, 502);
  assert.equal(notes.length, 0, 'a run by hand that fails shows its error instead of a Windows notification');
  const alerts = await get('/api/alerts');
  assert.ok(alerts.alerts.some(a => a.title === 'Scheduled task failed: Test job' && a.level === 'warn'));
  const activity = await get('/api/activity?source=schedule');
  assert.match(activity.entries[0].text, /Test job - it broke/);
  assert.equal(activity.entries[0].level, 'error');

  const bad = await post('/api/log-search', { q: 'x' });
  assert.equal(bad.status, 400);
  const found = await (await post('/api/log-search', { q: 'boom' })).json();
  assert.equal(found.results.length, 2);
  assert.equal(found.results[1].date, '2026-11-03', 'Apache error date understood');
  assert.ok(found.results.every(r => !r.text.includes('hunter2')), 'secrets are hidden in matches');
  assert.equal(found.results[0].workspace, 'websites');
  const index = await get('/api/search-index');
  assert.deepEqual(index.projects.map(p => p.id), ['site']);
  for (const route of ['/alerts', '/schedule', '/activity', '/log-search', '/pc/hardware', '/settings']) {
    assert.equal((await fetch(`${origin}${route}`)).status, 200, `${route} is a page`);
  }
  for (const asset of ['/panel-tools.js', '/charts.js', '/extras.css', '/addons.js', '/addon-host.js', '/settings.js']) assert.equal((await fetch(`${origin}${asset}`)).status, 200, asset);
  const removed = await post('/api/schedule', { action: 'remove', id: added.id });
  assert.equal(removed.status, 200);
});
