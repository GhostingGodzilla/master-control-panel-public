'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { gunzipSync } = require('node:zlib');
const { WebsiteTools, parsePhpErrors } = require('../lib/websites');
const ROOT = path.resolve(__dirname, '..', '..', '..', '.test-tmp');
const MARKER = '.mcp-mysql-backup';
async function setup(t, extra = {}) {
  await fs.mkdir(ROOT, { recursive: true });
  const dataDir = await fs.mkdtemp(path.join(ROOT, 'websites-'));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const options = { registry: { projects: [], logs: new Map() }, services: { list: [] }, dataDir, phpLogs: [], ...extra };
  const tools = new WebsiteTools(options); await tools.ready; t.after(() => tools.stop());
  return { tools, options, dataDir };
}
function fakeRun({ databases = ['app', 'blog'], hold, failDatabase, spawnError = false, unavailable = false, registryPassword = '', largeFailure = false } = {}) {
  const calls = [];
  const run = (file, args, options) => {
    calls.push({ file, args: [...args], options });
    const child = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
    let ended = false;
    const finish = code => { if (ended) return; ended = true; child.stdout.end(); child.stderr.end(); setImmediate(() => child.emit('close', code)); };
    child.kill = () => { finish(1); return true; };
    setImmediate(async () => {
      if (spawnError && /mysqldump/.test(file)) { child.emit('error', new Error('spawn secret')); finish(-2); return; }
      if (/reg\.exe$/i.test(file)) { child.stdout.write('    MCP_MYSQL_PASSWORD    REG_SZ    ' + registryPassword + '\r\n'); finish(registryPassword ? 0 : 1); return; }
      if (/mysql\.exe$/i.test(file)) {
        if (unavailable) { child.stderr.write(options.env.MYSQL_PWD || 'connection refused'); finish(1); }
        else { child.stdout.write(['information_schema', 'performance_schema', 'mysql', 'sys', 'phpmyadmin', 'test', ...databases].join('\n') + '\n'); finish(0); }
        return;
      }
      const database = args.at(-1);
      if (hold) await hold;
      if (ended) return;
      if (largeFailure && database === failDatabase) child.stdout.write('x'.repeat(4 * 1024 * 1024));
      child.stdout.write('-- database ' + database + '\nCREATE TABLE demo (id INT);\n');
      if (database === failDatabase) child.stderr.write('Failure includes ' + options.env.MYSQL_PWD);
      finish(database === failDatabase ? 2 : 0);
    });
    return child;
  };
  return { run, calls };
}
const waitFor = async predicate => { for (let i = 0; i < 500; i++) { if (predicate()) return; await new Promise(resolve => setTimeout(resolve, 2)); } assert.fail('Timed out waiting for job'); };
function password(t, value) {
  const previous = process.env.MCP_MYSQL_PASSWORD;
  if (value == null) delete process.env.MCP_MYSQL_PASSWORD; else process.env.MCP_MYSQL_PASSWORD = value;
  t.after(() => { if (previous === undefined) delete process.env.MCP_MYSQL_PASSWORD; else process.env.MCP_MYSQL_PASSWORD = previous; });
}

test('selects local project URLs and the Services config list, listing each address once', async t => {
  const registry = { logs: new Map(), projects: [{ id: 'one', workspace: 'websites', name: 'One', services: ['apache'], urls: [
    { name: 'Localhost', url: 'http://localhost/a' }, { name: 'Loopback', url: 'http://127.0.0.1:81/' }, { name: 'Virtual host', url: 'https://shop.local/' },
    { url: 'http://shop.local/', internal: true }, { url: 'https://example.com/' }, { url: 'http://localhost.evil.test/' }, { url: 'invalid' }, { url: 'ftp://shop.local/' },
    { name: 'Same page again', url: 'http://LOCALHOST/a' }
  ] }] };
  const services = { list: [{ id: 'apache', name: 'Apache', url: 'http://localhost/a' }, { id: 'node', name: 'Node site', url: 'http://localhost:4173' }, { id: 'remote', name: 'Configured service', url: 'https://service.example/' }, { id: 'none' }] };
  const { tools } = await setup(t, { registry, services }); const view = await tools.view();
  // The Apache service and the second project link point at the project's first page, so they are not listed again.
  assert.deepEqual(view.sites.map(s => s.url), ['http://localhost/a', 'http://127.0.0.1:81/', 'https://shop.local/', 'http://localhost:4173', 'https://service.example/']);
  assert.equal(view.sites[0].name, 'Localhost');
  assert.equal(view.sites[3].project, 'node'); assert.equal(view.sites[4].project, 'remote');
  assert.equal(view.sites[0].last, null); assert.equal(view.sites[0].uptime24h, null);
});

