'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { Turbo, PRIORITY } = require('../lib/turbo');
const { createServer } = require('../server');

const SELF = 99999;
const BALANCED = '381b4222-f694-41f0-9685-ff5bb260df2e', ULTIMATE = '6de4ff95-fa50-4951-b134-4b148177c819';

async function tempDir(t) {
  const base = path.join(__dirname, '..', '.test-tmp');
  await fs.mkdir(base, { recursive: true });
  const dir = await fs.mkdtemp(path.join(base, 'turbo-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return dir;
}
// A Steam library with real games plus the traps found on this PC: tools, servers and shared helpers.
async function library(dir) {
  const steamapps = path.join(dir, 'library', 'steamapps'), common = path.join(steamapps, 'common');
  for (const file of ['Rust/RustClient.exe', 'Rust/Rust.exe', 'Rust/UnityCrashHandler64.exe', 'Rust/RustClient_Data/hidden.exe',
    'Counter-Strike Global Offensive/game/bin/win64/cs2.exe', 'Counter-Strike Global Offensive/game/bin/win64/vconsole2.exe',
    'Skyfall/game/bin/win64/skyfall.exe', 'Skyfall/game/bin/win64/shared.exe', 'Counter-Strike Global Offensive/game/bin/win64/shared.exe',
    'FarmServer/FarmServer.exe', 'Star Patrol/Win64/StarPatrolClient.exe', 'Star Patrol/Win64/msedgewebview2.exe',
    'Counter-Strike Source/bin/hammer.exe', 'Counter-Strike Source/srcds_win64.exe', 'Counter-Strike Source/cstrike_win64.exe',
    'Steamworks Shared/_CommonRedist/vcredist_x64.exe']) {
    await fs.mkdir(path.dirname(path.join(common, file)), { recursive: true });
    await fs.writeFile(path.join(common, file), '');
  }
  await fs.writeFile(path.join(steamapps, 'appmanifest_730.acf'), '"AppState"\n{\n\t"name"\t\t"Counter-Strike 2"\n\t"installdir"\t\t"Counter-Strike Global Offensive"\n}\n');
  return [{ steamapps }];
}
// A pretend PC: processes by program name, their priorities, a power plan, Game Mode and Ollama.
function fakePC({ procs = {}, prios = {}, blocked = [], plan = BALANCED, gameMode = true, models = [] } = {}) {
  const list = new Map(Object.entries(procs));
  const priorities = new Map(Object.entries(prios).map(([pid, p]) => [Number(pid), p]));
  const sets = [], runs = [];
  const alive = pid => pid === SELF || [...list.values()].flat().includes(pid);
  const priority = {
    get(pid) { if (!alive(pid)) throw new Error('no such process'); return priorities.get(pid) ?? PRIORITY.normal; },
    set(pid, p) { if (!alive(pid) || blocked.includes(pid)) throw new Error('access denied'); sets.push([pid, p]); priorities.set(pid, p); }
  };
  let active = plan, gm = gameMode, loaded = [...models];
  const plans = [[BALANCED, 'Balanced'], [ULTIMATE, 'Ultimate Performance'], ['8c5e7fda-e8bf-4a96-9a85-a6e23a8c635c', 'High performance']];
  const win = {
    forgetProcesses() { },
    async processList() { return new Map([...list].map(([image, pids]) => [image, [...pids]])); },
    async run(file, args) {
      runs.push([file, ...args].join(' '));
      if (file === 'powercfg.exe' && args[0] === '/list') return { code: 0, stdout: plans.map(([g, n]) => `Power Scheme GUID: ${g}  (${n})${g === active ? ' *' : ''}`).join('\r\n') };
      if (file === 'powercfg.exe' && args[0] === '/setactive') { active = args[1]; return { code: 0, stdout: '' }; }
      if (file === 'reg.exe' && args[0] === 'query') return { code: 0, stdout: `    AutoGameModeEnabled    REG_DWORD    0x${gm ? 1 : 0}\r\n` };
      if (file === 'reg.exe' && args[0] === 'add') { gm = args[args.indexOf('/d') + 1] === '1'; return { code: 0, stdout: '' }; }
      return { code: 1, stdout: '', stderr: 'unexpected' };
    }
  };
  const localAI = { enabled: true, acts: [], async act(body) { this.acts.push(body.action); if (body.action === 'unload-all') { loaded = []; this.enabled = false; } if (body.action === 'toggle') this.enabled = body.enabled; return {}; } };
  return { list, priorities, sets, runs, priority, win, localAI, fetch: async () => Response.json({ models: loaded }), get plan() { return active; }, get gameMode() { return gm; }, load(m) { loaded = m; } };
}
const fakeMyst = () => ({ pausedBy: null, acts: [], async status() { return { node: { running: true, answering: true } }; }, act(body) { this.acts.push(body.action); return { started: true }; } });
function turbo(dir, pc, roots, extra = {}) {
  return new Turbo({ dataDir: path.join(dir, 'data'), win: pc.win, priority: pc.priority, fetch: pc.fetch, localAI: pc.localAI, roots, selfPid: SELF, ...extra });
}
const settle = () => new Promise(resolve => setImmediate(resolve));

test('finds games in the game libraries and skips tools, servers and shared helpers', async t => {
  const dir = await tempDir(t);
  const map = await turbo(dir, fakePC(), await library(dir)).gameExes(true);
  assert.deepEqual([...map.keys()].sort(), ['cs2.exe', 'cstrike_win64.exe', 'rust.exe', 'rustclient.exe', 'skyfall.exe', 'starpatrolclient.exe']);
  assert.equal(map.get('cs2.exe').name, 'Counter-Strike 2', 'Steam’s real game name, not the folder name');
  assert.equal(map.get('rustclient.exe').name, 'Rust');
});

test('Turbo boosts the game, slows the listed apps only, and puts back exactly what it changed', async t => {
  const dir = await tempDir(t);
  const pc = fakePC({
    procs: { 'rustclient.exe': [10], 'code.exe': [20, 21], 'chrome.exe': [30, 31], 'spotify.exe': [40], 'onedrive.exe': [50], 'discord.exe': [60], 'steam.exe': [61], 'myst.exe': [70], 'rustdedicated.exe': [90] },
    prios: { 31: PRIORITY.idle }, plan: BALANCED, gameMode: false, models: [{ name: 'qwen2.5-coder:7b', size_vram: 5e9 }]
  });
  const myst = fakeMyst();
  const tb = turbo(dir, pc, await library(dir), { mystnodes: myst });
  const on = await tb.act({ action: 'on' });
  assert.match(on.message, /^Turbo is on\. Rust has High priority\. 7 background processes slowed down\. Discord kept smooth at Above normal\.$/);

  const p = pid => pc.priorities.get(pid) ?? PRIORITY.normal;
  assert.equal(p(10), PRIORITY.high, 'the game');
  for (const pid of [20, 21, 30, 40, 70]) assert.equal(p(pid), PRIORITY.below, `background ${pid}`);
  assert.equal(p(50), PRIORITY.idle, 'cloud sync waits for idle time');
  assert.equal(p(31), PRIORITY.idle, 'Chrome’s own efficiency mode is left alone');
  assert.equal(p(60), PRIORITY.above, 'Discord: one step up, below the game, so voice stays smooth');
  for (const pid of [61, 90]) assert.equal(p(pid), PRIORITY.normal, `never touched: ${pid}`);
  assert.ok(!pc.sets.some(([pid]) => [31, 61, 90].includes(pid)));
  assert.equal(p(SELF), PRIORITY.below, 'the panel steps back too');
  assert.equal(pc.plan, ULTIMATE);
  assert.equal(pc.gameMode, true);
  assert.deepEqual(pc.localAI.acts, ['unload-all']);
  assert.deepEqual(myst.acts, [], 'the node is only slowed unless pausing is chosen');
  const view = tb.view();
  assert.equal(view.on, true);
  assert.deepEqual(view.games.map(g => [g.name, g.priority]), [['Rust', 'High']]);
  assert.deepEqual(view.voice, [{ name: 'Discord', count: 1, priority: 'Above normal' }]);
  assert.equal(view.ai.freed, 5e9);
  assert.equal(view.power.before.name, 'Balanced');

  // Later: CS2 starts, Chrome opens a tab (inheriting Below normal), and the user raises one VS Code window.
  pc.list.set('cs2.exe', [80]);
  pc.list.set('chrome.exe', [30, 31, 32]); pc.priorities.set(32, PRIORITY.below);
  pc.priorities.set(21, PRIORITY.above);
  pc.list.delete('spotify.exe');
  await tb.tick();
  assert.equal(p(80), PRIORITY.high);
  assert.equal(tb.view().games.length, 2);

  const off = await tb.act({ action: 'off' });
  assert.match(off.message, /You turned Turbo off\. \d+ processes back to normal\./);
  for (const pid of [10, 20, 30, 32, 50, 60, 70, 80, SELF]) assert.equal(p(pid), PRIORITY.normal, `restored ${pid}`);
  assert.equal(p(21), PRIORITY.above, 'a priority the user changed during Turbo is kept');
  assert.equal(p(31), PRIORITY.idle);
  assert.equal(pc.plan, BALANCED);
  assert.equal(pc.gameMode, false);
  await settle();
  assert.deepEqual(pc.localAI.acts, ['unload-all', 'toggle'], 'panel AI was on before, so it is turned back on');
  assert.deepEqual(tb.view().last.games, ['Rust', 'Counter-Strike 2']);
  assert.equal(tb.view().on, false);
});

test('a game opened after Turbo is on is boosted, and never left below Normal when Turbo turns off', async t => {
  const dir = await tempDir(t);
  const pc = fakePC({ procs: { 'eadesktop.exe': [11], 'discord.exe': [60, 61], 'chrome.exe': [30] }, prios: { 61: PRIORITY.high }, plan: ULTIMATE });
  const tb = turbo(dir, pc, await library(dir));
  const on = await tb.act({ action: 'on' });
  assert.match(on.message, /Start your game: it gets High priority within 10 seconds/);
  assert.equal(tb.view().games.length, 0);
  assert.equal(pc.priorities.get(61), PRIORITY.high, 'a Discord process the user already set higher keeps its priority');

  // The game starts through the slowed EA app, so Windows gives it the launcher's Below normal.
  pc.list.set('bf6.exe', [81]); pc.priorities.set(81, PRIORITY.below);
  pc.list.set('cs2.exe', [80]);
  await tb.tick();
  assert.equal(pc.priorities.get(80), PRIORITY.high);
  assert.equal(pc.priorities.get(81), PRIORITY.below, 'not a game in this library, so left alone');
  assert.deepEqual(tb.view().games.map(g => g.name), ['Counter-Strike 2']);

  // Switch voice protection off while on: Discord goes back at once.
  await tb.act({ action: 'settings', settings: { voice: false } });
  assert.equal(pc.priorities.get(60), PRIORITY.normal);
  assert.equal(pc.priorities.get(61), PRIORITY.high);
  assert.deepEqual(tb.view().voice, []);
  await tb.act({ action: 'off' });
});

test('a game that inherited Below normal from a slowed launcher gets Normal back, not Below normal', async t => {
  const dir = await tempDir(t);
  const pc = fakePC({ procs: { 'epicgameslauncher.exe': [11] }, plan: ULTIMATE });
  const tb = turbo(dir, pc, await library(dir));
  await tb.act({ action: 'on' });
  assert.equal(pc.priorities.get(11), PRIORITY.below);
  pc.list.set('rustclient.exe', [10]); pc.priorities.set(10, PRIORITY.below);   // started by the slowed launcher
  await tb.tick();
  assert.equal(pc.priorities.get(10), PRIORITY.high);
  await tb.act({ action: 'off' });
  assert.equal(pc.priorities.get(10), PRIORITY.normal, 'still playing after Turbo is off: Normal, never Below normal');
  assert.equal(pc.priorities.get(11), PRIORITY.normal);
});

test('a game protected by anti-cheat is reported, and nothing is retried against it', async t => {
  const dir = await tempDir(t);
  const pc = fakePC({ procs: { 'rustclient.exe': [10], 'chrome.exe': [30] }, blocked: [10], plan: ULTIMATE });
  const tb = turbo(dir, pc, await library(dir));
  const on = await tb.act({ action: 'on' });
  assert.match(on.message, /Rust's anti-cheat blocks priority changes, which is normal and safe\. 1 background process slowed down\./);
  assert.equal(tb.view().games[0].blocked, true);
  assert.equal(tb.view().power.changed, false, 'already on a fast plan');
  const before = pc.sets.length;
  await tb.tick(); await tb.tick();
  assert.equal(pc.sets.length, before);
  assert.ok(!pc.runs.some(r => r.startsWith('powercfg.exe /setactive')));
});

test('Turbo turns itself off 15 minutes after the game closes, or after 2 hours with no game', async t => {
  const dir = await tempDir(t);
  let now = Date.parse('2026-10-28T20:00:00Z');
  const pc = fakePC({ procs: { 'cs2.exe': [80], 'chrome.exe': [30] }, plan: ULTIMATE });
  const tb = turbo(dir, pc, await library(dir), { now: () => now });
  await tb.act({ action: 'on' });
  pc.list.delete('cs2.exe');
  now += 10 * 60000; await tb.tick();
  assert.equal(tb.active, true);
  assert.match(tb.view().autoOff, /in about 5 min/);
  now += 6 * 60000; await tb.tick();
  assert.equal(tb.active, false);
  assert.match(tb.view().last.reason, /15 minutes after your game closed/);
  assert.equal(pc.priorities.get(30), PRIORITY.normal);

  await tb.act({ action: 'on' });
  now += 2 * 3600000; await tb.tick();
  assert.equal(tb.active, false);
  assert.match(tb.view().last.reason, /no game started within 2 hours/);
});

test('settings apply at once while Turbo is on, and only known settings are accepted', async t => {
  const dir = await tempDir(t);
  const pc = fakePC({ procs: { 'cs2.exe': [80], 'chrome.exe': [30], 'myst.exe': [70] }, plan: ULTIMATE });
  const myst = fakeMyst();
  const tb = turbo(dir, pc, await library(dir), { mystnodes: myst });
  await tb.act({ action: 'on' });
  await tb.act({ action: 'settings', settings: { groups: { browsers: false }, gamePriority: 'above', pauseMyst: true } });
  assert.equal(pc.priorities.get(30), PRIORITY.normal, 'browsers put back as soon as they are switched off');
  assert.equal(pc.priorities.get(80), PRIORITY.above, 'the game moved to the new priority');
  assert.deepEqual(myst.acts, ['stop']);
  assert.equal(myst.pausedBy, 'Turbo');
  await tb.act({ action: 'off' });
  assert.deepEqual(myst.acts, ['stop', 'start'], 'the node starts again when Turbo turns off');
  assert.equal(myst.pausedBy, null);

  await tb.act({ action: 'settings', settings: { gamePriority: 'realtime', groups: { browsers: true, everything: true }, autoOff: 'yes' } });
  assert.equal(tb.settings.gamePriority, 'above', 'Realtime is never allowed');
  assert.equal('everything' in tb.settings.groups, false);
  assert.equal(tb.settings.autoOff, true);
  await assert.rejects(tb.act({ action: 'overclock' }), /Unknown Turbo action/);
});

test('after a panel restart Turbo resumes and can still put everything back', async t => {
  const dir = await tempDir(t);
  const roots = await library(dir);
  const pc = fakePC({ procs: { 'cs2.exe': [80], 'code.exe': [20] }, plan: BALANCED });
  const first = turbo(dir, pc, roots);
  await first.act({ action: 'on' });
  await first.saving;
  first.stop();

  const second = turbo(dir, pc, roots);
  await second.ready;
  assert.equal(second.active, true);
  await second.resume();
  await second.queue;
  await second.act({ action: 'off' });
  assert.equal(pc.priorities.get(80), PRIORITY.normal);
  assert.equal(pc.priorities.get(20), PRIORITY.normal);
  assert.equal(pc.plan, BALANCED, 'the power plan saved by the first panel is restored');
  second.stop();
});

// CPU counters that move on with every reading, so each reading shows `busy` percent; 12 of 32 GB in use.
function fakeSystem(busy = 25) {
  let n = 0;
  return { cpus: () => { n++; return Array.from({ length: 4 }, () => ({ times: { user: n * busy, nice: 0, sys: 0, idle: n * (100 - busy), irq: 0 } })); }, totalmem: () => 32 * 1024 ** 3, freemem: () => 20 * 1024 ** 3 };
}
// Readings in the shape System tools gives them: top 10 programs for CPU and for memory.
const program = (name, pids, cpuPercent, memoryBytes) => ({ name, pid: pids[0], pids, processes: pids.length, cpuPercent, memoryBytes });
const readings = () => ({
  at: 1,
  cpuTop: [program('RustClient', [10], 31.4, 7e9), program('chrome', [30, 31], 2.5, 2.2e9), program('MsMpEng', [80], 1.1, 2e8), program('Spotify', [40], 0.6, 3e8),
    program('SpotifyXboxGamebarWebView', [41], 0.5, 1e8), program('svchost', [81, 82], 0.4, 1.5e8), program('Discord', [60], 0.3, 5e8)],
  memoryTop: [program('RustClient', [10], 31.4, 7e9), program('chrome', [30, 31], 2.5, 2.2e9), program('Code', [20, 21], 0.2, 1.1e9), program('Memory Compression', [83], 0, 8e8),
    program('Spotify', [40], 0.6, 3e8), program('svchost', [81, 82], 0.4, 1.5e8), program('Discord', [60], 0.3, 5e8)]
});

test('the Turbo page shows CPU and RAM in use, and what Turbo does to the programs using the most', async t => {
  const dir = await tempDir(t);
  const pc = fakePC({ procs: { 'rustclient.exe': [10], 'code.exe': [20, 21], 'chrome.exe': [30, 31], 'spotify.exe': [40], 'spotifyxboxgamebarwebview.exe': [41], 'discord.exe': [60], 'msmpeng.exe': [80] }, prios: { 31: PRIORITY.idle } });
  let sample = readings();
  const tb = turbo(dir, pc, await library(dir), { system: fakeSystem(), resources: async () => sample });
  t.after(() => tb.stop());
  const byName = usage => Object.fromEntries(usage.programs.map(p => [p.name, p]));

  const off = await tb.usage();
  assert.equal(off.on, false);
  assert.equal(off.cpu, 25);
  assert.deepEqual(off.memory, { used: 12 * 1024 ** 3, total: 32 * 1024 ** 3 });
  assert.deepEqual(off.programs.map(p => p.name), ['Rust', 'Chrome', 'VS Code', 'Windows memory compression', 'Discord', 'Spotify', 'Windows Security'],
    'top 5 for CPU and memory, plus voice chat from the top 10, biggest memory first; plain names for Windows');
  const before = byName(off);
  assert.deepEqual(before.Rust.turbo, { kind: 'game', priority: 'High' }, 'while off: what Turbo would do');
  assert.deepEqual(before.Chrome.turbo, { kind: 'slowed', priority: 'Below normal' });
  assert.deepEqual(before.Discord.turbo, { kind: 'voice', priority: 'Above normal' });
  assert.equal(before['Windows Security'].turbo, null, 'Windows is never touched');
  assert.deepEqual([before.Spotify.count, before.Spotify.cpu, before.Spotify.memory], [2, 1.1, 4e8], 'Spotify’s two programs are one line');
  assert.equal(pc.sets.length, 0, 'reading changes nothing');

  await tb.act({ action: 'on' });
  const on = byName(await tb.usage());
  assert.deepEqual(on.Rust.turbo, { kind: 'game', priority: 'High' });
  assert.deepEqual(on.Chrome.turbo, { kind: 'slowed', priority: 'Below normal' }, 'one Chrome process was already Idle; the line shows what Turbo set');
  assert.deepEqual(on.Discord.turbo, { kind: 'voice', priority: 'Above normal' });

  await tb.act({ action: 'settings', settings: { groups: { browsers: false } } });
  assert.deepEqual(byName(await tb.usage()).Chrome.turbo, { kind: 'left' });

  sample = Promise.reject(new Error('Windows resource readings could not be read.'));
  sample.catch(() => { });
  const failed = await tb.usage();
  assert.equal(failed.error, 'Windows resource readings could not be read.');
  assert.deepEqual(failed.programs, []);
  assert.equal(failed.memory.total, 32 * 1024 ** 3, 'CPU and RAM still show when the program list fails');
  await tb.act({ action: 'off' });
});

test('live usage waits for the next Turbo check before claiming newly started apps changed priority', async t => {
  const dir = await tempDir(t), pc = fakePC();
  const tb = turbo(dir, pc, await library(dir), { system: fakeSystem(), resources: async () => readings() });
  t.after(() => tb.stop());
  await tb.act({ action: 'on' });
  tb.stop(); // Drive the next check explicitly, after inspecting the newly started apps.
  for (const [image, pids] of [['rustclient.exe', [10]], ['chrome.exe', [30, 31]], ['discord.exe', [60]]]) pc.list.set(image, pids);
  const byName = usage => Object.fromEntries(usage.programs.map(p => [p.name, p]));
  const waiting = byName(await tb.usage());
  for (const [name, target] of [['Rust', 'game'], ['Chrome', 'slowed'], ['Discord', 'voice']]) {
    assert.equal(waiting[name].turbo.kind, 'pending', name);
    assert.equal(waiting[name].turbo.target, target, name);
  }
  assert.equal(pc.priority.get(10), PRIORITY.normal, 'readings do not boost a game');
  assert.equal(pc.priority.get(30), PRIORITY.normal, 'readings do not slow a browser');
  assert.equal(pc.priority.get(60), PRIORITY.normal, 'readings do not change voice priority');
  assert.equal(waiting['Windows Security'].turbo, null, 'unlisted programs remain untouched');

  await tb.tick();
  const checked = byName(await tb.usage());
  assert.deepEqual(checked.Rust.turbo, { kind: 'game', priority: 'High' });
  assert.deepEqual(checked.Chrome.turbo, { kind: 'slowed', priority: 'Below normal' });
  assert.deepEqual(checked.Discord.turbo, { kind: 'voice', priority: 'Above normal' });

  pc.list.set('chrome.exe', [30, 31, 32]);
  assert.equal(byName(await tb.usage()).Chrome.turbo.kind, 'slowed', 'only processes present in the sample are reported');
  const row = program('chrome', [30, 31, 32], 1, 1e9);
  assert.equal(tb.describe(row, await tb.gameExes()).turbo.kind, 'pending', 'a new child has not been checked yet');
  await tb.act({ action: 'settings', settings: { groups: { browsers: false }, voice: false } });
  assert.deepEqual(tb.describe(row, await tb.gameExes()).turbo, { kind: 'left' }, 'disabled apps are left alone');
  assert.equal(tb.describe(program('Discord', [60], 1, 1e9), await tb.gameExes()).turbo, null, 'disabled voice protection is left alone');
  await tb.act({ action: 'off' });
  assert.deepEqual(byName(await tb.usage()).Rust.turbo, { kind: 'game', priority: 'High' }, 'while off the column remains a preview');
});

test('Turbo routes: state and preview read only, switching only from the panel itself', async t => {
  const dir = await tempDir(t);
  const pc = fakePC({ procs: { 'chrome.exe': [30], 'spotify.exe': [40] }, plan: ULTIMATE });
  const tb = turbo(dir, pc, await library(dir), { system: fakeSystem(), resources: async () => ({ at: 1, cpuTop: [program('chrome', [30], 1, 1e9)], memoryTop: [] }) });
  const config = { base: dir, workspaces: [], services: [], logs: [], projects: [], places: [] };
  const app = await createServer({ addons: [], config, dataDir: path.join(dir, 'panel'), turbo: tb, open: async () => { } });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { tb.stop(); app.server.close(resolve); app.server.closeAllConnections(); }));
  const origin = `http://127.0.0.1:${app.server.address().port}`;
  const post = (body, headers = { Origin: origin }) => fetch(`${origin}/api/turbo`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });

  assert.equal((await (await fetch(`${origin}/api/turbo`)).json()).on, false);
  const preview = await (await fetch(`${origin}/api/turbo/preview`)).json();
  assert.equal(preview.games.count, 5);
  assert.deepEqual(preview.slow.map(g => g.id).sort(), ['browsers', 'music']);
  assert.equal(pc.sets.length, 0, 'the preview changes nothing');
  const usage = await (await fetch(`${origin}/api/turbo/usage`)).json();
  assert.deepEqual(usage.programs.map(p => [p.name, p.turbo.kind]), [['Chrome', 'slowed']]);
  assert.equal(pc.sets.length, 0, 'the CPU and RAM readings change nothing');
  assert.equal((await fetch(`${origin}/turbo`)).status, 200);
  assert.equal((await fetch(`${origin}/turbo.js`)).status, 200);
  assert.equal((await post({ action: 'on' }, {})).status, 403, 'other websites cannot switch Turbo');
  const on = await (await post({ action: 'on' })).json();
  assert.equal(on.state.on, true);
  assert.equal(pc.priorities.get(30), PRIORITY.below);
  const off = await (await post({ action: 'off' })).json();
  assert.equal(off.state.on, false);
  assert.equal(pc.priorities.get(30), PRIORITY.normal);
});

