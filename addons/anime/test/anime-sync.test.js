'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { AnimeSync, parseHistory, progressFor } = require('../lib/anime-sync');
const { AnimeVault } = require('../lib/anime-vault');

const NOW = 1800000000000;
const REDIRECT = 'http://localhost:38761/api/anime/callback';
const item = (episode, extra = {}) => ({ fully_watched: true, date_played: '2026-11-20T12:00:00Z', panel: { id: 'ep-' + episode, episode_metadata: { series_id: 'series-1', season_id: 'season-1', series_title: 'Example', season_title: 'Season 1', season_number: 1, episode_number: episode } }, ...extra });
const cr = () => ({ accessToken: 'cr-private-access', refreshToken: 'cr-private-refresh', expiresAt: NOW + 3600000, accountId: 'account-1', profileId: 'profile-1', profileConfirmed: true, profiles: [{ id: 'profile-1', name: 'Mine' }, { id: 'profile-2', name: 'Family' }] });
const mal = () => ({ accessToken: 'mal-private-access', refreshToken: 'mal-private-refresh', expiresAt: NOW + 3600000, clientId: 'test-client-id', username: 'ExampleUser' });
const reply = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });

async function fixture(t, handler = () => reply({}), secrets = {}) {
  const base = path.join(__dirname, '..', '..', '..', '.test-tmp'); await fs.mkdir(base, { recursive: true });
  const dir = await fs.mkdtemp(path.join(base, 'anime-'));
  let values = structuredClone(secrets), time = NOW;
  const calls = [], saves = [];
  const vault = { read: async () => structuredClone(values), write: async value => { values = structuredClone(value); saves.push(values); } };
  const sync = new AnimeSync({ dataDir: dir, vault, malUser: 'ExampleUser', now: () => time, fetch: async (url, options) => { calls.push({ url: String(url), options }); return handler(String(url), options, calls); } });
  await sync.ready;
  sync.state.autoMatch = false; // Existing connection/progress tests exercise explicit manual mode.
  t.after(async () => { sync.stop(); await fs.rm(dir, { recursive: true, force: true, maxRetries: 5 }); });
  return { sync, calls, saves, dir, vault, advance: ms => { time += ms; }, values: () => values };
}
function matched(sync, episodes = [1, 2, 3]) {
  sync.state.source = sync.secrets.cr ? { accountId: sync.secrets.cr.accountId, profileId: sync.secrets.cr.profileId } : null;
  sync.state.seasons = parseHistory(episodes.map(n => item(n)));
  sync.state.mappings['season:season-1'] = { malId: 123, title: 'Example MAL', startEpisode: 1, numEpisodes: 3 };
}

test('history includes only explicitly completed integer episodes and keeps seasons separate', () => {
  const partial = item(4, { fully_watched: false });
  const unknown = item(5); delete unknown.fully_watched;
  const other = item(1); other.panel.episode_metadata.season_id = 'season-2';
  const seasons = parseHistory([item(1), item(2), item(2), item(3.5), partial, unknown, other]);
  assert.equal(seasons.length, 2); assert.deepEqual(seasons[0].episodes, [1, 2]);
  assert.deepEqual(seasons[1].episodes, [1]);
});

test('contiguous numbering respects offsets and existing MAL progress, never guesses gaps', () => {
  assert.equal(progressFor({ episodes: [14, 15] }, { startEpisode: 13 }, 0), 0);
  assert.equal(progressFor({ episodes: [13, 14, 16] }, { startEpisode: 13 }, 0), 2);
  assert.equal(progressFor({ episodes: [16] }, { startEpisode: 13 }, 3), 4);
  assert.equal(progressFor({ episodes: [4] }, { startEpisode: 1 }, 0), 0);
  assert.equal(progressFor({ episodes: [4] }, { startEpisode: 1 }, 3), 4);
});

