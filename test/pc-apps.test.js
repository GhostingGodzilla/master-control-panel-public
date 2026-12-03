'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { PCApps, CATALOG, GROUPS, removalError } = require('../lib/pc-apps');
const { createServer } = require('../server');

const PUB = '8wekyb3d8bbwe';
const pkg = (name, extra = {}) => ({ Name: name, FullName: `${name}_1.2.3.0_x64__${PUB}`, Family: `${name}_${PUB}`, Version: '1.2.3.0', Running: 0, ...extra });

async function tempDir(t) {
  const base = path.join(__dirname, '..', '.test-tmp');
  await fs.mkdir(base, { recursive: true });
  const dir = await fs.mkdtemp(path.join(base, 'apps-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return dir;
}
// Pretend Windows: Get-AppxPackage returns `installed`; Remove-AppxPackage removes one unless it is in `fail`.
function fakeWindows(installed, fail = {}) {
  const scripts = [];
  async function powershell(script) {
    scripts.push(script);
    const removing = /Remove-AppxPackage -Package '([^']+)'/.exec(script);
    if (removing) {
      const full = removing[1];
      if (fail[full]) return { code: 1, stdout: '', stderr: `Remove-AppxPackage : Deployment failed with HRESULT: ${fail[full]}, Removal failed.\nAt line:1 char:31` };
      installed.splice(installed.findIndex(p => p.FullName === full), 1);
      return { code: 0, stdout: '', stderr: '' };
    }
    if (/Measure-Object/.test(script)) return { code: 0, stdout: JSON.stringify(installed.map(p => ({ FullName: p.FullName, Bytes: 300e6 }))), stderr: '' };
    return { code: 0, stdout: JSON.stringify(installed), stderr: '' };
  }
  return { powershell, scripts };
}
async function idle(apps) { while (apps.job || apps.sizing) { await apps.sizing; await new Promise(resolve => setImmediate(resolve)); } }

test('the catalog never offers Windows parts, codecs, Xbox sign-in or apps the user installed', () => {
  const ids = CATALOG.map(a => a.id.toLowerCase());
  const protectedIds = ['Microsoft.WindowsStore', 'Microsoft.DesktopAppInstaller', 'Microsoft.Winget.Source', 'Microsoft.StorePurchaseApp', 'Microsoft.SecHealthUI',
    'Microsoft.Windows.Photos', 'Microsoft.WindowsCalculator', 'Microsoft.WindowsTerminal', 'Microsoft.WindowsNotepad', 'Microsoft.Paint', 'Microsoft.ScreenSketch',
    'Microsoft.HEIFImageExtension', 'Microsoft.WebpImageExtension', 'Microsoft.VP9VideoExtensions', 'Microsoft.WebMediaExtensions', 'Microsoft.AVCEncoderVideoExtension', 'Microsoft.MPEG2VideoExtension',
    'Microsoft.MicrosoftEdge.Stable', 'Microsoft.OneDriveSync', 'Microsoft.GamingServices', 'Microsoft.XboxIdentityProvider', 'Microsoft.Xbox.TCUI',
    'MicrosoftCorporationII.WinAppRuntime.Main.1.8', 'MicrosoftCorporationII.WindowsSubsystemForLinux', 'Microsoft.ApplicationCompatibilityEnhancements',
    'com.flutter.mystnodes', 'Claude', 'Microsoft.VisualStudioCode', 'OpenAI.Codex', 'NVIDIACorp.NVIDIAControlPanel', 'Contoso.CommandCenter'];
  for (const id of protectedIds) assert.ok(!ids.includes(id.toLowerCase()), `${id} must never be offered`);
  assert.equal(new Set(ids).size, ids.length, 'ids are unique');
  for (const a of CATALOG) {
    assert.ok(GROUPS.some(g => g.id === a.group), `${a.id} has a known group`);
    assert.ok(a.name && a.what, `${a.id} explains itself`);
    if (a.recommended) assert.equal(a.group, 'extras', `${a.id}: only ads, promos and retired apps are preselected`);
  }
});

