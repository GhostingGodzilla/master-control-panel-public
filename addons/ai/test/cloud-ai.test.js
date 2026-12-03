'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { CloudAI, argumentsFor, childEnvironment, cleanResult, discover } = require('../lib/cloud-ai');

async function fixture(t, options = {}) {
  const base = path.join(__dirname, '..', '..', '..', '.test-tmp');
  await fs.mkdir(base, { recursive: true });
  const dir = await fs.mkdtemp(path.join(base, 'cloud-ai-'));
  const children = [], calls = [], events = [];
  const spawnProcess = (executable, args, settings) => {
    const child = new EventEmitter();
    child.pid = 12345;
    child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
    child.input = ''; child.stdin.on('data', chunk => { child.input += chunk.toString(); });
    children.push(child); calls.push({ executable, args, settings });
    return child;
  };
  const runner = new CloudAI({ root: dir, dataDir: path.join(dir, 'data'),
    config: { projects: [{ id: 'test', name: 'Test', path: '.' }],
      providers: { codex: { includedAllowanceOnlyConfirmed: true }, claude: { includedAllowanceOnlyConfirmed: true } } },
    discoverProvider: async () => ({ executable: path.join(dir, 'provider.exe') }),
    spawnProcess, onEvent: e => events.push(e),
    terminate: async child => { child.emit('close', null); }, ...options });
  t.after(async () => {
    await runner.stop();
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });
  const start = (provider = 'codex', prompt = 'Review this code') => runner.start({ provider, projectId: 'test', prompt });
  return { runner, dir, children, calls, events, start };
}
const emit = (child, value) => child.stdout.write(JSON.stringify(value) + '\n');
function success(child, provider, output = 'A useful answer.') {
  if (provider === 'codex') {
    emit(child, { type: 'item.completed', item: { type: 'agent_message', text: output } });
    emit(child, { type: 'turn.completed' });
  } else emit(child, { type: 'result', subtype: 'success', is_error: false, result: output });
  child.emit('close', 0);
}

test('subscription routing drops inherited API, local-model, proxy and injected runtime settings', () => {
  const env = childEnvironment({ Path: 'safe-path', SystemRoot: 'C:\\Windows',
    OPENAI_API_KEY: 'private', ANTHROPIC_API_KEY: 'private', ANTHROPIC_AUTH_TOKEN: 'private',
    ANTHROPIC_BASE_URL: 'http://localhost:9999', CLAUDE_CODE_USE_BEDROCK: '1',
    CODEX_HOME: 'other-home', OLLAMA_HOST: 'localhost', HTTPS_PROXY: 'private', NODE_OPTIONS: 'injected' }, 'C:\\account');
  assert.equal(env.Path, 'safe-path');
  assert.equal(env.CODEX_HOME, path.join('C:\\account', '.codex'));
  for (const key of ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL',
    'CLAUDE_CODE_USE_BEDROCK', 'OLLAMA_HOST', 'HTTPS_PROXY', 'NODE_OPTIONS']) assert.equal(env[key], undefined);
  const codex = argumentsFor('codex').join(' ');
  assert.match(codex, /forced_login_method="chatgpt"/);
  assert.match(codex, /--disable hooks/);
  assert.match(codex, /--sandbox read-only/);
  assert.match(codex, /web_search="disabled"/);
  assert.match(codex, /project_doc_max_bytes=0/);
  assert.doesNotMatch(codex, /workspace-write|danger-full-access|dangerously|--add-dir|--oss/);
  const claude = argumentsFor('claude');
  assert.ok(claude.includes('--safe-mode'));
  assert.ok(claude.includes('--restricted'));
  assert.match(claude.join(' '), /autoContinueAtUsageLimit.*false/);
});

