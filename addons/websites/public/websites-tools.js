'use strict';
(() => {
  const el = (tag, text = '', props = {}) => Object.assign(document.createElement(tag), props, { textContent: text });
  const bytes = n => n >= 1024 ** 3 ? (n / 1024 ** 3).toFixed(1) + ' GB' : n >= 1024 ** 2 ? (n / 1024 ** 2).toFixed(1) + ' MB' : n >= 1024 ? (n / 1024).toFixed(1) + ' KB' : (n || 0) + ' B';
  const date = value => value == null ? 'Unknown' : new Date(value).toLocaleString();
  window.websiteToolsView = function (view, { section = 'sites' } = {}) {
    let disposed = false, timer, state, busy = false, polling = false, rerun = false;
    const controllers = new Set();
    const titles = {
      sites: ['Local sites', 'Check your local websites and see recent availability changes.'],
      backups: ['MySQL backups', 'Save compressed database copies and review recent backup sets.'],
      'php-errors': ['PHP errors', 'Repeated PHP errors and warnings from your local logs, grouped together.']
    };
    const [title, sub] = titles[section] || titles.sites;
    const shell = el('div', '', { className: 'web-workspace' });
    const head = el('div', '', { className: 'page-head' }), heading = el('div');
    heading.append(el('p', 'WEBSITES', { className: 'eyebrow' }), el('h1', title), el('p', sub, { className: 'sub' }));
    head.append(heading);
    const message = el('p', '', { className: 'web-message' }); message.setAttribute('role', 'status');
    const content = el('div'); content.append(el('p', 'Loading Websites…', { className: 'hint' }));
    shell.append(head, message, content); view.append(shell);
    const buttons = [];
    function button(text, body, kind = 'quiet') {
      const node = el('button', text, { type: 'button', className: 'btn ' + kind });
      node.onclick = () => act(typeof body === 'function' ? body() : body); buttons.push(node); return node;
    }
    const primary = section === 'backups' ? button('Back up now', { action: 'backup-now' }, 'primary') : section === 'php-errors' ? button('Refresh', { action: 'refresh-digest' }) : button('Check now', { action: 'check-now' });
    head.append(primary);
    function controls() {
      for (const node of buttons) node.disabled = busy;
      primary.disabled = busy || (section === 'backups' ? Boolean(state?.backups?.job?.running) : section === 'sites' && Boolean(state?.checking));
    }
    async function request(route, body) {
      const controller = new AbortController(); controllers.add(controller);
      try {
        const response = await fetch(route, { signal: controller.signal, ...(body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(data.error || 'Request failed (' + response.status + ').');
        return data;
      } finally { controllers.delete(controller); }
    }
    function card(title) { const node = el('section', '', { className: 'pc-card' }); node.append(el('h2', title)); return node; }
    function renderSites(data) {
      content.append(el('p', (data.checking ? 'Checking sites… ' : '') + 'Last checked: ' + date(data.checkedAt), { className: 'hint' }));
      if (!data.sites?.length) content.append(el('p', 'No local sites are configured yet.', { className: 'empty' }));
      else {
        const wrap = el('div', '', { className: 'table-wrap web-table-wrap' }), table = el('table', '', { className: 'web-table' });
        table.append(el('caption', 'Local website health'));
        const thead = el('thead'), tr = el('tr');
        for (const label of ['Site', 'Status', 'Response', '24h uptime']) { const th = el('th', label); th.scope = 'col'; tr.append(th); } thead.append(tr); table.append(thead);
        const tbody = el('tbody');
        for (const site of data.sites) {
          const row = el('tr'), name = el('td'), link = el('a', site.name || site.url, { href: site.url, target: '_blank', rel: 'noopener noreferrer' });
          // Only http(s) destinations can become actionable links, even with a malformed API response.
          try { if (!['http:', 'https:'].includes(new URL(site.url).protocol)) link.removeAttribute('href'); } catch { link.removeAttribute('href'); }
          name.append(link, el('small', site.url, { className: 'web-url' }));
          const status = el('td'), dot = el('span', '', { className: 'light' + (site.last?.ok ? ' on' : site.last ? ' web-down' : '') }); dot.setAttribute('aria-hidden', 'true');
          status.append(dot, el('span', ' ' + (site.last ? (site.last.ok ? 'Up' : 'Down') + (site.last.status == null ? '' : ' · ' + site.last.status) : 'Unchecked')));
          if (site.last?.error) status.append(el('small', site.last.error, { className: 'web-url' }));
          row.append(name, status, el('td', site.last ? site.last.ms + ' ms' : '—'), el('td', site.uptime24h == null ? '—' : site.uptime24h.toFixed(1) + '%')); tbody.append(row);
        }
        table.append(tbody); wrap.append(table); content.append(wrap);
      }
      const changes = card('Recent changes');
      if (!data.events?.length) changes.append(el('p', 'No availability changes recorded yet.', { className: 'empty' }));
      else {
        const list = el('ul', '', { className: 'web-list' });
        for (const event of data.events) { const item = el('li'); item.append(el('span', event.kind === 'up' ? 'Up' : 'Down', { className: 'badge' }), el('strong', ' ' + event.name), el('p', event.detail), el('small', date(event.at) + ' · ' + event.url, { className: 'hint' })); list.append(item); }
        changes.append(list);
      }
      content.append(changes);
    }
    function renderDbSizes(data) {
      const dbSizes = data.dbSizes || {}, db = card('Database sizes');
      const measure = button('Measure now', { action: 'db-sizes' }, 'quiet small');
      const row = el('div', '', { className: 'web-actions' }); row.append(measure);
      db.append(row);
      if (!dbSizes.databases?.length) {
        db.append(el('p', dbSizes.stopped ? 'Start MySQL on the Services page to measure databases.' : 'No database sizes measured yet. They are measured once a day while MySQL runs, or now with Measure now.', { className: 'empty' }));
        content.append(db);
        return;
      }
      if (dbSizes.stopped) db.append(el('p', 'MySQL is stopped, so these are the last sizes measured. They update once a day while MySQL runs.', { className: 'hint' }));
      const fastest = [...(dbSizes.databases || [])].filter(item => Number.isFinite(item.change30d)).sort((a, b) => (b.change30d || 0) - (a.change30d || 0))[0];
      const sentence = fastest ? (fastest.name + ' grew the most: ' + (fastest.change30d >= 0 ? '+' : '-') + bytes(Math.abs(fastest.change30d)) + ' in 30 days.') : 'Database sizes are being tracked.';
      db.append(el('p', sentence, { className: 'hint' }));
      const tableWrap = el('div', '', { className: 'table-wrap web-table-wrap' });
      const table = el('table', '', { className: 'web-table' });
      table.append(el('caption', 'Database sizes'));
      const thead = el('thead'), tr = el('tr');
      for (const label of ['Database', 'Size', 'Tables', 'Change in 7 days', 'Change in 30 days', 'Trend']) {
        const th = el('th', label); th.scope = 'col'; tr.append(th);
      }
      thead.append(tr); table.append(thead);
      const tbody = el('tbody');
      for (const item of dbSizes.databases || []) {
        const rowEl = el('tr');
        rowEl.append(el('td', item.name));
        rowEl.append(el('td', bytes(item.bytes)));
        rowEl.append(el('td', String(item.tables || 0)));
        const delta7 = Number.isFinite(item.change7d) ? ((item.change7d >= 0 ? '+' : '-') + bytes(Math.abs(item.change7d)) ) : '—';
        const delta30 = Number.isFinite(item.change30d) ? ((item.change30d >= 0 ? '+' : '-') + bytes(Math.abs(item.change30d)) ) : '—';
        rowEl.append(el('td', delta7));
        rowEl.append(el('td', delta30));
        const spark = window.PanelCharts && window.PanelCharts.spark ? window.PanelCharts.spark((item.history || []).slice(-30).map(entry => entry.bytes)) : el('span', '—');
        const trend = el('td'); trend.append(spark); rowEl.append(trend);
        tbody.append(rowEl);
      }
      table.append(tbody); tableWrap.append(table); db.append(tableWrap); content.append(db);
    }
    function renderBackups(data) {
      const backups = data.backups || {}, tools = card('Backup settings'), row = el('div', '', { className: 'web-actions' });
      const label = el('label', 'Backup sets to keep ', { className: 'web-keep' }), input = el('input', '', { type: 'number', min: '1', max: '60', step: '1', value: backups.keep || 7 });
      label.append(input); row.append(label, button('Save', () => ({ action: 'keep', keep: Number(input.value) }), 'quiet small'), button('Open backup folder', { action: 'open-backups' }));
      tools.append(row, el('p', backups.root || '', { className: 'hint web-path' }));
      const note = el('p', 'Set up nightly backups on the ', { className: 'hint' }), schedule = el('a', 'Scheduled tasks page', { href: '/schedule' }); schedule.setAttribute('data-link', ''); note.append(schedule, el('span', '.')); tools.append(note); content.append(tools);
      renderDbSizes(data);
      if (backups.job?.running) {
        const job = backups.job, progress = card('Backup in progress');
        progress.append(el('p', job.done + ' / ' + job.total + ' databases · ' + (job.current || 'Preparing backup…')));
        const meter = el('progress', '', { max: Math.max(1, job.total), value: job.done }); meter.setAttribute('aria-label', 'Databases backed up'); progress.append(meter); content.append(progress);
      }
      if (backups.last) {
        const last = backups.last; content.append(el('p', 'Last run: ' + date(last.finishedAt || last.at) + ' · ' + (last.ok ? 'Completed' : last.error || 'One or more databases failed'), { className: last.ok ? 'hint' : 'web-error' }));
      }
      if (!backups.sets?.length) content.append(el('p', 'No MySQL backup sets yet. Start MySQL on the Services page, then choose Back up now.', { className: 'empty' }));
      for (const set of backups.sets || []) {
        const node = card(set.name); node.append(el('p', date(set.at) + ' · ' + bytes(set.totalBytes), { className: 'hint' }));
        const list = el('ul', '', { className: 'web-list' });
        for (const database of set.databases || []) list.append(el('li', database.name + ' · ' + (database.ok ? bytes(database.bytes) : 'Failed'), { className: database.ok ? '' : 'web-error' }));
        node.append(list); content.append(node);
      }
    }
    function renderDigest(data) {
      const digest = data.digest || {};
      content.append(el('p', 'Read: ' + date(digest.readAt) + ' · Last 4 MB of each log', { className: 'hint' }));
      const files = el('ul', '', { className: 'web-files' });
      for (const file of digest.files || []) files.append(el('li', file.name + ' · ' + (file.exists ? bytes(file.size) : 'Not found'))); content.append(files);
      if (!digest.groups?.length) content.append(el('p', 'No PHP errors or warnings found in the available log tails.', { className: 'empty' }));
      for (const group of digest.groups || []) {
        const node = el('section', '', { className: 'pc-card' }), heading = el('div', '', { className: 'section-head' });
        heading.append(el('span', group.level, { className: 'badge' }), el('span', group.count + ' occurrences', { className: 'chip' }));
        node.append(heading, el('pre', group.message, { className: 'web-error-message' }), el('p', 'First: ' + date(group.first) + ' · Last: ' + date(group.last), { className: 'hint' }), el('p', (group.files || []).join(', '), { className: 'hint' })); content.append(node);
      }
    }
    function render(data) {
      state = data; buttons.splice(1); content.replaceChildren();
      if (section === 'backups') renderBackups(data); else if (section === 'php-errors') renderDigest(data); else renderSites(data);
      controls();
    }
    async function refresh() {
      if (disposed) return;
      if (polling) { rerun = true; return; }
      polling = true; clearTimeout(timer);
      try { const data = await request('/api/websites'); if (!disposed) render(data); }
      catch (error) { if (!disposed) { message.textContent = error.message; message.className = 'web-message web-error'; } }
      finally {
        polling = false;
        if (!disposed) {
          if (rerun) { rerun = false; refresh(); }
          else timer = setTimeout(refresh, state?.checking || state?.backups?.job?.running ? 5000 : 60000);
        }
      }
    }
    async function act(body) {
      if (busy || disposed) return;
      busy = true; controls(); message.className = 'web-message'; message.textContent = 'Working…';
      // Poll active work even while its POST is pending.
      if (state && (body.action === 'check-now' || body.action === 'backup-now')) {
        if (body.action === 'check-now') state.checking = true; else state.backups.job = { running: true };
        clearTimeout(timer); timer = setTimeout(refresh, 5000);
      }
      try { const data = await request('/api/websites/action', body); if (!disposed) message.textContent = data.message || 'Done.'; }
      catch (error) { if (!disposed) { message.textContent = error.message; message.className = 'web-message web-error'; } }
      finally { busy = false; if (!disposed) { controls(); refresh(); } }
    }
    refresh();
    return () => { disposed = true; clearTimeout(timer); for (const controller of controllers) controller.abort(); };
  };
})();
(() => {
  const page = section => view => window.websiteToolsView(view, { section });
  window.PanelAddons.register('websites', { pages: { sites: page('sites'), backups: page('backups'), 'php-errors': page('php-errors') }, dot: o => o.services.find(s => s.id === 'apache')?.running ? 'on' : '' });
})();