test('lists only catalog apps, matching names case-insensitively, with running counts and sizes', async t => {
  const dir = await tempDir(t);
  const windows = fakeWindows([pkg('Microsoft.BingNews'), pkg('microsoft.windowscommunicationsapps'), pkg('SpotifyAB.SpotifyMusic', { Running: 9 }),
    pkg('Claude'), pkg('Microsoft.WindowsStore'), pkg('Microsoft.SkypeApp', { FullName: "Microsoft.SkypeApp'; Remove-Item C:\\ -Recurse #" })]);
  const apps = new PCApps({ dataDir: dir, powershell: windows.powershell });
  let view = await apps.view();
  assert.deepEqual(view.apps.map(a => a.id), ['Microsoft.BingNews', 'microsoft.windowscommunicationsapps', 'SpotifyAB.SpotifyMusic']);
  assert.equal(view.apps.find(a => a.id === 'SpotifyAB.SpotifyMusic').running, 9);
  await idle(apps);
  view = await apps.view();
  assert.ok(view.apps.every(a => a.bytes === 300e6));
  assert.ok(!windows.scripts.some(s => /Remove-Item/.test(s)), 'odd package names from Windows never reach a script');
});

test('removes only chosen catalog apps, one at a time, and keeps a reinstall list', async t => {
  const dir = await tempDir(t);
  const installed = [pkg('Microsoft.BingNews'), pkg('Microsoft.SkypeApp'), pkg('Microsoft.GamingApp')];
  const windows = fakeWindows(installed, { [`Microsoft.GamingApp_1.2.3.0_x64__${PUB}`]: '0x80073D02' });
  const opened = [];
  const apps = new PCApps({ dataDir: dir, powershell: windows.powershell, openUrl: async url => { opened.push(url); } });
  await assert.rejects(apps.act({ action: 'remove', ids: ['Microsoft.WindowsStore'] }), /Only apps on this list/);
  await assert.rejects(apps.act({ action: 'remove', ids: ['microsoft.bingnews'] }), /Only apps on this list/);
  await assert.rejects(apps.act({ action: 'remove', ids: [] }), /Choose the apps/);
  await assert.rejects(apps.act({ action: 'uninstall-everything' }), /Unknown app action/);

  const started = await apps.act({ action: 'remove', ids: ['Microsoft.SkypeApp', 'Microsoft.BingNews', 'Microsoft.GamingApp'] });
  assert.match(started.message, /Removing 3 apps/);
  await assert.rejects(apps.act({ action: 'remove', ids: ['Microsoft.BingNews'] }), /already being removed/);
  await idle(apps);

  const removals = windows.scripts.filter(s => /Remove-AppxPackage/.test(s));
  assert.deepEqual(removals.map(s => /-Package '([^_]+)_/.exec(s)[1]), ['Microsoft.BingNews', 'Microsoft.SkypeApp', 'Microsoft.GamingApp'], 'catalog order, one per call');
  const view = await apps.view();
  assert.equal(view.last.removed, 2);
  assert.equal(view.last.failed, 1);
  assert.equal(view.last.results.find(r => r.id === 'Microsoft.GamingApp').message, 'The app is in use. Close it and try again.');
  assert.deepEqual(view.apps.map(a => a.id), ['Microsoft.GamingApp']);
  assert.deepEqual(view.removed.map(r => r.id).sort(), ['Microsoft.BingNews', 'Microsoft.SkypeApp']);

  const saved = JSON.parse(await fs.readFile(path.join(dir, 'pc-apps.json'), 'utf8'));
  assert.equal(saved.removed.find(r => r.id === 'Microsoft.SkypeApp').family, `Microsoft.SkypeApp_${PUB}`);
  assert.match((await apps.act({ action: 'reinstall', id: 'Microsoft.SkypeApp' })).message, /Microsoft Store/);
  assert.deepEqual(opened, [`ms-windows-store://pdp/?PFN=Microsoft.SkypeApp_${PUB}`]);
  await assert.rejects(apps.act({ action: 'reinstall', id: 'Microsoft.WindowsStore' }), /not in the removed list/);

  // A Windows update brings one back: it is listed again and marked.
  installed.push(pkg('Microsoft.BingNews'));
  await apps.act({ action: 'refresh' });
  const again = await apps.view();
  assert.equal(again.apps.find(a => a.id === 'Microsoft.BingNews').cameBack, true);
  assert.deepEqual(again.removed.map(r => r.id), ['Microsoft.SkypeApp']);
});

test('removal errors are turned into plain sentences', () => {
  assert.equal(removalError('Remove-AppxPackage : Deployment failed with HRESULT: 0x80073CFA, Removal failed.'), 'Windows will not let this app be removed on this PC.');
  assert.equal(removalError('Remove-AppxPackage : Something odd happened.\nAt line:1 char:31\n+ CategoryInfo : x'), 'Something odd happened.');
  assert.equal(removalError(''), 'Windows did not remove it.');
});

test('simultaneous removal requests only start one scan and removal job', async t => {
  const dir = await tempDir(t);
  let finishScan, finishRemoval;
  let removalCalls = 0;
  const apps = new PCApps({ dataDir: dir, powershell: async script => {
    if (/Remove-AppxPackage/.test(script)) { removalCalls++; return new Promise(resolve => { finishRemoval = () => resolve({ code: 0, stdout: '', stderr: '' }); }); }
    if (/Measure-Object/.test(script)) return { code: 0, stdout: '[]', stderr: '' };
    return new Promise(resolve => { finishScan = () => resolve({ code: 0, stdout: JSON.stringify([pkg('Microsoft.BingNews')]), stderr: '' }); });
  } });
  await apps.ready;
  const first = apps.act({ action: 'remove', ids: ['Microsoft.BingNews'] });
  const second = apps.act({ action: 'remove', ids: ['Microsoft.BingNews'] });
  const secondBlocked = assert.rejects(second, { status: 409 });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(apps.preparing, true);
  finishScan();
  await first;
  await secondBlocked;
  assert.equal(apps.preparing, false);
  assert.equal(removalCalls, 1);
  finishRemoval();
  await apps.removalPromise;
  // Finish the refresh started after removal so no fixture work leaks into cleanup.
  finishScan();
  await apps.scanning;
});

test('a rejected Windows removal is reported as a failure without a rejected background job', async t => {
  const dir = await tempDir(t);
  const windows = fakeWindows([pkg('Microsoft.BingNews')]);
  const apps = new PCApps({ dataDir: dir, powershell: async script => {
    if (/Remove-AppxPackage/.test(script)) throw new Error('Windows connection closed.');
    return windows.powershell(script);
  } });
  await apps.act({ action: 'remove', ids: ['Microsoft.BingNews'] });
  await apps.removalPromise;
  await apps.scanning;
  assert.equal(apps.job, null);
  assert.equal(apps.last.failed, 1);
  assert.equal(apps.last.results[0].message, 'Windows connection closed.');
});

test('app routes are local-only and the panel will not stop mid-removal', async t => {
  const dir = await tempDir(t);
  const windows = fakeWindows([pkg('Microsoft.BingNews')]);
  let release;
  const slow = async script => /Remove-AppxPackage/.test(script) ? new Promise(resolve => { release = () => resolve({ code: 0, stdout: '', stderr: '' }); }) : windows.powershell(script);
  const pcApps = new PCApps({ dataDir: dir, powershell: slow });
  const config = { base: dir, workspaces: [], services: [], logs: [], projects: [], places: [] };
  const app = await createServer({ addons: [], config, dataDir: path.join(dir, 'data'), pcApps, open: async () => { } });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { release?.(); app.server.close(resolve); app.server.closeAllConnections(); }));
  const origin = `http://127.0.0.1:${app.server.address().port}`;
  const post = (route, body, headers = { Origin: origin }) => fetch(`${origin}${route}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });

  const view = await (await fetch(`${origin}/api/pc/apps`)).json();
  assert.deepEqual(view.apps.map(a => a.name), ['Microsoft News']);
  assert.equal((await fetch(`${origin}/pc-apps.js`)).status, 200);
  assert.equal((await post('/api/pc/apps', { action: 'remove', ids: ['Microsoft.BingNews'] }, {})).status, 403, 'other sites cannot remove apps');
  assert.equal((await post('/api/pc/apps', { action: 'remove', ids: ['Microsoft.BingNews'] })).status, 200);
  assert.equal((await post('/api/shutdown', {})).status, 409);
  release();
  await idle(pcApps);
  assert.equal((await (await fetch(`${origin}/api/pc/apps`)).json()).last.removed, 1);
});
