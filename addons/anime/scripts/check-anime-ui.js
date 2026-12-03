'use strict';
// Usage: node scripts/check-anime-ui.js
// Exercises the real panel and Anime page on an isolated server. Provider responses and
// account actions are fixtures; no real credentials or existing browser profile are used.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const { createServer } = require('../../../server');

const root = path.resolve(__dirname, '..', '..', '..');
const tempDir = path.join(root, '.test-tmp');
const output = path.join(tempDir, 'anime-review');
const TEST_COOKIE = 'anime-ui-fixture-session-not-a-real-cookie';
const TEST_CLIENT = '00000000000000000000000000000000';

function animeFixture() {
  const state = {
    enabled: false, autoMatch: true, intervalMinutes: 30, busy: false,
    crunchyroll: { connected: false, profileConfirmed: false, profileId: null, profileName: null, profiles: [], needsReconnect: false },
    mal: { connected: false, username: null },
    seasons: [], recent: [], lastError: null, lastCheckAt: null, lastSyncAt: null, nextCheckAt: null
  };
  const actions = [];
  let searches = 0, syncWrites = 0;
  const note = message => {
    state.recent.unshift({ at: Date.now(), message });
    return { message };
  };
  return {
    state, actions,
    get searches() { return searches; },
    get syncWrites() { return syncWrites; },
    async view() { return structuredClone(state); },
    async search(query) {
      assert.equal(query, 'Fixture anime season');
      searches++;
      return { results: [{ id: 40001, title: 'Fixture Anime: Season Two', mediaType: 'tv', numEpisodes: 12 }] };
    },
    async act(body, context) {
      actions.push({ ...body, ...(body.cookie ? { cookie: '[fixture session omitted]' } : {}) });
      switch (body.action) {
        case 'crunchyroll-connect':
          assert.equal(body.cookie, TEST_COOKIE);
          state.crunchyroll = {
            connected: true, profileConfirmed: false, profileId: 'main', profileName: 'Household', needsReconnect: false,
            profiles: [{ id: 'main', name: 'Household' }, { id: 'viewer', name: 'TV viewer' }]
          };
          return note('Fixture Crunchyroll connected; select your viewing profile.');
        case 'profile-select':
          assert.equal(body.profileId, 'viewer');
          state.crunchyroll.profileId = 'viewer';
          state.crunchyroll.profileName = 'TV viewer';
          state.crunchyroll.profileConfirmed = true;
          return note('Fixture viewing profile confirmed.');
        case 'mal-authorize':
          assert.equal(body.clientId, TEST_CLIENT);
          assert.match(context.redirectUri, /^http:\/\/127\.0\.0\.1:\d+\/api\/anime\/callback$/);
          // This test deliberately returns no authorization URL, so the browser stays local.
          state.mal = { connected: true, username: 'ExampleUser' };
          return note('Fixture MyAnimeList authorization completed.');
        case 'refresh-history':
          assert.equal(state.crunchyroll.profileConfirmed, true);
          state.lastCheckAt = Date.now();
          state.seasons = [{
            key: 'fixture-series:fixture-season', title: 'Fixture Anime', seasonTitle: 'Season Two', seasonNumber: 2,
            episodes: [1, 2, 3], lastWatchedAt: Date.now(), mapping: null
          }, {
            key: 'finished-series:finished-season', title: 'Finished Fixture Anime', seasonTitle: 'Season One', seasonNumber: 1,
            episodes: Array.from({ length: 24 }, (_, i) => i + 1), lastWatchedAt: Date.now(), mapping: null
          }, {
            key: 'uncertain-series:special', title: 'Uncertain Fixture Special', seasonTitle: 'Special', seasonNumber: 0,
            episodes: [1], lastWatchedAt: Date.now(), mapping: null
          }];
          return note('Read 3 fixture seasons from watch history.');
        case 'match-history':
          assert.equal(state.autoMatch, true);
          state.seasons[0].mapping = { malId: 40001, title: 'Fixture Anime: Season Two', startEpisode: 1, numEpisodes: 12, source: 'database' };
          state.seasons[0].matchingStatus = 'matched';
          state.seasons[1].mapping = {
            malId: 40002, title: 'Finished Fixture Anime', startEpisode: 1, numEpisodes: 12, source: 'database',
            segments: [
              { malId: 40002, title: 'Finished Fixture Anime: Part One', startEpisode: 1, endEpisode: 12, numEpisodes: 12 },
              { malId: 40003, title: 'Finished Fixture Anime: Part Two', startEpisode: 13, endEpisode: 24, numEpisodes: 12 }
            ]
          };
          state.seasons[1].matchingStatus = 'matched';
          state.seasons[2].matchingStatus = 'pending';
          state.seasons[2].matchingReason = 'No reliable season match. Review this special before updating MAL.';
          return note('Fixture discovery found two automatic season matches; one needs review.');
        case 'preview':
          assert.equal(syncWrites, 0, 'Preview must not perform a fixture MAL write.');
          return { ...note('Fixture preview ready; no MyAnimeList entries changed.'), plans: [
            { malId: 40001, title: 'Fixture Anime: Season Two', status: 'watching', progress: 3, oldProgress: 1, action: 'update' },
            { malId: 40002, title: 'Finished Fixture Anime: Part One', status: 'completed', progress: 12, oldProgress: 8, action: 'update' },
            { malId: 40003, title: 'Finished Fixture Anime: Part Two', status: 'completed', progress: 12, oldProgress: 12, action: 'unchanged' },
            { malId: 40004, title: 'Uncertain Fixture Special', status: 'watching', progress: 0, oldProgress: 0, action: 'review', reason: 'Episode numbering requires review.' }
          ], warnings: ['Uncertain Fixture Special was not selected automatically.'] };
        case 'mapping-save':
          assert.equal(body.key, 'fixture-series:fixture-season');
          assert.equal(body.malId, 40001);
          assert.equal(body.startEpisode, 2);
          state.seasons[0].mapping = { malId: body.malId, startEpisode: body.startEpisode, title: 'Fixture Anime: Season Two', source: 'manual' };
          return note('Fixture season match saved.');
        case 'sync-now':
          assert.equal(state.mal.connected, true);
          assert.ok(state.seasons[0]?.mapping);
          state.lastSyncAt = Date.now();
          syncWrites++;
          return note('Fixture sync updated Watching to episode 2 and preserved Completed entries.');
        case 'settings':
          assert.equal(typeof body.enabled, 'boolean');
          assert.equal(typeof body.autoMatch, 'boolean');
          assert.equal(body.intervalMinutes, 30);
          state.enabled = body.enabled;
          state.autoMatch = body.autoMatch;
          state.nextCheckAt = body.enabled ? Date.now() + 30 * 60000 : null;
          return note(`Automatic fixture sync ${body.enabled ? 'enabled' : 'disabled'}; automatic matching ${body.autoMatch ? 'enabled' : 'disabled'}.`);
        default:
          throw Object.assign(Error(`Unexpected fixture action: ${body.action}`), { status: 400 });
      }
    },
    stop() { }
  };
}