test('claude can only read and search: no write, edit or command tools, and secret files are denied', () => {
  const claude = argumentsFor('claude', ['private copy/**']);
  assert.deepEqual(claude[claude.indexOf('--tools') + 1].split(','), ['Read', 'Grep', 'Glob']);
  const allowed = claude.slice(claude.indexOf('--allowedTools') + 1, claude.indexOf('--disallowedTools'));
  assert.deepEqual(allowed, ['Read', 'Grep', 'Glob']);
  const denied = claude.slice(claude.indexOf('--disallowedTools') + 1, claude.indexOf('--strict-mcp-config'));
  for (const rule of ['mcp__*', 'Read(**/.env)', 'Read(**/.env.*)', 'Read(**/*.pem)', 'Read(**/config.php)', 'Read(**/id_rsa*)',
    'Read(**/config.inc.php)', 'Read(**/server.cfg)', 'Read(**/users.cfg)', 'Read(**/*rcon*.cfg)',
    'Read(**/*.sqlite)', 'Read(**/*.sqlite3)', 'Read(**/*.db)', 
    'Read(**/*dump*.sql)', 'Read(**/*backup*.sql)', 'Read(**/dumps/**/*.sql)', 'Read(**/backups/**/*.sql)',
    'Read(**/private copy/**)']) {
    assert.ok(denied.includes(rule), rule);
  }
  assert.ok(!denied.includes('Read(**/*.sql)'), 'SQL migration source must remain readable');
  assert.ok(denied.every(rule => !rule.startsWith('-')), 'deny list must not swallow another option');
  assert.doesNotMatch(claude.join(' '), /Write|Edit|Bash|PowerShell|WebFetch|WebSearch|bypassPermissions|dangerously|--add-dir/);
  assert.equal(claude[claude.indexOf('--permission-mode') + 1], 'dontAsk');
  assert.ok(Number(claude[claude.indexOf('--max-turns') + 1]) > 1, 'reading files needs more than one turn');
});

test('no provider starts until included-allowance setup has been explicitly confirmed', async t => {
  const f = await fixture(t, { config: { projects: [{ id: 'test', path: '.' }] } });
  const status = await f.runner.status();
  assert.equal(status.providers.every(p => !p.available), true);
  assert.match(status.providers[0].reason, /paid extra usage/);
  await assert.rejects(f.start(), e => e.status === 503);
  assert.equal(f.calls.length, 0);
  assert.doesNotMatch(JSON.stringify(status), /provider\.exe|access_token|executable/);
});

