'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { AnimeMatcher, CATALOG, RULES, logicalNumber, rulesToSegments, catalogSeasonFor } = require('../lib/anime-matching');
const { parseHistory } = require('../lib/anime-sync');
const season = overrides => ({ seriesId: 'SERIES123', seasonId: 'SEASON123ENUS', originalSeasonId: 'SEASON123JAJP', title: 'Example Show', seasonTitle: 'Season 1', seasonSlug: 'season-1', seasonNumber: 1, episodes: [1, 2, 3], maxEpisode: 3, sequenceNumbers: { 1: 1, 2: 2, 3: 3 }, ...overrides });
const rule = overrides => ({ source: 'tvdb', provider: 'mal', season: 1, id: 123, start: 1, end: 3, episodeStart: 1, type: 'season', absoluteStart: 1, ...overrides });
const catalog = overrides => ({ series: { SERIES123: { title: 'Example Show', seasons: { SEASON123JAJP: { title: 'Season 1', slug: 'season-1', number: 1, episodes: 3, ...overrides } } } } });
const response = (value, status = 200) => new Response(JSON.stringify(value), { status });
async function matcher(t, { rules = [rule()], catalogue = catalog(), anime = { id: 123, title: 'Example Show', alternative_titles: { en: 'Example Show' }, media_type: 'tv', num_episodes: 3 } } = {}) {
  const base = path.join(__dirname, '..', '..', '..', '.test-tmp'); await fs.mkdir(base, { recursive: true });
  const dir = await fs.mkdtemp(path.join(base, 'anime-matcher-')), calls = [];
  const instance = new AnimeMatcher({ dataDir: dir, now: () => 1800000000000, fetch: async (url, options) => { calls.push({ url, options }); return response(url === CATALOG ? catalogue : { rules }); },
    malRequest: async route => { calls.push({ route }); const id = route.match(/^\/anime\/(\d+)/)?.[1]; return id ? { ...anime, id: Number(id) } : { data: [{ node: anime }] }; } });
  await instance.begin();
  t.after(async () => { await fs.rm(dir, { recursive: true, force: true, maxRetries: 5 }); });
  return { instance, calls, dir };
}

test('history retains canonical version, slug and numbering evidence and excludes labeled specials', () => {
  const item = { fully_watched: true, panel: { id: 'EP123', episode_metadata: { series_id: 'SERIES123', season_id: 'SEASON123ENUS', series_title: 'Example Show', season_title: 'Season 1', season_number: 6, season_slug_title: 'season-1', episode_number: 13, episode: '13', sequence_number: 1, versions: [{ original: true, season_guid: 'SEASON123JAJP' }] } } };
  const seasons = parseHistory([item, { ...item, panel: { ...item.panel, episode_metadata: { ...item.panel.episode_metadata, episode: '12.5', episode_number: 14 } } }]);
  assert.deepEqual(seasons[0].episodes, [13]); assert.equal(seasons[0].seriesId, 'SERIES123'); assert.equal(seasons[0].originalSeasonId, 'SEASON123JAJP'); assert.equal(seasons[0].seasonSlug, 'season-1'); assert.equal(seasons[0].sequenceNumbers[13], 1);
});

test('catalogue lookup finds original/subtitle version and does not treat raw later ordinal as a season', () => {
  assert.equal(catalogSeasonFor(catalog(), season()).slug, 'season-1');
  assert.equal(logicalNumber(season({ seasonTitle: 'Final Battle', seasonSlug: '', seasonNumber: 6 }), { title: 'Final Battle', slug: 'final-battle', number: 6 }), null);
  assert.equal(logicalNumber(season(), { slug: 'season-1', display: '2' }), 2);
});

test('curated split-cour rules keep season two parts and correct episode offsets', () => {
  const result = rulesToSegments(season({ seasonNumber: 9, seasonSlug: 'season-2', seasonTitle: 'Season 2', episodes: [1, 12, 13, 24] }), { slug: 'season-2' }, { rules: [rule({ season: 1, id: 39535, end: 11 }), rule({ season: 2, id: 51179, end: 12 }), rule({ season: 2, id: 55888, start: 13, end: 24 })] });
  assert.deepEqual(result.segments, [{ malId: 51179, startEpisode: 1, endEpisode: 12, targetStartEpisode: 1 }, { malId: 55888, startEpisode: 13, endEpisode: 24, targetStartEpisode: 1 }]);
});