test('OAuth uses exact loopback callback and one-use state; wrong MAL account is not saved', async t => {
  const f = await fixture(t, url => url.endsWith('/token') ? reply({ access_token: 'wrong-private-token', refresh_token: 'wrong-refresh', expires_in: 3600 }) : reply({ name: 'SomeoneElse' }));
  const result = await f.sync.act({ action: 'mal-authorize', clientId: 'test-client-id' }, { redirectUri: REDIRECT });
  const auth = new URL(result.url), state = auth.searchParams.get('state');
  assert.equal(auth.searchParams.get('redirect_uri'), REDIRECT);
  assert.equal(auth.searchParams.get('code_challenge_method'), 'plain');
  assert.ok(auth.searchParams.get('code_challenge').length >= 43);
  await assert.rejects(f.sync.callback({ code: 'test-code', state: 'wrong-state' }, REDIRECT), /expired or is invalid/);
  assert.equal(f.calls.length, 0);
  await assert.rejects(f.sync.callback({ code: 'test-code', state }, REDIRECT), /different MyAnimeList account/);
  assert.equal((await f.sync.view()).mal.connected, false);
  assert.equal(f.saves.length, 0);
  await assert.rejects(f.sync.callback({ code: 'test-code', state }, REDIRECT), /expired or is invalid/);
});

test('OAuth expires, stores expected identity and refresh tokens, hides credentials', async t => {
  const f = await fixture(t, url => url.endsWith('/token') ? reply({ access_token: 'secret-access', refresh_token: 'secret-refresh', expires_in: 3600 }) : reply({ name: 'exampleUSER' }));
  let result = await f.sync.act({ action: 'mal-authorize', clientId: 'test-client-id' }, { redirectUri: REDIRECT });
  let state = new URL(result.url).searchParams.get('state'); f.advance(11 * 60000);
  await assert.rejects(f.sync.callback({ code: 'test-code', state }, REDIRECT), /expired/);
  assert.equal(f.calls.length, 0);
  result = await f.sync.act({ action: 'mal-authorize', clientId: 'test-client-id' }, { redirectUri: REDIRECT }); state = new URL(result.url).searchParams.get('state');
  await f.sync.callback({ code: 'test-code', state }, REDIRECT);
  assert.equal((await f.sync.view()).mal.connected, true);
  assert.equal(f.values().mal.refreshToken, 'secret-refresh');
  assert.doesNotMatch(JSON.stringify(await f.sync.view()), /secret-access|secret-refresh|test-client-id|test-code/);
  assert.equal(new URLSearchParams(f.calls[0].options.body).get('redirect_uri'), REDIRECT);
});

test('OAuth rejects non-local callback addresses and unsupported callback paths', async t => {
  const f = await fixture(t);
  for (const redirectUri of ['https://example.com/api/anime/callback', 'http://localhost:38761/elsewhere', 'http://127.0.0.1:38761/api/anime/callback?bad=1']) await assert.rejects(f.sync.act({ action: 'mal-authorize', clientId: 'test-client-id' }, { redirectUri }), /local MyAnimeList callback/);
  assert.equal(f.calls.length, 0);
});

test('history follows opaque cursors, imports all pages, and does not write MAL', async t => {
  const f = await fixture(t, url => new URL(url).searchParams.has('cursor') ? reply({ data: [item(2)], meta: {} }) : reply({ data: [item(1)], meta: { next_page: '/content/v2/account-1/watch-history?cursor=opaque' } }), { cr: cr() });
  await f.sync.act({ action: 'refresh-history' });
  assert.equal(f.calls.length, 2); assert.deepEqual((await f.sync.view()).seasons[0].episodes, [1, 2]);
  assert.equal(f.calls.every(c => !c.options.method), true);
});

test('history rejects foreign pagination and does not leak its bearer token', async t => {
  const f = await fixture(t, () => reply({ data: [item(1)], meta: { next_page: 'https://attacker.invalid/content/v2/account-1/watch-history' } }), { cr: cr(), mal: mal() });
  matched(f.sync, [2]);
  await assert.rejects(f.sync.act({ action: 'sync-now' }), /invalid or repeated history page/);
  assert.equal(f.calls.length, 1); assert.deepEqual(f.sync.state.seasons[0].episodes, [2]);
  assert.equal(f.calls.some(c => c.options.method === 'PATCH'), false);
});

test('failed later history page leaves previous history and performs no MAL writes', async t => {
  const f = await fixture(t, url => new URL(url).searchParams.has('cursor') ? reply({ error: 'secret-provider-response' }, 500) : reply({ data: [item(1)], meta: { next_page: '/content/v2/account-1/watch-history?cursor=next' } }), { cr: cr(), mal: mal() });
  matched(f.sync, [2]);
  await assert.rejects(f.sync.act({ action: 'sync-now' }), /Crunchyroll returned 500/);
  assert.deepEqual(f.sync.state.seasons[0].episodes, [2]); assert.equal(f.calls.some(c => c.options.method === 'PATCH'), false);
  assert.doesNotMatch(JSON.stringify(await f.sync.view()), /secret-provider-response/);
});

