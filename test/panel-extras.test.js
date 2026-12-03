'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { createServer } = require('../server');
const { resolveRoute } = require('../public/navigation');
const { PanelSettings } = require('../lib/panel-settings');
const { PanelData } = require('../lib/panel-data');

async function panel(t, options = {}) {
  const base = path.join(__dirname, '..', '.test-tmp');
  await fs.mkdir(base, { recursive: true });
  const dir = await fs.mkdtemp(path.join(base, 'extras-'));
  const config = {
    base: dir,
    workspaces: [{ id: 'games', name: 'Games', icon: 'R', label: 'X', description: 'Y' }],
    services: [], logs: [],
    projects: [{ id: 'game', workspace: 'games', name: 'Game', path: '.', git: false }],
    places: [{ name: 'All', path: '.' }]
  };
  const app = await createServer({ addons: [], config, dataDir: path.join(dir, 'data'), ...options });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await new Promise(resolve => { app.server.close(resolve); app.server.closeAllConnections(); }); await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });
  const origin = `http://127.0.0.1:${app.server.address().port}`;
  const post = (route, body) => fetch(`${origin}${route}`, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return { ...app, origin, post, dir };
}

test('theme defaults to dark, saves, and is rendered into the page without a flash', async t => {
  const app = await panel(t);
  assert.deepEqual(await (await fetch(`${app.origin}/api/settings`)).json(), { theme: 'dark', themes: ['dark', 'light'], default: 'dark' });
  assert.equal((await app.post('/api/settings', { theme: 'light' })).status, 200);
  assert.equal((await (await fetch(`${app.origin}/api/settings`)).json()).theme, 'light');
  const page = await fetch(`${app.origin}/settings`);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /data-theme="light"/);
  assert.doesNotMatch(html, /\{\{/);
  assert.equal((await app.post('/api/settings', { theme: 'neon' })).status, 400);
});

test('settings page and PWA assets are served with an updated policy', async t => {
  const app = await panel(t);
  assert.ok(resolveRoute('/settings'));
  const page = await fetch(`${app.origin}/settings`);
  assert.match(page.headers.get('content-security-policy'), /manifest-src 'self'/);
  assert.match(page.headers.get('content-security-policy'), /worker-src 'self'/);
  assert.match(page.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  for (const asset of ['/panel-extras.css', '/manifest.webmanifest', '/sw.js']) {
    const res = await fetch(`${app.origin}${asset}`);
    assert.equal(res.status, 200, `${asset} should be served`);
  }
  const manifest = await (await fetch(`${app.origin}/manifest.webmanifest`)).json();
  assert.equal(manifest.display, 'standalone');
  assert.equal(manifest.start_url, '/');
});

test('panel data export lists only managed files and restore replaces them safely', async t => {
  const app = await panel(t);
  await app.post('/api/settings', { theme: 'light' });
  const exported = await (await fetch(`${app.origin}/api/panel-data`)).json();
  assert.equal(exported.app, 'master-control-panel');
  assert.ok(exported.files['panel-settings.json']);
  assert.equal(exported.files['panel-settings.json'].theme, 'light');
  assert.equal(exported.files['services.json'], undefined);

  const backup = { app: 'master-control-panel', version: 1, files: { 'panel-settings.json': { theme: 'dark' }, 'activity.json': { entries: [] } } };
  const restore = await app.post('/api/panel-data', backup);
  assert.equal(restore.status, 200);
  assert.equal((await (await fetch(`${app.origin}/api/settings`)).json()).theme, 'dark');
  const files = await fs.readdir(path.join(app.dir, 'data'));
  assert.ok(files.some(name => name.startsWith('restore-backup-')), 'a safety copy is written first');

  const bad = await app.post('/api/panel-data', { files: { 'evil.json': {} } });
  assert.equal(bad.status, 400);
});

test('health summary is a cheap, structured read', async t => {
  const app = await panel(t);
  const res = await fetch(`${app.origin}/api/health-summary`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.ok(['ok', 'warn', 'bad', 'unknown'].includes(body.status));
  assert.ok(Array.isArray(body.checks) && body.checks.length >= 2);
  assert.ok(body.checks.some(c => c.id === 'alerts'));
  assert.ok(body.checks.some(c => c.id === 'disk'));
  assert.ok(body.counts && typeof body.counts === 'object');
});

test('panel-settings and panel-data classes reject unsafe input directly', async t => {
  const dir = await fs.mkdtemp(path.join(__dirname, '..', '.test-tmp', 'units-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const settings = new PanelSettings({ dataDir: dir });
  assert.equal(await settings.theme(), 'dark');
  await assert.rejects(settings.setTheme('neon'), /dark or light/);
  const data = new PanelData({ dataDir: dir });
  await assert.rejects(data.restore({ files: { 'services.json': {} } }), /does not manage/);
  await assert.rejects(data.restore({ files: {} }), /no data files/);
});