test('launch lists installed Steam games newest played first and starts one with Turbo on', async t => {
  const dir = await tempDir(t), pc = fakePC(), roots = await library(dir), steamapps = roots[0].steamapps, opened = [];
  pc.win.openUrl = async url => { opened.push(url); };
  const manifest = (id, name, folder, flags = 4, last = 0) => fs.writeFile(path.join(steamapps, `appmanifest_${id}.acf`), `"AppState"\n{\n\t"appid"\t\t"${id}"\n\t"name"\t\t"${name}"\n\t"installdir"\t\t"${folder}"\n\t"StateFlags"\t\t"${flags}"\n\t"LastPlayed"\t\t"${last}"\n}\n`);
  await manifest(730, 'Counter-Strike 2', 'Counter-Strike Global Offensive', 4, 1790000000);
  await manifest(252490, 'Rust', 'Rust', 6, 1795000000);                 // 6 = installed, update queued
  await manifest(1144200, 'Ready or Not', 'Harbor Nights', 4, 1799000000); // folder gone: moved or deleted
  await manifest(2394010, 'Farmworld Dedicated Server', 'FarmServer');       // a server, not a game
  await manifest(228980, 'Steamworks Common Redistributables', 'Steamworks Shared');
  await manifest(1422450, 'Skyfall', 'Skyfall', 1026);                   // bit 4 not set: not installed yet
  const t2 = turbo(dir, pc, roots);
  const games = await t2.launchable();
  assert.deepEqual(games.map(g => g.name), ['Rust', 'Counter-Strike 2']);
  await assert.rejects(t2.act({ action: 'launch', appid: '1144200' }), /not installed/);
  await assert.rejects(t2.act({ action: 'launch', appid: 'steam://evil' }), /Choose a game/);
  assert.equal(opened.length, 0);
  const result = await t2.act({ action: 'launch', appid: '730' });
  assert.match(result.message, /Turbo is on\. Steam is starting Counter-Strike 2\./);
  assert.equal(t2.active, true);
  assert.deepEqual(opened, ['steam://rungameid/730']);
  const again = await t2.act({ action: 'launch', appid: 252490 });
  assert.match(again.message, /already on/);
  await t2.act({ action: 'off' });
});