test('empty history page with a pending cursor is rejected as incomplete', async t => {
  const f = await fixture(t, () => reply({ data: [], meta: { next_page: '/content/v2/account-1/watch-history?cursor=next' } }), { cr: cr(), mal: mal() });
  matched(f.sync);
  await assert.rejects(f.sync.act({ action: 'sync-now' }), /empty history page with more pages pending/);
  assert.equal(f.calls.length, 1); assert.equal(f.calls.some(c => c.options.method === 'PATCH'), false);
});

test('sync increases progress and completion while preserving MAL ratings, dates and notes', async t => {
  const f = await fixture(t, (url, options) => {
    if (url.includes('watch-history')) return reply({ data: [item(1), item(2), item(3)], meta: {} });
    if (options.method === 'PATCH') return reply({ num_episodes_watched: 3 });
    return reply({ id: 123, num_episodes: 3, my_list_status: { num_episodes_watched: 1, status: 'watching', score: 9, comments: 'keep', start_date: '2025-01-01' } });
  }, { cr: cr(), mal: mal() });
  matched(f.sync);
  const result = await f.sync.act({ action: 'sync-now' }); assert.equal(result.updated, 1);
  const patch = f.calls.find(c => c.options.method === 'PATCH');
  assert.deepEqual(Object.fromEntries(new URLSearchParams(patch.options.body)), { num_watched_episodes: '3', status: 'completed' });
});

test('sync never regresses completed entries, progress or guesses missing episodes', async t => {
  for (const current of [{ num_episodes_watched: 8, status: 'watching' }, { num_episodes_watched: 1, status: 'completed' }, { num_episodes_watched: 0, status: 'watching' }]) {
    const f = await fixture(t, url => url.includes('watch-history') ? reply({ data: [item(4)], meta: {} }) : reply({ id: 123, num_episodes: 12, my_list_status: current }), { cr: cr(), mal: mal() });
    matched(f.sync, [4]); await f.sync.act({ action: 'sync-now' });
    assert.equal(f.calls.some(c => c.options.method === 'PATCH'), false);
  }
});

test('numbering exceeding MAL episode total needs review instead of clamping a wrong match', async t => {
  const f = await fixture(t, url => url.includes('watch-history') ? reply({ data: [item(1), item(2), item(3)], meta: {} }) : reply({ id: 123, num_episodes: 2 }), { cr: cr(), mal: mal() });
  matched(f.sync); const result = await f.sync.act({ action: 'sync-now' });
  assert.equal(result.updated, 0); assert.match(result.warnings[0], /numbering needs review/); assert.equal(f.calls.some(c => c.options.method === 'PATCH'), false);
});

test('manual matching verifies MAL id, forbids duplicate targets and supports absolute episode offsets', async t => {
  const f = await fixture(t, () => reply({ id: 123, title: 'Correct MAL season', num_episodes: 12 }), { mal: mal() });
  matched(f.sync); delete f.sync.state.mappings['season:season-1'];
  await f.sync.act({ action: 'mapping-save', key: 'season:season-1', malId: 123, startEpisode: 13 });
  const mapped = (await f.sync.view()).seasons[0].mapping;
  assert.deepEqual(mapped, { malId: 123, title: 'Correct MAL season', startEpisode: 13, numEpisodes: 12, source: 'manual' });
  f.sync.state.seasons.push({ ...f.sync.state.seasons[0], key: 'season:another' });
  await assert.rejects(f.sync.act({ action: 'mapping-save', key: 'season:another', malId: 123, startEpisode: 1 }), /already matched/);
  assert.equal(f.calls.length, 1);
});

