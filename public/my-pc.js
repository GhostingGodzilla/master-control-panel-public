'use strict';
(() => {
  const el = (tag, text = '', props = {}) => Object.assign(document.createElement(tag), props, { textContent: text });
  const button = (text, fn, cls = 'quiet') => { const b = el('button', text, { type: 'button', className: `btn ${cls}` }); b.onclick = fn; return b; };
  async function request(route, body) {
    const r = await fetch(route, body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const d = await r.json().catch(() => ({})); if (!r.ok) throw new Error(d.error || `Request failed (${r.status}).`); return d;
  }
  const bytes = n => Number.isFinite(n) ? `${(n / 1024 ** 3).toFixed(1)} GB` : 'Unavailable';
  const date = t => t ? new Date(t).toLocaleString() : 'Not yet';
  const link = (url, text, cls = 'btn quiet') => { const a = el('a', text, { href: url, className: cls }); a.setAttribute('data-link', ''); return a; };
  let latestAlerts = [], badgePending;
  function drawBadge() {
    const a = document.querySelector('#nav a[href="/pc"]'); if (!a) return;
    const count = latestAlerts.length; a.setAttribute('aria-label', `My PC${count ? `, ${count} alerts` : ''}`);
    let mark = a.querySelector('.pc-badge'); if (!mark) { mark = el('span', '', { className: 'pc-badge' }); a.append(mark); }
    mark.textContent = String(count); mark.hidden = !count;
    if (a.getAttribute('aria-current') === 'page') { const bounds = a.parentElement.getBoundingClientRect(), own = a.getBoundingClientRect(); if (own.right > bounds.right) a.parentElement.scrollLeft += own.right - bounds.right + 8; }
  }
  async function refreshBadge() {
    if (!badgePending) badgePending = request('/api/pc/notifications').then(d => { latestAlerts = d.alerts || []; drawBadge(); }).catch(() => {}).finally(() => { badgePending = null; });
    return badgePending;
  }
  window.PanelPCBadge = { draw: drawBadge, refresh: refreshBadge };
  setInterval(refreshBadge, 60000); setTimeout(refreshBadge, 1500);

  window.myPCView = function(view, { section = 'overview' } = {}) {
    let stopped = false, busy = false, timer, pending = false, again = false, initialized = false, actionVersion = 0, data, aiData;
    const message = el('p', '', { className: 'pc-message' }); message.setAttribute('role', 'status');
    const checked = el('p', 'Loading PC status...', { className: 'hint pc-checked' });
    const check = button('Check for updates', () => act({ action: 'check' }), 'primary');
    const titles = { overview: ['My PC', 'A clear view of your computer, updates and maintenance.'], updates: ['Updates', 'Review available updates and choose what to install.'], backups: ['Backups', 'Check the latest backup result and keep track of personal backups.'] };
    const title = titles[section] || titles.overview;
    const head = el('div', '', { className: 'page-head' }), heading = el('div');
    heading.append(el('p', 'MY COMPUTER', { className: 'eyebrow' }), el('h1', title[0]), el('p', title[1], { className: 'sub' })); head.append(heading, check);
    view.append(head, checked, message);
    function card(title, id) { const c = el('section', '', { className: 'pc-card', id }); c.append(el('h2', title)); return c; }
    const alerts = card('Needs your attention', 'pc-alerts'), summary = el('div', '', { className: 'summary-grid pc-summary' });
    const health = card('Live PC health', 'pc-health'), driver = card('Graphics driver', 'pc-driver'), windows = card('Windows Update', 'pc-windows'), backups = card('Backup status', 'pc-backups'), ai = card('Local AI memory', 'pc-ai'), apps = card('Program updates', 'pc-programs');
    const selectedApps = new Set(), appChecks = new Map();
    let selectAll;
    const selectionBar = el('div', '', { className: 'pc-selection-bar' });
    const selectionCount = el('span', '0 selected', { className: 'hint' }); selectionCount.setAttribute('role', 'status');
    const updateSelected = button('Update selected', () => queueUpdates((data?.checks.apps?.items || []).filter(item => selectedApps.has(item.id))), 'primary');
    updateSelected.disabled = true;
    const clearSelection = button('Clear selection', () => { selectedApps.clear(); selectionControls(); }); clearSelection.disabled = true;
    selectionBar.append(selectionCount, updateSelected, clearSelection);
    const installProgress = el('div', '', { className: 'pc-install-progress', hidden: true });
    const resultOpen = new Set();
    const grid = el('div', '', { className: 'pc-grid' });
    const preferences = el('details', '', { className: 'details-panel pc-preferences' }); preferences.append(el('summary', 'Checks & notification settings'));
    const startup = el('input', '', { type: 'checkbox', disabled: true }), daily = el('input', '', { type: 'checkbox', disabled: true }), desktop = el('input', '', { type: 'checkbox', disabled: true });
    const preferencesBody = el('div', '', { className: 'pc-preferences-body' });
    for (const [input, text] of [[daily, 'Check for updates daily'], [desktop, 'Windows notifications for new alerts'], [startup, 'Run the panel silently at Windows sign-in']]) { const label = el('label', '', { className: 'check' }); label.append(input, text); preferencesBody.append(label); }
    const save = button('Save preferences', () => act({ action: 'settings', daily: daily.checked, desktop: desktop.checked, startup: startup.checked }), 'primary'); save.disabled = true;
    const test = button('Test notification', () => act({ action: 'test-notification' }));
    const preferencesActions = el('div', '', { className: 'row' }); preferencesActions.append(save, test);
    preferencesBody.append(preferencesActions, el('p', 'Daily checks run while the panel is running. Windows may hide banners during Do Not Disturb; alerts remain here.', { className: 'hint' })); preferences.append(preferencesBody);
    const context = el('select'); context.setAttribute('aria-label', 'Local AI context length'); context.disabled = true;
    for (const n of [4096,8192,16384]) context.append(el('option', `${n.toLocaleString()} tokens`, { value: String(n) }));
    let contextInitialized = false;
    const aiStatus = el('p', 'Checking local AI...', { className: 'pc-ai-status' });
    const saveContext = button('Save context', () => act({ action: 'context', contextLength: Number(context.value) }, '/api/ai/action')); saveContext.disabled = true;
    const unload = button('Unload AI for gaming', () => act({ action: 'unload-all' }, '/api/ai/action'));
    const contextRow = el('div', '', { className: 'row' }); contextRow.append(context, saveContext);
    ai.append(aiStatus, contextRow, el('p', 'Controls the panel chat. Continue keeps its own context setting. Other clients may load a model again after unloading.', { className: 'hint' }), unload, window.PanelNavigation.has('/ai') ? link('/ai', 'Open coding chat', 'section-link') : '');
    // The same "Your PC" specs as the panel Overview (app.js), below live health.
    const specs = section === 'overview' ? window.PanelSpecs?.section({ link: ['/pc/hardware', 'Hardware checks →'] }) : null;
    // Live graphics card reading (pc-performance.js), beside Live PC health.
    const gpu = section === 'overview' ? window.PanelPerformance?.gpuCard() : null;
    // CPU, motherboard, memory and drive temperatures (LibreHardwareMonitor), beside the graphics card.
    const temps = section === 'overview' ? window.PanelPerformance?.tempsCard?.() : null;
    if (section === 'overview') { grid.append(health, ...(gpu ? [gpu.el] : []), ...(temps ? [temps.el] : []), ai); view.append(summary, alerts, grid, ...(specs ? [specs.el] : []), preferences); }
    if (section === 'updates') { grid.append(driver, windows); view.append(summary, grid, apps, preferences); }
    if (section === 'backups') view.append(backups);

    const signatures = new Map();
    function update(key, value, fn) { const signature = JSON.stringify(value); if (signatures.get(key) === signature) return; signatures.set(key, signature); fn(); }
    function fill(node, title, ...children) { node.replaceChildren(el('h2', title), ...children); }
    function open(target, text) { const b = button(text, () => act({ action: 'open', target })); b.dataset.action = 'open'; return b; }
    function controls() {
      check.disabled = busy || !!data?.job?.running || !!data?.install?.running;
      save.disabled = busy || !initialized; test.disabled = busy || !initialized;
      startup.disabled = daily.disabled = desktop.disabled = busy || !initialized;
      context.disabled = busy || !aiData; saveContext.disabled = busy || !aiData;
      unload.disabled = busy || !aiData?.online || !!aiData?.busy || !aiData?.models?.length;
      for (const b of apps.querySelectorAll('[data-update]')) b.disabled = busy || !!data?.job?.running || !!data?.install?.running;
      selectionControls();
    }
    function selectionControls() {
      const available = data?.checks.apps?.items || [];
      const ids = new Set(available.map(item => item.id));
      for (const id of selectedApps) if (!ids.has(id)) selectedApps.delete(id);
      const locked = busy || !!data?.job?.running || !!data?.install?.running;
      for (const [id, checkbox] of appChecks) {
        checkbox.checked = selectedApps.has(id); checkbox.disabled = locked;
        checkbox.closest('tr')?.classList.toggle('is-selected', checkbox.checked);
      }
      if (selectAll) { selectAll.checked = available.length > 0 && selectedApps.size === available.length; selectAll.indeterminate = selectedApps.size > 0 && selectedApps.size < available.length; selectAll.disabled = locked || !available.length; }
      selectionCount.textContent = selectedApps.size + ' selected';
      updateSelected.textContent = selectedApps.size ? 'Update selected (' + selectedApps.size + ')' : 'Update selected';
      updateSelected.disabled = locked || !selectedApps.size;
      clearSelection.disabled = locked || !selectedApps.size;
    }
    function confirmUpdates(items) {
      return new Promise(resolve => {
        const dialog = document.getElementById('dialog'); let answered = false;
        const done = value => { if (answered) return; answered = true; if (dialog.open) dialog.close(); resolve(value); };
        const list = el('ul', '', { className: 'pc-update-confirm' });
        for (const item of items) { const row = el('li'); row.append(el('strong', item.name), el('span', item.installed + ' → ' + item.available, { className: 'hint' })); list.append(row); }
        const actions = el('div', '', { className: 'dialog-actions' });
        const cancel = button('Cancel', () => done(false)); actions.append(cancel, button(items.length === 1 ? 'Update this app' : 'Update ' + items.length + ' apps', () => done(true), 'primary'));
        dialog.className = 'wide';
        dialog.replaceChildren(el('h2', items.length === 1 ? 'Update ' + items[0].name + '?' : 'Update ' + items.length + ' selected apps?'), el('p', 'Save work in these apps before starting. Installers run one at a time; Windows may ask for administrator approval. An app that fails will not stop the rest.'), list, actions);
        dialog.onclose = () => done(false); dialog.showModal(); cancel.focus();
      });
    }
    async function queueUpdates(items) {
      if (busy || stopped || data?.job?.running || data?.install?.running || !items.length) return;
      if (!(await confirmUpdates(items)) || stopped) return;
      const result = await act({ action: 'update-apps', ids: items.map(item => item.id) });
      if (result) { for (const item of items) selectedApps.delete(item.id); selectionControls(); }
    }
    function renderInstall(install) {
      installProgress.hidden = !install; if (!install) { installProgress.replaceChildren(); return; }
      const title = el('p', install.message, { className: 'pc-install-summary' }); title.setAttribute('role', 'status');
      const contents = [title];
      if (install.total) {
        const progress = el('progress', '', { max: install.total, value: install.completed || 0 }); progress.setAttribute('aria-label', 'Software update progress');
        contents.push(progress, el('p', (install.completed || 0) + ' of ' + install.total + ' finished' + (install.running && install.current ? ' · Updating ' + install.current : ''), { className: 'hint' }));
      }
      if (install.items?.length) {
        const results = new Map((install.results || []).map(result => [result.id, result]));
        const list = el('ul', '', { className: 'pc-install-results' });
        for (const item of install.items) {
          const result = results.get(item.id), active = install.running && install.currentId === item.id;
          const label = result ? (result.ok ? 'Updated' : 'Failed') : active ? 'Updating' : 'Queued';
          const row = el('li'), line = el('div', '', { className: 'pc-install-result-line' }); line.append(el('strong', item.name), el('span', label, { className: 'badge ' + (result ? result.ok ? 'on' : 'off' : active ? 'warn' : '') })); row.append(line);
          if (result?.message) row.append(el('p', result.message, { className: 'hint' }));
          if (result?.output) { const details = el('details', '', { open: resultOpen.has(item.id) }); details.append(el('summary', 'Installer output'), el('pre', result.output)); details.addEventListener('toggle', () => { details.open ? resultOpen.add(item.id) : resultOpen.delete(item.id); }); row.append(details); }
          list.append(row);
        }
        contents.push(list);
      } else if (install.output) { const details = el('details', '', { className: 'pc-installer-output' }); details.append(el('summary', 'Installer output'), el('pre', install.output)); contents.push(details); }
      installProgress.replaceChildren(...contents);
    }
    async function act(body, endpoint = '/api/pc/action') {
      if (busy || stopped) return; busy = true; actionVersion++; controls(); message.textContent = 'Working...'; message.classList.remove('is-error');
      try { const r = await request(endpoint, body); if (!stopped) { message.textContent = r.message || 'Checking for updates...'; if (r.install && data) { data.install = r.install; update('install', r.install, () => renderInstall(r.install)); } } return r; }
      catch (e) { if (!stopped) { message.textContent = e.message; message.classList.add('is-error'); } }
      finally { busy = false; if (!stopped) { controls(); refresh(); } }
    }
    function tile(label, value, detail, href) { const n = el(href ? 'a' : 'div', '', { className: 'summary-card' }); if (href) { n.href = href; n.setAttribute('data-link', ''); } n.append(el('span', label, { className: 'summary-label' }), el('strong', String(value)), el('span', detail, { className: 'hint' })); return n; }
    function render(d) {
      data = d;
      if (!initialized) { startup.checked = !!d.settings.startup; daily.checked = !!d.settings.daily; desktop.checked = !!d.settings.desktop; initialized = true; }
      checked.textContent = `Last update check: ${date(d.checkedAt)}. PC health refreshes every 15 seconds.`;
      const operation = JSON.stringify([d.job, d.install, d.notificationError]);
      const previousOperation = signatures.get('operation');
      const runningMessage = d.install?.running ? d.install.message : d.job?.running ? d.job.message : d.job?.error || d.notificationError;
      if (runningMessage) message.textContent = runningMessage;
      else if (previousOperation && previousOperation !== operation) message.textContent = d.install?.message || d.job?.message || '';
      signatures.set('operation', operation);
      const ap = d.checks.apps || {}, dr = d.checks.driver || {}, wu = d.checks.windows || {}, bk = d.checks.backup || {};
      const counts = [ap.items?.length ?? '—', wu.items?.length ?? '—', dr.error ? 'Unavailable' : dr.updateAvailable ? 'Available' : dr.available ? 'Current' : '—'];
      update('summary', [counts, wu.rebootRequired, dr.available], () => summary.replaceChildren(tile('Program updates', counts[0], 'Review installed applications', '/pc/updates'), tile('Windows updates', counts[1], wu.rebootRequired ? 'Restart required' : 'Includes optional updates', '/pc/updates'), tile('Graphics driver', counts[2], dr.available ? `Latest: ${dr.available}` : dr.vendor ? `${dr.vendor} ${dr.installed || ''}`.trim() : 'Not checked yet', '/pc/updates')));
      update('alerts', [d.alerts, d.checkedAt], () => {
        const list = el('ul', '', { className: 'pc-alert-list' });
        for (const a of d.alerts) { const item = el('li', '', { className: `pc-alert pc-alert-${a.kind}` }); const target = { updates: '/pc/updates', driver: '/pc/updates', windows: '/pc/updates', backup: '/pc/backups' }[a.kind]; item.append(target ? link(target, a.text, '') : el('span', a.text)); list.append(item); }
        fill(alerts, d.alerts.length ? `Needs your attention (${d.alerts.length})` : 'All caught up', d.alerts.length ? list : el('p', d.checkedAt ? 'No maintenance alerts. Your checks are up to date.' : 'The first maintenance check has not finished yet.'));
      });
      update('health', d.health, () => {
        const h = d.health, g = h.gpu;
        const meters = el('div', '', { className: 'pc-meters' });
        const meter = (name, value, detail) => { const item = el('div', '', { className: 'pc-meter' }), line = el('div', '', { className: 'pc-meter-label' }); line.append(el('span', name), el('strong', Number.isFinite(value) ? `${Math.round(value)}%` : 'Unavailable')); const bar = el('meter', '', { min: 0, max: 100, value: Number.isFinite(value) ? value : 0 }); bar.setAttribute('aria-label', name); item.append(line, bar, el('span', detail, { className: 'hint' })); return item; };
        meters.append(meter('CPU', h.cpu, h.os || 'System readings unavailable'), meter('Memory', h.ramTotal ? (h.ramTotal - h.ramFree) / h.ramTotal * 100 : NaN, `${bytes(h.ramTotal - h.ramFree)} used / ${bytes(h.ramTotal)}`));
        if (g) meters.append(meter('GPU', g.utilization, `${g.name} · ${g.temperature}°C`), meter('VRAM', g.totalMB ? g.usedMB / g.totalMB * 100 : NaN, `${(g.usedMB / 1024).toFixed(1)} GB used / ${(g.totalMB / 1024).toFixed(1)} GB`));
        const drives = el('div', '', { className: 'pc-drives' });
        const visible = (h.disks || []).filter(v => v.total >= 1024 ** 3), small = (h.disks || []).filter(v => v.total < 1024 ** 3);
        for (const d of visible) { const row = el('div', '', { className: 'pc-drive' }); row.append(el('strong', d.drive), el('span', `${bytes(d.free)} free of ${bytes(d.total)}`)); if (d.free / d.total < .1) row.append(el('span', 'Low space', { className: 'badge warn' })); drives.append(row); }
        const oldExtra = health.querySelector('.pc-small-volumes'), restoreFocus = oldExtra?.contains(document.activeElement);
        const extra = el('details', '', { className: 'pc-small-volumes', open: Boolean(oldExtra?.open) }); extra.append(el('summary', `${small.length} small volumes`), ...small.map(v => el('p', `${v.drive} · ${bytes(v.free)} free / ${bytes(v.total)}`)));
        fill(health, 'Live PC health', ...(h.error ? [el('p', h.error, { className: 'warn-text' })] : []), meters, el('h3', 'Storage', { className: 'pc-storage-title' }), drives, ...(small.length ? [extra] : []));
        if (restoreFocus && small.length) extra.querySelector('summary').focus();
      });
      update('driver', dr, () => fill(driver, 'Graphics driver', el('span', dr.error ? 'Check unavailable' : dr.updateAvailable ? 'Update available' : dr.available ? 'Up to date' : dr.note ? 'Check by hand' : 'Not checked', { className: `badge ${dr.updateAvailable ? 'warn' : 'on'}` }), el('p', dr.error || (dr.available ? `Installed ${dr.installed} · Available ${dr.available}` : dr.card ? `${dr.card} · driver ${dr.installed || 'unknown'}` : dr.note || 'Run an update check to see driver information.')), el('p', dr.channel || (dr.card && dr.note) || '', { className: 'hint' }), open('drivers', `Open ${dr.vendor || 'driver'} downloads`)));
      update('windows', wu, () => { const list = el('ul', '', { className: 'pc-update-list' }); for (const v of wu.items || []) { const item = el('li', v.title); if (v.optional || v.driver) item.append(el('span', v.optional ? 'Optional' : 'Driver', { className: 'badge' })); list.append(item); } fill(windows, 'Windows Update', el('p', wu.error || (wu.items ? `${wu.items.length} updates available${wu.rebootRequired ? ' · Restart required' : ''}` : 'Run a check to see available Windows updates.')), list, open('windows', 'Open Windows Update')); });
      update('backups', [bk, d.personalBackup], () => {
        const personal = el('div', '', { className: 'pc-backup-block' }); personal.append(el('h3', 'Personal files'), el('p', `Last confirmed: ${date(d.personalBackup)}`), el('p', 'This reminder does not copy files. Complete your backup first, then confirm it here.', { className: 'hint' }), open('backup', 'Open Windows Backup'), button('I completed my backup', () => act({ action: 'backup-confirm' })));
        const folderBackup = el('div', '', { className: 'pc-backup-block' }); folderBackup.append(el('h3', bk.name || ''), el('p', bk.error || (bk.latestArchive ? `Latest archive: ${bk.latestArchive.name}` : 'No backup archive found.')), el('p', bk.latestArchive ? `Created ${date(bk.latestArchive.at)} · ${bytes(bk.latestArchive.bytes)}` : 'A reminder appears when no recent archive is found.'), el('p', bk.lastResult ? `Backup log reports ${bk.lastResult.status} at ${bk.lastResult.timestamp} (local time).` : 'No backup log result available.'), el('p', 'Archive dates and log results do not verify the contents of a backup.', { className: 'hint' }));
        fill(backups, 'Your backups', personal, ...(bk.name ? [folderBackup] : []));
      });
      update('apps', ap, () => {
        appChecks.clear(); selectAll = null;
        fill(apps, 'Program updates', el('p', ap.error || ap.note || 'Run a check to see available program updates.', { className: ap.error ? 'warn-text' : 'hint' }));
        if (ap.items?.length) {
          apps.append(selectionBar, el('p', 'Check the apps you want, then choose Update selected. You can also update a single app from its row.', { className: 'hint' }), installProgress);
          const wrap = el('div', '', { className: 'pc-table-wrap' }), table = el('table', '', { className: 'pc-table pc-selectable-table' });
          table.append(el('caption', 'Available program updates', { className: 'sr-only' }));
          const head = el('tr'), selectionHead = el('th'); selectionHead.scope = 'col';
          selectAll = el('input', '', { type: 'checkbox', className: 'pc-select-all' }); selectAll.setAttribute('aria-label', 'Select all available program updates');
          selectAll.onchange = () => { if (selectAll.checked) for (const item of ap.items) selectedApps.add(item.id); else selectedApps.clear(); selectionControls(); }; selectionHead.append(selectAll); head.append(selectionHead);
          for (const title of ['Program', 'Installed', 'Available', 'Action']) { const th = el('th', title); th.scope = 'col'; head.append(th); }
          const thead = el('thead'); thead.append(head); table.append(thead); const tbody = el('tbody');
          for (const item of ap.items) {
            const row = el('tr'), selectCell = el('td'), checkbox = el('input', '', { type: 'checkbox', checked: selectedApps.has(item.id) }); checkbox.dataset.selectUpdate = item.id; checkbox.setAttribute('aria-label', 'Select ' + item.name + ' for update');
            checkbox.onchange = () => { checkbox.checked ? selectedApps.add(item.id) : selectedApps.delete(item.id); selectionControls(); };
            appChecks.set(item.id, checkbox); selectCell.append(checkbox); row.append(selectCell, el('td', item.name), el('td', item.installed), el('td', item.available));
            const cell = el('td'), b = button('Update', () => queueUpdates([item])); b.dataset.update = item.id; b.setAttribute('aria-label', 'Update ' + item.name); cell.append(b); row.append(cell); tbody.append(row);
          }
          table.append(tbody); wrap.append(table); apps.append(wrap);
        } else if (ap.items) apps.append(el('p', 'No recognized program updates found.'));
        if (!ap.items?.length) apps.append(installProgress);
        apps.append(open('apps', 'Open installed apps'));
      });
      update('install', d.install, () => renderInstall(d.install));
      if (!alerts.querySelector('a[href="/pc/notifications"]')) alerts.append(link('/pc/notifications', 'Manage all notifications', 'section-link'));
      if (!apps.querySelector('a[href="/pc/history"]')) apps.append(link('/pc/history', 'View saved update history', 'section-link'));
      latestAlerts = d.alerts; drawBadge(); controls();
    }
    async function refresh() {
      if (stopped) return; if (pending) { again = true; return; } pending = true; clearTimeout(timer);
      try {
        const revision = actionVersion; const d = await request('/api/pc/status'); if (stopped) return; if (revision !== actionVersion) { again = true; return; } render(d);
        if (section === 'overview') try {
          const a = await request('/api/ai/status'); if (stopped) return; aiData = a;
          aiStatus.textContent = a.online ? (a.models?.length ? a.models.map(m => `${m.name}\n${bytes(m.size_vram)} VRAM · ${(m.context_length || 0).toLocaleString()} token context`).join('\n\n') : 'No models loaded. GPU memory is available for other applications.') : 'Ollama is offline.';
          if (!contextInitialized) { context.value = String(a.contextLength || 4096); contextInitialized = true; } controls();
        } catch (e) { if (!stopped) aiStatus.textContent = e.message; }
      } catch (e) { if (!stopped) { message.textContent = e.message; message.classList.add('is-error'); } }
      finally { pending = false; if (!stopped) { if (again) { again = false; refresh(); } else timer = setTimeout(refresh, data?.install?.running ? 2000 : 15000); } }
    }
    refresh(); return () => { stopped = true; clearTimeout(timer); specs?.stop(); gpu?.stop(); temps?.stop(); };
  };
})();