test('provider detection uses saved subscription metadata without executing a CLI', async t => {
  const f = await fixture(t);
  const home = path.join(f.dir, 'account');
  const executable = path.join(f.dir, 'tool.exe');
  await fs.writeFile(executable, '');
  await fs.mkdir(path.join(home, '.codex'), { recursive: true });
  await fs.mkdir(path.join(home, '.claude'), { recursive: true });
  await fs.writeFile(path.join(home, '.codex', 'auth.json'), JSON.stringify({ auth_mode: 'apikey', OPENAI_API_KEY: 'not-a-real-key' }));
  assert.match((await discover('codex', { executable }, home)).reason, /subscription/);
  await fs.writeFile(path.join(home, '.codex', 'auth.json'), JSON.stringify({ auth_mode: 'chatgpt', tokens: { access_token: 'not-a-real-token' } }));
  assert.equal((await discover('codex', { executable }, home)).executable, executable);
  await fs.writeFile(path.join(home, '.claude', '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'not-a-real-token', subscriptionType: 'pro' } }));
  assert.equal((await discover('claude', { executable }, home)).executable, executable);
  assert.match((await discover('claude', { executable: 'relative.cmd' }, home)).reason, /CLI not found/);
});

test('codex discovery finds the npm package binary in its current vendor/<triple>/bin layout', async t => {
  const f = await fixture(t);
  const home = path.join(f.dir, 'account');
  const triple = process.arch === 'arm64' ? 'aarch64-pc-windows-msvc' : 'x86_64-pc-windows-msvc';
  const pkg = process.arch === 'arm64' ? 'codex-win32-arm64' : 'codex-win32-x64';
  const bin = path.join(home, 'AppData', 'Roaming', 'npm', 'node_modules', '@openai', 'codex',
    'node_modules', '@openai', pkg, 'vendor', triple, 'bin');
  await fs.mkdir(bin, { recursive: true });
  await fs.writeFile(path.join(bin, 'codex.exe'), '');
  await fs.mkdir(path.join(home, '.codex'), { recursive: true });
  await fs.writeFile(path.join(home, '.codex', 'auth.json'), JSON.stringify({ auth_mode: 'chatgpt', tokens: { access_token: 'not-a-real-token' } }));
  const found = await discover('codex', {}, home);
  if (process.platform === 'win32') assert.equal(found.executable, path.join(bin, 'codex.exe'));
});

test('codex exec arguments use only options that the exec subcommand accepts', () => {
  const args = argumentsFor('codex');
  assert.equal(args[0], 'exec');
  // --ask-for-approval / -a is a top-level codex option; `codex exec` rejects it.
  assert.ok(!args.includes('--ask-for-approval') && !args.includes('-a'));
  // Overriding the built-in `openai` provider table makes Codex exit before answering.
  assert.ok(!args.some(value => /^model_providers\./.test(value)));
  assert.equal(args.at(-1), '-');
});

test('validation rejects raw directories, providers, oversized prompts and extra command options', async t => {
  const f = await fixture(t);
  for (const body of [
    { provider: '__proto__', projectId: 'test', prompt: 'hello' },
    { provider: 'codex', projectId: f.dir, prompt: 'hello' },
    { provider: 'codex', projectId: '../test', prompt: 'hello' },
    { provider: 'codex', projectId: 'test', prompt: ' ' },
    { provider: 'codex', projectId: 'test', prompt: 'a'.repeat(16001) },
    { provider: 'codex', projectId: 'test', prompt: 'hello', executable: 'cmd.exe' }
  ]) await assert.rejects(f.runner.start(body), e => e.status === 400);
  assert.equal(f.calls.length, 0);
});

test('both providers accept stdin literally, start in the right folder and require structured completion', async t => {
  const f = await fixture(t);
  await fs.writeFile(path.join(f.dir, 'AGENTS.md'), 'Follow this project rule.');
  const prompt = 'Explain "$(whoami)" & --dangerously-skip-permissions';
  for (const provider of ['codex', 'claude']) {
    const job = await f.start(provider, prompt);
    const child = f.children.at(-1), call = f.calls.at(-1);
    assert.equal(call.settings.shell, false);
    assert.equal(call.settings.windowsHide, true);
    assert.equal(call.settings.detached, false);
    if (provider === 'claude') {
      // Claude Code reads the project, confined to it by --restricted.
      assert.equal(call.settings.cwd, await fs.realpath(f.dir));
      assert.match(child.input, /read-only coding session in the selected project folder/);
    } else {
      // Codex is questions-only and starts in an empty folder behind its own Git boundary.
      assert.equal(path.dirname(call.settings.cwd), path.join(f.dir, 'data', 'cloud-ai'));
      assert.ok((await fs.stat(path.join(call.settings.cwd, '.git'))).isDirectory());
      assert.match(child.input, /questions-only coding session. You have no file access and no tools/);
    }
    assert.equal(call.args.some(arg => arg.includes(prompt)), false);
    assert.ok(child.input.includes(prompt));
    assert.ok(child.input.includes('Follow this project rule.'));
    success(child, provider);
    assert.equal(f.runner.job(job.id).status, 'completed');
    assert.equal(f.runner.job(job.id).output, 'A useful answer.');
    assert.equal(f.runner.busy, false);
  }
  assert.equal(f.events.length, 2);
  assert.doesNotMatch(JSON.stringify(f.events), /whoami|project rule|useful answer/);
});

test('progress shows what the AI is reading, relative to the project and redacted', async t => {
  const f = await fixture(t);
  const directory = await fs.realpath(f.dir);
  let job = await f.start('claude');
  emit(f.children.at(-1), { type: 'assistant', message: { content: [
    { type: 'text', text: 'Let me look.' },
    { type: 'tool_use', name: 'Read', input: { file_path: path.join(directory, 'lib', 'server.js') } }
  ] } });
  assert.equal(f.runner.job(job.id).message, 'Reading ' + path.join('lib', 'server.js') + ' (step 1)');
  emit(f.children.at(-1), { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Grep', input: { pattern: 'access_token=sample-private-value' } }] } });
  assert.doesNotMatch(f.runner.job(job.id).message, /sample-private-value/);
  assert.match(f.runner.job(job.id).message, /^Searching for .*\(step 2\)$/);
  success(f.children.at(-1), 'claude');
  assert.equal(f.runner.job(job.id).steps, 2);
  assert.equal(f.runner.job(job.id).message, 'Answer ready.');
});

test('codex is questions-only: every tool-providing feature is disabled and its empty folder is removed', async t => {
  const args = argumentsFor('codex');
  const disabled = args.flatMap((arg, i) => arg === '--disable' ? [args[i + 1]] : []);
  // Codex enables these by default even with --ignore-user-config; each one gives the model a tool.
  for (const feature of ['shell_tool', 'unified_exec', 'code_mode_host', 'computer_use', 'browser_use',
    'browser_use_external', 'in_app_browser', 'image_generation', 'view_image', 'apps', 'plugins', 'remote_plugin',
    'multi_agent', 'worktrees', 'hooks']) assert.ok(disabled.includes(feature), feature);
  assert.ok(!args.some(arg => /^features\.[a-z_]+=true/.test(arg)));
  const f = await fixture(t);
  const status = await f.runner.status();
  assert.deepEqual(Object.fromEntries(status.providers.map(p => [p.id, p.access])), { codex: 'questions-only', claude: 'project-files' });
  await f.start('codex');
  const workDir = f.calls.at(-1).settings.cwd;
  success(f.children.at(-1), 'codex');
  for (let i = 0; i < 50; i++) { try { await fs.stat(workDir); await new Promise(r => setTimeout(r, 10)); } catch { break; } }
  await assert.rejects(fs.stat(workDir), e => e.code === 'ENOENT');
});

test('simultaneous submissions reserve the single slot before discovery awaits', async t => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const f = await fixture(t, { discoverProvider: async () => { await gate; return { executable: 'provider.exe' }; } });
  const pending = f.start();
  await assert.rejects(f.start('claude'), e => e.status === 409);
  release(); const job = await pending;
  assert.equal(f.calls.length, 1);
  success(f.children[0], 'codex');
  assert.equal(f.runner.job(job.id).status, 'completed');
});

test('exit code and provider failures are checked; diagnostics stay private and no retries occur', async t => {
  const f = await fixture(t);
  let job = await f.start('codex');
  f.children.at(-1).stderr.write('private diagnostic with access_token=not-a-real-token');
  f.children.at(-1).emit('close', 0);
  assert.equal(f.runner.job(job.id).status, 'failed');
  assert.doesNotMatch(JSON.stringify(await f.runner.status()), /private diagnostic|not-a-real-token/);
  job = await f.start('claude');
  emit(f.children.at(-1), { type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['quota or secret'] });
  f.children.at(-1).emit('close', 1);
  assert.equal(f.runner.job(job.id).status, 'failed');
  assert.equal(f.calls.length, 2);
  assert.doesNotMatch(f.runner.job(job.id).output, /quota or secret/);
});

test('chunked results redact common credentials before publishing', async t => {
  const f = await fixture(t);
  const job = await f.start();
  const output = 'access_token=sample-private-value\nsk-abcdefghijklmno\n-----BEGIN PRIVATE KEY-----\nsecret\n-----END PRIVATE KEY-----';
  const line = JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: output } }) + '\n';
  for (let i = 0; i < line.length; i += 7) f.children[0].stdout.write(line.slice(i, i + 7));
  emit(f.children[0], { type: 'turn.completed' });
  f.children[0].emit('close', 0);
  const answer = f.runner.job(job.id).output;
  assert.doesNotMatch(answer, /sample-private-value|abcdefghijklmno|\nsecret\n/);
  assert.match(answer, /redact/);
  assert.doesNotMatch(cleanResult('eyJabc.defghi.jklmnop'), /eyJabc/);
});

