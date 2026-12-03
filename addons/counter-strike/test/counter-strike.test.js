'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { CounterStrikeTools, parseCfg, compareCfg, mapReport } = require('../lib/counter-strike');

async function setup(t) {
  const base = path.join(__dirname, '..', '..', '..', '.test-tmp');
  await fs.mkdir(base, { recursive: true });
  const dataDir = await fs.mkdtemp(path.join(base, 'counter-strike-'));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return dataDir;
}

test('server validation, connect URL, and saved profile persistence', async t => {
  const dataDir = await setup(t);
  const opened = [];
  let time = 1700000000000;
  const tools = new CounterStrikeTools({ dataDir, openUrl: async url => opened.push(url), now: () => time++ });
  await assert.rejects(tools.act({ action: 'server-add', name: '', address: 'host:27015' }), { status: 400 });
  await assert.rejects(tools.act({ action: 'server-add', name: 'Valid', address: 'host:0' }), { status: 400 });
  await tools.act({ action: 'server-add', name: 'Scrim server', address: 'cs.example.com:27015', notes: 'Friday' });
  const saved = await tools.view();
  assert.equal(saved.servers.length, 1);
  assert.equal(saved.servers[0].createdAt, 1700000000000);
  assert.match((await tools.act({ action: 'connect', id: saved.servers[0].id })).message, /connect cs\.example\.com:27015/);
  assert.deepEqual(opened, ['steam://connect/cs.example.com:27015']);
  await assert.rejects(tools.act({ action: 'connect', id: 'missing' }), { status: 404 });
  const restored = new CounterStrikeTools({ dataDir, openUrl: async () => {} });
  assert.deepEqual((await restored.view()).servers, saved.servers);
});

test('server and match limits, update and remove validation', async t => {
  const dataDir = await setup(t);
  const tools = new CounterStrikeTools({ dataDir, openUrl: async () => {} });
  for (let i = 0; i < 50; i++) await tools.act({ action: 'server-add', name: `S${i}`, address: `server${i}.test:27015` });
  await assert.rejects(tools.act({ action: 'server-add', name: 'Overflow', address: 'host:27015' }), { status: 409 });
  const id = (await tools.view()).servers[0].id;
  await tools.act({ action: 'server-update', id, name: 'Updated', address: '127.0.0.1:65535', notes: '' });
  assert.equal((await tools.view()).servers[0].name, 'Updated');
  await assert.rejects(tools.act({ action: 'server-update', id: 'missing', name: 'x', address: 'host:1' }), { status: 404 });
  await tools.act({ action: 'server-remove', id });
  await assert.rejects(tools.act({ action: 'match-add', date: '2025-02-29', map: 'de_mirage', teamA: 'A', teamB: 'B' }), { status: 400 });
  await assert.rejects(tools.act({ action: 'match-add', date: '2025-02-28', map: 'bad map', teamA: 'A', teamB: 'B' }), { status: 400 });
  await tools.act({ action: 'match-add', date: '2025-02-28', map: 'de_mirage', teamA: 'A', teamB: 'B', scoreA: 13, scoreB: 8 });
  const matchId = (await tools.view()).matches[0].id;
  await assert.rejects(tools.act({ action: 'match-update', id: 'missing', date: '2025-02-28', map: 'de_mirage', teamA: 'A', teamB: 'B' }), { status: 404 });
  for (let i = 1; i < 500; i++) await tools.act({ action: 'match-add', date: '2025-02-28', map: 'de_mirage', teamA: 'A', teamB: 'B' });
  await assert.rejects(tools.act({ action: 'match-add', date: '2025-02-28', map: 'de_mirage', teamA: 'A', teamB: 'B' }), { status: 409 });
  await tools.act({ action: 'match-remove', id: matchId });
});

test('match event, score limits, and configs validation', async t => {
  const tools = new CounterStrikeTools({ dataDir: await setup(t), openUrl: async () => {} });
  await assert.rejects(tools.act({ action: 'match-add', date: '2025-01-01', map: 'dust2', teamA: 'A', teamB: 'B', scoreA: 100 }), { status: 400 });
  await tools.act({ action: 'event-save', when: null, title: '', notes: '' });
  await tools.act({ action: 'event-save', when: 2000000000000, title: 'Weekly 5v5', notes: 'Bring your A game' });
  assert.equal((await tools.view()).event.title, 'Weekly 5v5');
  await assert.rejects(tools.act({ action: 'event-save', when: 'tomorrow', title: 'x' }), { status: 400 });
  await assert.rejects(tools.act({ action: 'configs-save', a: { name: 'A', text: 'x'.repeat(100001) }, b: { name: 'B', text: '' } }), { status: 400 });
  await tools.act({ action: 'configs-save', a: { name: '5v5', text: 'rate 128000' }, b: { name: 'PUG', text: 'rate 128000' } });
  assert.equal((await tools.view()).comparison.same, 1);
});

test('parseCfg handles quotes, comments, duplicates and commands', () => {
  const parsed = parseCfg([
    '// ignored',
    'name "First // still value" // trailing comment',
    'cl_rate 64',
    'CL_RATE 128',
    'exec autoexec.cfg',
    'alias practice "exec practice.cfg"',
    'bind "F1" "say hello // team"',
    'echo ready',
    'say hello',
    'not_a_cvar',
    'color "red"'
  ].join('\n'));
  assert.deepEqual(parsed.cvars, [
    { name: 'name', value: 'First // still value' },
    { name: 'CL_RATE', value: '128' },
    { name: 'color', value: 'red' }
  ]);
  assert.deepEqual(parsed.commands, [
    'exec autoexec.cfg',
    'alias practice "exec practice.cfg"',
    'bind "F1" "say hello // team"',
    'echo ready',
    'say hello'
  ]);
});

test('compareCfg compares case-insensitively and sorts each result', () => {
  assert.deepEqual(compareCfg('z 1\nrate 64\nsame yes\nA old', 'RATE 128\nsame yes\nb 2\na new'), {
    onlyA: [{ name: 'z', value: '1' }],
    onlyB: [{ name: 'b', value: '2' }],
    different: [{ name: 'A', a: 'old', b: 'new' }, { name: 'rate', a: '64', b: '128' }],
    same: 1
  });
});

test('mapReport counts maps and orders by played then name', () => {
  assert.deepEqual(mapReport([
    { map: 'de_inferno', date: '2025-01-03', scoreA: 13, scoreB: 4 },
    { map: 'de_mirage', date: '2025-01-02', scoreA: 8, scoreB: 8 },
    { map: 'de_inferno', date: '2025-01-04', scoreA: 2, scoreB: 13 },
    { map: 'de_dust2', date: '2025-01-01', scoreA: null, scoreB: null }
  ]), [
    { map: 'de_inferno', played: 2, lastPlayed: '2025-01-04', aWins: 1, bWins: 1, draws: 0 },
    { map: 'de_dust2', played: 1, lastPlayed: '2025-01-01', aWins: 0, bWins: 0, draws: 0 },
    { map: 'de_mirage', played: 1, lastPlayed: '2025-01-02', aWins: 0, bWins: 0, draws: 1 }
  ]);
});
