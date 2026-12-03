'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { Addons, readAddons, findPath } = require('../lib/addons');
const { Setup, readConfig, mergeConfig } = require('../lib/setup');
const { checkDriver, findProduct } = require('../lib/gpu-driver');
const { PanelData } = require('../lib/panel-data');
const { createServer } = require('../server');

async function tempDir(t) {
  const base = path.join(__dirname, '..', '.test-tmp');
  await fs.mkdir(base, { recursive: true });
  const dir = await fs.mkdtemp(path.join(base, 'addons-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}
async function addon(root, id, manifest, files = {}) {
  await fs.mkdir(path.join(root, id, 'public'), { recursive: true });
  await fs.writeFile(path.join(root, id, 'addon.json'), JSON.stringify({ id, name: id, ...manifest }));
  for (const [name, text] of Object.entries(files)) await fs.writeFile(path.join(root, id, name), text);
}
async function panel(t, options) {
  const app = await createServer({ open: async () => { }, notify: () => { }, ...options });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { app.server.close(resolve); app.server.closeAllConnections(); }));
  const origin = `http://127.0.0.1:${app.server.address().port}`;
  return { ...app, origin, get: route => fetch(origin + route), post: (route, body) => fetch(origin + route, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) };
}

test('every add-on in this folder has a valid manifest and the files it lists', async () => {
  for (const a of readAddons(path.join(__dirname, '..', 'addons'))) {
    assert.equal(a.error, null, a.id);
    for (const file of [...a.manifest.scripts, ...a.manifest.styles]) await fs.access(path.join(a.dir, 'public', file));
  }
});

test('a fresh install without projects.json or add-ons works and adds nothing', async t => {
  const dir = await tempDir(t), app = await panel(t, { config: {}, addons: [], dataDir: path.join(dir, 'data'), setup: new Setup({ root: dir, dataDir: path.join(dir, 'data'), home: dir, places: [] }) });
  const overview = await (await app.get('/api/overview')).json();
  assert.deepEqual([overview.workspaces, overview.services, overview.welcome], [[], [], true]);
  assert.equal((await (await app.get('/api/repos')).json()).source, 'none');
  for (const route of ['/', '/pc', '/settings', '/repos']) assert.equal((await app.get(route)).status, 200, route);
  for (const route of ['/rust', '/api/websites', '/addons/rust/rust.js']) assert.equal((await app.get(route)).status, 404, route);
  assert.equal(await (await app.get('/addons.js')).text(), 'window.PANEL_ADDONS = [];');
  assert.deepEqual((await (await app.get('/api/alerts')).json()).alerts, []);
});

test('only add-ons that are on are loaded; one that fails is reported and the panel still starts', async t => {
  const dir = await tempDir(t), addons = path.join(dir, 'addons');
  await addon(addons, 'hello', { pages: [{ path: '/hello', title: 'Hello' }], scripts: ['hello.js'], settings: [{ key: 'greeting', label: 'Greeting', default: 'Hi' }] }, {
    'index.js': "exports.create = ({ settings, logged }) => ({ get: { '/api/hello': () => ({ text: settings.greeting }) }, post: { '/api/hello': ({ body }) => logged({ message: `Said ${body.word}` }, '/hello') }, busy: () => null });", 'public/hello.js': '//' });
  await addon(addons, 'broken', {}, { 'index.js': "throw new Error('no luck');" });
  await addon(addons, 'silent', {}, { 'index.js': "global.silentLoaded = true;" });
  await fs.mkdir(path.join(addons, 'notes')); // no addon.json
  const error = console.error; console.error = () => { }; t.after(() => { console.error = error; });
  const app = await panel(t, { config: { addons: ['hello', 'broken'] }, addonsDir: addons, dataDir: path.join(dir, 'data') });
  assert.deepEqual(await (await app.get('/api/hello')).json(), { text: 'Hi' });
  assert.equal((await app.post('/api/hello', { word: 'hey' })).status, 200);
  assert.deepEqual((await (await app.get('/api/activity?source=hello')).json()).entries.map(e => [e.text, e.link]), [['Said hey', '/hello']]);
  const html = await (await app.get('/hello')).text(), nonce = /script nonce="([^"]+)" src="\/addons\/hello\/hello\.js"/.exec(html);
  assert.ok(nonce && html.indexOf('/app.js') < nonce.index, 'add-on scripts load after the panel’s own, with its nonce');
  assert.equal(global.silentLoaded, undefined, 'an add-on that is off never runs');
  assert.match((await (await app.get('/api/alerts')).json()).alerts[0].detail, /no luck/);

  const view = await (await app.get('/api/addons')).json();
  assert.deepEqual(view.addons.map(a => [a.id, a.on, a.running]).sort(), [['broken', true, false], ['hello', true, true], ['notes', false, false], ['silent', false, false]]);
  const changed = await (await app.post('/api/addons', { action: 'on', id: 'silent' })).json();
  assert.equal(changed.restart, true);
  assert.equal((await app.post('/api/addons', { action: 'on', id: '../lib' })).status, 404);
  assert.equal((await app.post('/api/addons', { action: 'settings', id: 'hello', values: { greeting: 'Hello there', other: 'x' } })).status, 200);
  const next = new Addons({ dir: addons, dataDir: path.join(dir, 'data'), defaults: [] });
  assert.deepEqual(next.active.map(a => a.id).sort(), ['broken', 'hello', 'silent'], 'the choice made in Settings wins after a restart');
  assert.deepEqual(next.settingsFor(next.installed.find(a => a.id === 'hello').manifest), { greeting: 'Hello there' });
});