test('checks once concurrently, records status/network failures, transitions, history and uptime', async t => {
  let clock = Date.UTC(2026, 10, 3), mode = 200, calls = 0, release;
  let hold = new Promise(resolve => { release = resolve; });
  const url = 'http://localhost/';
  const registry = { logs: new Map(), projects: [{ id: 'p', workspace: 'websites', urls: [{ name: 'Site', url }] }] };
  const { tools } = await setup(t, { registry, services: { list: [{ id: 's', name: 'Duplicate', url }] }, now: () => clock,
    fetch: async (target, options) => { calls++; assert.equal(target, url); assert.equal(options.method, 'GET'); assert.equal(options.redirect, 'manual'); assert.ok(options.signal); await hold; if (mode === 'network') throw new Error('Connection refused'); return { status: mode }; }
  });
  const first = tools.check(); assert.equal(tools.check(), first); assert.equal((await tools.view()).checking, true); release(); await first; hold = null;
  assert.equal(calls, 1); assert.equal((await tools.view()).events.length, 0);
  clock += 300000; mode = 503; await tools.check();
  clock += 300000; mode = 'network'; await tools.check();
  clock += 300000; mode = 404; await tools.check();
  assert.equal((await tools.view()).sites[0].last.ok, false, 'A missing website must not show as healthy');
  clock += 300000; mode = 302; await tools.check();
  const view = await tools.view(), site = view.sites[0];
  assert.deepEqual(view.events.map(e => e.kind), ['up', 'down']); assert.equal(site.uptime24h, 40);
  assert.equal(site.last.status, 302); assert.equal(site.last.ok, true); assert.equal(site.last.error, null);
  for (const status of [401, 403]) {
    clock += 300000; mode = status; await tools.check();
    assert.equal((await tools.view()).sites[0].last.ok, true, 'A login-protected website is reachable');
  }
  assert.deepEqual(Object.keys(site.history[0]), ['ok', 'ms']);
  assert.equal(tools.state.results[url][2].status, null); assert.equal(tools.state.results[url][2].error, 'Connection refused');
  clock += 86400001; assert.equal((await tools.view()).sites[0].uptime24h, null);
});

test('caps health history and events, and survives a persistence round trip', async t => {
  let count = 0, at = 100000;
  const registry = { logs: new Map(), projects: [{ id: 'p', urls: [{ url: 'http://localhost/', name: 'Site' }] }] };
  const { tools, options, dataDir } = await setup(t, { registry, now: () => at++, fetch: async () => ({ status: count++ % 2 ? 500 : 200 }) });
  for (let i = 0; i < 205; i++) await tools.check();
  await tools.act({ action: 'keep', keep: 12 });
  assert.equal(tools.state.results['http://localhost/'].length, 48); assert.equal(tools.state.events.length, 200);
  const other = new WebsiteTools(options); await other.ready;
  const before = await tools.view(), after = await other.view();
  assert.deepEqual(after.sites, before.sites); assert.deepEqual(after.events, before.events);
  assert.equal(after.checkedAt, before.checkedAt); assert.deepEqual(after.backups, before.backups);
  const saved = JSON.parse(await fs.readFile(path.join(dataDir, 'site-health.json'), 'utf8'));
  assert.equal(saved.keep, 12); assert.equal(saved.events.length, 200);
  await assert.rejects(fs.stat(path.join(dataDir, 'site-health.json.tmp')), { code: 'ENOENT' });
});

test('parses and groups realistic Apache and PHP log messages, with dates and referers normalized', () => {
  const message = 'PHP Warning: Undefined variable $user in C:\\xampp\\htdocs\\shop\\index.php on line 42';
  const groups = parsePhpErrors([
    { name: 'C:/xampp/apache/logs/error.log', text: '[Tue Nov 03 12:01:02.123456 2026] [php:warn] [pid 234:tid 678] [client 127.0.0.1:54321] ' + message + ', referer: http://shop.local/account\n[invalid date] [php7:error] [pid 42] PHP Fatal error: Uncaught Error: Missing class in C:/xampp/htdocs/app.php on line 9\nnot PHP text' },
    { name: 'php_error_log', text: '[03-Nov-2026 12:00:01 UTC] ' + message + '\n[03-Nov-2026 12:05:01 UTC] ' + message + '\nPHP Notice: Trying to access array offset in /app.php on line 7\n[03-Nov-2026 12:06:01 UTC] PHP Parse error: syntax error in /broken.php on line 2\nPHP Deprecated: Old API in /old.php on line 3' }
  ]);
  assert.equal(groups.length, 5); assert.equal(groups[0].count, 3); assert.equal(groups[0].level, 'warning');
  assert.equal(groups[0].message, message); assert.deepEqual(groups[0].files, ['error.log', 'php_error_log']);
  assert.ok(groups[0].first); assert.ok(groups[0].last); assert.ok(groups[0].first <= groups[0].last);
  assert.equal(groups.find(g => g.level === 'fatal').first, null);
  assert.equal(groups.find(g => g.level === 'notice').last, null);
  assert.equal(parsePhpErrors('[Wed Nov 04 10:00:00 2026] [php7:error] [pid 7] Engine failure')[0].message, 'Engine failure');
  assert.equal(parsePhpErrors(Array.from({ length: 120 }, (_, i) => 'PHP Warning: error ' + i).join('\n')).length, 100);
});

