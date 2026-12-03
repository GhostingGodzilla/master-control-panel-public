'use strict';
// Settings: add-ons, the projects folder, appearance, and a backup of the panel's own data.
(() => {
  const { h, api, post, toast, header, pageLink, confirmBox, currentTheme, applyTheme, openTarget, restartPanel } = window.PanelHost;
  const card = (title, text, ...rest) => h('section', { class: 'settings-card' }, h('h2', {}, title), text ? h('p', {}, text) : null, ...rest);

  function addonsCard() {
    const list = h('div', { class: 'addon-list' }, h('p', { class: 'loading-state', role: 'status' }, 'Looking in the addons folder…'));
    const restart = h('button', { class: 'btn primary', type: 'button' }, 'Restart panel'), note = h('span', { class: 'hint', role: 'status' });
    const open = new Set();   // settings left open survive a redraw
    async function act(body) {
      try { const view = await post('/api/addons', body); toast(view.message); draw(view); } catch (error) { toast(error.message, 'error'); load(); }
    }
    function row(a) {
      if (a.error && !a.on) return h('article', { class: 'addon' }, h('div', { class: 'addon-head' }, h('h3', {}, a.name), h('span', { class: 'badge off' }, 'Cannot be used')), h('p', {}, a.error));
      const toggle = h('input', { type: 'checkbox', checked: a.on, 'aria-label': `Use ${a.name}`, onchange: () => { toggle.disabled = true; act({ action: toggle.checked ? 'on' : 'off', id: a.id }); } });
      const state = a.error ? ['off', 'Could not start'] : a.on !== a.running ? ['warn', a.on ? 'Starts after a restart' : 'Stops after a restart'] : a.on ? ['on', 'On'] : a.found ? ['warn', 'Found on this PC'] : ['', 'Off'];
      const fields = a.settings.map(s => ({ s, input: h('input', { type: 'text', value: s.value, placeholder: s.default || 'Found automatically', spellcheck: 'false', autocomplete: 'off' }) }));
      const settings = fields.length ? h('details', { class: 'addon-settings', open: open.has(a.id), ontoggle: event => { if (event.target.open) open.add(a.id); else open.delete(a.id); } }, h('summary', {}, 'Settings'),
        h('form', { onsubmit: event => { event.preventDefault(); act({ action: 'settings', id: a.id, values: Object.fromEntries(fields.map(f => [f.s.key, f.input.value])) }); } },
          fields.map(f => h('label', {}, h('span', {}, f.s.label), f.input, f.s.hint ? h('small', { class: 'hint' }, f.s.hint) : null)), h('button', { class: 'btn small', type: 'submit' }, 'Save'))) : null;
      return h('article', { class: 'addon', 'data-addon': a.id },
        h('div', { class: 'addon-head' }, h('label', { class: 'check' }, toggle, h('span', { class: 'nav-icon', 'aria-hidden': 'true' }, a.icon), h('h3', {}, a.name)), h('span', { class: `badge ${state[0]}` }, state[1])),
        h('p', {}, a.description), a.error ? h('p', { class: 'c-red' }, a.error) : null, a.needs ? h('p', { class: 'hint' }, `Needs: ${a.needs}`) : null, settings,
        a.running && a.path ? pageLink(a.path, `Open ${a.name} →`) : null);
    }
    function draw(view) {
      list.replaceChildren(...(view.addons.length ? view.addons.map(row) : [h('p', { class: 'empty' }, 'The addons folder is empty.')]));
      restart.className = `btn ${view.restart ? 'primary' : 'quiet'}`;
      note.textContent = view.restart ? 'Restart the panel to apply your changes. Servers and websites keep running.' : '';
    }
    const load = () => api('/api/addons').then(draw, error => list.replaceChildren(h('p', { class: 'page-error', role: 'status' }, error.message)));
    restart.addEventListener('click', async () => {
      restart.disabled = true; note.textContent = 'Restarting…';
      try { await restartPanel(); } catch (error) { note.textContent = error.message; toast(error.message, 'error'); restart.disabled = false; }
    });
    load();
    return h('section', { class: 'settings-card wide', id: 'addons' }, h('h2', {}, 'Add-ons'),
      h('p', {}, 'Optional parts of the panel. Switch on the ones you want; the others are not loaded at all.'), list,
      h('div', { class: 'row' }, restart, h('button', { class: 'btn quiet', type: 'button', onclick: () => openTarget('panel:addons', 'folder') }, 'Open addons folder'), note),
      h('p', { class: 'hint' }, 'To install another add-on, copy its folder into the addons folder. An add-on is a program that runs with your Windows account’s rights, so only install ones you trust.'));
  }

  function projectsCard() {
    const input = h('input', { type: 'text', 'aria-label': 'Projects folder', spellcheck: 'false', autocomplete: 'off', placeholder: 'C:\\Users\\You\\Projects' });
    const note = h('p', { class: 'hint', role: 'status' }), choices = h('div', { class: 'row' }), save = h('button', { class: 'btn', type: 'submit' }, 'Save');
    function draw(view) {
      input.value = view.projectsFolder; input.disabled = save.disabled = view.source === 'projects.json';
      note.textContent = { 'projects.json': 'Set by “base” in projects.json.', chosen: 'Chosen by you. Empty the box to let the panel look for it again.', found: 'Found automatically. Enter another folder to change it.', none: 'No folder with git repos was found in the usual places. Enter yours, or leave it empty.' }[view.source];
      if (view.source === 'chosen' && !view.exists) note.textContent = 'This folder does not exist any more. Choose another one.';
      choices.replaceChildren(...view.suggestions.filter(f => f !== view.projectsFolder).map(folder => h('button', { class: 'btn small quiet', type: 'button', onclick: () => set(folder) }, folder)));
    }
    async function set(folder) { try { const view = await post('/api/setup', { action: 'projects-folder', folder }); toast(view.message); draw(view); } catch (error) { toast(error.message, 'error'); } }
    api('/api/setup').then(draw, error => { note.textContent = error.message; });
    return card('Projects folder', 'Git repos in this folder are listed on GitLab & repos.', h('form', { class: 'row', onsubmit: event => { event.preventDefault(); set(input.value); } }, input, save), note, choices);
  }

  function appearanceCard() {
    const dark = h('button', { class: 'btn', type: 'button' }, h('span', { class: 'theme-swatch dark', 'aria-hidden': 'true' }), 'Dark');
    const light = h('button', { class: 'btn', type: 'button' }, h('span', { class: 'theme-swatch light', 'aria-hidden': 'true' }), 'Light');
    const note = h('p', { class: 'hint', role: 'status' });
    const draw = () => {
      const theme = currentTheme();
      dark.className = `btn${theme === 'dark' ? ' primary' : ''}`; light.className = `btn${theme === 'light' ? ' primary' : ''}`;
      note.textContent = `Current theme: ${theme}. Saved for this PC and remembered in this browser.`;
    };
    dark.addEventListener('click', () => { applyTheme('dark', true); draw(); });
    light.addEventListener('click', () => { applyTheme('light', true); draw(); });
    draw();
    return { draw, el: card('Appearance', 'Choose how the panel looks. The dark theme is the default.', h('div', { class: 'theme-choice' }, dark, light), note) };
  }

  function backupCard(redrawTheme) {
    const exportButton = h('button', { class: 'btn primary', type: 'button' }, 'Export panel data');
    exportButton.addEventListener('click', () => {
      const a = h('a', { href: '/api/panel-data', download: '' });
      document.body.append(a); a.click(); a.remove();
      toast('Downloading a backup of the panel data.');
    });
    const file = h('input', { type: 'file', accept: 'application/json,.json', hidden: true }), restore = h('button', { class: 'btn', type: 'button' }, 'Restore from backup…'), note = h('p', { class: 'hint', role: 'status' });
    restore.addEventListener('click', () => file.click());
    file.addEventListener('change', async () => {
      const chosen = file.files?.[0];
      file.value = '';
      if (!chosen) return;
      let payload;
      try { payload = JSON.parse(await chosen.text()); } catch { note.textContent = 'That file is not valid JSON.'; return; }
      if (!payload || typeof payload !== 'object' || !payload.files) { note.textContent = 'That file is not a panel backup.'; return; }
      const names = Object.keys(payload.files);
      const ok = await confirmBox('Restore this backup?', [
        `This replaces ${names.length} data file${names.length === 1 ? '' : 's'} with the contents of ${chosen.name}.`,
        'A copy of what is replaced is written to .mcp-data first, so it can be undone by hand.',
        'The panel pauses its background monitors while restoring. Restart the panel afterwards to load the restored data and resume monitoring.'
      ], 'Restore', 'primary');
      if (!ok) { note.textContent = 'Restore cancelled.'; return; }
      restore.disabled = true; note.textContent = 'Restoring…';
      try {
        const result = await post('/api/panel-data', payload);
        note.textContent = result.message; toast(result.message);
        const settings = await api('/api/settings').catch(() => null);
        if (settings?.theme) { applyTheme(settings.theme, false); redrawTheme(); }
      } catch (error) { note.textContent = error.message; toast(error.message, 'error'); }
      finally { restore.disabled = false; }
    });
    return card('Backup & restore', 'Export every data file the panel keeps in .mcp-data (activity, history, settings and saved state) as one JSON file. Restore puts a backup back.',
      h('div', { class: 'row' }, exportButton, restore, file),
      h('p', { class: 'hint' }, 'Running services, logs and the choice of add-ons are never part of a backup. A restore writes a safety copy of what it replaces first, pauses the panel’s background monitors, and needs a restart to load the restored data.'), note);
  }

  window.settingsView = function (view) {
    const appearance = appearanceCard();
    view.append(header('PANEL SETTINGS', 'Settings & add-ons', 'Choose what the panel includes, where your projects are, and how it looks.'),
      h('div', { class: 'settings-grid' }, addonsCard(), projectsCard(), appearance.el, backupCard(appearance.draw)));
    return () => { };
  };
})();