test('cancellation waits for confirmed tree termination and close, and can be retried after failure', async t => {
  let attempts = 0;
  const f = await fixture(t, { terminate: async child => {
    attempts++;
    if (attempts === 1) throw new Error('private cancellation diagnostic');
    child.emit('close', null);
  } });
  const job = await f.start();
  let cancelled = await f.runner.cancel(job.id);
  assert.equal(cancelled.status, 'stopping');
  assert.equal(f.runner.busy, true);
  assert.doesNotMatch(cancelled.message, /private cancellation diagnostic/);
  await assert.rejects(f.start('claude'), e => e.status === 409);
  cancelled = await f.runner.cancel(job.id);
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(f.runner.busy, false);
  await assert.rejects(f.runner.cancel('unknown'), e => e.status === 404);
});

test('a process that exits by itself while cancellation runs does not leave the runner blocked', async t => {
  const f = await fixture(t, { terminate: async child => {
    child.emit('close', 0);   // the provider exits on its own...
    throw new Error('ERROR: The process "12345" not found.');   // ...so taskkill finds nothing to stop
  } });
  const job = await f.start();
  const cancelled = await f.runner.cancel(job.id);
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(f.runner.busy, false);
  await f.start('claude');
  success(f.children.at(-1), 'claude');
  assert.equal(f.calls.length, 2, 'a new job can start after the stuck-cancel race');
});