test('digest reads bounded tails, reports files, caches for 60s and can be refreshed', async t => {
  let clock = 1000;
  const { tools, dataDir } = await setup(t, { now: () => clock });
  const log = path.join(dataDir, 'php.log'), missing = path.join(dataDir, 'missing.log'); tools.phpLogs = [log, missing];
  await fs.writeFile(log, 'PHP Fatal error: excluded old entry\n' + 'x'.repeat(4 * 1024 * 1024) + '\nPHP Warning: current entry in /app.php on line 2\n');
  const first = await tools.digest(); assert.equal(first.groups.length, 1); assert.equal(first.groups[0].level, 'warning');
  assert.equal(first.files[1].exists, false); assert.ok(first.files[0].size > 4 * 1024 * 1024);
  await fs.appendFile(log, 'PHP Notice: newly appended\n'); assert.equal((await tools.digest()).groups.length, 1);
  await tools.act({ action: 'refresh-digest' }); assert.equal((await tools.digest()).groups.length, 2);
  await fs.appendFile(log, 'PHP Deprecated: later entry\n'); clock += 60000; assert.equal((await tools.digest()).groups.length, 3);
});

test('streams compressed backups, hides passwords, skips system DBs, and only prunes marked sets', async t => {
  password(t, 'secret-MYSQL-password'); const fake = fakeRun();
  const { tools, dataDir } = await setup(t, { run: fake.run, now: () => Date.UTC(2026, 10, 3, 12) });
  const root = path.join(dataDir, 'mysql-backups'); await fs.mkdir(root);
  const old = path.join(root, '2026-01-01_0100'), unmarked = path.join(root, '2025-01-01_0100');
  await fs.mkdir(old); await fs.writeFile(path.join(old, MARKER), JSON.stringify({ at: 1, databases: [] })); await fs.mkdir(unmarked); await fs.writeFile(path.join(unmarked, 'precious.sql'), 'leave alone');
  await tools.act({ action: 'keep', keep: 1 });
  const result = await tools.backupNow(); assert.equal(result.ok, true); assert.equal(result.done, 2);
  assert.deepEqual(result.databases.map(db => db.name), ['app', 'blog']);
  const folder = path.join(root, result.name); await fs.stat(path.join(folder, MARKER));
  assert.match(gunzipSync(await fs.readFile(path.join(folder, 'app.sql.gz'))).toString(), /CREATE TABLE demo/);
  assert.equal((await tools.view()).backups.sets.length, 1); assert.equal((await tools.view()).backups.sets[0].totalBytes, result.databases.reduce((n, d) => n + d.bytes, 0));
  await assert.rejects(fs.stat(old), { code: 'ENOENT' }); assert.equal(await fs.readFile(path.join(unmarked, 'precious.sql'), 'utf8'), 'leave alone');
  for (const call of fake.calls) { assert.equal(call.options.env.MYSQL_PWD, 'secret-MYSQL-password'); assert.equal(call.options.env.MCP_MYSQL_PASSWORD, undefined); assert.ok(!call.args.join(' ').includes('secret-MYSQL-password')); }
  const dumps = fake.calls.filter(c => /mysqldump/.test(c.file)); assert.equal(dumps.length, 2);
  for (const flag of ['--single-transaction', '--routines', '--events', '--default-character-set=utf8mb4']) assert.ok(dumps[0].args.includes(flag));
  assert.ok(!JSON.stringify(await tools.view()).includes('secret-MYSQL-password'));
  const second = await tools.backupNow(); assert.notEqual(second.name, result.name); assert.equal((await tools.view()).backups.sets.length, 1);
  await assert.rejects(fs.stat(folder), { code: 'ENOENT' }); await fs.stat(unmarked);
  const reloaded = new WebsiteTools({ ...tools, registry: tools.registry, services: tools.services, dataDir, run: fake.run, phpLogs: [] });
  assert.equal((await reloaded.view()).backups.last.name, second.name);
});