test('absolute rules require sequence evidence and convert continuous CR numbers to MAL episodes', () => {
  const s = season({ seasonNumber: 6, seasonSlug: 'season-2', episodes: [171, 172], maxEpisode: 172, sequenceNumbers: { 171: 1, 172: 2 } });
  const result = rulesToSegments(s, { slug: 'season-2' }, { rules: [rule({ season: 2, id: 61967, start: 1, end: 7, absoluteStart: 171 })] });
  assert.equal(result.mode, 'absolute'); assert.deepEqual(result.segments, [{ malId: 61967, startEpisode: 171, endEpisode: 177, targetStartEpisode: 1 }]);
  const missing = rulesToSegments({ ...s, sequenceNumbers: {} }, { slug: 'season-2' }, { rules: [rule({ season: 2, start: 1, end: 7, absoluteStart: 171 })] });
  assert.equal(missing.segments.length, 0);
});

test('public catalogue offset is TVDB minus CR, including non-first MAL target episodes', () => {
  const result = rulesToSegments(season({ episodes: [2, 3] }), { slug: 'season-1', override: { offset: -1 } }, { rules: [rule({ start: 1, end: 3, episodeStart: 4 })] });
  assert.deepEqual(result.segments, [{ malId: 123, startEpisode: 2, endEpisode: 4, targetStartEpisode: 4 }]);
});

test('automatic resolver verifies MAL targets and never sends account authorization to public sources', async t => {
  const f = await matcher(t); const result = await f.instance.resolve(season());
  assert.equal(result.mapping.source, 'database'); assert.equal(result.mapping.malId, 123); assert.equal(result.mapping.segments[0].endEpisode, 3);
  for (const call of f.calls.filter(c => c.url)) { assert.equal(call.options.headers.Authorization, undefined); assert.equal(call.options.headers.Cookie, undefined); }
  assert.ok(f.calls.some(c => c.url === RULES + '123'));
});

test('director cuts, unsupported rules, conflicting explicit titles and overlapping segments stay pending', async t => {
  const f = await matcher(t);
  assert.equal((await f.instance.resolve(season({ seasonTitle: 'Season 1: Director’s Cut' }))).status, 'pending');
  assert.equal(rulesToSegments(season(), { override: { ruleSet: 'tvdb' } }, { rules: [rule()] }).segments.length, 0);
  assert.equal(rulesToSegments(season(), { slug: 'season-1' }, { rules: [rule(), rule({ id: 456 })] }).segments.length, 0);
  const explicit = await matcher(t, { catalogue: catalog({ override: { malId: 999 } }) });
  assert.match((await explicit.instance.resolve(season())).reason, /explicit title conflicts/);
});

test('finite curated ranges exceeding official MAL totals are rejected before updates', async t => {
  const f = await matcher(t, { rules: [rule({ end: 25 })], anime: { id: 123, title: 'Example Show', alternative_titles: { en: 'Example Show' }, media_type: 'tv', num_episodes: 12 } });
  const result = await f.instance.resolve(season()); assert.equal(result.mapping, null); assert.match(result.reason, /exceed/);
});

test('exact fallback does not collapse an unmatched part or absolute season into the base title', async t => {
  const f = await matcher(t, { rules: [], catalogue: { series: {} } });
  const part = await f.instance.resolve(season({ seasonTitle: 'Season 1 Part 2', seasonSlug: 'season-1-part-2' }));
  assert.equal(part.mapping, null);
  const absolute = await f.instance.resolve(season({ episodes: [13], maxEpisode: 13, sequenceNumbers: { 13: 1 } }));
  assert.equal(absolute.mapping, null);
  const simple = await f.instance.resolve(season()); assert.equal(simple.mapping.source, 'exact-title');
});

test('public rules/catalogue and official title searches are cached across repeated matching', async t => {
  const f = await matcher(t); await f.instance.resolve(season()); const count = f.calls.length;
  await f.instance.resolve(season()); assert.equal(f.calls.length, count); await f.instance.save();
  assert.doesNotMatch(await fs.readFile(f.instance.file, 'utf8'), /Bearer|refreshToken|accessToken/);
});