test('CR connection reads profiles, keeps no cookie, and requires explicit profile selection', async t => {
  const f = await fixture(t, (url, options) => {
    if (url.endsWith('/token')) return reply({ access_token: 'fresh-cr-access', refresh_token: new URLSearchParams(options.body).get('grant_type') === 'etp_rt_cookie' ? 'fresh-cr-refresh' : 'rotated-cr-refresh', expires_in: 3600, profile_id: 'profile-1' });
    if (url.endsWith('/multiprofile')) return reply({ profiles: [{ profile_id: 'profile-1', profile_name: 'Mine' }] });
    return reply({ account_id: 'account-1' });
  });
  await f.sync.act({ action: 'crunchyroll-connect', cookie: 'user-private-cookie-value' });
  assert.equal((await f.sync.view()).crunchyroll.connected, true);
  assert.equal((await f.sync.view()).crunchyroll.profileConfirmed, false);
  await assert.rejects(f.sync.act({ action: 'refresh-history' }), /confirm your Crunchyroll viewing profile/);
  await f.sync.act({ action: 'profile-select', profileId: 'profile-1' });
  assert.equal((await f.sync.view()).crunchyroll.profileConfirmed, true);
  assert.equal(f.values().cr.refreshToken, 'rotated-cr-refresh');
  assert.doesNotMatch(JSON.stringify(f.values()), /user-private-cookie-value/);
  assert.doesNotMatch(JSON.stringify(await f.sync.view()), /fresh-cr-access|rotated-cr-refresh|user-private-cookie-value/);
});

test('switching CR viewing profile clears cached history and season matches', async t => {
  const f = await fixture(t, () => reply({ access_token: 'new-profile-token', refresh_token: 'new-profile-refresh', expires_in: 3600, profile_id: 'profile-2' }), { cr: cr(), mal: mal() });
  matched(f.sync); f.sync.state.enabled = true;
  await f.sync.act({ action: 'profile-select', profileId: 'profile-2' });
  const view = await f.sync.view(); assert.equal(view.crunchyroll.profileName, 'Family'); assert.equal(view.enabled, false); assert.deepEqual(view.seasons, []); assert.deepEqual(f.sync.state.mappings, {});
});

test('MAL token refresh rotates credentials and CR refresh pins the confirmed profile', async t => {
  const expiredCR = cr(); expiredCR.expiresAt = NOW;
  const expiredMAL = mal(); expiredMAL.expiresAt = NOW;
  const f = await fixture(t, (url, options) => {
    if (url.includes('beta-api') && url.endsWith('/token')) { assert.equal(new URLSearchParams(options.body).get('profile_id'), 'profile-1'); return reply({ access_token: 'rotated-cr', refresh_token: 'rotated-cr-refresh', profile_id: 'profile-1', expires_in: 3600 }); }
    if (url.endsWith('/token')) return reply({ access_token: 'rotated-mal', refresh_token: 'rotated-mal-refresh', expires_in: 3600 });
    if (url.includes('watch-history')) return reply({ data: [item(1)], meta: {} });
    return reply({ data: [{ node: { id: 1, title: 'Example', num_episodes: 12, media_type: 'tv' } }] });
  }, { cr: expiredCR, mal: expiredMAL });
  await f.sync.act({ action: 'refresh-history' }); await f.sync.search('Example');
  assert.equal(f.values().cr.refreshToken, 'rotated-cr-refresh'); assert.equal(f.values().mal.refreshToken, 'rotated-mal-refresh');
});

test('scheduler stays off until configured, respects interval and pauses on auth/rate limit', async t => {
  const f = await fixture(t, () => reply({}, 429), { cr: cr(), mal: mal() });
  await f.sync.tick(); assert.equal(f.calls.length, 0);
  matched(f.sync); await f.sync.act({ action: 'settings', enabled: true, intervalMinutes: 15 });
  await assert.rejects(f.sync.tick(), /rate limiting/);
  assert.equal((await f.sync.view()).enabled, false); assert.equal(f.calls.length, 1);
  f.advance(3600000); await f.sync.tick(); assert.equal(f.calls.length, 1);
  await f.sync.act({ action: 'settings', enabled: true, intervalMinutes: 15 });
  f.sync.state.lastCheckAt = NOW + 3600000; await f.sync.tick(); assert.equal(f.calls.length, 1);
});

test('provider bodies and thrown exceptions never expose credentials in public errors or saved history', async t => {
  const f = await fixture(t, () => { throw Error('private-cookie-and-token'); }, { cr: cr() });
  await assert.rejects(f.sync.act({ action: 'refresh-history' }), e => !e.message.includes('private-cookie') && /could not be reached/.test(e.message));
  const state = await fs.readFile(path.join(f.dir, 'anime-sync.json'), 'utf8');
  assert.doesNotMatch(state, /private-cookie|cr-private-access|cr-private-refresh/);
});

