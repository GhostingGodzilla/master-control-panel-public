'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const vm = require('node:vm');
const navigation = require('../public/navigation');

const ADDONS = [
  { id: 'games', name: 'Games', icon: 'G', order: 50, workspace: { label: 'GAMES', description: 'Game servers.', sections: [{ id: 'services', label: 'Services', description: '', icon: 'SV' }, { id: 'server', label: 'Server console', description: '', icon: 'SC' }] }, pages: [], everyWorkspace: [] },
  { id: 'notes', name: 'Notes', icon: 'N', order: 220, workspace: null, pages: [{ path: '/notes', title: 'Notes', tab: 'All' }, { path: '/notes/old', title: 'Old notes' }], everyWorkspace: [{ id: 'ideas', label: 'Ideas', description: '', icon: 'ID' }] }
];
const { WORKSPACES, NAV, TABS, resolveRoute, pagePaths, has } = navigation.build(ADDONS);

test('workspace sections always return to their workspace and workspace roots return home', () => {
  assert.deepEqual(WORKSPACES.map(w => w.sections.map(s => s.id)), [['overview', 'services', 'server', 'projects', 'logs', 'ideas']]);
  for (const workspace of WORKSPACES) {
    const overview = resolveRoute(`/${workspace.id}`);
    assert.equal(overview.workspace, workspace);
    assert.equal(overview.section, 'overview');
    assert.equal(overview.title, workspace.name);
    assert.deepEqual([overview.parentPath, overview.parentLabel], ['/', 'Overview']);
    for (const section of workspace.sections.filter(s => s.id !== 'overview')) {
      const route = resolveRoute(section.path);
      assert.equal(route.workspace, workspace);
      assert.deepEqual([route.section, route.title, route.parentPath, route.parentLabel], [section.id, section.label, `/${workspace.id}`, workspace.name]);
    }
  }
  assert.equal(resolveRoute('/').parentPath, null);
  assert.equal(resolveRoute('/repos').parentPath, '/');
});

test('the pages of an add-on go back to its first page and share its tabs', () => {
  assert.deepEqual([resolveRoute('/notes').section, resolveRoute('/notes').addon, resolveRoute('/notes').page, resolveRoute('/notes').parentPath], ['addon', 'notes', 'home', '/']);
  assert.deepEqual([resolveRoute('/notes/old').page, resolveRoute('/notes/old').parentPath, resolveRoute('/notes/old').parentLabel], ['old', '/notes', 'Notes']);
  assert.deepEqual(TABS.notes.map(t => [t.path, t.label]), [['/notes', 'All'], ['/notes/old', 'Old notes']]);
  assert.deepEqual(NAV.filter(n => n.addon).map(n => n.path), ['/games', '/notes']);
  assert.ok(NAV.findIndex(n => n.path === '/games') < NAV.findIndex(n => n.path === '/pc') && NAV.findIndex(n => n.path === '/notes') > NAV.findIndex(n => n.path === '/pc'), 'the menu follows "order"');
});

test('an add-on cannot take over a page of the panel', () => {
  const taken = navigation.build([{ id: 'evil', name: 'Evil', icon: 'E', pages: [{ path: '/settings', title: 'Not settings' }] }]);
  assert.equal(taken.resolveRoute('/settings').section, 'settings');
});

test('route catalog rejects unknown, malformed and inherited property names', () => {
  for (const route of ['/games/anything', '/games/server/more', '/games/', '/Games', '/games/../server', '/rust', '/games/services?tab=logs', 'constructor', '__proto__', null]) {
    assert.equal(resolveRoute(route), null, `${route} must not resolve as an application page`);
  }
  assert.equal(new Set(pagePaths).size, pagePaths.length);
  assert.ok(has('/games/server') && !navigation.has('/games'), 'without add-ons only the panel’s own pages exist');
});

test('browser route catalog matches the server catalog without requiring Node globals', async () => {
  const source = await fs.readFile(path.join(__dirname, '..', 'public', 'navigation.js'), 'utf8');
  const context = { window: { PANEL_ADDONS: structuredClone(ADDONS) } };
  vm.runInNewContext(source, context);
  const browser = context.window.PanelNavigation;
  assert.deepEqual(Array.from(browser.pagePaths), [...pagePaths]);
  assert.equal(browser.resolveRoute('/games/server').parentPath, '/games');
  assert.equal(browser.resolveRoute('/unknown'), null);
});

test('My PC sections have refreshable routes and return to My PC', () => {
  for (const section of ['updates', 'backups', 'apps', 'performance', 'stability', 'network', 'disk']) {
    const route = resolveRoute(`/pc/${section}`);
    assert.deepEqual([route.section, route.pcSection, route.parentPath, route.parentLabel], ['pc', section, '/pc', 'My PC']);
  }
  assert.equal(resolveRoute('/pc').parentPath, '/');
});
