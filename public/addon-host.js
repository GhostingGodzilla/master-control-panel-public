'use strict';
// Where an add-on's page script says what it adds to the panel. docs/ADDONS.md lists the hooks.
(() => {
  const registered = new Map();
  window.PanelAddons = {
    register(id, hooks) { registered.set(id, { ...registered.get(id), ...hooks, pages: { ...registered.get(id)?.pages, ...hooks.pages } }); },
    get: id => registered.get(id) || {},
    ids: () => [...registered.keys()]
  };
})();