test('DPAPI vault protects actual Windows roundtrip without plaintext storage', { skip: process.platform !== 'win32' }, async t => {
  const f = await fixture(t); const vault = new AnimeVault({ dataDir: f.dir });
  assert.deepEqual(await vault.read(), {});
  await vault.write({ cr: { refreshToken: 'roundtrip-private-value' }, unicode: '日本語' });
  const onDisk = await fs.readFile(vault.file, 'utf8'); assert.doesNotMatch(onDisk, /roundtrip-private-value|日本語/);
  assert.deepEqual(await vault.read(), { cr: { refreshToken: 'roundtrip-private-value' }, unicode: '日本語' });
});

test('persisted history provenance prevents same-account reconnection from mixing viewing profiles', async t => {
  const f = await fixture(t, (url, options) => {
    if (url.endsWith('/token')) return reply({ access_token: 'new-token', refresh_token: 'new-refresh', profile_id: 'profile-1', expires_in: 3600 });
    if (url.endsWith('/multiprofile')) return reply({ profiles: [{ profile_id: 'profile-1', profile_name: 'Mine' }] });
    if (url.endsWith('/me')) return reply({ account_id: 'account-1' });
    return reply({ data: [item(1)], meta: {} });
  }, { cr: { ...cr(), profileId: 'profile-2' }, mal: mal() });
  matched(f.sync, [1, 2, 3]);
  await f.sync.act({ action: 'crunchyroll-connect', cookie: 'user-private-cookie-value' });
  await f.sync.act({ action: 'profile-select', profileId: 'profile-1' });
  await f.sync.act({ action: 'refresh-history' });
  assert.deepEqual(f.sync.state.seasons[0].episodes, [1]);
  assert.deepEqual(f.sync.state.mappings, {});
  assert.deepEqual(f.sync.state.source, { accountId: 'account-1', profileId: 'profile-1' });
});

test('provenance mismatch clears stale matches before any MAL update after interrupted state restore', async t => {
  const f = await fixture(t, url => url.includes('watch-history') ? reply({ data: [item(1), item(2)], meta: {} }) : reply({ id: 123, num_episodes: 2 }), { cr: cr(), mal: mal() });
  matched(f.sync); f.sync.state.source.profileId = 'different-profile'; f.sync.state.enabled = true;
  await f.sync.act({ action: 'sync-now' });
  assert.equal(f.calls.some(c => c.options.method === 'PATCH'), false);
  assert.deepEqual(f.sync.state.mappings, {}); assert.equal(f.sync.state.enabled, false);
});

test('expired OAuth refresh grant pauses sync and asks for reconnection without reflecting response details', async t => {
  const f = await fixture(t, () => reply({ error: 'invalid_grant', error_description: 'private-provider-description' }, 400), { cr: { ...cr(), expiresAt: NOW }, mal: mal() });
  matched(f.sync); f.sync.state.enabled = true;
  await assert.rejects(f.sync.tick(), /authorization expired or was revoked/);
  const view = await f.sync.view(); assert.equal(view.enabled, false); assert.equal(view.crunchyroll.needsReconnect, true);
  assert.doesNotMatch(JSON.stringify(view), /private-provider-description/);
});

test('stopping waits for an in-flight operation and suppresses subsequent scheduled checks', async t => {
  let release;
  const f = await fixture(t, () => new Promise(resolve => { release = () => resolve(reply({ data: [item(1)], meta: {} })); }), { cr: cr() });
  const running = f.sync.act({ action: 'refresh-history' });
  while (!release) await new Promise(resolve => setImmediate(resolve));
  let stopped = false; const stopping = f.sync.stop().then(() => { stopped = true; });
  await new Promise(resolve => setImmediate(resolve)); assert.equal(stopped, false);
  release(); await running; await stopping; assert.equal(stopped, true);
  f.sync.state.enabled = true; await f.sync.tick(); assert.equal(f.calls.length, 1);
});