test('a manifest cannot reach outside its folder or use another id', async t => {
  const dir = await tempDir(t);
  await addon(dir, 'sneaky', { scripts: ['../../server.js', 'ok.js'], data: ['../projects.json', 'sneaky.json'] });
  await addon(dir, 'other', { id: 'sneaky' });
  const [other, sneaky] = readAddons(dir).sort((a, b) => a.id.localeCompare(b.id));
  assert.deepEqual([sneaky.manifest.scripts, sneaky.manifest.data], [['ok.js'], ['sneaky.json']]);
  assert.match(other.error, /folder is called "other"/);
});

test('a data backup never carries the choice of add-ons or folders', async t => {
  const dir = await tempDir(t);
  for (const name of ['addons.json', 'setup.json', 'mine.json']) await fs.writeFile(path.join(dir, name), '{}');
  const data = new PanelData({ dataDir: dir, files: ['mine.json', 'addons.json', 'setup.json'] });
  assert.deepEqual(Object.keys((await data.export()).files), ['mine.json']);
  await assert.rejects(data.restore({ files: { 'addons.json': { enabled: ['evil'] } } }), { status: 400 });
});

test('the projects folder: projects.json, then the choice in Settings, then what is found', async t => {
  const dir = await tempDir(t), found = path.join(dir, 'code'), chosen = path.join(dir, 'mine');
  await fs.mkdir(path.join(found, 'app', '.git'), { recursive: true }); await fs.mkdir(chosen);
  const make = config => new Setup({ root: path.join(dir, 'panel'), dataDir: dir, home: dir, config, places: [path.join(dir, 'missing'), found] });
  const setup = make({});
  assert.deepEqual(setup.projects(), { folder: found, source: 'found' });
  await assert.rejects(setup.act({ action: 'projects-folder', folder: 'relative' }), { status: 400 });
  await assert.rejects(setup.act({ action: 'projects-folder', folder: 'C:\\' }), { status: 400 });
  await setup.act({ action: 'projects-folder', folder: `"${chosen}"` });
  assert.deepEqual(make({}).projects(), { folder: chosen, source: 'chosen' });
  assert.equal(make({ base: '..' }).projects().source, 'projects.json');
  assert.deepEqual(await readConfig(dir), {}, 'projects.json is optional');
  assert.deepEqual(mergeConfig({ services: [{ id: 'a', mine: true }] }, { services: [{ id: 'a' }, { id: 'b' }] }).services, [{ id: 'a', mine: true }, { id: 'b' }]);
  assert.equal(findPath('?:/thing', p => p === 'F:/thing'), 'F:/thing');
});

test('driver check: any GeForce card is looked up; AMD and Intel get their download page', async () => {
  const xml = '<LookupValue ParentID="101">\n<Name>GeForce GTX 1060</Name>\n<Value>817</Value></LookupValue><LookupValue ParentID="120"><Name>NVIDIA TITAN RTX</Name><Value>9</Value></LookupValue>';
  assert.deepEqual(findProduct(xml, 'NVIDIA GeForce GTX 1060'), { series: '101', product: '817' });
  assert.deepEqual(findProduct(xml, 'TITAN RTX'), { series: '120', product: '9' });
  const urls = [], fetcher = async url => { urls.push(url); return { ok: true, text: async () => xml, json: async () => ({ IDS: [{ downloadInfo: { Version: '600.10' } }] }) }; };
  const smi = { name: 'NVIDIA GeForce GTX 1060', driver: '600.09' };
  const result = await checkDriver({ smi, fetch: fetcher, release: '10.0.19045' });
  assert.deepEqual([result.available, result.updateAvailable, result.vendor], ['600.10', true, 'NVIDIA']);
  assert.match(urls[1], /psid=101&pfid=817&osID=57&/);
  const unknown = await checkDriver({ smi: { name: 'NVIDIA GeForce RTX 9999', driver: '1.0' }, fetch: fetcher });
  assert.equal(unknown.available, undefined); assert.match(unknown.note, /does not name this card/);
  const laptop = await checkDriver({ smi: null, powershell: async () => ({ stdout: JSON.stringify([{ name: 'Intel(R) UHD Graphics', driver: '31.0.1' }, { name: 'AMD Radeon RX 6700S', driver: '32.0.2' }]) }) });
  assert.deepEqual([laptop.vendor, laptop.installed], ['AMD', '32.0.2']); assert.match(laptop.url, /^https:\/\/www\.amd\.com\//);
  assert.match((await checkDriver({ smi: null, powershell: async () => ({ stdout: '' }) })).note, /No NVIDIA, AMD or Intel/);
});
