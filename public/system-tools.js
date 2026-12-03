'use strict';
(() => {
  const el = (tag, text = '', props = {}) => Object.assign(document.createElement(tag), props, { textContent: text });
  const button = (text, fn, kind = 'quiet') => { const b = el('button', text, { type: 'button', className: `btn ${kind}` }); b.onclick = fn; return b; };
  const link = (url, text) => { const a = el('a', text, { href: url, className: 'btn quiet' }); a.setAttribute('data-link', ''); return a; };
  const bytes = value => value >= 1024 ** 3 ? `${(value / 1024 ** 3).toFixed(1)} GB` : `${Math.round(value / 1024 ** 2)} MB`;
  async function request(route, body) {
    const response = await fetch(route, body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const data = await response.json().catch(() => ({})); if (!response.ok) throw new Error(data.error || `Request failed (${response.status}).`); return data;
  }
  window.systemToolsView = function(view, { embedded = false } = {}) {
    let disposed = false, busy = false, timer, polling = false, rerun = false, state, projectInitialized = false;
    const message = el('p', '', { className: 'pc-message' }); message.setAttribute('role', 'status');
    const refreshed = el('p', 'Reading Windows resource usage...', { className: 'hint' });
    const refreshButton = button('Refresh readings', () => act({ action: 'refresh' }));
    if (!embedded) {
      const head = el('div', '', { className: 'page-head' }), heading = el('div');
      heading.append(el('p', 'MY COMPUTER', { className: 'eyebrow' }), el('h1', 'System tools'), el('p', 'See which programs use your resources and open the tools you use every day.', { className: 'sub' })); head.append(heading, refreshButton); view.append(head);
    } else view.append(refreshButton);
    function card(title) { const node = el('section', '', { className: 'pc-card' }); node.append(el('h2', title)); return node; }
    const shortcuts = card('Coding & gaming shortcuts');
    const projects = el('select'); projects.id = 'system-tools-project'; projects.setAttribute('aria-label', 'Project to open in VS Code'); projects.disabled = true;
    const projectLabel = el('label', 'Project', { htmlFor: projects.id, className: 'hint' });
    const coding = button('Open in VS Code', () => act({ action: 'coding', projectId: projects.value }), 'primary'); coding.disabled = true;
    const gaming = button('Unload local AI for gaming', () => act({ action: 'gaming' }));
    const shortcutRow = el('div', '', { className: 'row system-shortcut-row' }); shortcutRow.append(projectLabel, projects, coding);
    const gamingRow = el('div', '', { className: 'row' }); gamingRow.append(gaming, link('/turbo', 'Review Turbo options'), window.PanelNavigation.has('/ai') ? link('/ai', 'Local AI chat') : '');
    shortcuts.append(shortcutRow, el('p', 'Open a registered project or free memory used by loaded Ollama models. Other AI clients can reload models after unloading.', { className: 'hint' }), gamingRow);
    const grid = el('div', '', { className: 'pc-grid' }), cpu = card('Top CPU users'), memory = card('Top memory users'); grid.append(cpu, memory);
    const startup = card('Startup apps');
    const startupIntro = el('p', 'Windows startup entries are listed here for review. Open Windows settings to choose which apps start when you sign in.', { className: 'hint' });
    const startupButton = button('Open startup settings', () => act({ action: 'open-startup-settings' }));
    const managerButton = button('Open Task Manager', () => act({ action: 'open-task-manager' }));
    const startupRow = el('div', '', { className: 'row' }); startupRow.append(startupButton, managerButton);
    const startupEntries = el('div', '', { className: 'system-startup-entries' }); startup.append(startupIntro, startupRow, startupEntries);
    view.append(message, shortcuts, refreshed, grid, startup);
    const snapshots = new Map();
    function update(key, data, build) { const text = JSON.stringify(data); if (snapshots.get(key) === text) return; snapshots.set(key, text); build(); }
    function controls() { for (const b of [refreshButton, coding, gaming, startupButton, managerButton]) b.disabled = busy || Boolean(state?.busy); coding.disabled ||= !projects.value; projects.disabled = busy || !projects.options.length; }
    function resourceTable(node, title, items, sort) {
      node.replaceChildren(el('h2', title));
      if (state.error) { node.append(el('p', state.error, { className: 'warn-text' })); return; }
      if (!items.length) { node.append(el('p', 'No process readings are available yet.', { className: 'hint' })); return; }
      const wrap = el('div', '', { className: 'pc-table-wrap' }), table = el('table', '', { className: 'pc-table system-resource-table' });
      table.append(el('caption', title, { className: 'sr-only' }));
      const head = el('tr'); for (const name of ['Program', sort === 'cpu' ? 'CPU' : 'Memory', 'Processes']) { const cell = el('th', name); cell.scope = 'col'; head.append(cell); } const thead = el('thead'); thead.append(head); table.append(thead);
      const body = el('tbody');
      for (const item of items) { const row = el('tr'); row.append(el('td', item.name), el('td', sort === 'cpu' ? `${item.cpuPercent.toFixed(1)}%` : bytes(item.memoryBytes)), el('td', String(item.processes))); body.append(row); }
      table.append(body); wrap.append(table); node.append(wrap);
    }
    function render(data) {
      state = data;
      refreshed.textContent = `Readings from ${new Date(data.at).toLocaleTimeString()}. CPU percentages use the whole PC; processes from the same program are grouped. Refreshes every 15 seconds.`;
      update('projects', data.projects, () => {
        const selected = projectInitialized ? projects.value : data.lastProjectId;
        projects.replaceChildren(...(data.projects || []).map(p => el('option', p.name, { value: p.id })));
        if ([...projects.options].some(p => p.value === selected)) projects.value = selected;
        projectInitialized = true;
      });
      update('cpu', [data.cpuTop, data.error], () => resourceTable(cpu, 'Top CPU users', data.cpuTop || [], 'cpu'));
      update('memory', [data.memoryTop, data.error], () => resourceTable(memory, 'Top memory users', data.memoryTop || [], 'memory'));
      update('startup', [data.startup, data.startupError], () => {
        const details = el('details', '', { open: Boolean(startupEntries.querySelector('details')?.open), className: 'system-startup-list' });
        details.append(el('summary', `${data.startup?.length || 0} startup entries`));
        if (data.startupError) details.append(el('p', data.startupError, { className: 'warn-text' }));
        const list = el('ul', '', { className: 'pc-update-list' });
        for (const entry of data.startup || []) { const item = el('li'); item.append(el('strong', entry.name), el('span', ` · ${entry.source} · ${entry.scope}`, { className: 'hint' })); list.append(item); }
        details.append(list); startupEntries.replaceChildren(details);
      }); controls();
    }
    async function act(body) {
      if (busy || disposed) return; busy = true; controls(); message.classList.remove('is-error'); message.textContent = 'Working...';
      try { const data = await request('/api/pc/system/action', body); if (!disposed) message.textContent = data.message || 'Done.'; }
      catch (error) { if (!disposed) { message.textContent = error.message; message.classList.add('is-error'); } }
      finally { busy = false; if (!disposed) { controls(); refresh(); } }
    }
    async function refresh() {
      if (disposed) return; if (polling) { rerun = true; return; } polling = true; clearTimeout(timer);
      try { const data = await request('/api/pc/system'); if (!disposed) render(data); }
      catch (error) { if (!disposed) { message.textContent = error.message; message.classList.add('is-error'); } }
      finally { polling = false; if (!disposed) { if (rerun) { rerun = false; refresh(); } else timer = setTimeout(refresh, 15000); } }
    }
    projects.onchange = controls; refresh();
    return () => { disposed = true; clearTimeout(timer); };
  };
})();