test('restored enabled state is off when credentials, confirmed profile or usable matches are missing', async t => {
  const f = await fixture(t, () => { throw Error('No network expected'); }, { cr: cr(), mal: mal() });
  matched(f.sync); f.sync.state.enabled = true; await f.sync.save();
  for (const credentials of [{}, { cr: cr() }, { mal: mal() }, { cr: { ...cr(), profileConfirmed: false }, mal: mal() }]) {
    const restored = new AnimeSync({ dataDir: f.dir, vault: { read: async () => credentials }, fetch: async () => { throw Error('No network expected'); } });
    assert.equal((await restored.view()).enabled, false);
    await restored.stop();
  }
  f.sync.state.mappings = {}; await f.sync.save();
  const unmatched = new AnimeSync({ dataDir: f.dir, vault: f.vault });
  assert.equal((await unmatched.view()).enabled, false); await unmatched.stop();
  assert.equal(f.calls.length, 0);
});

test('removing the last matched season disables automatic sync and persists that state', async t => {
  const f = await fixture(t, () => { throw Error('No network expected'); }, { cr: cr(), mal: mal() });
  matched(f.sync); f.sync.state.enabled = true;
  const result = await f.sync.act({ action: 'mapping-remove', key: 'season:season-1' });
  assert.equal((await f.sync.view()).enabled, false); assert.match(result.message, /Automatic syncing is off/);
  assert.equal(JSON.parse(await fs.readFile(path.join(f.dir, 'anime-sync.json'), 'utf8')).enabled, false);
  assert.equal(f.calls.length, 0);
});

function automatic(f, resolver) {
  f.sync.state.autoMatch = true;
  f.sync.state.source = { accountId: f.sync.secrets.cr.accountId, profileId: f.sync.secrets.cr.profileId };
  f.sync.matcher = { begin: async () => {}, save: async () => {}, resolve: resolver || (async () => ({ status: 'matched', reason: null, mapping: { malId: 123, title: 'Example MAL', startEpisode: 1, numEpisodes: 3, source: 'database', checkedAt: NOW, segments: [{ malId: 123, title: 'Example MAL', startEpisode: 1, endEpisode: 3, targetStartEpisode: 1, numEpisodes: 3 }] } })) };
}

test('automatic matching enables with no existing mappings and discovers watching shows on a scheduled check', async t => {
  const f = await fixture(t, (url, options) => url.includes('watch-history') ? reply({ data: [item(1), item(2)], meta: {} }) : options.method === 'PATCH' ? reply({}) : reply({ id: 123, title: 'Example MAL', num_episodes: 3 }), { cr: cr(), mal: mal() });
  automatic(f);
  await f.sync.act({ action: 'settings', autoMatch: true, enabled: true, intervalMinutes: 15 });
  await f.sync.tick();
  const patch = f.calls.find(c => c.options.method === 'PATCH');
  assert.deepEqual(Object.fromEntries(new URLSearchParams(patch.options.body)), { num_watched_episodes: '2', status: 'watching' });
  assert.equal((await f.sync.view()).enabled, true); assert.equal((await f.sync.view()).matching.matched, 1);
});

test('preview matches existing history and plans completed entries without writing any MAL list data', async t => {
  const f = await fixture(t, url => url.includes('watch-history') ? reply({ data: [item(1), item(2), item(3)], meta: {} }) : reply({ id: 123, title: 'Example MAL', num_episodes: 3, my_list_status: { num_episodes_watched: 1, status: 'watching', score: 9 } }), { cr: cr(), mal: mal() });
  automatic(f); const result = await f.sync.act({ action: 'preview' });
  assert.equal(result.plans[0].progress, 3); assert.equal(result.plans[0].status, 'completed'); assert.equal(result.plans[0].action, 'update');
  assert.equal(f.calls.some(c => c.options.method === 'PATCH'), false); assert.equal((await f.sync.view()).lastSyncAt, null);
});

test('same-count completed status is fixed without touching scores, comments or dates', async t => {
  const f = await fixture(t, (url, options) => url.includes('watch-history') ? reply({ data: [item(1), item(2), item(3)], meta: {} }) : options.method === 'PATCH' ? reply({}) : reply({ id: 123, num_episodes: 3, my_list_status: { num_episodes_watched: 3, status: 'watching', score: 8, comments: 'Keep', finish_date: '2026-01-01' } }), { cr: cr(), mal: mal() });
  matched(f.sync); await f.sync.act({ action: 'sync-now' });
  assert.deepEqual(Object.fromEntries(new URLSearchParams(f.calls.find(c => c.options.method === 'PATCH').options.body)), { num_watched_episodes: '3', status: 'completed' });
});

