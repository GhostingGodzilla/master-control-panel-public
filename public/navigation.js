'use strict';
// One route catalog for the browser and server, including refreshable workspace pages. The panel's own
// pages are listed here; add-ons bring theirs in addon.json (the server sends the running ones to the
// browser as window.PANEL_ADDONS, in /addons.js).
(function (root, factory) {
  const build = factory();
  if (typeof module === 'object' && module.exports) module.exports = { build, ...build([]) };
  else root.PanelNavigation = build(root.PANEL_ADDONS || []);
})(typeof window !== 'undefined' ? window : globalThis, function () {
  const freeze = value => { if (value && typeof value === 'object' && !Object.isFrozen(value)) { Object.freeze(value); Object.values(value).forEach(freeze); } return value; };
  const PC = [['updates', 'Updates'], ['history', 'Update history'], ['notifications', 'Notifications'], ['system', 'Resources & startup'], ['backups', 'Backups'], ['apps', 'App cleanup'], ['hardware', 'Hardware'],
    ['performance', 'Performance'], ['stability', 'Stability & security'], ['network', 'Network'], ['disk', 'Disk space']];
  // [section, title, sidebar name, sidebar icon, sidebar position]
  const CORE = [
    ['daily', 'Daily Hub', 'Daily Hub', 'DAY', 10], ['pc', 'My PC', 'My PC', 'PC', 200], ['turbo', 'Turbo'],
    ['repos', 'GitLab & repos', 'GitLab & repos', 'GL', 300], ['alerts', 'Alerts', 'Alerts', '!', 310], ['schedule', 'Scheduled tasks', 'Scheduled tasks', 'SC', 320], ['activity', 'Activity', 'Activity', 'AC', 330],
    ['log-search', 'Log search', 'Log search', 'LS', 340], ['settings', 'Settings & add-ons', 'Settings', 'SET', 350]
  ];

  return function build(addons) {
    const everyWorkspace = addons.flatMap(a => a.everyWorkspace || []);
    const common = [
      { id: 'projects', label: 'Projects', description: 'Project folders, documentation and repository links.', icon: 'PR' },
      { id: 'logs', label: 'Logs', description: 'Read live logs and investigate errors.', icon: 'LG' },
      ...everyWorkspace
    ];
    const WORKSPACES = addons.filter(a => a.workspace).map(a => ({
      id: a.id, name: a.name, icon: a.icon, label: a.workspace.label, description: a.workspace.description,
      sections: [{ id: 'overview', label: 'Overview', description: 'Workspace status and quick access to your tools.', icon: 'OV' }, ...a.workspace.sections, ...common]
        .map(section => ({ ...section, path: section.id === 'overview' ? `/${a.id}` : `/${a.id}/${section.id}` }))
    }));

    const routes = new Map();
    const add = route => { if (!routes.has(route.path)) routes.set(route.path, { workspace: null, parentPath: '/', parentLabel: 'Overview', ...route }); };
    add({ path: '/', title: 'Overview', section: 'overview', parentPath: null, parentLabel: null });
    for (const [section, title] of CORE) add({ path: `/${section}`, title, section });
    for (const [pcSection, title] of PC) add({ path: `/pc/${pcSection}`, title, section: 'pc', pcSection, parentPath: '/pc', parentLabel: 'My PC' });
    for (const workspace of WORKSPACES) for (const section of workspace.sections) {
      const isOverview = section.id === 'overview';
      add({ path: section.path, title: isOverview ? workspace.name : section.label, workspace, section: section.id, parentPath: isOverview ? '/' : `/${workspace.id}`, parentLabel: isOverview ? 'Overview' : workspace.name });
    }
    // An add-on's first page is its home; the others go back to it. page: the part of the path after it.
    const tabs = {};
    for (const a of addons) {
      const [home] = a.pages || [];
      for (const page of a.pages || []) add({ path: page.path, title: page.title, section: 'addon', addon: a.id, page: page === home ? 'home' : page.path.replace(`${home.path}/`, ''), ...(page === home ? {} : { parentPath: home.path, parentLabel: home.title }) });
      if ((a.pages || []).some(p => p.tab)) tabs[a.id] = a.pages.map(p => ({ path: p.path, label: p.tab || p.title }));
    }

    const NAV = [
      { path: '/', name: 'Overview', icon: '⌂', order: 0 },
      ...CORE.filter(([, , name]) => name).map(([section, , name, icon, order]) => ({ path: `/${section}`, name, icon, order, ...(section === 'alerts' ? { count: true } : {}) })),
      ...addons.filter(a => a.workspace || a.pages?.length).map(a => ({ path: a.workspace ? `/${a.id}` : a.pages[0].path, name: a.name, icon: a.icon, order: a.order ?? 150, addon: a.id }))
    ].sort((a, b) => a.order - b.order);

    for (const route of routes.values()) freeze(route);
    return freeze({ WORKSPACES, NAV, TABS: tabs, pagePaths: [...routes.keys()], has: path => routes.has(path), resolveRoute: path => routes.get(path) || null });
  };
});
