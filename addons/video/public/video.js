'use strict';
// One view for every Video Manager page; the panel draws the tabs.
(() => {
  const page = section => (view, route) => window.videoManagerView(view, { section, title: route.title });
  const ids = (window.PANEL_ADDONS || []).find(a => a.id === 'video').pages.slice(1).map(p => p.path.split('/').pop());
  window.PanelAddons.register('video', { pages: { home: page('dashboard'), ...Object.fromEntries(ids.map(id => [id, page(id)])) } });
})();