test('runtime and output bounds stop only the owned fake process', async t => {
  const timed = await fixture(t, { timeout: 15 });
  const job = await timed.start();
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(timed.runner.job(job.id).status, 'failed');
  assert.match(timed.runner.job(job.id).message, /runtime limit/);
  const bounded = await fixture(t, { maxOutput: 100 });
  const large = await bounded.start();
  bounded.children[0].stdout.write('x'.repeat(101));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(bounded.runner.job(large.id).status, 'failed');
  assert.equal(bounded.runner.job(large.id).truncated, true);
  assert.match(bounded.runner.job(large.id).message, /output limit/);
});

test('the server resolves { project: id } entries from the registry and drops unknown ids', async t => {
  const { createServer } = require('../../../server');
  const f = await fixture(t);
  await fs.mkdir(path.join(f.dir, 'site'));
  const config = { base: f.dir, workspaces: [], services: [], logs: [], places: [],
    projects: [{ id: 'site', name: 'Site', path: 'site' }],
    ai: { projects: [{ project: 'site' }, { project: 'missing' }, { project: 'site', name: 'Renamed' }],
      providers: { codex: { includedAllowanceOnlyConfirmed: false }, claude: { includedAllowanceOnlyConfirmed: false } } } };
  const app = await createServer({ addons: ['ai'], config, dataDir: path.join(f.dir, 'server-data'), notify: () => {} });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { app.server.close(resolve); app.server.closeAllConnections(); }));
  const origin = `http://127.0.0.1:${app.server.address().port}`;
  const status = await (await fetch(`${origin}/api/ai/cloud/status`)).json();
  // The duplicate id is ignored by the runner; the unknown reference is dropped by the server.
  assert.deepEqual(status.projects, [{ id: 'site', name: 'Site', available: true }]);
  assert.deepEqual(status.providers.map(p => p.access), ['questions-only', 'project-files']);
  assert.ok(status.providers.every(p => !p.available), 'unconfirmed providers stay locked');
  const bad = await fetch(`${origin}/api/ai/cloud/jobs`, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ provider: 'codex', projectId: 'site', prompt: 'hi', cwd: 'C:/' }) });
  assert.equal(bad.status, 400);
  // A full-length prompt of 3-byte characters exceeds the panel's usual 32 KiB body limit but must
  // reach the runner (here it stops at the unconfirmed provider), not be refused as too large.
  const wide = await fetch(`${origin}/api/ai/cloud/jobs`, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ provider: 'codex', projectId: 'site', prompt: '\u20ac'.repeat(16000) }) });
  assert.equal(wide.status, 503);
  const huge = await fetch(`${origin}/api/ai/cloud/jobs`, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ provider: 'codex', projectId: 'site', prompt: 'x'.repeat(100000) }) });
  assert.equal(huge.status, 413);
});

test('"Assistants that may run" in Settings takes one or both names, however they are separated', async t => {
  const { createServer } = require('../../../server');
  const f = await fixture(t);
  const allowed = async (included, dir) => {
    const dataDir = path.join(f.dir, dir);
    await fs.mkdir(dataDir);
    await fs.writeFile(path.join(dataDir, 'addons.json'), JSON.stringify({ settings: { ai: { included } } }));
    const app = await createServer({ addons: ['ai'], config: { base: f.dir }, dataDir, notify: () => {} });
    return Object.entries(app.cloudAI.config.providers).filter(([, p]) => p.includedAllowanceOnlyConfirmed === true).map(([id]) => id);
  };
  assert.deepEqual(await allowed('Codex, claude', 'a'), ['codex', 'claude']);
  assert.deepEqual(await allowed('claude', 'b'), ['claude']);
  assert.deepEqual(await allowed('', 'c'), []);
});

test('missing or replaced project directories cannot start; shutdown refuses later work', async t => {
  const f = await fixture(t);
  await f.runner.ready;
  f.runner.projects[0].canonical = path.join(f.dir, 'different');
  await assert.rejects(f.start(), e => e.status === 400);
  assert.equal(f.calls.length, 0);
  await f.runner.stop();
  await assert.rejects(f.start(), e => e.status === 503);
});
