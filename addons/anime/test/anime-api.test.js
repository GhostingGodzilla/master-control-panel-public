'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { createServer } = require('../../../server');

async function panel(t) {
  const parent = path.join(__dirname, '..', '..', '..', '.test-tmp');
  await fs.mkdir(parent, { recursive: true });
  const dir = await fs.mkdtemp(path.join(parent, 'anime-api-'));
  const calls = [];
  const anime = {
    view: async () => ({ profile: 'ExampleUser', enabled: false, seasons: [], crunchyroll: { connected: false }, mal: { connected: false } }),
    search: async q => { calls.push(['search', q]); return { results: [{ id: 123, title: 'Example' }] }; },
    act: async (body, options) => { calls.push(['act', body, options]); return { message: 'Saved.' }; },
    callback: async (body, redirect) => { calls.push(['callback', body, redirect]); if (body.state !== 'good-state') throw Object.assign(Error('Authorization has expired. Start again from Anime.'), { status: 400 }); },
    stop: () => {}
  };
  const app = await createServer({ addons: ['anime'], config: { base: dir, workspaces: [], projects: [], services: [], logs: [], places: [] }, dataDir: path.join(dir, 'data'), anime });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await new Promise(resolve => { app.server.close(resolve); app.server.closeAllConnections(); }); await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });
  const origin = `http://127.0.0.1:${app.server.address().port}`;
  const post = (body, source = origin) => fetch(`${origin}/api/anime/action`, { method: 'POST', headers: { Origin: source, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return { ...app, origin, calls, post };
}

test('anime page and assets refresh with the existing panel security policy', async t => {
  const app = await panel(t);
  const page = await fetch(`${app.origin}/anime`);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  assert.match(await page.text(), /src="\/addons\/anime\/anime\.js"/);
  for (const asset of ['anime.js', 'anime.css']) assert.equal((await fetch(`${app.origin}/addons/anime/${asset}`)).status, 200);
  const state = await (await fetch(`${app.origin}/api/anime`)).json();
  assert.equal(state.profile, 'ExampleUser');
  assert.equal(state.enabled, false);
});

test('anime actions use same-origin protection and the current exact callback URL', async t => {
  const app = await panel(t);
  assert.equal((await app.post({ action: 'sync-now' }, 'https://another-site.example')).status, 403);
  assert.deepEqual(app.calls, []);
  assert.equal((await app.post({ action: 'mal-authorize', clientId: 'test-client' })).status, 200);
  assert.deepEqual(app.calls[0], ['act', { action: 'mal-authorize', clientId: 'test-client' }, { redirectUri: `${app.origin}/api/anime/callback` }]);
  const result = await (await fetch(`${app.origin}/api/anime/search?q=Example%20season`)).json();
  assert.equal(result.results[0].id, 123);
  assert.deepEqual(app.calls[1], ['search', 'Example season']);
});

test('anime OAuth callback passes state validation and keeps the code out of redirects', async t => {
  const app = await panel(t);
  const response = await fetch(`${app.origin}/api/anime/callback?state=good-state&code=private-code`, { redirect: 'manual' });
  assert.equal(response.status, 303);
  assert.equal(response.headers.get('location'), '/anime?mal=connected');
  assert.deepEqual(app.calls[0], ['callback', { state: 'good-state', code: 'private-code' }, `${app.origin}/api/anime/callback`]);
  assert.doesNotMatch(await response.text(), /private-code/);
  const rejected = await fetch(`${app.origin}/api/anime/callback?state=bad-state&code=private-code`, { redirect: 'manual' });
  assert.equal(rejected.status, 303);
  assert.equal(rejected.headers.get('location'), '/anime?mal=failed');
  assert.doesNotMatch(await rejected.text(), /private-code/);
});