test('sub/dub histories with the same verified target union their episodes and write only once', async t => {
  const dubbed = item(2); dubbed.panel.episode_metadata.season_id = 'season-1-ENUS';
  const f = await fixture(t, (url, options) => url.includes('watch-history') ? reply({ data: [item(1), dubbed, item(3)], meta: {} }) : options.method === 'PATCH' ? reply({}) : reply({ id: 123, num_episodes: 3 }), { cr: cr(), mal: mal() });
  automatic(f); const result = await f.sync.act({ action: 'sync-now' });
  assert.equal(result.updated, 1); assert.equal(f.calls.filter(c => c.options.method === 'PATCH').length, 1);
  assert.equal(new URLSearchParams(f.calls.find(c => c.options.method === 'PATCH').options.body).get('num_watched_episodes'), '3');
});

test('split-cour segments complete the first MAL part while advancing the next as watching', async t => {
  const f = await fixture(t, (url, options) => url.includes('watch-history') ? reply({ data: [item(1), item(2), item(3), item(4)], meta: {} }) : options.method === 'PATCH' ? reply({}) : reply({ id: url.includes('/456?') ? 456 : 123, num_episodes: 3 }), { cr: cr(), mal: mal() });
  automatic(f, async () => ({ status: 'matched', mapping: { malId: 123, title: 'Part One', startEpisode: 1, numEpisodes: 3, source: 'database', segments: [{ malId: 123, title: 'Part One', startEpisode: 1, endEpisode: 3, targetStartEpisode: 1 }, { malId: 456, title: 'Part Two', startEpisode: 4, endEpisode: 6, targetStartEpisode: 1 }] } }));
  const result = await f.sync.act({ action: 'sync-now' });
  assert.deepEqual(result.plans.map(p => [p.malId, p.progress, p.status]), [[123, 3, 'completed'], [456, 1, 'watching']]);
  assert.equal(result.updated, 2);
});

test('manual wrong-season conflicts are visible and never silently replaced or written', async t => {
  const f = await fixture(t, url => url.includes('watch-history') ? reply({ data: [item(1)], meta: {} }) : reply({ id: 456, num_episodes: 3 }), { cr: cr(), mal: mal() });
  matched(f.sync); automatic(f, async () => ({ status: 'matched', mapping: { malId: 456, title: 'Correct Season', startEpisode: 1, source: 'database' } }));
  const result = await f.sync.act({ action: 'sync-now' });
  assert.equal(result.conflicts, 1); assert.equal(f.sync.state.mappings['season:season-1'].malId, 123);
  assert.equal((await f.sync.view()).seasons[0].matchingStatus, 'conflict'); assert.equal(f.calls.some(c => c.options.method === 'PATCH'), false);
});

test('missing earlier episodes stay visible as pending instead of creating a zero-progress MAL entry', async t => {
  const f = await fixture(t, url => url.includes('watch-history') ? reply({ data: [item(3)], meta: {} }) : reply({ id: 123, num_episodes: 3 }), { cr: cr(), mal: mal() });
  automatic(f); const result = await f.sync.act({ action: 'sync-now' });
  assert.equal(result.updated, 0); assert.equal(result.plans[0].progress, 0); assert.match(result.plans[0].reason, /waiting for episode 1/);
  assert.match((await f.sync.view()).seasons[0].matchingReason, /waiting for episode 1/); assert.equal(f.calls.some(c => c.options.method === 'PATCH'), false);
});

test('new completed episodes re-resolve automatic mappings so later cours are discovered', async t => {
  let count = 0, episodes = [1, 2, 3];
  const f = await fixture(t, url => url.includes('watch-history') ? reply({ data: episodes.map(n => item(n)), meta: {} }) : reply({ id: 123, num_episodes: 3 }), { cr: cr(), mal: mal() });
  automatic(f, async () => { count++; return { status: 'matched', mapping: { malId: 123, title: 'Example MAL', startEpisode: 1, source: 'database', checkedAt: NOW } }; });
  await f.sync.act({ action: 'preview' }); episodes = [1, 2, 3, 4]; await f.sync.act({ action: 'preview' });
  assert.equal(count, 2);
});