test('backup progress is visible, concurrent direct and action starts return 409, action returns while work runs', async t => {
  password(t, 'test-password'); let release; const hold = new Promise(resolve => { release = resolve; }); const fake = fakeRun({ hold });
  const { tools } = await setup(t, { run: fake.run });
  const result = await tools.act({ action: 'backup-now' }); assert.match(result.message, /started/);
  await waitFor(() => tools.job?.current === 'app');
  const view = await tools.view(); assert.equal(view.backups.job.running, true); assert.equal(view.backups.job.current, 'app'); assert.equal(view.backups.job.done, 0); assert.equal(view.backups.job.total, 2);
  await assert.rejects(tools.backupNow(), { status: 409 }); await assert.rejects(tools.act({ action: 'backup-now' }), { status: 409 });
  release(); await waitFor(() => !tools.job); assert.equal((await tools.view()).backups.last.ok, true);
});

test('direct backup calls lock before their first await and unreachable MySQL has a clear 409', async t => {
  password(t, 'sensitive'); const fake = fakeRun({ unavailable: true }); const { tools } = await setup(t, { run: fake.run });
  const first = tools.backupNow(); await assert.rejects(tools.backupNow(), { status: 409 });
  await assert.rejects(first, error => error.status === 409 && /Start MySQL on the Websites Services page/.test(error.message));
  assert.equal(tools.job, null); assert.equal((await tools.view()).backups.last.ok, false);
  await assert.rejects(tools.act({ action: 'backup-now' }), { status: 409 }); await waitFor(() => !tools.job);
  assert.ok(!JSON.stringify(await tools.view()).includes('sensitive'));
});

test('reads the Windows user password through the injectable runner and encodes unsafe DB filenames', async t => {
  password(t, null); const fake = fakeRun({ registryPassword: 'registry-secret', databases: ['../escape', 'CON'] });
  const { tools } = await setup(t, { run: fake.run }); const result = await tools.backupNow(); assert.equal(result.ok, true);
  assert.equal(fake.calls[0].file, 'reg.exe'); assert.deepEqual(fake.calls[0].args, ['query', 'HKCU\\Environment', '/v', 'MCP_MYSQL_PASSWORD']);
  assert.equal(fake.calls[1].options.env.MYSQL_PWD, 'registry-secret');
  const files = await fs.readdir(path.join(tools.backupRoot, result.name)); assert.equal(files.filter(f => f.endsWith('.sql.gz')).length, 2);
  assert.ok(files.filter(f => f.endsWith('.sql.gz')).every(f => f.startsWith('~')));
  assert.ok(!JSON.stringify(await tools.view()).includes('registry-secret'));
});

test('nonzero dump exit and spawn errors record failures and remove partial gzip files', async t => {
  password(t, 'private-secret');
  const { tools } = await setup(t, { run: fakeRun({ failDatabase: 'app', largeFailure: true }).run });
  const result = await tools.backupNow(); assert.equal(result.ok, false); assert.equal(result.databases[0].ok, false); assert.equal(result.databases[1].ok, true);
  await assert.rejects(fs.stat(path.join(tools.backupRoot, result.name, 'app.sql.gz')), { code: 'ENOENT' });
  const view = await tools.view(); assert.equal(view.backups.sets[0].databases[0].ok, false); assert.ok(!JSON.stringify(view).includes('private-secret'));
  tools.run = fakeRun({ databases: ['app'], spawnError: true }).run;
  assert.equal((await tools.backupNow()).databases[0].ok, false);
});

test('act validates input, retention persists, and injected open receives only the configured root', async t => {
  let opened; const { tools, options } = await setup(t, { open: target => { opened = target; } });
  for (const body of [null, [], 'keep', {}, { action: 'unknown' }, { action: 'keep', keep: 0 }, { action: 'keep', keep: 61 }, { action: 'keep', keep: '7' }, { action: 'keep', keep: 1.5 }]) await assert.rejects(tools.act(body), { status: 400 });
  for (const keep of [1, 60]) { await tools.act({ action: 'keep', keep }); assert.equal((await tools.view()).backups.keep, keep); }
  assert.equal((await new WebsiteTools(options).view()).backups.keep, 60);
  await tools.act({ action: 'open-backups', path: 'C:/ignored' }); assert.equal(opened, tools.backupRoot);
  assert.match((await tools.act({ action: 'check-now' })).message, /checked/);
  await tools.act({ action: 'refresh-digest' });
});


