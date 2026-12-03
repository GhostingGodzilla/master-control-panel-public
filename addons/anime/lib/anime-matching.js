'use strict';
// Public catalogue/episode rules identify a title; account credentials are never sent here.
// MAL's own title metadata then verifies each target before a saved match can update a list.
const fs = require('node:fs/promises');
const path = require('node:path');
const CATALOG = 'https://raw.githubusercontent.com/MALSync/MALSync/master/src/pages-chibi/implementations/Crunchyroll/catalog.json';
const RULES = 'https://api.malsync.moe/tvdb/rules/cache-key/';
const DAY = 86400000;
const MAX_CALLS = 450;
const validId = id => Number.isSafeInteger(Number(id)) && Number(id) > 0 && Number(id) < 100000000;
const safe = (status, message, provider = 'mapping') => Object.assign(new Error(message), { status, message, provider, safe: true });
const compact = value => String(value || '').normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
const removeLanguage = value => String(value || '').replace(/\s*\((?:english|japanese|korean|german|spanish|french|portuguese|italian|russian|hindi|tamil|telugu)(?:\s+(?:dub|version|audio))?\)\s*$/i, '').trim();
const aliases = anime => [anime.title, anime.alternative_titles?.en, anime.alternative_titles?.ja, ...(anime.alternative_titles?.synonyms || [])].filter(Boolean).map(compact);
const specialTitle = value => /director.?s.?cut|recut|compilation|recap|\b(?:special|ova|oad|movie|film)\b/i.test(String(value || ''));
function logicalNumber(season, catalogSeason) {
  const override = catalogSeason?.override;
  if (Number.isInteger(override?.season) && override.season >= 0) return override.season;
  const display = Number(catalogSeason?.display || season.seasonDisplayNumber);
  if ((catalogSeason?.display || season.seasonDisplayNumber) && Number.isInteger(display) && display >= 0) return display;
  for (const value of [catalogSeason?.slug, season.seasonSlug, catalogSeason?.title, season.seasonTitle]) {
    const hit = String(value || '').match(/(?:^|\b)season[\s-]*(\d+)(?:\b|$)/i) || String(value || '').match(/\b(\d+)(?:st|nd|rd|th)\s+season\b/i);
    if (hit) return Number(hit[1]);
  }
  // Crunchyroll's ordinal counts specials and dubbed versions. A later raw ordinal cannot
  // establish a TVDB season; only an explicit display/slug/title/override can do that.
  return season.seasonNumber === 1 ? 1 : null;
}
function catalogSeasonFor(catalog, season) {
  const series = catalog?.series?.[season.seriesId];
  if (!series?.seasons) return null;
  for (const id of [season.originalSeasonId, season.seasonId]) if (id && series.seasons[id]) return series.seasons[id];
  const noLocale = id => String(id || '').replace(/(?:JAJP|ENUS|ENGB|DEDE|FRFR|ESES|ESLA|PTBR|ITIT|RURU|KOKR|HIIN|TATA|TETE)$/i, '');
  const identifiers = new Set([season.originalSeasonId, season.seasonId].filter(Boolean).map(noLocale));
  let hits = Object.entries(series.seasons).filter(([id]) => identifiers.has(noLocale(id))).map(([, s]) => s);
  if (!hits.length && season.seasonSlug) hits = Object.values(series.seasons).filter(s => s.slug === season.seasonSlug);
  if (!hits.length && season.seasonTitle) hits = Object.values(series.seasons).filter(s => compact(removeLanguage(s.title)) === compact(removeLanguage(season.seasonTitle)));
  return hits.length === 1 ? hits[0] : null;
}
function rulesToSegments(season, catalogSeason, data) {
  const override = catalogSeason?.override || {};
  const mode = override.ruleSet || (Object.entries(season.sequenceNumbers || {}).some(([episode, sequence]) => Number(episode) - Number(sequence) > 10) ? 'absolute' : 'cour');
  if (mode === 'off' || mode === 'tvdb') return { mode, segments: [], reason: mode === 'tvdb' ? 'This title needs individual TVDB episode matching.' : 'This catalogue entry disables standard episode rules.' };
  if (!['absolute', 'cour'].includes(mode)) return { mode, segments: [], reason: 'The catalogue uses an unsupported episode numbering rule.' };
  const offset = override.offset === undefined ? 0 : Number(override.offset);
  if (!Number.isSafeInteger(offset) || Math.abs(offset) > 100000) return { mode, segments: [], reason: 'The catalogue episode offset is invalid.' };
  const number = logicalNumber(season, catalogSeason);
  if (mode !== 'absolute' && number === null) return { mode, segments: [], reason: 'The viewing season number is ambiguous and needs an exact title match.' };
  let rules = Array.isArray(data?.rules) ? data.rules.filter(r => r.source === 'tvdb' && r.provider === 'mal' && validId(r.id)) : [];
  rules = rules.filter(r => mode === 'absolute' ? Number.isSafeInteger(r.absoluteStart) && r.absoluteStart >= 1 : r.season === number && ['cour', 'season'].includes(r.type));
  const segments = [];
  for (const rule of rules) {
    if (!Number.isSafeInteger(rule.start) || !Number.isSafeInteger(rule.episodeStart) || rule.episodeStart < 1 || rule.end !== null && (!Number.isSafeInteger(rule.end) || rule.end < rule.start)) continue;
    const beginning = mode === 'absolute' ? rule.absoluteStart : rule.start;
    const startEpisode = beginning - offset;
    const endEpisode = rule.end === null ? null : beginning + rule.end - rule.start - offset;
    if (!Number.isSafeInteger(startEpisode) || !season.episodes.some(n => n >= startEpisode && (endEpisode === null || n <= endEpisode))) continue;
    segments.push({ malId: Number(rule.id), startEpisode, endEpisode, targetStartEpisode: rule.episodeStart });
  }
  // Overlapping rules for one source episode are ambiguous even if their titles look alike.
  if (season.episodes.some(n => segments.filter(s => n >= s.startEpisode && (s.endEpisode === null || n <= s.endEpisode)).length > 1)) return { mode, segments: [], reason: 'The catalogue has overlapping episode matches for this season.' };
  return { mode, segments, reason: segments.length ? null : 'No verified episode rules cover this season yet.' };
}

