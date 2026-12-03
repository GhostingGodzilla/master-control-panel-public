'use strict';
// "Remove pre-installed apps" on My PC. The server only accepts app ids from its own list, so this
// page can never name a program, path or package of its own. Groups are dropdowns to keep it short.
(() => {
  function h(tag, props, ...children) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(props || {})) {
      if (value == null || value === false) continue;
      if (key === 'class') node.className = value;
      else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
      else if (value === true) node.setAttribute(key, '');
      else node.setAttribute(key, value);
    }
    for (const child of children.flat(Infinity)) if (child != null && child !== false) node.append(child instanceof Node ? child : String(child));
    return node;
  }
  async function request(route, body) {
    const r = await fetch(route, body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const d = await r.json().catch(() => ({})); if (!r.ok) throw new Error(d.error || `Request failed (${r.status}).`); return d;
  }
  const size = n => !Number.isFinite(n) || n <= 0 ? '' : n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : `${Math.max(1, Math.round(n / 1e6))} MB`;
  const total = apps => apps.reduce((sum, a) => sum + (a.bytes || 0), 0);
  const plural = (n, word) => `${n} ${word}${n === 1 ? '' : /s$/.test(word) ? 'es' : 's'}`;

  function confirmRemove(apps) {
    return new Promise(resolve => {
      const dialog = document.getElementById('dialog');
      let answered = false;
      const done = value => { if (answered) return; answered = true; if (dialog.open) dialog.close(); resolve(value); };
      const running = apps.filter(a => a.running);
      dialog.className = 'wide';
      dialog.replaceChildren(...[
        h('h2', {}, `Remove ${plural(apps.length, 'app')}?`),
        h('p', {}, `They are removed for your Windows account${total(apps) ? ` and free about ${size(total(apps))}` : ''}. You can reinstall any of them later from the Removed list or the Microsoft Store.`),
        running.length ? h('p', { class: 'warn-text' }, `Running now, so they will be closed: ${running.map(a => a.name).join(', ')}.`) : null,
        h('ul', { class: 'pc-apps-confirm' }, apps.map(a => h('li', {}, a.name, a.bytes ? h('span', { class: 'hint' }, ` · ${size(a.bytes)}`) : null))),
        h('div', { class: 'dialog-actions' },
          h('button', { type: 'button', class: 'btn quiet', onclick: () => done(false) }, 'Cancel'),
          h('button', { type: 'button', class: 'btn red', onclick: () => done(true) }, `Remove ${plural(apps.length, 'app')}`))
      ].filter(Boolean));
      dialog.onclose = () => done(false);
      dialog.showModal();
      dialog.querySelector('button.quiet').focus();
    });
  }

  window.pcAppsView = function (view) {
    let stopped = false, timer = null, data = null, busy = false, previous = '';
    const selected = new Set(), open = new Set(['extras']);
    const summary = h('p', { class: 'pc-apps-summary' }, 'Looking for pre-installed apps…');
    const status = h('p', { class: 'pc-apps-status', role: 'status' });
    const removeButton = h('button', { type: 'button', class: 'btn red', disabled: true, onclick: remove }, 'Remove selected');
    const recommendButton = h('button', { type: 'button', class: 'btn quiet', disabled: true, onclick: () => { for (const a of data?.apps || []) if (a.recommended) selected.add(a.id); render(true); } }, 'Select recommended');
    const clearButton = h('button', { type: 'button', class: 'btn quiet', disabled: true, onclick: () => { selected.clear(); render(true); } }, 'Clear selection');
    const refreshButton = h('button', { type: 'button', class: 'btn quiet', onclick: () => act({ action: 'refresh' }) }, 'Check again');
    const groups = h('div', { class: 'pc-apps-groups' }), removed = h('div');
    view.append(h('section', { class: 'pc-card pc-apps' },
      h('h2', {}, 'Remove pre-installed apps'),
      h('p', { class: 'sub' }, 'Apps Windows put on this PC that you may not need. Removing one frees space and stops it running in the background. It only affects your Windows account, and each one can be reinstalled from the Microsoft Store.'),
      summary,
      h('div', { class: 'pc-apps-bar' }, recommendButton, clearButton, removeButton, refreshButton),
      status, groups, removed,
      h('p', { class: 'hint' }, 'Never offered here: Microsoft Store, App Installer (winget), Windows Security, Photos, Calculator, Terminal, Notepad, Paint, Snipping Tool, image and video codecs, Edge, OneDrive, Gaming Services and Xbox sign-in for games, and every app you installed yourself.')));

    async function act(body) {
      if (busy) return; busy = true;
      try { const r = await request('/api/pc/apps', body); if (r.message) status.textContent = r.message; }
      catch (e) { status.textContent = e.message; }
      finally { busy = false; if (!stopped) load(); }
    }
    async function remove() {
      const apps = (data?.apps || []).filter(a => selected.has(a.id));
      if (!apps.length || !(await confirmRemove(apps))) return;
      for (const a of apps) selected.delete(a.id);
      act({ action: 'remove', ids: apps.map(a => a.id) });
    }

    function appRow(a) {
      const box = h('input', { type: 'checkbox', checked: selected.has(a.id), disabled: Boolean(data.job), 'aria-label': `Remove ${a.name}` });
      box.addEventListener('change', () => { box.checked ? selected.add(a.id) : selected.delete(a.id); updateSelection(); });
      return h('li', {}, h('label', { class: 'pc-app' }, box,
        h('span', { class: 'pc-app-text' },
          h('span', { class: 'pc-app-name' }, a.name,
            a.recommended ? h('span', { class: 'badge on' }, 'Recommended') : null,
            a.running ? h('span', { class: 'badge warn', title: `${plural(a.running, 'process')} running now` }, 'Running now') : null,
            a.cameBack ? h('span', { class: 'badge', title: 'Removed before by this panel; a Windows update brought it back.' }, 'Came back') : null),
          h('span', { class: 'hint' }, a.what)),
        h('span', { class: 'pc-app-size' }, a.bytes == null ? (data.sizing ? '…' : '') : size(a.bytes))));
    }
    function updateSelection() {
      for (const id of selected) if (!data.apps.some(a => a.id === id)) selected.delete(id);   // removed or gone
      const chosen = data.apps.filter(a => selected.has(a.id));
      removeButton.textContent = chosen.length ? `Remove selected (${chosen.length}${total(chosen) ? ` · ${size(total(chosen))}` : ''})` : 'Remove selected';
      removeButton.disabled = !chosen.length || Boolean(data.job);
    }
    function render(force = false) {
      if (!data) return;
      const snapshot = JSON.stringify(data);
      if (!force && snapshot === previous) return;
      previous = snapshot;
      const apps = data.apps, running = apps.filter(a => a.running);
      summary.textContent = data.error ? data.error
        : apps.length ? `${plural(apps.length, 'removable app')} found${total(apps) ? ` · ${size(total(apps))}` : ''}${running.length ? ` · ${running.length} running now` : ''}${data.sizing ? ' · measuring sizes…' : ''}`
          : 'No removable pre-installed apps left on this PC.';
      updateSelection();
      recommendButton.disabled = clearButton.disabled = refreshButton.disabled = Boolean(data.job);
      const job = data.job, last = data.last;
      if (job) status.textContent = `Removing ${job.current} (${job.done + 1} of ${job.total})…${job.results.length ? ` Done so far: ${job.results.map(r => `${r.name} ${r.ok ? '✓' : '✗'}`).join(', ')}` : ''}`;
      else if (last && Date.now() - last.at < 600000) {
        const failed = last.results.filter(r => !r.ok);
        status.textContent = `Removed ${plural(last.removed, 'app')}${last.freed ? `, freed about ${size(last.freed)}` : ''}.${failed.length ? ` Not removed: ${failed.map(r => `${r.name} (${r.message})`).join('; ')}` : ''}`;
      }
      groups.replaceChildren(...data.groups.map(g => {
        const list = apps.filter(a => a.group === g.id);
        if (!list.length) return null;
        const details = h('details', { class: 'pc-apps-group', open: open.has(g.id) },
          h('summary', {}, h('strong', {}, g.name), h('span', { class: 'hint' }, ` · ${plural(list.length, 'app')}${total(list) ? ` · ${size(total(list))}` : ''}`)),
          h('p', { class: 'hint' }, g.note),
          h('ul', { class: 'pc-apps-list' }, list.map(appRow)));
        details.addEventListener('toggle', () => { details.open ? open.add(g.id) : open.delete(g.id); });
        return details;
      }).filter(Boolean));
      removed.replaceChildren(data.removed.length ? h('details', { class: 'pc-apps-group' },
        h('summary', {}, h('strong', {}, 'Removed by this panel'), h('span', { class: 'hint' }, ` · ${plural(data.removed.length, 'app')}`)),
        h('p', { class: 'hint' }, 'Reinstall opens the app’s Microsoft Store page. A few retired apps (Skype, People, Cortana) are no longer offered there.'),
        h('ul', { class: 'pc-apps-list' }, data.removed.map(r => h('li', { class: 'pc-app' }, h('span', { class: 'pc-app-text' }, h('span', { class: 'pc-app-name' }, r.name), h('span', { class: 'hint' }, `Removed ${new Date(r.at).toLocaleDateString()}`)),
          h('button', { type: 'button', class: 'btn small quiet', disabled: Boolean(data.job), onclick: () => act({ action: 'reinstall', id: r.id }) }, 'Reinstall'))))) : '');
    }
    async function load() {
      if (stopped) return;
      clearTimeout(timer);
      try { data = await request('/api/pc/apps'); if (stopped) return; render(); }
      catch (e) { if (!stopped) summary.textContent = e.message; }
      finally { if (!stopped && (data?.job || data?.sizing || busy)) timer = setTimeout(load, 1500); }
    }
    load();
    return () => { stopped = true; clearTimeout(timer); };
  };
})();