test('matching request budgets keep successful mappings and leave the rest for the next pass', async t => {
  const second = item(1); second.panel.episode_metadata.season_id = 'second';
  let count = 0;
  const f = await fixture(t, url => url.includes('watch-history') ? reply({ data: [item(1), second], meta: {} }) : reply({ id: 123, num_episodes: 3 }), { cr: cr(), mal: mal() });
  automatic(f, async () => { if (++count > 1) throw Object.assign(Error('Matching budget reached; remaining seasons will retry.'), { status: 503, safe: true, matchingBudget: true }); return { status: 'matched', mapping: { malId: 123, title: 'Example MAL', startEpisode: 1, source: 'database' } }; });
  const result = await f.sync.act({ action: 'preview' });
  assert.equal(result.matched, 1); assert.equal(result.pending, 1); assert.equal(result.plans[0].action, 'update');
});

test('automatic discovery survives reload and removal of the last explicit match', async t => {
  const f = await fixture(t, () => reply({}), { cr: cr(), mal: mal() }); automatic(f); matched(f.sync); f.sync.state.autoMatch = true; f.sync.state.enabled = true;
  await f.sync.act({ action: 'mapping-remove', key: 'season:season-1' });
  assert.equal((await f.sync.view()).enabled, true);
  const restored = new AnimeSync({ dataDir: f.dir, vault: f.vault, fetch: async () => { throw Error('No network'); } });
  assert.equal((await restored.view()).enabled, true); assert.equal((await restored.view()).autoMatch, true); await restored.stop();
});

test('parser upgrade removes legacy integer-numbered specials only after a complete history read', async t => {
  const special = item(3); special.panel.episode_metadata.episode = 'SP';
  const f = await fixture(t, url => url.includes('watch-history') ? reply({ data: [item(1), item(2), special], meta: {} }) : reply({ id: 123, num_episodes: 3 }), { cr: cr(), mal: mal() });
  matched(f.sync, [1, 2, 3]); f.sync.state.historyVersion = 1;
  const result = await f.sync.act({ action: 'preview' });
  assert.deepEqual(f.sync.state.seasons[0].episodes, [1, 2]); assert.equal(f.sync.state.historyVersion, 2);
  assert.equal(result.plans[0].status, 'watching'); assert.equal(result.plans[0].progress, 2); assert.equal(f.calls.some(c => c.options.method === 'PATCH'), false);
});

test('read-only MAL GET retries one transient network or server failure and then succeeds', async t => {
  for (const failure of ['network', 500, 502, 503, 504]) {
    let attempt = 0;
    const f = await fixture(t, () => {
      if (++attempt === 1) {
        if (failure === 'network') throw Error('private-network-diagnostic');
        return reply({ error: 'private-server-diagnostic' }, failure);
      }
      return reply({ id: 123, title: 'Recovered title' });
    }, { mal: mal() });
    assert.equal((await f.sync.malRequest('/anime/123')).title, 'Recovered title');
    assert.equal(attempt, 2); assert.equal(f.calls.length, 2);
  }
});

test('MAL GET retry is bounded and never exposes network or server response details', async t => {
  for (const failure of ['network', 503]) {
    const f = await fixture(t, () => {
      if (failure === 'network') throw Error('private-network-diagnostic');
      return reply({ error: 'private-server-diagnostic' }, failure);
    }, { mal: mal() });
    await assert.rejects(f.sync.malRequest('/anime/123'), e => e.status === 502 && !/private-/.test(e.message));
    assert.equal(f.calls.length, 2);
  }
});

test('MAL writes, token exchanges, authentication failures and rate limits are never retried', async t => {
  for (const method of ['PATCH', 'POST']) {
    const f = await fixture(t, () => { throw Error('private-write-diagnostic'); }, { mal: mal() });
    await assert.rejects(f.sync.malRequest('/anime/123/my_list_status', { method, body: 'num_watched_episodes=1' }), /could not be reached/);
    assert.equal(f.calls.length, 1);
  }
  const exchange = await fixture(t, () => reply({}, 503));
  await assert.rejects(exchange.sync.request('https://myanimelist.net/v1/oauth2/token', { method: 'POST', body: 'grant_type=authorization_code' }), /returned 503/);
  assert.equal(exchange.calls.length, 1);
  for (const status of [401, 403, 429]) {
    const f = await fixture(t, () => reply({ error: 'private-auth-diagnostic' }, status), { mal: mal() });
    await assert.rejects(f.sync.malRequest('/anime/123'), e => e.status === status && !/private-/.test(e.message));
    assert.equal(f.calls.length, 1);
  }
});
