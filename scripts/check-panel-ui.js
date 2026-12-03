'use strict';
// npm run check:ui: opens every page in a hidden browser, first with every add-on on and then as a new install,
// and reports script errors, missing headings and pages that are too wide.
// It uses its own copy of the panel with temporary data, so your running panel isn't touched.
// Usage: node scripts/check-panel-ui.js [page ...]   (only these pages, such as pc/updates, with a picture of each)
const fs = require('node:fs/promises');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const { createServer } = require('../server');

const root = path.resolve(__dirname, '..');
const output = path.join(root, '.test-tmp', 'panel-review');
const only = process.argv.slice(2).map(p => `/${p.replace(/^\//, '')}`);
const BROWSERS = [process.env.MCP_TEST_BROWSER, 'C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'];

async function openBrowser(profile) {
  let exe = null;
  for (const candidate of BROWSERS.filter(Boolean)) if (await fs.access(candidate).then(() => true, () => false)) { exe = candidate; break; }
  if (!exe) throw new Error('Chrome or Edge is needed for this check.');
  const child = spawn(exe, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--disable-background-networking', '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'], { windowsHide: true });
  try {
    const endpoint = await new Promise((resolve, reject) => {
      let text = '';
      const timer = setTimeout(() => reject(new Error('The browser did not start.')), 20000);
      child.once('error', reject);
      child.stderr.on('data', data => { text += data; const found = /ws:\/\/\S+/.exec(text); if (found) { clearTimeout(timer); resolve(found[0]); } });
    });
    const targets = await (await fetch(`http://127.0.0.1:${new URL(endpoint).port}/json`)).json();
    const socket = new WebSocket(targets.find(t => t.type === 'page').webSocketDebuggerUrl);
    await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
    return { child, socket };
  } catch (error) { child.kill(); throw error; }
}

// The chat keeps your question, locked, until the answer arrives. The local model is faked; nothing is started.
async function checkChat({ visit, evaluate, until, report }) {
  await visit('/ai/local');
  await evaluate(`(() => { const real = window.fetch, json = body => new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } });
    window.fetch = (url, options) => url === '/api/ai/chat' ? new Promise(resolve => { window.answer = () => resolve(json({ message: 'Test answer' })); })
      : url === '/api/ai/status' ? Promise.resolve(json({ enabled: true, online: true, installed: true, busy: false, contextLength: 8192, models: [] })) : real(url, options); })()`);
  if (!await until(`document.querySelector('.ai-form button[type=submit]')?.disabled === false`)) return report('the chat never became ready');
  await evaluate(`document.querySelector('#ai-prompt').value = 'Keep this'; document.querySelector('.ai-form button[type=submit]').click()`);
  if (!await evaluate(`document.querySelector('#ai-prompt').readOnly && document.querySelector('#ai-prompt').value === 'Keep this'`)) report('the question is not kept while waiting for an answer');
  await evaluate('window.answer()');
  if (!await until(`document.querySelector('.ai-message')?.textContent.includes('Test answer') && !document.querySelector('#ai-prompt').readOnly`)) report('the chat stays locked after an answer');
}
// The page refreshes itself; an opened section must stay open.
async function checkRefresh({ visit, evaluate, until, report }) {
  await visit('/pc');
  if (!await until(`!!document.querySelector('.pc-preferences')`)) return report('the settings section is missing');
  await evaluate(`window.section = document.querySelector('.pc-preferences'); section.open = true`);
  await delay(16000);
  if (!await evaluate(`section.isConnected && section.open`)) report('a refresh closes the settings section');
}

async function review(name, options, browser, problems) {
  const dataDir = await fs.mkdtemp(path.join(root, '.test-tmp', 'ui-data-'));
  const app = await createServer({ dataDir, open: async () => { }, notify: () => { }, ...options });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${app.server.address().port}`;
  let page = '', sequence = 0;
  const waiting = new Map(), report = text => problems.add(`${name} ${page}: ${text}`);
  browser.socket.onmessage = event => {
    const message = JSON.parse(event.data), { method, params } = message;
    if (method === 'Runtime.exceptionThrown') report((params.exceptionDetails.exception?.description || params.exceptionDetails.text).split('\n')[0]);
    if (method === 'Runtime.consoleAPICalled' && params.type === 'error') report(params.args.map(a => a.value || a.description || '').join(' ').split('\n')[0]);
    if (method === 'Log.entryAdded' && params.entry.level === 'error') report(`${params.entry.text} ${params.entry.url || ''}`);
    waiting.get(message.id)?.(message); waiting.delete(message.id);
  };
  const send = (method, params = {}) => new Promise(resolve => { const id = ++sequence; waiting.set(id, resolve); browser.socket.send(JSON.stringify({ id, method, params })); });
  const evaluate = async expression => (await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })).result?.result?.value;
  const until = async expression => { for (let i = 0; i < 100; i++) { if (await evaluate(expression)) return true; await delay(80); } return false; };
  const size = (width, height) => send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 600 });
  const visit = async target => {
    page = target;
    await send('Page.navigate', { url: origin + target });
    if (!await until(`location.origin === ${JSON.stringify(origin)} && location.pathname === ${JSON.stringify(target)} && !!document.querySelector('#view h1')`)) report('did not open');
  };
  try {
    for (const domain of ['Page', 'Runtime', 'Log']) await send(`${domain}.enable`);
    await size(1440, 1050);
    await visit('/');
    const all = await evaluate('PanelNavigation.pagePaths'), pages = only.length ? all.filter(p => only.includes(p)) : all;
    for (const target of pages) {
      await visit(target); await delay(only.length ? 3000 : 300);
      for (const [width, height] of [[1440, 1050], [390, 844]]) {
        await size(width, height); await delay(60);
        const seen = await evaluate(`({ headings: document.querySelectorAll('#view h1').length, wide: document.documentElement.scrollWidth - innerWidth, error: document.querySelector('#view .page-error')?.textContent })`);
        if (seen?.headings !== 1) report(`${seen?.headings ?? 'no'} main headings`);
        if (seen?.wide > 1) report(`${seen.wide} px too wide at ${width} px`);
        if (seen?.error) report(seen.error.slice(0, 200));
        if (only.length) await fs.writeFile(path.join(output, `${name}-${target.slice(1).replaceAll('/', '-') || 'home'}-${width}.png`), Buffer.from((await send('Page.captureScreenshot', { format: 'png' })).result.data, 'base64'));
      }
      await size(1440, 1050);
    }
    const tools = { visit, evaluate, until, report };
    if (!only.length && options.addons === 'all') { await checkRefresh(tools); if (all.includes('/ai/local')) await checkChat(tools); }
    console.log(`${name}: ${pages.length} pages opened, ${app.addons.active.length} add-ons on.`);
    for (const [id, reason] of app.addons.failed) problems.add(`${name}: the add-on ${id} did not start: ${reason}`);
    await send('Page.navigate', { url: 'about:blank' });
  } finally {
    await new Promise(resolve => { app.server.close(resolve); app.server.closeAllConnections(); });
    await fs.rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => { });
  }
}

(async () => {
  await fs.mkdir(output, { recursive: true });
  const profile = await fs.mkdtemp(path.join(root, '.test-tmp', 'ui-browser-')), problems = new Set();
  const browser = await openBrowser(profile);
  try {
    await review('every-add-on', { addons: 'all' }, browser, problems);
    await review('new-install', { addons: [], config: {} }, browser, problems);
  } finally {
    browser.socket.close(); browser.child.kill(); await delay(700);
    await fs.rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }).catch(() => { });
  }
  for (const problem of problems) console.error(` - ${problem}`);
  if (only.length) console.log(`Pictures: ${output}`);
  console.log(problems.size ? `${problems.size} problems found.` : 'No problems found.');
  process.exit(problems.size ? 1 : 0);
})().catch(error => { console.error(error); process.exit(1); });
