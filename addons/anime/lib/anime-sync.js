'use strict';
// Crunchyroll history is an unofficial, read-only connector. MyAnimeList writes use its OAuth API.
// Public episode rules match new seasons automatically. Only increasing, contiguous progress is sent.
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { AnimeVault } = require('./anime-vault');
const { AnimeMatcher } = require('./anime-matching');

const CR = 'https://beta-api.crunchyroll.com';
const MAL = 'https://api.myanimelist.net/v2';
const MAL_AUTH = 'https://myanimelist.net/v1/oauth2';
const INTERVALS = [15, 30, 60, 180];
const fail = (status, message, provider) => Object.assign(new Error(message), { status, provider, safe: true });
const text = (value, max = 300) => typeof value === 'string' ? value.trim().slice(0, max) : '';
const validId = value => Number.isSafeInteger(Number(value)) && Number(value) > 0 && Number(value) <= 100000000;
const tokenValue = value => typeof value === 'string' && value.length > 0 && value.length < 20000 && !/[\r\n]/.test(value);
const cleanError = error => error?.safe ? error.message : 'The anime connection could not complete. Check the connection and try again.';

function redirectAddress(value) {
  let url;
  try { url = new URL(value); } catch { throw fail(400, 'Use the panel’s local MyAnimeList callback address.'); }
  if (url.protocol !== 'http:' || !['localhost', '127.0.0.1'].includes(url.hostname) || url.pathname !== '/api/anime/callback' || url.search || url.hash || url.username || url.password) throw fail(400, 'Use the panel’s local MyAnimeList callback address.');
  return url.href;
}

function parseHistory(items) {
  const seasons = new Map();
  for (const item of items) {
    if (item?.fully_watched !== true) continue;
    const meta = item.panel?.episode_metadata;
    if (!meta || !text(meta.series_id, 100)) continue;
    const episode = Number(meta.episode_number);
    if (!Number.isSafeInteger(episode) || episode < 1 || episode > 100000) continue;
    if (meta.episode !== undefined && meta.episode !== null && !/^[1-9]\d*$/.test(String(meta.episode))) continue;
    const seasonNumber = Number.isSafeInteger(Number(meta.season_number)) && Number(meta.season_number) >= 0 ? Number(meta.season_number) : 1;
    const key = text(meta.season_id, 100) ? 'season:' + text(meta.season_id, 100) : 'series:' + text(meta.series_id, 100) + ':' + seasonNumber;
    let season = seasons.get(key);
    if (!season) {
      const original = Array.isArray(meta.versions) ? meta.versions.find(v => v.original === true) : null;
      season = { key, title: text(meta.series_title) || 'Untitled series', seasonTitle: text(meta.season_title), seasonNumber,
        seriesId: text(meta.series_id, 100), seasonId: text(meta.season_id, 100), originalSeasonId: text(original?.season_guid, 100) || text(meta.season_id, 100), seasonSlug: text(meta.season_slug_title, 200), seasonDisplayNumber: text(String(meta.season_display_number ?? ''), 20),
        sequenceNumbers: {}, episodeIds: {}, episodes: new Set(), maxEpisode: 0, lastWatchedAt: null };
      seasons.set(key, season);
    }
    season.episodes.add(episode);
    if (Number.isFinite(Number(meta.sequence_number)) && meta.sequence_number !== null && meta.sequence_number !== '') season.sequenceNumbers[episode] = Number(meta.sequence_number);
    if (text(item.panel?.id, 100)) season.episodeIds[episode] = text(item.panel.id, 100);
    season.maxEpisode = Math.max(season.maxEpisode, episode);
    const at = Date.parse(item.date_played);
    if (Number.isFinite(at) && (!season.lastWatchedAt || at > season.lastWatchedAt)) season.lastWatchedAt = at;
  }
  return [...seasons.values()].map(s => ({ ...s, episodes: [...s.episodes].sort((a, b) => a - b) }));
}

function progressFor(season, mapping, current = 0) {
  const watched = new Set(season.episodes);
  let progress = Math.max(0, Number.isSafeInteger(current) ? current : 0);
  while (watched.has(mapping.startEpisode + progress)) progress++;
  return progress;
}

class AnimeSync {
  constructor({ dataDir, fetch: fetcher = globalThis.fetch, now = Date.now, vault, activity, matcher, matchingDelayMs, malUser = '' } = {}) {
    this.malUser = malUser;   // when set, only this MyAnimeList account can be connected
    this.file = path.join(dataDir, 'anime-sync.json');
    this.vault = vault || new AnimeVault({ dataDir });
    this.fetch = fetcher; this.now = now; this.activity = activity;
    this.requestDelayMs = fetcher === globalThis.fetch ? 250 : 0; this.lastRequestAt = 0;
    this.state = { enabled: false, autoMatch: true, historyVersion: 1, intervalMinutes: 15, seasons: [], mappings: {}, matchingIssues: {}, matching: { attemptedAt: null, matched: 0, pending: 0, conflicts: 0 }, recent: [], lastCheckAt: null, lastSyncAt: null, lastError: null };
    this.matcher = matcher || new AnimeMatcher({ dataDir, fetch: fetcher, now, malRequest: (route, options) => this.malRequest(route, options), ...(matchingDelayMs === undefined ? {} : { delayMs: matchingDelayMs }) });
    this.secrets = {}; this.pending = null; this.busy = false; this.idle = Promise.resolve(); this.paused = false;
    this.ready = this.load();
  }

