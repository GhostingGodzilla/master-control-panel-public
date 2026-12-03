'use strict';
const { test } = require('node:test'); const assert = require('node:assert/strict');
const fs = require('node:fs/promises'); const path = require('node:path');
const { SystemTools, summarizeProcesses, startupEntries } = require('../lib/system-tools');
async function fixture(t, options = {}) {
  const base = path.join(__dirname, '../.test-tmp'); await fs.mkdir(base, { recursive: true });
  const dataDir = await fs.mkdtemp(path.join(base, 'system-tools-')); t.after(() => fs.rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const project = path.join(dataDir, 'project'); await fs.mkdir(project);
  const calls = [], registry = { projects: [{ id: 'project', name: 'Example project', workspace: 'websites', path: project }] };
  const tools = new SystemTools({ registry, dataDir,
    run: async (file, args) => { calls.push({ type: 'run', file, args }); return { code: 0, stdout: JSON.stringify({ logicalProcessors: 8, processes: [{ pid: 100, name: 'Editor', cpuPercent: 10, memoryBytes: 5000 }], startup: [{ name: 'Example', source: 'Startup folder', scope: 'User account', command: 'do not reveal' }] }) }; },
    open: async (...args) => calls.push({ type: 'open', args }), openUrl: async (...args) => calls.push({ type: 'url', args }), launch: async (...args) => calls.push({ type: 'launch', args }),
    localAI: { act: async body => { calls.push({ type: 'ai', body }); return { message: 'Models unloaded.' }; } }, ...options
  });
  await tools.ready; return { tools, calls, dataDir, project, registry };
}
test('resource summaries group process instances and retain only finite whole-machine percentages', () => {
  const summary = summarizeProcesses([{ pid: 1, name: 'chrome', cpuPercent: 20, memoryBytes: 100 }, { pid: 2, name: 'chrome#1', cpuPercent: 5, memoryBytes: 200 }, { pid: 3, name: 'Editor', cpuPercent: 50, memoryBytes: 250 }, { pid: 0, name: 'Idle', cpuPercent: 1000, memoryBytes: 0 }, { pid: 1, name: 'chrome', cpuPercent: 20, memoryBytes: 100 }, { pid: 4, name: 'Broken', cpuPercent: 'bad', memoryBytes: -100 }]);
  assert.equal(summary.cpuTop[0].name, 'Editor'); assert.equal(summary.memoryTop[0].name, 'chrome');
  assert.equal(summary.memoryTop[0].processes, 2); assert.equal(summary.memoryTop[0].cpuPercent, 25); assert.equal(summary.memoryTop[0].memoryBytes, 300);
  assert.equal(summary.cpuTop.find(p => p.name === 'Broken').cpuPercent, 0); assert(!summary.cpuTop.some(p => p.name === 'Idle'));
  assert.deepEqual(startupEntries([{ name: 'Example', source: 'Startup folder', scope: 'All users', command: 'secret' }]), [{ name: 'Example', source: 'Startup folder', scope: 'All users' }]);
});
test('resource requests share work, cache samples, and never return startup command lines', async t => {
  const { tools, calls } = await fixture(t);
  const [one, two] = await Promise.all([tools.view(), tools.view()]);
  assert.equal(calls.filter(c => c.type === 'run').length, 1); assert.deepEqual(one.cpuTop, two.cpuTop);
  assert(!JSON.stringify(one).includes('do not reveal')); assert.equal(one.projects[0].id, 'project');
  await tools.view(); assert.equal(calls.filter(c => c.type === 'run').length, 1);
  await tools.act({ action: 'refresh' }); await tools.view(); assert.equal(calls.filter(c => c.type === 'run').length, 2);
  assert(calls.find(c => c.type === 'run').args.includes('-IncludeStartup'));
});
test('system shortcuts accept only fixed actions and registered project IDs, without killing programs', async t => {
  const { tools, calls, project, dataDir } = await fixture(t);
  await assert.rejects(tools.act({ action: 'coding', projectId: '../secret' }), { status: 400 });
  await assert.rejects(tools.act({ action: 'run', command: 'anything' }), { status: 400 }); assert.equal(calls.length, 0);
  await tools.act({ action: 'coding', projectId: 'project' }); assert.deepEqual(calls[0], { type: 'open', args: [project, 'vscode'] });
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(dataDir, 'system-tools.json'))), { lastProjectId: 'project' });
  await tools.act({ action: 'open-startup-settings' }); assert.deepEqual(calls[1], { type: 'url', args: ['ms-settings:startupapps'] });
  await tools.act({ action: 'open-task-manager' }); assert(calls[2].args[0].endsWith('Taskmgr.exe')); assert.deepEqual(calls[2].args[1], []);
  await tools.act({ action: 'gaming' }); assert.deepEqual(calls[3], { type: 'ai', body: { action: 'unload-all' } });
});
test('unavailable resource providers stay visibly unavailable rather than appearing idle', async t => {
  const { tools } = await fixture(t, { run: async () => ({ code: 1, stdout: '', stderr: 'private provider details' }) });
  const result = await tools.view(); assert.match(result.error, /could not be read/); assert.deepEqual(result.cpuTop, []); assert(!JSON.stringify(result).includes('private provider details'));
});
test('project launch shortcut holds its lock until launching completes', async t => {
  let finish; const { tools } = await fixture(t, { open: () => new Promise(resolve => { finish = resolve; }) });
  const opening = tools.act({ action: 'coding', projectId: 'project' });
  while (!finish) await new Promise(setImmediate);
  await assert.rejects(tools.act({ action: 'gaming' }), { status: 409 }); finish(); await opening; assert.equal(tools.busy, false);
});