test('health requests time out after five seconds and timer start/stop is idempotent', async t => {
  const registry = { logs: new Map(), projects: [{ id: 'p', urls: [{ name: 'Slow', url: 'http://localhost/' }] }] };
  let signal;
  const { tools } = await setup(t, { registry, fetch: (url, options) => { signal = options.signal; return new Promise(() => {}); } });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const checking = tools.check(); await Promise.resolve(); await Promise.resolve();
  assert.ok(signal); t.mock.timers.tick(5000); await checking;
  const last = (await tools.view()).sites[0].last;
  assert.equal(last.ok, false); assert.equal(last.status, null); assert.match(last.error, /timed out/); assert.equal(signal.aborted, true);
  tools.start(); const timer = tools.timer; assert.equal(timer.hasRef(), false); tools.start(); assert.equal(tools.timer, timer);
  await Promise.resolve(); await Promise.resolve(); t.mock.timers.tick(5000); await tools.checking;
  tools.stop(); assert.equal(tools.timer, null);
});

test('frontend renders each section safely, sends JSON actions, adapts polling, and cleans up', async () => {
  const vm = require('node:vm');
  class Element {
    constructor(tag) { this.tag = tag; this.children = []; this.attrs = {}; this.textContent = ''; }
    append(...nodes) { this.children.push(...nodes); }
    replaceChildren(...nodes) { this.children = [...nodes]; }
    setAttribute(key, value) { this.attrs[key] = value; }
    removeAttribute(key) { delete this.attrs[key]; }
  }
  const descendants = element => [element, ...element.children.flatMap(descendants)];
  const code = await fs.readFile(path.join(__dirname, '..', 'public', 'websites-tools.js'), 'utf8');
  for (const section of ['sites', 'backups', 'php-errors']) {
    const malicious = '<img src=x onerror=alert(1)>';
    const data = { sites: [{ name: malicious, url: 'http://localhost/', last: { ok: true, status: 200, ms: 8 }, uptime24h: 99 }], events: [], checking: false,
      digest: { groups: [{ level: 'warning', count: 2, message: malicious, files: ['php.log'], first: null, last: null }], files: [], readAt: 1 },
      backups: { root: 'C:/backups', keep: 7, sets: [], job: null, last: null } };
    let id = 0; const timers = new Map(), calls = [], signals = [], window = { PanelAddons: { register() { } } };
    const context = { window, document: { createElement: tag => new Element(tag) }, URL, AbortController,
      setTimeout: (fn, ms) => { timers.set(++id, { fn, ms }); return id; }, clearTimeout: key => timers.delete(key),
      fetch: async (url, options) => { calls.push({ url, options }); signals.push(options.signal); return { ok: true, json: async () => options.method ? { message: 'Done.' } : structuredClone(data) }; }
    };
    vm.runInNewContext(code, context);
    const view = new Element('main'), cleanup = window.websiteToolsView(view, { section });
    const flush = () => new Promise(resolve => setImmediate(resolve)); await flush();
    assert.equal(descendants(view).filter(e => e.tag === 'h1').length, 1);
    assert.equal([...timers.values()][0].ms, 60000);
    if (section === 'sites') {
      const link = descendants(view).find(e => e.tag === 'a'); assert.equal(link.textContent, malicious); assert.equal(link.target, '_blank'); assert.equal(link.rel, 'noopener noreferrer');
    }
    if (section === 'backups') {
      const schedule = descendants(view).find(e => e.href === '/schedule'); assert.equal(schedule.attrs['data-link'], '');
      data.backups.job = { running: true, done: 0, total: 1, current: 'app' };
    } else data.checking = true;
    const scheduled = [...timers.values()][0]; timers.clear(); await scheduled.fn();
    assert.equal([...timers.values()][0].ms, 5000);
    data.checking = false; data.backups.job = null;
    const scheduledAgain = [...timers.values()][0]; timers.clear(); await scheduledAgain.fn();
    const button = descendants(view).find(e => e.tag === 'button'); await button.onclick(); await flush();
    const post = calls.find(c => c.options.method === 'POST'); assert.ok(post); assert.equal(post.url, '/api/websites/action');
    assert.equal(post.options.headers['Content-Type'], 'application/json');
    assert.equal(JSON.parse(post.options.body).action, section === 'sites' ? 'check-now' : section === 'backups' ? 'backup-now' : 'refresh-digest');
    cleanup(); assert.equal(timers.size, 0);
    const count = calls.length; await scheduled.fn(); assert.equal(calls.length, count);
  }
});