  async load() {
    try {
      const saved = JSON.parse(await fs.readFile(this.file, 'utf8'));
      this.state = { ...this.state, ...saved };
      if (!INTERVALS.includes(this.state.intervalMinutes)) this.state.intervalMinutes = 15;
      if (!Array.isArray(this.state.seasons)) this.state.seasons = [];
      if (!this.state.mappings || typeof this.state.mappings !== 'object' || Array.isArray(this.state.mappings)) this.state.mappings = {};
      if (!Array.isArray(this.state.recent)) this.state.recent = [];
      this.state.enabled = this.state.enabled === true;
      this.state.autoMatch = this.state.autoMatch !== false;
      if (!this.state.matchingIssues || typeof this.state.matchingIssues !== 'object' || Array.isArray(this.state.matchingIssues)) this.state.matchingIssues = {};
    } catch (e) { if (e.code !== 'ENOENT') { this.state.enabled = false; this.state.lastError = 'The saved anime tracking data could not be read.'; } }
    try { this.secrets = await this.vault.read(); }
    catch { this.state.enabled = false; this.state.lastError = 'The saved anime credentials could not be opened. Reconnect your accounts on this Windows account.'; }
    if (!this.secrets || typeof this.secrets !== 'object' || Array.isArray(this.secrets)) this.secrets = {};
    if (!this.connectedCR() || !this.secrets.cr?.profileConfirmed || !this.connectedMAL() || !this.state.autoMatch && !this.hasMappings()) this.state.enabled = false;
  }

  async save() {
    await fs.mkdir(path.dirname(this.file), { recursive: true });
    await fs.writeFile(this.file + '.tmp', JSON.stringify(this.state, null, 2));
    await fs.rename(this.file + '.tmp', this.file);
  }
  async saveSecrets(next) {
    try { await this.vault.write(next); }
    catch { throw fail(500, 'Anime credentials could not be saved securely. Use the same Windows account that runs the panel and reconnect from Anime setup.'); }
    this.secrets = next;
  }
  connectedCR() { return Boolean(this.secrets.cr?.accessToken && this.secrets.cr?.accountId && !this.secrets.cr?.needsReconnect); }
  allowed(name) { return !this.malUser || name.toLowerCase() === this.malUser.toLowerCase(); }
  asUser() { return this.malUser ? ' as ' + this.malUser : ''; }
  connectedMAL() { return Boolean(this.secrets.mal?.accessToken && this.secrets.mal?.username && this.allowed(this.secrets.mal.username) && !this.secrets.mal?.needsReconnect); }
  hasMappings() { return this.state.seasons.some(season => this.state.mappings[season.key]); }

  async view() {
    await this.ready;
    const s = this.state;
    return {
      profile: this.malUser || this.secrets.mal?.username || null,
      crunchyroll: { connected: this.connectedCR(), needsReconnect: Boolean(this.secrets.cr?.needsReconnect), profileId: this.secrets.cr?.profileId || null, profileName: this.secrets.cr?.profiles?.find(p => p.id === this.secrets.cr?.profileId)?.name || null, profileConfirmed: this.secrets.cr?.profileConfirmed === true, profiles: (this.secrets.cr?.profiles || []).map(p => ({ id: p.id, name: p.name })) },
      mal: { connected: this.connectedMAL(), username: this.secrets.mal?.username || null, clientIdConfigured: Boolean(this.secrets.mal?.clientId), needsReconnect: Boolean(this.secrets.mal?.needsReconnect) },
      enabled: s.enabled, autoMatch: s.autoMatch, matching: { ...s.matching, busy: this.matchingBusy === true }, intervalMinutes: s.intervalMinutes,
      lastCheckAt: s.lastCheckAt, lastSyncAt: s.lastSyncAt, lastError: s.lastError, busy: this.busy,
      nextCheckAt: s.enabled ? (s.lastCheckAt || this.now()) + s.intervalMinutes * 60000 : null,
      seasons: s.seasons.map(season => ({ key: season.key, title: season.title, seasonTitle: season.seasonTitle, seasonNumber: season.seasonNumber, episodes: [...season.episodes], maxEpisode: season.maxEpisode, lastWatchedAt: season.lastWatchedAt,
        mapping: s.mappings[season.key] ? { source: 'manual', ...s.mappings[season.key] } : null,
        matchingStatus: s.matchingIssues[season.key]?.status || (s.mappings[season.key] ? 'matched' : 'pending'), matchingReason: s.matchingIssues[season.key]?.reason || null })),
      recent: s.recent.slice(0, 40).map(item => ({ at: item.at, message: item.message }))
    };
  }

  record(message) {
    this.state.recent.unshift({ at: this.now(), message }); this.state.recent.length = Math.min(80, this.state.recent.length);
    try { this.activity?.record?.({ source: 'anime', kind: 'anime', level: 'info', text: message, link: '/anime' })?.catch?.(() => { }); } catch { }
  }