class AnimeMatcher {
  constructor({ dataDir, fetch: fetcher = globalThis.fetch, malRequest, now = Date.now, delayMs = fetcher === globalThis.fetch ? 250 : 0 } = {}) {
    this.file = path.join(dataDir, 'anime-mapping-cache.json');
    this.fetch = fetcher; this.malRequest = malRequest; this.now = now; this.delayMs = delayMs;
    this.cache = { version: 1, rules: {}, searches: {}, details: {} }; this.calls = 0; this.lastCallAt = 0;
    this.ready = fs.readFile(this.file, 'utf8').then(value => { const parsed = JSON.parse(value); if (parsed.version === 1) this.cache = { ...this.cache, ...parsed }; }).catch(() => {});
  }
  async begin() { await this.ready; this.calls = 0; this.catalogAttempted = false; }
  async pace() {
    if (++this.calls > MAX_CALLS) throw Object.assign(safe(503, 'Automatic matching reached its request limit. Remaining seasons will be tried on the next check.'), { matchingBudget: true });
    const wait = this.delayMs - (Date.now() - this.lastCallAt);
    if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait));
    this.lastCallAt = Date.now();
  }
  async save() {
    try { await fs.mkdir(path.dirname(this.file), { recursive: true }); await fs.writeFile(this.file + '.tmp', JSON.stringify(this.cache)); await fs.rename(this.file + '.tmp', this.file); } catch {}
  }
  async publicJSON(url) {
    await this.pace();
    let response;
    try { response = await this.fetch(url, { redirect: 'error', signal: AbortSignal.timeout(12000), headers: { Accept: 'application/json' } }); }
    catch { return null; }
    if ([404, 422].includes(response.status)) return null;
    if ([403, 429].includes(response.status)) throw safe(response.status, 'The public anime mapping service refused or limited requests. Automatic syncing is paused; try again later.');
    if (!response.ok) return null;
    try { return await response.json(); } catch { return null; }
  }
  async catalog() {
    const old = this.cache.catalog;
    if (old?.at > this.now() - DAY) return old.data;
    if (this.catalogAttempted || this.cache.catalogAttemptedAt > this.now() - 3600000) return old?.data || null;
    this.catalogAttempted = true; this.cache.catalogAttemptedAt = this.now();
    const data = await this.publicJSON(CATALOG);
    if (data?.series && typeof data.series === 'object') this.cache.catalog = { at: this.now(), data };
    return this.cache.catalog?.data || null;
  }
  async rules(id) {
    const key = String(id), old = this.cache.rules[key];
    if (old?.at > this.now() - DAY) return old.data;
    const data = await this.publicJSON(RULES + encodeURIComponent(key));
    this.cache.rules[key] = { at: this.now(), data: data?.rules ? data : null };
    return this.cache.rules[key].data;
  }
  async search(title) {
    const query = String(title || '').trim().slice(0, 64), key = compact(query);
    if (query.length < 2) return [];
    const old = this.cache.searches[key];
    if (old?.at > this.now() - DAY) return old.data;
    await this.pace();
    const data = await this.malRequest('/anime?' + new URLSearchParams({ q: query, limit: '25', fields: 'alternative_titles,num_episodes,media_type' }));
    const nodes = (Array.isArray(data.data) ? data.data : []).map(item => item.node).filter(n => validId(n?.id) && typeof n.title === 'string');
    this.cache.searches[key] = { at: this.now(), data: nodes };
    return nodes;
  }
  async detail(id) {
    const old = this.cache.details[id];
    if (old?.at > this.now() - DAY) return old.data;
    await this.pace();
    const data = await this.malRequest('/anime/' + Number(id) + '?fields=alternative_titles,num_episodes,media_type');
    if (Number(data.id) !== Number(id) || typeof data.title !== 'string') throw safe(502, 'MyAnimeList did not verify a proposed anime match.', 'mal');
    this.cache.details[id] = { at: this.now(), data };
    return data;
  }
  async resolve(season) {
    const pending = reason => ({ status: 'pending', reason, mapping: null });
    const catalog = await this.catalog(), entry = catalogSeasonFor(catalog, season);
    const seasonTitle = removeLanguage(season.seasonTitle), title = removeLanguage(season.title);
    if (specialTitle(seasonTitle) && !validId(entry?.override?.malId)) return pending('This special, recap or director’s cut needs a specific episode match.');
    const explicit = validId(entry?.override?.malId) ? await this.detail(entry.override.malId) : null;
    const candidates = explicit ? [] : await this.search(title), exactBase = candidates.filter(n => aliases(n).includes(compact(title)) && !['movie', 'music', 'pv', 'cm'].includes(n.media_type));
    if (exactBase.length > 1) return pending('More than one MyAnimeList title has this exact name. Choose the correct entry.');
    const base = exactBase[0];
    let result = { segments: [], reason: null };
    if (explicit || base) result = rulesToSegments(season, entry, await this.rules((explicit || base).id));
    if (result.mode === 'tvdb') return pending(result.reason);
    if (result.mode === 'off' && !explicit) return pending(result.reason);
    if (explicit && result.segments.some(s => s.malId !== Number(explicit.id))) return pending('The catalogue’s explicit title conflicts with the episode rules and needs review.');
    if (result.segments.length) {
      const verified = [];
      for (const segment of result.segments) {
        const anime = await this.detail(segment.malId);
        const numEpisodes = Number(anime.num_episodes) || 0;
        if (numEpisodes && (segment.targetStartEpisode > numEpisodes || segment.endEpisode !== null && segment.targetStartEpisode + segment.endEpisode - segment.startEpisode > numEpisodes)) return pending('The public episode rules exceed MyAnimeList’s episode count.');
        verified.push({ ...segment, title: anime.title, numEpisodes });
      }
      const uncovered = season.episodes.filter(n => !verified.some(s => n >= s.startEpisode && (s.endEpisode === null || n <= s.endEpisode)));
      const first = verified[0];
      return { status: 'matched', reason: uncovered.length ? `${uncovered.length} episode number(s) are outside the verified regular-season rules and remain pending.` : null,
        mapping: { malId: first.malId, title: first.title, startEpisode: first.startEpisode, numEpisodes: first.numEpisodes, segments: verified, source: 'database', ruleSet: result.mode, checkedAt: this.now() } };
    }
    if (explicit) {
      const startEpisode = 1 - (Number(entry.override.offset) || 0), total = Number(explicit.num_episodes) || 0;
      if (total && season.maxEpisode - startEpisode + 1 > total) return pending('The explicit catalogue match needs an episode range that has not been verified.');
      return { status: 'matched', reason: null, mapping: { malId: Number(explicit.id), title: explicit.title, startEpisode, numEpisodes: total, source: 'database', checkedAt: this.now() } };
    }
    // A unique exact title is a fallback only when its season label agrees. Unknown absolute
    // offsets and a CR season containing more episodes than the MAL title are never guessed.
    const number = logicalNumber(season, entry);
    let target = null;
    if (number === 1 && base && !/\bpart\s*\d|\bcour\b/i.test(seasonTitle) && (!seasonTitle || /^season\s*1$/i.test(seasonTitle) || compact(seasonTitle) === compact(title))) target = base;
    else {
      const wanted = /^season\s*\d+$/i.test(seasonTitle) ? title + ' Season ' + number : seasonTitle.toLowerCase().includes(title.toLowerCase()) ? seasonTitle : title + ' ' + seasonTitle;
      const exact = (await this.search(wanted)).filter(n => aliases(n).includes(compact(wanted)) && !['movie', 'music', 'pv', 'cm'].includes(n.media_type));
      if (exact.length === 1) target = exact[0];
    }
    if (!target) return pending(result.reason || 'No unique exact title and season match was found.');
    const total = Number(target.num_episodes) || 0;
    if (total && (season.maxEpisode > total || Number(entry?.episodes) > total)) return pending('This Crunchyroll season needs split-part or absolute episode rules.');
    if (Object.entries(season.sequenceNumbers || {}).some(([ep, sequence]) => Number(ep) - Number(sequence) > 10)) return pending('Absolute episode numbers need verified episode rules.');
    return { status: 'matched', reason: null, mapping: { malId: Number(target.id), title: target.title, startEpisode: 1, numEpisodes: total, source: 'exact-title', checkedAt: this.now() } };
  }
}
module.exports = { AnimeMatcher, CATALOG, RULES, aliases, compact, catalogSeasonFor, logicalNumber, rulesToSegments };