async function main() {
  await fs.mkdir(output, { recursive: true });
  const scratch = await fs.mkdtemp(path.join(tempDir, 'anime-ui-'));
  const profile = path.join(scratch, 'browser');
  const candidates = [process.env.MCP_TEST_BROWSER, 'C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].filter(Boolean);
  let executable;
  for (const candidate of candidates) {
    try { await fs.access(candidate); executable = candidate; break; } catch { }
  }
  if (!executable) throw Error('Chrome or Edge is required. Set MCP_TEST_BROWSER to its executable.');
  const fixture = animeFixture();
  const app = await createServer({
    addons: ['anime'],
    config: { base: scratch, workspaces: [], services: [], projects: [], places: [], logs: [] },
    dataDir: path.join(scratch, 'data'), anime: fixture,
    alerts: { add() { }, async count() { return 0; } },
    // The global sidebar needs only cached Turbo state. Never inspect or alter this PC.
    turbo: { active: false, view: () => ({ on: false, games: [] }), stop() { }, unwatch() { } },
    open: async () => { throw Error('The UI review must not open external applications.'); }
  });
  await new Promise((resolve, reject) => { app.server.once('error', reject); app.server.listen(0, '127.0.0.1', resolve); });
  const origin = `http://127.0.0.1:${app.server.address().port}`;
  const browser = spawn(executable, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'
  ], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
  let socket, sequence = 0;
  const exceptions = [], externalRequests = [], pending = new Map();
  try {
    const endpoint = await new Promise((resolve, reject) => {
      let stderr = '';
      const timer = setTimeout(() => reject(Error('Review browser startup timed out.')), 20000);
      browser.once('error', error => { clearTimeout(timer); reject(error); });
      browser.stderr.on('data', chunk => {
        stderr += chunk;
        const match = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
        if (match) { clearTimeout(timer); resolve(match[1]); }
      });
    });
    const targets = await (await fetch(`http://127.0.0.1:${new URL(endpoint).port}/json`)).json();
    socket = new WebSocket(targets.find(target => target.type === 'page').webSocketDebuggerUrl);
    await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
    const send = (method, params = {}) => new Promise((resolve, reject) => {
      const id = ++sequence;
      const timer = setTimeout(() => { pending.delete(id); reject(Error(`CDP timed out: ${method}`)); }, 20000);
      pending.set(id, { resolve, reject, timer });
      socket.send(JSON.stringify({ id, method, params }));
    });
    socket.onmessage = event => {
      const message = JSON.parse(event.data);
      if (message.method === 'Runtime.exceptionThrown') exceptions.push(message.params.exceptionDetails.exception?.description || message.params.exceptionDetails.text);
      if (message.method === 'Fetch.requestPaused') {
        const { requestId, request } = message.params;
        if (new URL(request.url).origin !== origin) {
          externalRequests.push(request.url);
          send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }).catch(() => { });
        } else send('Fetch.continueRequest', { requestId }).catch(() => { });
      }
      if (!message.id) return;
      const item = pending.get(message.id);
      if (!item) return;
      clearTimeout(item.timer); pending.delete(message.id);
      message.error ? item.reject(Error(JSON.stringify(message.error))) : item.resolve(message.result);
    };
    const evaluate = async expression => {
      const result = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (result.exceptionDetails) throw Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
      return result.result.value;
    };
    const until = async (expression, message = expression) => {
      for (let count = 0; count < 100; count++) {
        if (await evaluate(expression)) return;
        await delay(100);
      }
      const status = await evaluate(`document.querySelector('#view .pc-message')?.textContent`);
      throw Error(`UI did not become ready: ${message}; status: ${status}`);
    };
    const button = text => `Array.from(document.querySelectorAll('#view button')).find(button => button.textContent === ${JSON.stringify(text)})`;
    const click = async text => {
      assert(await evaluate(`!!${button(text)} && !${button(text)}.disabled`), `Button unavailable: ${text}`);
      await evaluate(`${button(text)}.click()`);
    };
    const status = text => until(`document.querySelector('#view .pc-message')?.textContent.includes(${JSON.stringify(text)})`, text);
    const width = async label => {
      const dimensions = await evaluate('({ width: innerWidth, scroll: document.documentElement.scrollWidth })');
      assert(dimensions.scroll <= dimensions.width + 1, `${label}: horizontal overflow ${JSON.stringify(dimensions)}`);
    };
    const screenshot = async name => {
      const result = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
      await fs.writeFile(path.join(output, `${name}.png`), Buffer.from(result.data, 'base64'));
    };
    await send('Page.enable');
    await send('Runtime.enable');
    await send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] });
    await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1100, deviceScaleFactor: 1, mobile: false });
    await send('Page.navigate', { url: origin + '/anime' });
    await status('Ready to set up');
    assert.equal(await evaluate(`document.querySelectorAll('#view h1').length`), 1);
    assert.equal(await evaluate(`document.querySelector('#view h1').textContent`), 'Anime');
    assert(await evaluate(`${button('Read watch history')}.disabled && ${button('Sync anime now')}.disabled && ${button('Find anime matches')}.disabled && ${button('Preview list updates')}.disabled && document.querySelector('.anime-controls input[type=checkbox]').disabled`), 'Disconnected page must block history, matching, preview and sync');
    assert(await evaluate(`document.querySelector('.anime-verdict').textContent === 'Set up tracking' && !document.querySelector('.anime-controls input[type=checkbox]').checked`), 'Disconnected page must not claim tracking is active');
    await evaluate(`for (const details of document.querySelectorAll('.anime-setup')) details.open = true`);
    assert.equal(await evaluate(`document.querySelector('.anime-accounts input[readonly]').value`), origin + '/api/anime/callback');
    await width('Desktop setup');
    await screenshot('desktop-setup');
    await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    await width('Mobile setup');
    await screenshot('mobile-setup');
    await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1100, deviceScaleFactor: 1, mobile: false });

    await evaluate(`document.querySelector('.anime-form input[type=password]').value = ${JSON.stringify(TEST_COOKIE)}`);
    await click('Connect Crunchyroll');
    assert.equal(await evaluate(`document.querySelector('.anime-form input[type=password]').value`), '', 'Session field must clear immediately after submission');
    await status('Fixture Crunchyroll connected');
    assert(await evaluate(`${button('Read watch history')}.disabled`), 'Account connection must not silently confirm its viewing profile');
    await evaluate(`document.querySelector('[aria-label="Crunchyroll viewing profile"]').value = 'viewer'`);
    await click('Use this profile');
    await status('viewing profile confirmed');
    assert(await evaluate(`!${button('Read watch history')}.disabled && ${button('Sync anime now')}.disabled`), 'Confirmed profile must enable history without enabling unconnected MAL sync');
    await evaluate(`document.querySelectorAll('.anime-accounts .anime-form')[1].querySelector('input:not([readonly])').value = ${JSON.stringify(TEST_CLIENT)}`);
    await click('Authorize MyAnimeList');
    await status('MyAnimeList authorization completed');
    assert.equal(await evaluate('location.origin'), origin, 'Fixture authorization must never navigate to an external provider');
    assert(await evaluate(`document.querySelectorAll('.anime-account-status')[1].textContent.includes('ExampleUser')`));
    assert(await evaluate(`!document.querySelector('.anime-controls input[type=checkbox]').disabled && !${button('Sync anime now')}.disabled && !${button('Find anime matches')}.disabled`), 'Connected accounts must allow automatic discovery without existing matches');
    assert.equal(fixture.state.seasons.length, 0);
    await evaluate(`document.querySelector('.anime-controls input[type=checkbox]').click()`);
    await status('Automatic fixture sync enabled');
    assert.equal(fixture.state.enabled, true, 'Automatic sync must be configurable before a show has been matched');
    await evaluate(`document.querySelector('.anime-controls input[type=checkbox]').click()`);
    await status('Automatic fixture sync disabled');
    await evaluate(`document.querySelectorAll('.anime-controls input[type=checkbox]')[1].click()`);
    await status('automatic matching disabled');
    assert(await evaluate(`${button('Sync anime now')}.disabled && document.querySelector('.anime-controls input[type=checkbox]').disabled`), 'Without automatic matching or saved matches, sync must wait for a match');
    await evaluate(`document.querySelectorAll('.anime-controls input[type=checkbox]')[1].click()`);
    await status('automatic matching enabled');
    assert(await evaluate(`!${button('Sync anime now')}.disabled && !document.querySelector('.anime-controls input[type=checkbox]').disabled`), 'Re-enabling automatic matching must restore zero-match discovery');

    await click('Read watch history');
    await status('Read 3 fixture seasons');
    assert.equal(await evaluate(`document.querySelectorAll('.anime-season').length`), 3);
    assert.equal(await evaluate(`document.querySelector('.anime-episode-numbers').textContent`), '1, 2, 3');
    assert(await evaluate(`!${button('Sync anime now')}.disabled`), 'Automatic matching must allow a sync to discover new season matches');
    await click('Find anime matches');
    await status('Fixture discovery found two');
    assert.equal(await evaluate(`document.querySelectorAll('.anime-match').length`), 2);
    assert(await evaluate(`document.querySelector('.anime-match').textContent.includes('Matched automatically:')`), 'Automatic matches must be distinguished from user selections');
    assert(await evaluate(`document.querySelectorAll('.anime-match')[1].textContent.includes('Part One') && document.querySelectorAll('.anime-match')[1].textContent.includes('Part Two')`), 'A season split into two MAL entries must show both parts');
    assert(await evaluate(`document.querySelectorAll('.anime-season')[2].textContent.includes('No reliable season match')`), 'An uncertain season must display its review reason');
    await click('Preview list updates');
    await status('Fixture preview ready');
    assert.equal(fixture.syncWrites, 0, 'Preview and matching must leave fixture MAL entries untouched');
    assert(await evaluate(`document.querySelector('.anime-preview').open && document.querySelector('.anime-preview').textContent.includes('watching') && document.querySelector('.anime-preview').textContent.includes('completed')`), 'Preview must display both watching and completed plans');
    assert(await evaluate(`document.querySelector('.anime-preview').textContent.includes('Will update') && document.querySelector('.anime-preview').textContent.includes('Already up to date') && document.querySelector('.anime-preview').textContent.includes('Needs review')`), 'Preview must distinguish changed, unchanged and review entries');
    await evaluate(`document.querySelector('.anime-preview').scrollIntoView({block:'center'})`);
    await width('Desktop automatic preview');
    await screenshot('desktop-auto-preview');
    await evaluate(`document.querySelector('.anime-match-editor').open = true; document.querySelector('.anime-search input').value = 'Fixture anime season'; document.querySelector('.anime-search input').dispatchEvent(new Event('input', {bubbles:true})); document.querySelector('.anime-match-editor input[type=number]').value = '2'`);
    await click('Search MAL');
    await until(`!!${button('Use this entry')}`, 'MAL search result');
    await click('Use this entry');
    await status('season match saved');
    assert(await evaluate(`document.querySelector('.anime-match').textContent.includes('Your saved match:') && document.querySelector('.anime-match').textContent.includes('Fixture Anime: Season Two') && !${button('Sync anime now')}.disabled`), 'An explicit manual override must be visible and preserve sync access');
    assert.equal(fixture.state.seasons[0].mapping.startEpisode, 2, 'Chosen episode offset must reach the server');
    await click('Sync anime now');
    await status('Fixture sync updated Watching');
    assert.equal(fixture.syncWrites, 1);
    await evaluate(`document.querySelector('.anime-controls input[type=checkbox]').click()`);
    await status('Automatic fixture sync enabled');
    assert(await evaluate(`document.querySelector('.anime-controls input[type=checkbox]').checked && document.querySelector('.anime-verdict').textContent === 'Automatic sync is on'`), 'Enabled automatic sync must be visible');
    await width('Desktop connected');
    await screenshot('desktop-connected');
    await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    await evaluate(`document.querySelector('.anime-controls').scrollIntoView({block:'start'})`);
    await width('Mobile connected');
    await screenshot('mobile-connected');
    await evaluate(`document.querySelector('.anime-match-editor').open = true; document.querySelector('.anime-match-editor').scrollIntoView()`);
    await width('Mobile match editor');
    await screenshot('mobile-match-editor');
    assert.equal(fixture.searches, 1);
    assert.deepEqual(fixture.actions.map(item => item.action), ['crunchyroll-connect', 'profile-select', 'mal-authorize', 'settings', 'settings', 'settings', 'settings', 'refresh-history', 'match-history', 'preview', 'mapping-save', 'sync-now', 'settings']);
    assert.deepEqual(exceptions, [], 'Browser exceptions found');
    assert.deepEqual(externalRequests, [], 'Unexpected external browser requests blocked');
    console.log(`Anime UI review passed: isolated setup, profile confirmation, zero-match automatic discovery, watching/completed preview without writes, split-season matches, uncertain review reasons, manual override, sync and desktop/mobile widths; no browser exceptions or external requests. Screenshots: ${output}`);
  } finally {
    socket?.close();
    for (const item of pending.values()) { clearTimeout(item.timer); item.reject(Error('Review finished.')); }
    pending.clear();
    browser.kill();
    await new Promise(resolve => { app.server.close(resolve); app.server.closeAllConnections(); });
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
