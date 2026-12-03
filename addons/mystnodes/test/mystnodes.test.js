'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { MystNodes, diagnose, parseUptime } = require('../lib/mystnodes');
const { classifyMyst } = require('../lib/myst-log');
const { createServer } = require('../../../server');

const APP = 'com.flutter.mystnodes_1v9z4e1wp9dzc!mystnodes';

async function tempDir(t) {
  const base = path.join(__dirname, '..', '..', '..', '.test-tmp');
  await fs.mkdir(base, { recursive: true });
  const dir = await fs.mkdtemp(path.join(base, 'myst-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  await fs.mkdir(path.join(dir, 'bin'));
  await fs.writeFile(path.join(dir, 'bin', 'myst.exe'), '');
  await fs.mkdir(path.join(dir, 'launcher'));
  return dir;
}
const settingsFile = dir => path.join(dir, 'launcher', 'shared_preferences.json');
// What a Windows crash left behind on 11/18: the launcher's settings file, all zero bytes.
async function crashedSettings(dir, { old = true } = {}) {
  await fs.writeFile(settingsFile(dir), Buffer.alloc(967));
  if (old) { const past = new Date(Date.now() - 3600000); await fs.utimes(settingsFile(dir), past, past); }
}

// A pretend PC: processes by image name, a node API that answers while myst.exe runs (unless hung),
// taskkill that ends processes, and an app launch that brings up the launcher and a healthy node.
function fakeSystem({ launcher = [], node = [], hung = false, installed = true } = {}) {
  const procs = { 'mystnodes.exe': [...launcher], 'myst.exe': [...node], 'myst_supervisor.exe': [] };
  const calls = [];
  const win = {
    forgetProcesses() { },
    async processList() { return new Map(Object.entries(procs).map(([image, pids]) => [image, [...pids]])); },
    async processDetails(image) { return procs[image].map(pid => ({ Pid: pid, Start: new Date(Date.now() - 600000).toISOString() })); },
    async portOpen() { return procs['myst.exe'].length > 0; },
    async powershell() { return { code: 0, stdout: installed ? '{"Version":"2.2.6.0","Status":"Ok"}' : '' }; },
    async run(file, args) {
      calls.push([file, ...args]);
      if (file === 'taskkill.exe') procs[args[args.indexOf('/IM') + 1]] = [];
      return args[0] === 'version' ? { code: 0, stdout: 'Mysterium Node\n  Version: 1.39.8\n' } : { code: 0, stdout: '' };
    },
    async detached(file, args) { calls.push([file, ...args]); procs['mystnodes.exe'] = [200]; procs['myst.exe'] = [201]; hung = false; return {}; }
  };
  async function fetcher(url, { method = 'GET' } = {}) {
    const route = new URL(url).pathname;
    calls.push([method, route]);
    if (!procs['myst.exe'].length || hung) throw new TypeError('fetch failed');
    if (route === '/stop') { procs['myst.exe'] = []; return new Response(null, { status: 202 }); }
    if (route === '/healthcheck') return Response.json({ uptime: '1h2m3.5s', version: '1.39.8' });
    if (route === '/services') return Response.json([{ type: 'dvpn', status: 'Running' }, { type: 'scraping', status: 'Running' }]);
    if (route === '/node/monitoring-status') return Response.json({ status: 'success' });
    return new Response('{}', { status: 404 });
  }
  return { win, fetch: fetcher, procs, calls };
}

function mystnodes(dir, system) {
  const config = { app: APP, package: 'com.flutter.mystnodes', api: 'http://127.0.0.1:4050/', ui: 'http://localhost:4449/', dashboard: 'https://mystnodes.com/',
    dataDir: dir, binDir: path.join(dir, 'bin'), log: path.join(dir, 'node.log'), launcherData: path.join(dir, 'launcher') };
  return new MystNodes(config, { resolve: value => value, dataDir: path.join(dir, 'data'), fetch: system.fetch, win: system.win, wait: async () => { } });
}
async function finished(m) { while (m.job) await new Promise(resolve => setImmediate(resolve)); await m.writing; }

const base = { launcher: { running: true, pids: [1], ageMs: null }, node: { running: true, pids: [2], answering: true, version: '1.39.8', uptimeMs: 3600000, ageMs: null },
  services: [{ type: 'dvpn', status: 'Running' }], app: { installed: true }, binary: true, portBusy: null };
const facts = changes => ({ ...base, ...changes, launcher: { ...base.launcher, ...changes.launcher }, node: { ...base.node, ...changes.node } });

test('diagnosis names the usual MystNodes failures in plain words', () => {
  assert.equal(diagnose(facts({})).state, 'online');
  assert.equal(diagnose(facts({ launcher: { running: false, pids: [] } })).state, 'no-launcher');
  assert.equal(diagnose(facts({ services: [] })).state, 'no-services');
  assert.equal(diagnose(facts({ services: [], node: { uptimeMs: 60000 } })).state, 'starting');
  assert.equal(diagnose(facts({ node: { pids: [2, 3] } })).state, 'duplicate');
  const hung = diagnose(facts({ node: { answering: false, ageMs: 600000 } }));
  assert.equal(hung.state, 'hung-node'); assert.equal(hung.fix, true); assert.match(hung.text, /10 minutes/);
  assert.equal(diagnose(facts({ node: { answering: false, ageMs: 5000 } })).state, 'starting');
  const stuck = diagnose(facts({ launcher: { ageMs: 30 * 60000 }, node: { running: false, pids: [], answering: false }, services: [] }));
  assert.equal(stuck.state, 'stuck-launcher'); assert.match(stuck.text, /Press Fix it/); assert.doesNotMatch(stuck.text, /reinstalling does not fix it/);
  assert.equal(diagnose(facts({ launcher: { ageMs: 20000 }, node: { running: false, pids: [], answering: false }, services: [] })).state, 'starting');
  const off = { launcher: { running: false, pids: [] }, node: { running: false, pids: [], answering: false }, services: [] };
  assert.equal(diagnose(facts(off)).state, 'stopped');
  assert.equal(diagnose(facts({ ...off, portBusy: 4050 })).state, 'port-taken');
  assert.equal(diagnose(facts({ ...off, app: { installed: false } })).state, 'not-installed');
  assert.equal(diagnose({ ...facts({}), job: { label: 'Fix MystNodes' } }).state, 'fixing');
  const paused = diagnose({ ...facts(off), pausedBy: 'Turbo' });
  assert.equal(paused.state, 'paused'); assert.equal(paused.level, 'warn'); assert.match(paused.text, /starts again when Turbo turns off/);
  assert.equal(diagnose({ ...facts({}), pausedBy: 'Turbo' }).state, 'online', 'a node that is running again is simply online');
  assert.equal(parseUptime('20h29m5.5s'), 73745500);
  assert.equal(parseUptime('45s'), 45000);
  assert.equal(parseUptime(''), null);
});

test('node log colours: errors and stops stand out, debug and VPN-traffic lines are noise', () => {
  assert.equal(classifyMyst('2026-01-05T09:30:06.752 INF /source/tequilapi/endpoints/stop.go:49    > Application stop requested'), 'warning');
  assert.equal(classifyMyst('2026-01-06T10:15:40.527 INF /source/cmd/di.go:310                     > Mysterium node started!'), 'load');
  assert.equal(classifyMyst('2026-01-05T09:30:03.492 ERR /source/core/monitoring/node_monitoring_status_tracker.go:78 > Monitoring status information was not received'), 'error');
  assert.equal(classifyMyst('2026-01-05T09:30:03.492 WRN /source/core/quality/mysterium_morqa.go:256 > Failed parsing response'), 'warning');
  assert.equal(classifyMyst('2026-01-07T11:00:06.389 ERR /source/services/wireguard/endpoint/netstack-provider/netstack.go:242 > Failed to create TCP endpoint for forwarding request error="connection was refused"'), 'noise');
  assert.equal(classifyMyst('2026-01-07T11:00:05.889 DBG /source/config/config.go:232              > Returning CLI value launcher.ver:2.2.6/windows'), 'noise');
  assert.equal(classifyMyst('2026-01-07T11:00:05.889 INF /source/x.go:1 > Starting registry...'), 'normal');
  assert.equal(classifyMyst(''), 'blank');
});

test('status reads processes and the local node API without changing anything', async t => {
  const dir = await tempDir(t);
  const system = fakeSystem({ launcher: [100], node: [101] });
  const s = await mystnodes(dir, system).status();
  assert.equal(s.diagnosis.state, 'online');
  assert.equal(s.node.version, '1.39.8');
  assert.equal(s.node.uptimeMs, 3723500);
  assert.equal(s.monitoring, 'success');
  assert.deepEqual(s.services.map(x => x.type), ['dvpn', 'scraping']);
  assert.ok(system.calls.every(call => call[0] === 'GET'), 'status must only read');
});

test('a stuck launcher is reported after it has been open with no node', async t => {
  const dir = await tempDir(t);
  const s = await mystnodes(dir, fakeSystem({ launcher: [100] })).status();
  assert.equal(s.diagnosis.state, 'stuck-launcher');
  assert.ok(s.launcher.ageMs >= 590000);
});

test('Fix it closes the launcher without killing the node tree, then relaunches the Store app', async t => {
  const dir = await tempDir(t);
  const system = fakeSystem({ launcher: [100], node: [101] });
  const m = mystnodes(dir, system);
  assert.deepEqual(m.act({ action: 'fix' }), { started: true, message: 'Fix MystNodes started.' });
  assert.throws(() => m.act({ action: 'start' }), /Wait for "Fix MystNodes"/);
  await finished(m);
  assert.equal(m.last.ok, true, m.last.message);
  assert.match(m.last.message, /online: myst 1\.39\.8, 2 services running/);
  const kills = system.calls.filter(c => c[0] === 'taskkill.exe');
  assert.deepEqual(kills[0], ['taskkill.exe', '/IM', 'mystnodes.exe', '/F']);
  assert.equal(kills.length, 1, 'the node stopped cleanly through its API, so it was not force-killed');
  const order = system.calls.map(c => c.join(' '));
  assert.ok(order.indexOf('taskkill.exe /IM mystnodes.exe /F') < order.indexOf('POST /stop'), 'launcher closes before the node is stopped, so it cannot restart it');
  assert.deepEqual(system.calls.find(c => c[0] === 'explorer.exe'), ['explorer.exe', `shell:AppsFolder\\${APP}`]);
  const history = await fs.readFile(m.fixLog, 'utf8');
  assert.match(history, /Fix MystNodes…/);
  assert.match(history, /Ports 4050 and 4449 are free/);
});

test('Fix it force-ends a hung myst.exe that ignores its API', async t => {
  const dir = await tempDir(t);
  const system = fakeSystem({ node: [101], hung: true });
  const m = mystnodes(dir, system);
  assert.equal((await m.status()).diagnosis.state, 'hung-node');
  m.act({ action: 'fix' });
  await finished(m);
  assert.equal(m.last.ok, true, m.last.message);
  assert.ok(system.calls.some(c => c.join(' ') === 'taskkill.exe /IM myst.exe /T /F'));
});

test('Fix it explains what to do when the launcher never starts the node', async t => {
  const dir = await tempDir(t);
  const system = fakeSystem({ launcher: [100] });
  system.win.detached = async (file, args) => { system.calls.push([file, ...args]); system.procs['mystnodes.exe'] = [200]; return {}; };
  const m = mystnodes(dir, system);
  m.act({ action: 'fix' });
  await finished(m);
  assert.equal(m.last.ok, false);
  assert.match(m.last.message, /leave it open for 15 to 30 minutes/);
  assert.match(m.last.message, /blank white or not responding, restart Windows/);
  assert.doesNotMatch(m.last.message, /usually waiting on Mysterium/, 'the panel does not guess at a cause it never checked');
});

test('damaged launcher settings get their own diagnosis, after port problems and before "launcher stuck"', () => {
  const zeroed = { state: 'damaged', zeroed: true, size: 967 };
  const off = { launcher: { running: false, pids: [] }, node: { running: false, pids: [], answering: false }, services: [] };
  const d = diagnose(facts({ ...off, launcherSettings: zeroed }));
  assert.equal(d.state, 'launcher-data'); assert.equal(d.level, 'bad'); assert.equal(d.fix, true);
  assert.match(d.text, /blank white window/); assert.match(d.text, /zero bytes/); assert.match(d.text, /restarting Windows does not clear it/); assert.match(d.text, /Press Fix it/);
  assert.match(diagnose(facts({ ...off, launcherSettings: { state: 'damaged', zeroed: false } })).text, /is not valid/);
  assert.equal(diagnose(facts({ ...off, launcher: { running: true, pids: [1], ageMs: 5000 }, launcherSettings: zeroed })).state, 'launcher-data', 'a white window is named at once, not shown as "starting"');
  assert.equal(diagnose(facts({ ...off, launcher: { running: true, pids: [1], ageMs: 30 * 60000 }, launcherSettings: zeroed })).state, 'launcher-data');
  assert.equal(diagnose(facts({ ...off, portBusy: 4050, launcherSettings: zeroed })).state, 'port-taken', 'Fix it stops at a taken port first, so that is named first');
  assert.equal(diagnose(facts({ launcherSettings: zeroed })).state, 'online', 'a node that answers is online whatever the file says');
  for (const state of ['ok', 'missing', 'empty', 'unreadable', 'writing']) assert.equal(diagnose(facts({ ...off, launcherSettings: { state } })).state, 'stopped', state);
});

test('status reads the launcher settings file without changing it, and does not judge one being written', async t => {
  const dir = await tempDir(t);
  const m = mystnodes(dir, fakeSystem());
  assert.equal((await m.status()).launcherSettings.state, 'missing');
  await crashedSettings(dir, { old: false });
  assert.equal((await m.status()).launcherSettings.state, 'writing', 'the launcher may be in the middle of saving it');
  const past = new Date(Date.now() - 3600000); await fs.utimes(settingsFile(dir), past, past);
  const s = await m.status();
  assert.equal(s.diagnosis.state, 'launcher-data');
  assert.deepEqual({ ...s.launcherSettings, file: undefined }, { state: 'damaged', size: 967, zeroed: true, file: undefined });
  assert.equal((await fs.readFile(settingsFile(dir))).length, 967, 'status never moves the file');
  await fs.writeFile(settingsFile(dir), '{"flutter.x":1}'); await fs.utimes(settingsFile(dir), past, new Date(Date.now() - 60000));
  assert.equal((await m.status()).launcherSettings.state, 'ok', 'a changed file is read again');
});

test('Fix it moves a zero-filled launcher settings file aside before starting the launcher (the white-screen fix)', async t => {
  const dir = await tempDir(t);
  await crashedSettings(dir);
  const system = fakeSystem({ launcher: [100] });
  const launch = system.win.detached;
  let presentAtLaunch = null;
  system.win.detached = async (...args) => { presentAtLaunch = await fs.stat(settingsFile(dir)).then(() => true, () => false); return launch(...args); };
  const m = mystnodes(dir, system);
  m.act({ action: 'fix' });
  await finished(m);
  assert.equal(m.last.ok, true, m.last.message);
  assert.match(m.last.message, /online: myst 1\.39\.8, 2 services running\. The launcher started with fresh settings/);
  assert.equal(presentAtLaunch, false, 'the damaged file is gone before the launcher starts');
  assert.ok(system.calls.some(c => c[0] === 'explorer.exe'), 'the launcher is still started');
  const kept = (await fs.readdir(path.join(dir, 'launcher'))).filter(name => /^shared_preferences\.json\.damaged-/.test(name));
  assert.equal(kept.length, 1, 'renamed, never deleted');
  assert.deepEqual(await fs.readFile(path.join(dir, 'launcher', kept[0])), Buffer.alloc(967), 'the moved file keeps its bytes');
  const history = await fs.readFile(m.fixLog, 'utf8');
  assert.match(history, /settings file \(967 bytes\) is all zero bytes, usually left by a Windows crash or power cut/);
  assert.match(history, /Your node identity in \.mysterium is untouched/);
  assert.equal((await m.status()).launcherSettings, null, 'an answering node needs no settings check');
  assert.equal((await m.launcherSettings()).state, 'missing', 'the old reading is not reused after the repair');
});

test('Start and Fix it leave valid, empty and missing launcher settings alone', async t => {
  for (const [content, line] of [['{"flutter.terms":true}', /Launcher settings OK/], ['', /No launcher settings yet/], [null, /No launcher settings yet/]]) {
    const dir = await tempDir(t);
    if (content !== null) await fs.writeFile(settingsFile(dir), content);
    for (const action of ['start', 'fix']) {
      const system = fakeSystem();
      const m = mystnodes(dir, system);
      m.act({ action });
      await finished(m);
      assert.equal(m.last.ok, true, m.last.message);
      assert.doesNotMatch(m.last.message, /fresh settings/);
      assert.match(m.events.map(e => e.text).join('\n'), line);
      assert.deepEqual(await fs.readdir(path.join(dir, 'launcher')), content === null ? [] : ['shared_preferences.json']);
      if (content !== null) assert.equal(await fs.readFile(settingsFile(dir), 'utf8'), content);
    }
  }
});

test('a damaged settings file that cannot be moved aside stops with the path and what to do, without launching', async t => {
  const dir = await tempDir(t);
  await crashedSettings(dir);
  t.mock.method(fs, 'rename', async () => { throw Object.assign(new Error('busy'), { code: 'EBUSY' }); });
  const system = fakeSystem();
  const m = mystnodes(dir, system);
  m.act({ action: 'start' });
  await finished(m);
  assert.equal(m.last.ok, false);
  assert.match(m.last.message, /could not be moved aside \(EBUSY\)/);
  assert.match(m.last.message, /rename this file yourself, then press Start/);
  assert.ok(m.last.message.includes(settingsFile(dir)), 'names the file');
  assert.ok(!system.calls.some(c => c[0] === 'explorer.exe'), 'a launcher that would only show a white window is not started');
  assert.equal((await fs.readFile(settingsFile(dir))).length, 967, 'the file is untouched');
});

test('after a settings repair, a launcher that still has not started the node points at its first-run screens', async t => {
  const dir = await tempDir(t);
  await crashedSettings(dir);
  const system = fakeSystem();
  system.win.detached = async (file, args) => { system.calls.push([file, ...args]); system.procs['mystnodes.exe'] = [200]; return {}; };
  const m = mystnodes(dir, system);
  m.act({ action: 'start' });
  await finished(m);
  assert.equal(m.last.ok, false);
  assert.match(m.last.message, /may show a welcome or terms screen; finish that and the node starts/);
  assert.match(m.last.message, /still blank white, restart Windows/);
});

test('Start reports a missing launcher install instead of failing silently', async t => {
  const dir = await tempDir(t);
  const m = mystnodes(dir, fakeSystem({ installed: false }));
  assert.throws(() => m.act({ action: 'reinstall' }), /Unknown MystNodes action/);
  m.act({ action: 'start' });
  await finished(m);
  assert.equal(m.last.ok, false);
  assert.match(m.last.message, /not installed/);
});

test('panel routes: node page poll, coloured node log, overview status and local-only actions', async t => {
  const dir = await tempDir(t);
  await fs.writeFile(path.join(dir, 'node.log'), '2026-10-28T08:36:25.933 INF /source/tequilapi/endpoints/stop.go:49    > Application stop requested\n2026-10-28T08:36:25.940 DBG /source/x.go:1 > chatter\n');
  const system = fakeSystem({ launcher: [100], node: [101] });
  const myst = mystnodes(dir, system);
  const config = { base: dir, workspaces: [{ id: 'mystnodes', name: 'MystNodes', icon: 'MN', label: 'X', description: 'Y' }], services: [],
    logs: [{ id: 'node', name: 'Node', path: path.join(dir, 'node.log'), format: 'myst' }], projects: [], places: [] };
  const app = await createServer({ addons: ['mystnodes'], config, dataDir: path.join(dir, 'data'), mystnodes: myst, open: async () => { } });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { app.server.close(resolve); app.server.closeAllConnections(); }));
  const origin = `http://127.0.0.1:${app.server.address().port}`;

  const poll = await (await fetch(`${origin}/api/mystnodes/poll?pos=-1&since=0`)).json();
  assert.equal(poll.status.diagnosis.state, 'online');
  assert.deepEqual(poll.log.lines.map(l => l.k), ['warning', 'noise']);
  const log = await (await fetch(`${origin}/api/log?id=node`)).json();
  assert.deepEqual(log.lines.map(l => l.k), ['warning', 'noise']);
  const overview = await (await fetch(`${origin}/api/overview`)).json();
  assert.equal(overview.mystnodes.state, 'online');
  assert.equal(overview.mystnodes.services, 2);
  assert.equal(overview.mystnodes.running, true);
  assert.equal(overview.mystnodes.responding, true);
  system.procs['mystnodes.exe'] = [];
  const warning = await (await fetch(`${origin}/api/overview`)).json();
  assert.equal(warning.mystnodes.state, 'no-launcher');
  assert.equal(warning.mystnodes.running, true, 'a warning does not mean the node stopped');
  system.procs['myst.exe'] = [];
  const stopped = await (await fetch(`${origin}/api/overview`)).json();
  assert.equal(stopped.mystnodes.running, false);
  assert.equal(stopped.mystnodes.responding, false);
  assert.equal((await fetch(`${origin}/mystnodes/node`)).status, 200);

  const refused = await fetch(`${origin}/api/mystnodes`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"action":"stop"}' });
  assert.equal(refused.status, 403);
  const bad = await fetch(`${origin}/api/mystnodes`, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: '{"action":"format-c"}' });
  assert.equal(bad.status, 400);
});