  async exclusive(job) {
    await this.ready;
    if (this.busy) throw fail(409, 'An anime check is already running. Wait for it to finish.');
    this.busy = true;
    let finish;
    this.idle = new Promise(resolve => { finish = resolve; });
    try { return await job(); }
    catch (e) {
      const message = cleanError(e);
      this.state.lastError = message;
      if (e.provider && [401, 403, 429].includes(e.status)) {
        this.state.enabled = false;
        if (e.status === 401 && this.secrets[e.provider]) {
          const next = structuredClone(this.secrets); next[e.provider].needsReconnect = true;
          await this.saveSecrets(next).catch(() => { });
        }
      }
      await this.save().catch(() => { });
      throw fail(e.safe ? e.status : 502, message);
    } finally { this.busy = false; finish(); }
  }

  async request(url, options = {}, provider = 'mal') {
    const retryRead = provider === 'mal' && new URL(url).origin === 'https://api.myanimelist.net' && String(options.method || 'GET').toUpperCase() === 'GET' && options.body === undefined;
    let response;
    for (let attempt = 0; attempt < (retryRead ? 2 : 1); attempt++) {
      if (attempt && this.requestDelayMs) await new Promise(resolve => setTimeout(resolve, 500));
      const wait = this.requestDelayMs - (Date.now() - this.lastRequestAt);
      if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait));
      this.lastRequestAt = Date.now();
      try { response = await this.fetch(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(25000) }); }
      catch {
        if (retryRead && attempt === 0) continue;
        throw fail(502, (provider === 'cr' ? 'Crunchyroll' : 'MyAnimeList') + ' could not be reached. Try again later.', provider);
      }
      if (retryRead && attempt === 0 && [500, 502, 503, 504].includes(response.status)) {
        try { await response.body?.cancel(); } catch {}
        continue;
      }
      break;
    }
    if (!response.ok) {
      // OAuth expires/revokes refresh tokens with invalid_grant (HTTP 400), rather than HTTP 401.
      if (response.status === 400 && new URL(url).pathname.endsWith('/token')) {
        let code;
        try { const body = await response.json(); code = body?.error; } catch { }
        if (['invalid_grant', 'invalid_token'].includes(code)) throw fail(401, (provider === 'cr' ? 'Crunchyroll' : 'MyAnimeList') + ' authorization expired or was revoked. Reconnect that account.', provider);
      }
      const name = provider === 'cr' ? 'Crunchyroll' : 'MyAnimeList';
      const detail = response.status === 401 ? 'Reconnect that account.' : response.status === 403 ? 'Access was refused; automatic syncing is paused.' : response.status === 429 ? 'The service is rate limiting requests; automatic syncing is paused. Try again later.' : 'Try again later.';
      throw fail([401, 403, 404, 429].includes(response.status) ? response.status : 502, `${name} returned ${response.status}. ${detail}`, provider);
    }
    try { return await response.json(); } catch { throw fail(502, (provider === 'cr' ? 'Crunchyroll' : 'MyAnimeList') + ' returned an unreadable response.', provider); }
  }

  async crLogin(cookie) {
    const deviceId = crypto.randomUUID();
    const token = await this.request(CR + '/auth/v1/token', { method: 'POST', headers: { Authorization: 'Basic ' + Buffer.from('noaihdevm_6iyg0a8l0q:').toString('base64'), 'Content-Type': 'application/x-www-form-urlencoded', Cookie: 'device_id=' + deviceId + '; etp_rt=' + cookie }, body: new URLSearchParams({ grant_type: 'etp_rt_cookie', scope: 'offline_access', device_id: deviceId, device_name: 'Master Control Panel', device_type: 'com.crunchyroll.desktop.windows' }).toString() }, 'cr');
    if (!tokenValue(token.access_token)) throw fail(502, 'Crunchyroll did not provide an access token.', 'cr');
    const account = await this.request(CR + '/accounts/v1/me', { headers: { Authorization: 'Bearer ' + token.access_token } }, 'cr');
    if (!/^[a-zA-Z0-9_-]{1,100}$/.test(account.account_id || '')) throw fail(502, 'Crunchyroll did not provide an account identity.', 'cr');
    const profiles = await this.request(CR + '/accounts/v1/me/multiprofile', { headers: { Authorization: 'Bearer ' + token.access_token } }, 'cr');
    const choices = (profiles.profiles || []).filter(p => /^[a-zA-Z0-9_-]{1,100}$/.test(p.profile_id || '')).map(p => ({ id: p.profile_id, name: text(p.profile_name, 100) || 'Unnamed profile (' + p.profile_id.slice(-8) + ')' }));
    if (!choices.length) throw fail(502, 'Crunchyroll did not provide your viewing profiles. Reconnect later.', 'cr');
    const profileId = choices.some(p => p.id === token.profile_id) ? token.profile_id : null;
    return { accessToken: token.access_token, refreshToken: tokenValue(token.refresh_token) ? token.refresh_token : null, expiresAt: this.now() + Math.max(60, Number(token.expires_in) || 300) * 1000, accountId: account.account_id, deviceId, profileId, profiles: choices, profileConfirmed: false, needsReconnect: false };
  }

  async access(provider) {
    const old = this.secrets[provider];
    if (!old?.accessToken || old.needsReconnect) throw fail(409, 'Connect ' + (provider === 'cr' ? 'Crunchyroll' : 'MyAnimeList') + ' first.');
    if (old.expiresAt > this.now() + 30000) return old.accessToken;
    if (!old.refreshToken) throw fail(401, (provider === 'cr' ? 'Crunchyroll' : 'MyAnimeList') + ' authorization expired. Reconnect that account.', provider);
    const fields = { grant_type: 'refresh_token', refresh_token: old.refreshToken };
    const headers = { 'Content-Type': 'application/x-www-form-urlencoded' };
    if (provider === 'cr') { fields.scope = 'offline_access'; fields.device_id = old.deviceId || crypto.randomUUID(); fields.device_name = 'Master Control Panel'; fields.device_type = 'com.crunchyroll.desktop.windows'; if (old.profileId) { fields.grant_type = 'refresh_token_profile_id'; fields.profile_id = old.profileId; } headers.Authorization = 'Basic ' + Buffer.from('noaihdevm_6iyg0a8l0q:').toString('base64'); }
    else fields.client_id = old.clientId;
    const token = await this.request(provider === 'cr' ? CR + '/auth/v1/token' : MAL_AUTH + '/token', { method: 'POST', headers, body: new URLSearchParams(fields).toString() }, provider);
    if (!tokenValue(token.access_token)) throw fail(502, 'The service did not provide a refreshed access token.', provider);
    if (provider === 'cr' && old.profileId && token.profile_id !== old.profileId) throw fail(401, 'Crunchyroll could not confirm the selected viewing profile. Reconnect that account.', 'cr');
    const next = structuredClone(this.secrets);
    next[provider] = { ...old, accessToken: token.access_token, refreshToken: tokenValue(token.refresh_token) ? token.refresh_token : old.refreshToken, expiresAt: this.now() + Math.max(60, Number(token.expires_in) || 300) * 1000 };
    if (provider === 'cr') next.cr.deviceId = fields.device_id;
    await this.saveSecrets(next);
    return token.access_token;
  }

  async malRequest(route, options = {}) {
    if (!this.connectedMAL()) throw fail(409, 'Connect MyAnimeList' + this.asUser() + ' first.');
    const access = await this.access('mal');
    return this.request(MAL + route, { ...options, headers: { ...options.headers, Authorization: 'Bearer ' + access } });
  }

  async history() {
    if (!this.connectedCR()) throw fail(409, 'Connect Crunchyroll first.');
    if (!this.secrets.cr.profileConfirmed) throw fail(409, 'Choose and confirm your Crunchyroll viewing profile first.');
    const source = { accountId: this.secrets.cr.accountId, profileId: this.secrets.cr.profileId };
    if (this.state.source?.accountId !== source.accountId || this.state.source?.profileId !== source.profileId) {
      // Bind the saved matches to a viewing profile, including across interrupted connection saves.
      this.state.seasons = []; this.state.mappings = {}; this.state.matchingIssues = {}; this.state.enabled = false; this.state.source = source;
      await this.save();
    }
    const access = await this.access('cr');
    const pathname = '/content/v2/' + encodeURIComponent(this.secrets.cr.accountId) + '/watch-history';
    let url = new URL(CR + pathname + '?page_size=100&locale=en-US');
    const seen = new Set(), items = [];
    while (url) {
      if (url.origin !== CR || url.pathname !== pathname || url.username || url.password || url.hash || seen.has(url.href) || seen.size >= 500) throw fail(502, 'Crunchyroll returned an invalid or repeated history page. No list changes were made.', 'cr');
      seen.add(url.href);
      const result = await this.request(url.href, { headers: { Authorization: 'Bearer ' + access } }, 'cr');
      if (!Array.isArray(result.data) || result.data.length > 1000) throw fail(502, 'Crunchyroll returned an invalid history page. No list changes were made.', 'cr');
      items.push(...result.data);
      if (items.length > 100000) throw fail(502, 'Crunchyroll history exceeded the import limit. No list changes were made.', 'cr');
      const next = result.meta?.next_page;
      if (next && !result.data.length) throw fail(502, 'Crunchyroll returned an empty history page with more pages pending. No list changes were made.', 'cr');
      if (!next) break;
      if (typeof next !== 'string' || next.length > 4000) throw fail(502, 'Crunchyroll returned an invalid history cursor.', 'cr');
      try { url = new URL(next, CR); } catch { throw fail(502, 'Crunchyroll returned an invalid history cursor.', 'cr'); }
    }
    // Upgrade only after every page succeeded. Older parsers accepted specials whose displayed
    // label was fractional/SP despite an integer episode_number; do not resurrect them by union.
    const fresh = parseHistory(items), combined = new Map(this.state.historyVersion === 2 ? this.state.seasons.map(s => [s.key, s]) : []);
    for (const season of fresh) {
      const old = combined.get(season.key);
      combined.set(season.key, old ? { ...season, sequenceNumbers: { ...old.sequenceNumbers, ...season.sequenceNumbers }, episodeIds: { ...old.episodeIds, ...season.episodeIds }, episodes: [...new Set([...old.episodes, ...season.episodes])].sort((a, b) => a - b), maxEpisode: Math.max(old.maxEpisode, season.maxEpisode), lastWatchedAt: Math.max(old.lastWatchedAt || 0, season.lastWatchedAt || 0) || null } : season);
    }
    this.state.seasons = [...combined.values()].sort((a, b) => (b.lastWatchedAt || 0) - (a.lastWatchedAt || 0));
    this.state.historyVersion = 2;
    this.state.lastCheckAt = this.now(); this.state.lastError = null;
    await this.save();
    return { message: `Read ${this.state.seasons.length} Crunchyroll seasons with completed episodes.` };
  }

  segmentsFor(mapping) {
    return Array.isArray(mapping.segments) && mapping.segments.length ? mapping.segments : [{ malId: mapping.malId, title: mapping.title, startEpisode: mapping.startEpisode, endEpisode: null, targetStartEpisode: 1, numEpisodes: mapping.numEpisodes }];
  }

  matchingCounts() {
    const seasons = this.state.seasons, issues = this.state.matchingIssues;
    return { matched: seasons.filter(s => this.state.mappings[s.key] && issues[s.key]?.status !== 'conflict').length,
      pending: seasons.filter(s => !this.state.mappings[s.key] || ['pending', 'partial'].includes(issues[s.key]?.status)).length,
      conflicts: seasons.filter(s => issues[s.key]?.status === 'conflict').length };
  }

  async matchHistory({ force = false } = {}) {
    if (!this.state.autoMatch && !force) return this.matchingCounts();
    if (!this.connectedMAL()) throw fail(409, 'Connect MyAnimeList' + this.asUser() + ' first.');
    await this.matcher.begin(); this.matchingBusy = true;
    let changed = 0;
    try {
      for (const season of this.state.seasons) {
        const existing = this.state.mappings[season.key], issue = this.state.matchingIssues[season.key];
        const signature = JSON.stringify([season.episodes, season.originalSeasonId, season.seasonSlug, season.sequenceNumbers]);
        if (!force && issue?.signature === signature && issue.checkedAt > this.now() - 15 * 60000) continue;
        if (!force && existing?.source && existing.checkedAt > this.now() - 86400000 && existing.signature === signature) continue;
        let result;
        try { result = await this.matcher.resolve(season); }
        catch (e) {
          if (!e.matchingBudget) throw e;
          this.state.matchingIssues[season.key] = { status: existing ? 'matched' : 'pending', reason: e.message, checkedAt: this.now(), signature };
          break; // Keep successful matches; the cache makes the next pass continue efficiently.
        }
        if (existing && (!existing.source || existing.source === 'manual')) {
          // A deliberate manual match remains authoritative unless verified episode rules prove
          // that the same source episode belongs to a different title or episode number.
          let conflict = false;
          if (result.mapping?.source === 'database') {
            for (const n of season.episodes) {
              const manual = this.segmentsFor(existing).find(s => n >= s.startEpisode && (s.endEpisode == null || n <= s.endEpisode));
              if (!manual) continue;
              const target = this.segmentsFor(result.mapping).find(s => n >= s.startEpisode && (s.endEpisode == null || n <= s.endEpisode));
              if (target && (Number(target.malId) !== Number(manual.malId) || (target.targetStartEpisode || 1) + n - target.startEpisode !== (manual.targetStartEpisode || 1) + n - manual.startEpisode)) { conflict = true; break; }
            }
          }
          this.state.matchingIssues[season.key] = { status: conflict ? 'conflict' : 'matched', reason: conflict ? 'The saved manual match disagrees with verified episode rules. Remove or correct this match before syncing it.' : null, checkedAt: this.now(), signature };
          continue;
        }
        if (result.mapping) {
          this.state.mappings[season.key] = { ...result.mapping, signature };
          this.state.matchingIssues[season.key] = { status: result.reason ? 'partial' : 'matched', reason: result.reason, checkedAt: this.now(), signature };
          changed++;
        } else {
          // Stale automatic mappings must not keep writing after new evidence makes them invalid.
          if (existing?.source && existing.source !== 'manual') delete this.state.mappings[season.key];
          this.state.matchingIssues[season.key] = { status: 'pending', reason: result.reason || 'Choose the correct MyAnimeList season.', checkedAt: this.now(), signature };
        }
        this.state.matching = { attemptedAt: this.now(), ...this.matchingCounts() };
      }
    } finally {
      this.matchingBusy = false; this.state.matching = { attemptedAt: this.now(), ...this.matchingCounts() };
      await this.matcher.save(); await this.save();
    }
    if (changed) { this.record(`Automatically matched ${changed} Crunchyroll season${changed === 1 ? '' : 's'}.`); await this.save(); }
    return this.matchingCounts();
  }

  updateGroups() {
    const groups = new Map(), warnings = [];
    for (const season of this.state.seasons) {
      const mapping = this.state.mappings[season.key], issue = this.state.matchingIssues[season.key];
      if (!mapping) continue;
      if (issue?.status === 'conflict') { warnings.push(`${season.title}: ${issue.reason}`); continue; }
      for (const segment of this.segmentsFor(mapping)) {
        if (!validId(segment.malId) || !Number.isSafeInteger(segment.startEpisode) || segment.endEpisode != null && (!Number.isSafeInteger(segment.endEpisode) || segment.endEpisode < segment.startEpisode)) { warnings.push(`${season.title}: episode numbering needs review.`); continue; }
        const targetStart = segment.targetStartEpisode ?? 1;
        if (!Number.isSafeInteger(targetStart) || targetStart < 1) { warnings.push(`${season.title}: episode numbering needs review.`); continue; }
        const episodes = season.episodes.filter(n => n >= segment.startEpisode && (segment.endEpisode == null || n <= segment.endEpisode)).map(n => targetStart + n - segment.startEpisode);
        if (!episodes.length) continue;
        const id = Number(segment.malId);
        if (!groups.has(id)) groups.set(id, { malId: id, title: segment.title || mapping.title, episodes: new Set(), seasons: new Set() });
        const group = groups.get(id); episodes.forEach(n => group.episodes.add(n)); group.seasons.add(season.key);
      }
    }
    return { groups: [...groups.values()], warnings };
  }

  async planUpdates({ apply = false } = {}) {
    const { groups, warnings } = this.updateGroups(), plans = [];
    let updated = 0, skipped = 0;
    for (const group of groups) {
      const anime = await this.malRequest('/anime/' + group.malId + '?fields=num_episodes,my_list_status');
      if (Number(anime.id) !== group.malId) throw fail(502, 'MyAnimeList did not verify a matched anime entry.');
      const current = anime.my_list_status || {}, old = Math.max(0, Number(current.num_episodes_watched) || 0), total = Number(anime.num_episodes) || 0;
      let progress = old;
      while (group.episodes.has(progress + 1)) progress++;
      let reason = null;
      if (total && [...group.episodes].some(n => n > total)) reason = 'Episode numbering needs review; recorded episode numbers exceed the MAL entry.';
      const finishedAhead = [...group.episodes].filter(n => n > progress).sort((a, b) => a - b);
      if (!reason && finishedAhead.length) reason = `Finished episode ${finishedAhead[0]} is waiting for episode ${progress + 1}; missing history is not guessed.`;
      const completed = total > 0 && progress >= total;
      const status = current.status === 'completed' || completed ? 'completed' : 'watching';
      let action = current.status === 'completed' ? 'unchanged' : progress > old || completed && current.status !== 'completed' ? 'update' : 'unchanged';
      if (total && [...group.episodes].some(n => n > total)) action = 'review';
      if (reason) {
        warnings.push(`${group.title}: ${reason}`);
        for (const key of group.seasons) {
          const previous = this.state.matchingIssues[key] || {};
          if (previous.status !== 'conflict') this.state.matchingIssues[key] = { ...previous, status: 'partial', reason };
        }
      }
      const plan = { malId: group.malId, title: anime.title || group.title, status, progress: current.status === 'completed' ? old : progress, oldProgress: old, action, ...(reason ? { reason } : {}) };
      plans.push(plan);
      if (apply && action === 'update') {
        const fields = { num_watched_episodes: String(progress), status };
        await this.malRequest('/anime/' + group.malId + '/my_list_status', { method: 'PATCH', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(fields).toString() });
        updated++; this.record(`${plan.title}: ${status === 'completed' ? 'completed' : 'watching'}, episode ${progress} on MyAnimeList.`);
      } else skipped++;
    }
    this.state.matching = { ...this.state.matching, ...this.matchingCounts() };
    return { plans, warnings, updated, skipped, ...this.matchingCounts() };
  }

  async prepare() {
    if (!this.connectedMAL()) throw fail(409, 'Connect MyAnimeList' + this.asUser() + ' first.');
    await this.history(); // Complete every history page before matching or list writes.
    await this.matchHistory();
  }

  async preview() {
    await this.prepare();
    const result = await this.planUpdates(); await this.save();
    return { message: `Preview: ${result.plans.filter(p => p.action === 'update').length} MyAnimeList entries can update; ${result.pending} seasons need review. No list changes were made.`, ...result };
  }

  async sync() {
    await this.prepare();
    const result = await this.planUpdates({ apply: true });
    this.state.lastSyncAt = this.now(); this.state.lastError = result.warnings.length ? result.warnings.join(' ').slice(0, 1500) : null;
    const message = `MyAnimeList: ${result.updated} updated, ${result.skipped} unchanged; ${result.matched} seasons matched, ${result.pending} need review${result.conflicts ? `, ${result.conflicts} conflicting matches` : ''}.`;
    this.record(message); await this.save();
    return { message, ...result };
  }

  async search(q) {
    return this.exclusive(async () => {
      if (typeof q !== 'string' || q.trim().length < 2 || q.trim().length > 64) throw fail(400, 'Search using 2 to 64 characters.');
      const result = await this.malRequest('/anime?' + new URLSearchParams({ q: q.trim(), limit: '10', fields: 'num_episodes,media_type' }));
      return { results: (result.data || []).map(item => item.node).filter(node => node && validId(node.id)).map(node => ({ id: Number(node.id), title: text(node.title), numEpisodes: Number(node.num_episodes) || 0, mediaType: text(node.media_type, 30) })) };
    });
  }

  async callback(params, redirectUri) {
    return this.exclusive(async () => {
      const pending = this.pending;
      if (!pending || typeof params?.state !== 'string' || params.state !== pending.state || pending.expiresAt <= this.now()) throw fail(400, 'This MyAnimeList connection request expired or is invalid. Start Connect MyAnimeList again.');
      this.pending = null; // One use, including denied or failed exchanges.
      if (params.error) throw fail(400, 'MyAnimeList authorization was cancelled.');
      if (redirectAddress(redirectUri) !== pending.redirectUri || !tokenValue(params.code)) throw fail(400, 'MyAnimeList did not return a valid authorization code.');
      const token = await this.request(MAL_AUTH + '/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'authorization_code', client_id: pending.clientId, code: params.code, code_verifier: pending.verifier, redirect_uri: pending.redirectUri }).toString() });
      if (!tokenValue(token.access_token)) throw fail(502, 'MyAnimeList did not provide an access token.');
      const user = await this.request(MAL + '/users/@me', { headers: { Authorization: 'Bearer ' + token.access_token } });
      if (typeof user.name !== 'string' || !user.name || !this.allowed(user.name)) throw fail(409, 'That is a different MyAnimeList account. Sign in' + this.asUser() + ' and reconnect.');
      const next = structuredClone(this.secrets);
      next.mal = { clientId: pending.clientId, accessToken: token.access_token, refreshToken: tokenValue(token.refresh_token) ? token.refresh_token : null, expiresAt: this.now() + Math.max(60, Number(token.expires_in) || 300) * 1000, username: user.name, needsReconnect: false };
      await this.saveSecrets(next); this.state.lastError = null; this.record('Connected MyAnimeList as ' + next.mal.username + '.'); await this.save();
      return { message: 'MyAnimeList connected as ' + next.mal.username + '.' };
    });
  }

  async act(body, { redirectUri } = {}) {
    return this.exclusive(async () => {
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw fail(400, 'Choose an anime tracking action.');
      if (body.action === 'crunchyroll-connect') {
        if (typeof body.cookie !== 'string' || body.cookie.length < 10 || body.cookie.length > 16000 || /[\s;,\r\n]/.test(body.cookie)) throw fail(400, 'Paste only the Crunchyroll etp_rt cookie value in this local form.');
        const connected = await this.crLogin(body.cookie);
        const next = structuredClone(this.secrets);
        if (this.state.source?.accountId !== connected.accountId || this.state.source?.profileId !== connected.profileId) { this.state.seasons = []; this.state.mappings = {}; this.state.matchingIssues = {}; this.state.source = null; }
        this.state.enabled = false;
        await this.save(); // Cleared/paused state is durable before new profile credentials become usable.
        next.cr = connected; await this.saveSecrets(next); this.state.lastError = null; this.record('Connected Crunchyroll watch history.'); await this.save();
        return { message: 'Crunchyroll connected. Read watch history to match your seasons.' };
      }
      if (body.action === 'mal-authorize') {
        if (typeof body.clientId !== 'string' || !/^[a-zA-Z0-9_-]{8,200}$/.test(body.clientId)) throw fail(400, 'Enter the Client ID from your MyAnimeList app (App Type: other).');
        const callback = redirectAddress(redirectUri || body.redirectUri);
        const verifier = crypto.randomBytes(64).toString('base64url');
        this.pending = { clientId: body.clientId, state: crypto.randomBytes(32).toString('base64url'), verifier, redirectUri: callback, expiresAt: this.now() + 10 * 60000 };
        const query = new URLSearchParams({ response_type: 'code', client_id: body.clientId, code_challenge: verifier, code_challenge_method: 'plain', state: this.pending.state, redirect_uri: callback });
        return { url: MAL_AUTH + '/authorize?' + query, message: 'Authorize MyAnimeList' + this.asUser() + ' in your browser.' };
      }
      if (body.action === 'profile-select') {
        if (!this.connectedCR()) throw fail(409, 'Connect Crunchyroll first.');
        const old = this.secrets.cr;
        if (typeof body.profileId !== 'string' || !old.profiles?.some(p => p.id === body.profileId)) throw fail(400, 'Choose one of your Crunchyroll viewing profiles.');
        if (!old.refreshToken) throw fail(401, 'Reconnect Crunchyroll to select a viewing profile.', 'cr');
        const deviceId = old.deviceId || crypto.randomUUID();
        const token = await this.request(CR + '/auth/v1/token', { method: 'POST', headers: { Authorization: 'Basic ' + Buffer.from('noaihdevm_6iyg0a8l0q:').toString('base64'), 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'refresh_token_profile_id', refresh_token: old.refreshToken, profile_id: body.profileId, scope: 'offline_access', device_id: deviceId, device_name: 'Master Control Panel', device_type: 'com.crunchyroll.desktop.windows' }).toString() }, 'cr');
        if (!tokenValue(token.access_token) || token.profile_id !== body.profileId) throw fail(502, 'Crunchyroll could not confirm that viewing profile.', 'cr');
        const next = structuredClone(this.secrets);
        next.cr = { ...old, deviceId, accessToken: token.access_token, refreshToken: tokenValue(token.refresh_token) ? token.refresh_token : old.refreshToken, expiresAt: this.now() + Math.max(60, Number(token.expires_in) || 300) * 1000, profileId: body.profileId, profileConfirmed: true };
        if (this.state.source?.accountId !== old.accountId || this.state.source?.profileId !== body.profileId) { this.state.seasons = []; this.state.mappings = {}; this.state.matchingIssues = {}; }
        this.state.source = { accountId: old.accountId, profileId: body.profileId };
        this.state.enabled = false; await this.save();
        await this.saveSecrets(next);
        this.state.lastError = null; this.record('Selected Crunchyroll viewing profile.'); await this.save();
        return { message: 'Viewing profile confirmed. Read watch history to see completed episodes.' };
      }
      if (body.action === 'mal-disconnect' || body.action === 'crunchyroll-disconnect') {
        const provider = body.action === 'mal-disconnect' ? 'mal' : 'cr';
        const next = structuredClone(this.secrets); delete next[provider]; await this.saveSecrets(next); this.pending = null; this.state.enabled = false;
        if (provider === 'cr') { this.state.seasons = []; this.state.mappings = {}; this.state.matchingIssues = {}; this.state.source = null; }
        this.state.lastError = null; this.record((provider === 'cr' ? 'Crunchyroll' : 'MyAnimeList') + ' disconnected.'); await this.save();
        return { message: 'Disconnected. Automatic syncing is off.' };
      }
      if (body.action === 'refresh-history') return this.history();
      if (body.action === 'match-history') { await this.history(); const result = await this.matchHistory({ force: true }); return { message: `Matched ${result.matched} seasons automatically; ${result.pending} need review. No MyAnimeList entries were changed.`, ...result }; }
      if (body.action === 'preview') return this.preview();
      if (body.action === 'sync-now') return this.sync();
      if (body.action === 'mapping-save') {
        if (typeof body.key !== 'string' || !this.state.seasons.some(s => s.key === body.key)) throw fail(404, 'Read watch history, then choose a Crunchyroll season.');
        if (!validId(body.malId) || !Number.isSafeInteger(Number(body.startEpisode)) || Number(body.startEpisode) < 1 || Number(body.startEpisode) > 100000) throw fail(400, 'Choose a valid MyAnimeList title and the first Crunchyroll episode number.');
        if (Object.entries(this.state.mappings).some(([key, m]) => key !== body.key && m.malId === Number(body.malId))) throw fail(409, 'Another Crunchyroll season is already matched to that MyAnimeList entry. Remove that match before reusing it.');
        const anime = await this.malRequest('/anime/' + Number(body.malId) + '?fields=num_episodes,media_type');
        if (Number(anime.id) !== Number(body.malId) || !text(anime.title)) throw fail(502, 'MyAnimeList did not return that title.');
        this.state.mappings[body.key] = { malId: Number(body.malId), title: text(anime.title), startEpisode: Number(body.startEpisode), numEpisodes: Number(anime.num_episodes) || 0, source: 'manual' };
        delete this.state.matchingIssues[body.key];
        this.state.lastError = null; this.record('Matched a Crunchyroll season to ' + text(anime.title) + '.'); await this.save();
        return { message: 'Season matched. Future checks can update this MyAnimeList entry.' };
      }
      if (body.action === 'mapping-remove') {
        if (typeof body.key !== 'string' || !this.state.mappings[body.key]) throw fail(404, 'That season has no saved match.');
        delete this.state.mappings[body.key];
        delete this.state.matchingIssues[body.key];
        if (!this.state.autoMatch && !this.hasMappings()) this.state.enabled = false;
        await this.save(); return { message: this.state.autoMatch ? 'Match reset. Automatic matching will look for a fresh match on the next check.' : this.state.enabled ? 'Match removed. This season will no longer update MyAnimeList.' : 'Match removed. Automatic syncing is off until you match a season and turn it on again.' };
      }
      if (body.action === 'settings') {
        if (typeof body.enabled !== 'boolean' || !INTERVALS.includes(body.intervalMinutes)) throw fail(400, 'Choose whether to sync and a supported check interval.');
        if (body.autoMatch !== undefined && typeof body.autoMatch !== 'boolean') throw fail(400, 'Choose whether to match new shows automatically.');
        const autoMatch = body.autoMatch ?? this.state.autoMatch;
        if (body.enabled && (!this.connectedCR() || !this.secrets.cr.profileConfirmed || !this.connectedMAL() || !autoMatch && !this.hasMappings())) throw fail(409, 'Connect both accounts and confirm your viewing profile, then enable automatic matching or match a season before turning on sync.');
        this.state.enabled = body.enabled; this.state.autoMatch = autoMatch; this.state.intervalMinutes = body.intervalMinutes; this.state.lastError = null; await this.save();
        return { message: body.enabled ? 'Automatic anime syncing is on while the panel runs.' : 'Automatic anime syncing is off.' };
      }
      throw fail(400, 'Unknown anime tracking action.');
    });
  }

  start() { if (this.timer) return; this.paused = false; this.timer = setInterval(() => this.tick().catch(() => { }), 60000); this.timer.unref?.(); this.tick().catch(() => { }); }
  async stop() { this.paused = true; clearInterval(this.timer); this.timer = null; await this.ready; await this.idle; }
  async tick() {
    await this.ready;
    if (this.paused || this.busy || !this.state.enabled || !this.connectedCR() || !this.secrets.cr.profileConfirmed || !this.connectedMAL() || !this.state.autoMatch && !this.hasMappings() || this.state.lastCheckAt && this.now() - this.state.lastCheckAt < this.state.intervalMinutes * 60000) return;
    // Failed requests still wait until the next interval instead of retrying every minute.
    this.state.lastCheckAt = this.now();
    return this.exclusive(() => this.sync());
  }
}

module.exports = { AnimeSync, parseHistory, progressFor };
