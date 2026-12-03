'use strict';
// "stop": "task" services (the a website sync worker): status from the worker's
// lock and status files, Start/Stop through its scheduled task. Process and task calls are faked,
// so this never touches the real task, worker or files.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const win = require('../lib/winproc');
const { Services } = require('../lib/services');

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-task-service-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const script = path.join(dir, 'scripts', 'pelican-sync.cjs');
  fs.mkdirSync(path.dirname(script), { recursive: true });
  fs.writeFileSync(script, '');
  const lock = path.join(dir, 'sync.lock'), statusFile = path.join(dir, 'sync-status.json');
  const services = new Services([{ id: 'website-sync', name: 'Website sync', exe: 'node', args: ['scripts/pelican-sync.cjs'], cwd: dir,
    stop: 'task', task: 'Website sync', lock, statusFile }], { resolve: p => p, dataDir: path.join(dir, 'data') });
  const calls = [], live = new Set();
  let details = [];
  const saved = { run: win.run, processList: win.processList, processDetails: win.processDetails };
  t.after(() => Object.assign(win, saved));
  win.processList = async () => new Map([['node.exe', [...live]]]);
  win.processDetails = async () => details;
  win.run = async (file, args) => { calls.push([path.basename(file).toLowerCase(), ...args]); return { code: 0, stdout: '', stderr: '' }; };
  return { services, lock, statusFile, script, calls, live, setDetails: d => { details = d; }, setRun: fn => { win.run = fn; } };
}
const writeStatus = (file, secondsAgo) => fs.writeFileSync(file, JSON.stringify({ last_success_utc: new Date(Date.now() - secondsAgo * 1000).toISOString() }));

test('task service status follows the worker lock and its last sync time', async t => {
  const s = setup(t);
  let status = await s.services.status('website-sync');
  assert.equal(status.running, false);
  assert.equal(status.exists, true);
  assert.match(status.detail, /No completed sync/);

  writeStatus(s.statusFile, 30);
  fs.writeFileSync(s.lock, '4242');
  status = await s.services.status('website-sync');
  assert.equal(status.running, false, 'a lock whose PID is not running is not a running worker');
  assert.match(status.detail, /^Stopped\. Last sync 30 s ago\.$/);

  s.live.add(4242);
  s.setDetails([{ Pid: 4242, CommandLine: `node "${s.script}"` }]);
  status = await s.services.status('website-sync');
  assert.equal(status.running, true);
  assert.equal(status.pid, 4242);
  assert.equal(status.external, false);
  assert.match(status.detail, /^Last sync 30 s ago\.$/);

  writeStatus(s.statusFile, 600);
  assert.match((await s.services.status('website-sync')).detail, /10 min ago: check the log/);

  const old = new Date(Date.now() - 11 * 60 * 1000);
  fs.utimesSync(s.lock, old, old);
  status = await s.services.status('website-sync');
  assert.equal(status.running, true, 'a stale heartbeat does not hide a verified live worker');
  assert.match(status.detail, /heartbeat is overdue: check the log/);
});

test('task service Start runs the scheduled task and waits for the worker', async t => {
  const s = setup(t);
  s.setRun(async (file, args) => {
    s.calls.push([path.basename(file).toLowerCase(), ...args]);
    fs.writeFileSync(s.lock, '5150'); s.live.add(5150);
    s.setDetails([{ Pid: 5150, CommandLine: `node "${s.script}"` }]);
    return { code: 0, stdout: '', stderr: '' };
  });
  const result = await s.services.start('website-sync');
  assert.match(result.message, /started/);
  assert.deepEqual(s.calls, [['schtasks.exe', '/Run', '/TN', 'Website sync']]);
  assert.match((await s.services.start('website-sync')).message, /already running/);
  assert.equal(s.calls.length, 1, 'never a second worker');
});

test('a reused Node PID is stopped status and does not suppress Start', async t => {
  const s = setup(t);
  fs.writeFileSync(s.lock, '7000'); s.live.add(7000);
  s.setDetails([{ Pid: 7000, CommandLine: 'node C:\\other\\codex.js app-server' }]);
  const status = await s.services.status('website-sync');
  assert.equal(status.running, false);
  assert.equal(status.pid, null);
  s.setRun(async (file, args) => {
    s.calls.push([path.basename(file).toLowerCase(), ...args]);
    return { code: 1, stdout: '', stderr: 'Task unavailable' };
  });
  await assert.rejects(s.services.start('website-sync'), /Task unavailable/);
  assert.deepEqual(s.calls, [['schtasks.exe', '/Run', '/TN', 'Website sync']]);
});

test('a verified worker with an expired heartbeat can still be stopped', async t => {
  const s = setup(t);
  fs.writeFileSync(s.lock, '6000'); s.live.add(6000);
  const old = new Date(Date.now() - 11 * 60 * 1000);
  fs.utimesSync(s.lock, old, old);
  s.setDetails([{ Pid: 6000, CommandLine: `node "${s.script}"` }]);
  s.setRun(async (file, args) => {
    s.calls.push([path.basename(file).toLowerCase(), ...args]);
    if (path.basename(file).toLowerCase() === 'taskkill.exe') s.live.delete(6000);
    return { code: 0, stdout: '', stderr: '' };
  });
  assert.match((await s.services.stop('website-sync')).message, /stopped/);
  assert.deepEqual(s.calls, [['schtasks.exe', '/End', '/TN', 'Website sync'], ['taskkill.exe', '/PID', '6000', '/T', '/F']]);
});

test('task service Start reports a missing task', async t => {
  const s = setup(t);
  s.setRun(async () => ({ code: 1, stdout: '', stderr: 'ERROR: The system cannot find the file specified.' }));
  await assert.rejects(s.services.start('website-sync'), /could not run the "Website sync" task \(ERROR: The system cannot find the file specified\.\)/);
});

test('task service Stop ends the task, and its worker only when the command line matches', async t => {
  const s = setup(t);
  fs.writeFileSync(s.lock, '6000'); s.live.add(6000);
  s.setDetails([{ Pid: 6000, CommandLine: `"C:\\Program Files\\nodejs\\node.exe" "${s.script}"` }]);
  s.setRun(async (file, args) => {
    s.calls.push([path.basename(file).toLowerCase(), ...args]);
    if (path.basename(file).toLowerCase() === 'taskkill.exe') s.live.delete(6000);
    return { code: 0, stdout: '', stderr: '' };
  });
  assert.match((await s.services.stop('website-sync')).message, /stopped/);
  assert.deepEqual(s.calls, [['schtasks.exe', '/End', '/TN', 'Website sync'], ['taskkill.exe', '/PID', '6000', '/T', '/F']]);

  const svc = s.services.get('website-sync');
  s.setDetails([{ Pid: 7000, CommandLine: 'node C:\\other\\codex.js app-server' }]);
  assert.equal(await s.services.isTaskWorker(svc, 7000), false, 'a reused PID that runs something else is never ended');
  assert.equal(await s.services.isTaskWorker(svc, 6000), false);
});
