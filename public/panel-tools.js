'use strict';
// Panel-wide pages: Alerts (also each workspace's Alerts tab), Scheduled tasks, Activity and Log
// search, plus the Ctrl+K quick switcher and the alert count in the sidebar.
(() => {
  function h(tag, props, ...children) {
    const el = document.createElement(tag);
    for (const [key, value] of Object.entries(props || {})) {
      if (value == null || value === false) continue;
      if (key === 'class') el.className = value;
      else if (key.startsWith('on')) el.addEventListener(key.slice(2), value);
      else if (value === true) el.setAttribute(key, '');
      else el.setAttribute(key, value);
    }
    for (const child of children.flat(Infinity)) if (child != null && child !== false) el.append(child instanceof Node ? child : String(child));
    return el;
  }
  async function request(url, options) {
    const response = await fetch(url, options);
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw Object.assign(new Error(body.error || `Request failed (${response.status}).`), body);
    return body;
  }
  const api = url => request(url);
  const post = (url, body) => request(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const link = (href, text, cls = 'section-link') => h('a', { class: cls, href, 'data-link': true }, text);
  function ago(ms) {
    if (!ms) return '';
    const minutes = Math.round((Date.now() - ms) / 60000);
    if (minutes < 0) { const m = -minutes; return m < 60 ? `in ${m} min` : m < 2880 ? `in ${Math.round(m / 60)} h` : `in ${Math.round(m / 1440)} days`; }
    if (minutes < 1) return 'just now';
    if (minutes < 60) return `${minutes} min ago`;
    const hours = Math.round(minutes / 60);
    return hours < 48 ? `${hours} h ago` : `${Math.round(hours / 24)} days ago`;
  }
  const when = ms => ms ? new Date(ms).toLocaleString([], { weekday: 'short', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—';
  function header(eyebrow, title, sub, actions) {
    return h('div', { class: 'page-head' }, h('div', {}, h('p', { class: 'eyebrow' }, eyebrow), h('h1', {}, title), sub ? h('p', { class: 'sub' }, sub) : null), actions ? h('div', { class: 'row' }, actions) : null);
  }
  function status() { return h('p', { class: 'hint pt-status', role: 'status' }); }
  function say(el, text, bad = false) { el.textContent = text || ''; el.classList.toggle('c-red', bad); }
  function poll(fn, ms) {
    let stopped = false, timer = null;
    const tick = async () => { if (stopped) return; try { await fn(); } catch { } if (!stopped) timer = setTimeout(tick, typeof ms === 'function' ? ms() : ms); };
    tick();
    return { stop() { stopped = true; clearTimeout(timer); }, now() { clearTimeout(timer); tick(); } };
  }
  const LEVEL = { error: ['off', 'Error'], warn: ['warn', 'Warning'], info: ['', 'Info'], ok: ['on', 'Done'] };
  const WORKSPACE_NAMES = Object.fromEntries((window.PanelNavigation?.WORKSPACES || []).map(w => [w.id, w.name]));

  // ---------- sidebar alert count ----------
  let alertCount = 0;
  function drawAlertCount() {
    const el = document.querySelector('#nav a[href="/alerts"] .nav-count');
    if (!el) return;
    el.textContent = alertCount ? String(alertCount) : '';
    el.hidden = !alertCount;
  }
  async function refreshAlertCount() { try { alertCount = (await api('/api/alerts')).alerts.filter(a => a.level !== 'info').length; drawAlertCount(); } catch { } }
  setInterval(refreshAlertCount, 60000);
  refreshAlertCount();

  // ---------- alerts ----------
  function alertsView(view, { workspace = '', intro = '', more = null } = {}) {
    const st = status(), summary = h('div', { class: 'summary-grid' }), list = h('div', { class: 'pt-list' }), dismissedBox = h('details', { class: 'details-panel' });
    const dismissAll = h('button', { class: 'btn quiet', type: 'button' }, 'Dismiss all');
    const refresh = h('button', { class: 'btn quiet', type: 'button' }, 'Check again');
    const name = WORKSPACE_NAMES[workspace];
    view.append(header(name ? `${name.toUpperCase()} · ALERTS` : 'NOTIFICATIONS & ALERTS', 'Alerts',
      intro || 'Everything in the panel that needs attention: your PC, services, backups, scheduled tasks and add-ons.',
      [refresh, dismissAll]), st, summary, list, dismissedBox);
    if (more && window.PanelNavigation.has(more[0])) view.append(link(...more));
    if (!workspace) view.append(h('p', { class: 'hint' }, 'Dismissed alerts come back if the same problem happens again. Windows notifications for PC checks are set on ', link('/pc', 'My PC'), '.'));
    let data = null;
    function card(a, dismissed) {
      const [cls, label] = LEVEL[a.level] || LEVEL.info;
      const btn = h('button', { class: 'btn small quiet', type: 'button', onclick: () => act({ action: dismissed ? 'restore' : 'dismiss', id: a.id }) }, dismissed ? 'Restore' : 'Dismiss');
      return h('article', { class: `pt-alert pt-${a.level}` },
        h('div', { class: 'pt-alert-head' }, h('span', { class: `badge ${cls}` }, label), h('h3', {}, a.title)),
        a.detail ? h('p', {}, a.detail) : null,
        h('div', { class: 'row' }, h('span', { class: 'hint' }, [WORKSPACE_NAMES[a.workspace] || a.source, a.at ? ago(a.at) : null].filter(Boolean).join(' · ')), h('span', { class: 'spacer' }),
          a.link ? link(a.link, 'Open →', 'btn small quiet') : null, btn));
    }
    function draw() {
      const c = data.counts;
      summary.replaceChildren(
        h('div', { class: 'summary-card' }, h('span', { class: 'summary-label' }, 'Errors'), h('strong', { class: c.error ? 'c-red' : '' }, String(c.error)), h('span', { class: 'hint' }, 'Need action now')),
        h('div', { class: 'summary-card' }, h('span', { class: 'summary-label' }, 'Warnings'), h('strong', { class: c.warn ? 'c-yellow' : '' }, String(c.warn)), h('span', { class: 'hint' }, 'Worth a look')),
        h('div', { class: 'summary-card' }, h('span', { class: 'summary-label' }, 'Info'), h('strong', {}, String(c.info)), h('span', { class: 'hint' }, 'Updates and reminders')));
      list.replaceChildren(...(data.alerts.length ? data.alerts.map(a => card(a, false)) : [h('p', { class: 'empty' }, workspace ? 'Nothing needs attention here.' : 'Nothing needs attention. Everything the panel watches looks fine.')]));
      dismissedBox.hidden = !data.dismissed.length;
      dismissedBox.replaceChildren(h('summary', {}, `Dismissed (${data.dismissed.length})`), h('div', { class: 'pt-list' }, data.dismissed.map(a => card(a, true))));
      dismissAll.disabled = !data.alerts.length;
      say(st, `Checked ${new Date(data.checkedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}.`);
      if (!workspace) { alertCount = c.error + c.warn; drawAlertCount(); }
    }
    async function load() { data = await api(`/api/alerts${workspace ? `?workspace=${encodeURIComponent(workspace)}` : ''}`); if (!stopped) draw(); }
    async function act(body) { try { const r = await post('/api/alerts', { ...body, workspace }); say(st, r.message); await load(); } catch (e) { say(st, e.message, true); } }
    dismissAll.addEventListener('click', () => act({ action: 'dismiss-all' }));
    refresh.addEventListener('click', async () => { await act({ action: 'refresh' }); });
    let stopped = false;
    const timer = poll(() => load().catch(e => say(st, e.message, true)), 20000);
    return () => { stopped = true; timer.stop(); };
  }

  // ---------- scheduled tasks ----------
  const DAYS = [[1, 'Mon'], [2, 'Tue'], [3, 'Wed'], [4, 'Thu'], [5, 'Fri'], [6, 'Sat'], [0, 'Sun']];
  function scheduleView(view) {
    const st = status(), tasks = h('div', { class: 'pt-list' }), history = h('div', { class: 'table-wrap' });
    const type = h('select', { 'aria-label': 'What the task does' }), typeHelp = h('p', { class: 'hint' });
    const every = h('select', { 'aria-label': 'How often' }, h('option', { value: 'day' }, 'Every day'), h('option', { value: 'week' }, 'On chosen days'), h('option', { value: 'hours' }, 'Every few hours'));
    const time = h('input', { type: 'time', value: '04:00', 'aria-label': 'Time' });
    const hours = h('input', { type: 'number', min: '1', max: '24', value: '6', 'aria-label': 'Hours between runs' });
    const days = DAYS.map(([d, label]) => { const box = h('input', { type: 'checkbox', value: String(d), checked: d === 4 }); return { d, box, el: h('label', { class: 'check' }, box, label) }; });
    const label = h('input', { type: 'text', maxlength: '80', placeholder: 'Name (optional)', 'aria-label': 'Task name' });
    const submit = h('button', { class: 'btn primary', type: 'submit' }, 'Add task');
    const cancelEdit = h('button', { class: 'btn quiet', type: 'button', hidden: true }, 'Cancel');
    const dayRow = h('div', { class: 'row pt-days' }, days.map(d => d.el)), timeRow = h('label', { class: 'pt-field' }, 'Time', time), hoursRow = h('label', { class: 'pt-field' }, 'Every', hours, 'hours');
    const form = h('form', { class: 'pc-card pt-form' }, h('h2', {}, 'Add a scheduled task'),
      h('label', { class: 'pt-field' }, 'Task', type), typeHelp,
      h('div', { class: 'row' }, h('label', { class: 'pt-field' }, 'Runs', every), timeRow, hoursRow), dayRow,
      h('label', { class: 'pt-field' }, 'Name', label), h('div', { class: 'row' }, submit, cancelEdit));
    view.append(header('AUTOMATION', 'Scheduled tasks', 'Restarts, backups and checks that run on their own while the panel runs (it starts with Windows). Nothing is scheduled until you add it here.'),
      st, h('section', { class: 'section' }, h('div', { class: 'section-head' }, h('div', {}, h('h2', {}, 'Your tasks'), h('p', {}, 'Paused tasks keep their settings.'))), tasks),
      h('section', { class: 'section' }, form),
      h('section', { class: 'section' }, h('div', { class: 'section-head' }, h('div', {}, h('h2', {}, 'Recent runs'), h('p', {}, 'The last 50 runs, newest first. Failed runs also show on Alerts.'))), history));
    let data = null, editing = null, stopped = false;
    function shape() {
      const v = every.value;
      timeRow.hidden = v === 'hours'; hoursRow.hidden = v !== 'hours'; dayRow.hidden = v !== 'week';
      const t = data?.types.find(x => x.id === type.value);
      typeHelp.textContent = t ? `${t.description}${t.catchUp ? '' : ' Missed runs (PC off) are skipped.'}` : '';
    }
    function fillDefaults() {
      const t = data?.types.find(x => x.id === type.value);
      const s = t?.defaults?.schedule;
      if (!s || editing) return shape();
      every.value = s.every;
      if (s.time) time.value = s.time;
      if (s.hours) hours.value = String(s.hours);
      if (s.days) for (const d of days) d.box.checked = s.days.includes(d.d);
      shape();
    }
    function schedule() {
      if (every.value === 'hours') return { every: 'hours', hours: Number(hours.value) };
      if (every.value === 'week') return { every: 'week', days: days.filter(d => d.box.checked).map(d => d.d), time: time.value };
      return { every: 'day', time: time.value };
    }
    function edit(t) {
      editing = t.id; type.value = t.type; type.disabled = true; label.value = t.label === data.types.find(x => x.id === t.type)?.label ? '' : t.label;
      every.value = t.schedule.every;
      if (t.schedule.time) time.value = t.schedule.time;
      if (t.schedule.hours) hours.value = String(t.schedule.hours);
      for (const d of days) d.box.checked = (t.schedule.days || []).includes(d.d);
      submit.textContent = 'Save changes'; cancelEdit.hidden = false; form.querySelector('h2').textContent = `Change “${t.label}”`;
      shape(); form.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
    function stopEdit() { editing = null; type.disabled = false; submit.textContent = 'Add task'; cancelEdit.hidden = true; label.value = ''; form.querySelector('h2').textContent = 'Add a scheduled task'; fillDefaults(); }
    function taskCard(t) {
      const toggle = h('input', { type: 'checkbox', checked: t.enabled, onchange: () => act({ action: 'toggle', id: t.id, enabled: toggle.checked }) });
      const type = data.types.find(x => x.id === t.type);
      return h('article', { class: `pc-card pt-task${t.enabled ? '' : ' pt-paused'}` },
        h('div', { class: 'pt-alert-head' }, h('label', { class: 'check', title: t.enabled ? 'Pause' : 'Turn on' }, toggle, h('span', { class: 'visually-hidden' }, 'On')), h('h3', {}, t.label),
          t.running ? h('span', { class: 'badge warn' }, 'Running…') : t.missingType ? h('span', { class: 'badge off' }, 'Unavailable') : null),
        h('p', {}, `${t.when}. ${t.enabled ? `Next: ${when(t.nextAt)} (${ago(t.nextAt)}).` : 'Paused.'}`),
        t.last ? h('p', { class: t.last.ok ? 'hint' : 'c-red' }, `Last run ${ago(t.last.at)}: ${t.last.message}`) : h('p', { class: 'hint' }, 'Has not run yet.'),
        h('div', { class: 'row' }, h('button', { class: 'btn small quiet', type: 'button', disabled: t.running || t.missingType, onclick: async () => { if (confirm(`Run “${t.label}” now?`)) await act({ action: 'run', id: t.id }, `Running ${t.label}…`); } }, 'Run now'),
          h('button', { class: 'btn small quiet', type: 'button', onclick: () => edit(t) }, 'Change'),
          h('button', { class: 'btn small quiet', type: 'button', disabled: t.running, onclick: () => { if (confirm(`Remove “${t.label}”?`)) act({ action: 'remove', id: t.id }); } }, 'Remove'),
          type?.link ? link(type.link, 'Open its page →') : null));
    }
    function draw() {
      if (!type.options.length) { type.replaceChildren(...data.types.map(t => h('option', { value: t.id }, t.label))); fillDefaults(); }
      tasks.replaceChildren(...(data.tasks.length ? data.tasks.map(taskCard) : [h('p', { class: 'empty' }, 'No scheduled tasks yet. Add one below, for example a nightly MySQL backup or a daily repo check.')]));
      history.replaceChildren(data.history.length ? h('table', {}, h('thead', {}, h('tr', {}, ['When', 'Task', 'Result', 'Took'].map(x => h('th', {}, x)))),
        h('tbody', {}, data.history.map(r => h('tr', {}, h('td', {}, when(r.at)), h('td', {}, r.label, r.manual ? h('span', { class: 'chip' }, 'by hand') : null),
          h('td', { class: r.ok ? '' : 'c-red' }, r.message), h('td', { class: 'hint' }, r.ms != null ? `${Math.max(1, Math.round(r.ms / 1000))} s` : ''))))) : h('p', { class: 'empty' }, 'Nothing has run yet.'));
    }
    async function load() { data = await api('/api/schedule'); if (!stopped) draw(); }
    async function act(body, busy) {
      if (busy) say(st, busy);
      try { const r = await post('/api/schedule', body); say(st, r.message); await load(); return true; } catch (e) { say(st, e.message, true); await load().catch(() => { }); return false; }
    }
    type.addEventListener('change', fillDefaults);
    every.addEventListener('change', shape);
    cancelEdit.addEventListener('click', stopEdit);
    form.addEventListener('submit', async event => {
      event.preventDefault();
      const body = editing ? { action: 'update', id: editing, schedule: schedule(), label: label.value } : { action: 'add', type: type.value, schedule: schedule(), label: label.value };
      if (await act(body)) stopEdit();
    });
    const timer = poll(() => load().catch(e => say(st, e.message, true)), () => data?.tasks.some(t => t.running) ? 3000 : 15000);
    return () => { stopped = true; timer.stop(); };
  }

  // ---------- activity ----------
  function activityView(view) {
    const st = status(), list = h('div', { class: 'pt-timeline' });
    const source = h('select', { 'aria-label': 'Area' }, h('option', { value: '' }, 'Everything'));
    const level = h('select', { 'aria-label': 'Kind' }, h('option', { value: '' }, 'All kinds'), h('option', { value: 'error' }, 'Failures'), h('option', { value: 'warn' }, 'Warnings'), h('option', { value: 'ok' }, 'Finished jobs'));
    const q = h('input', { type: 'search', placeholder: 'Search the timeline', 'aria-label': 'Search the timeline' });
    view.append(header('WHAT HAPPENED', 'Activity', 'What the panel did and when: starts, stops, updates, fixes, backups and scheduled tasks. The newest 1,000 entries are kept.'),
      h('div', { class: 'filters row' }, source, level, q), st, list);
    let stopped = false, filled = false, typing;
    async function load() {
      const params = new URLSearchParams({ source: source.value, level: level.value, q: q.value.trim(), limit: '300' });
      const data = await api(`/api/activity?${params}`);
      if (stopped) return;
      if (!filled) { filled = true; source.append(...Object.entries(data.sources).map(([id, name]) => h('option', { value: id }, name))); }
      say(st, `${data.total} entr${data.total === 1 ? 'y' : 'ies'}${data.total > data.entries.length ? `, newest ${data.entries.length} shown` : ''}.`);
      const days = new Map();
      for (const e of data.entries) { const d = new Date(e.at).toLocaleDateString([], { weekday: 'long', month: 'long', day: 'numeric' }); if (!days.has(d)) days.set(d, []); days.get(d).push(e); }
      list.replaceChildren(...(data.entries.length ? [...days].map(([day, entries]) => h('section', { class: 'pt-day' }, h('h2', {}, day),
        h('ul', {}, entries.map(e => h('li', { class: `pt-entry pt-${e.level}` }, h('time', { datetime: new Date(e.at).toISOString() }, new Date(e.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })),
          h('span', { class: 'chip' }, data.sources[e.source] || e.source), h('span', { class: 'pt-entry-text' }, e.text), e.link ? link(e.link, 'Open', 'pt-entry-link') : null))))) : [h('p', { class: 'empty' }, 'Nothing matches.')]));
    }
    for (const el of [source, level]) el.addEventListener('change', () => timer.now());
    q.addEventListener('input', () => { clearTimeout(typing); typing = setTimeout(() => timer.now(), 300); });
    const timer = poll(() => load().catch(e => say(st, e.message, true)), 15000);
    return () => { stopped = true; timer.stop(); clearTimeout(typing); };
  }

  // ---------- log search ----------
  function logSearchView(view) {
    const st = status(), results = h('div', { class: 'pt-results' }), logsBox = h('div', { class: 'pt-logs' });
    const q = h('input', { type: 'search', placeholder: 'Text to find, e.g. Fatal error or a SteamID', required: true, minlength: '2', maxlength: '200', 'aria-label': 'Text to find' });
    const from = h('input', { type: 'date', 'aria-label': 'From day' }), to = h('input', { type: 'date', 'aria-label': 'To day' });
    const level = h('select', { 'aria-label': 'Only lines that are' }, h('option', { value: '' }, 'Any line'), h('option', { value: 'error' }, 'Errors only'), h('option', { value: 'warning' }, 'Warnings only'));
    const go = h('button', { class: 'btn primary', type: 'submit' }, 'Search');
    const form = h('form', { class: 'pc-card pt-form' }, h('div', { class: 'row' }, q, go),
      h('div', { class: 'row' }, h('label', { class: 'pt-field' }, 'From', from), h('label', { class: 'pt-field' }, 'To', to), level),
      h('details', {}, h('summary', {}, 'Which logs'), logsBox));
    view.append(header('LOGS', 'Log search', 'Search every log the panel knows at once: your services, projects and add-ons. The newest 16 MB of each log is searched; passwords and tokens are hidden.'), form, st, results);
    const boxes = [];
    let stopped = false;
    api('/api/log-search/logs').then(({ logs }) => {
      if (stopped) return;
      const groups = new Map();
      for (const l of logs) { const g = WORKSPACE_NAMES[l.workspace] || 'Other'; if (!groups.has(g)) groups.set(g, []); groups.get(g).push(l); }
      logsBox.replaceChildren(...[...groups].map(([g, items]) => h('fieldset', {}, h('legend', {}, g), items.map(l => {
        const box = h('input', { type: 'checkbox', value: l.id, checked: l.exists, disabled: !l.exists });
        boxes.push(box);
        return h('label', { class: 'check' }, box, l.name, l.exists ? h('span', { class: 'hint' }, l.size != null ? `${(l.size / 1048576).toFixed(1)} MB` : '') : h('span', { class: 'hint' }, 'not found'));
      }))));
    }).catch(e => say(st, e.message, true));
    function highlight(text, needle) {
      const out = [], lower = text.toLowerCase(), n = needle.toLowerCase();
      let i = 0;
      for (let j = lower.indexOf(n); j >= 0 && out.length < 40; j = lower.indexOf(n, i)) { out.push(text.slice(i, j), h('mark', {}, text.slice(j, j + n.length))); i = j + n.length; }
      out.push(text.slice(i));
      return out;
    }
    form.addEventListener('submit', async event => {
      event.preventDefault();
      const chosen = boxes.filter(b => b.checked).map(b => b.value);
      go.disabled = true; say(st, 'Searching…'); results.replaceChildren();
      try {
        const r = await post('/api/log-search', { q: q.value, logs: chosen.length === boxes.filter(b => !b.disabled).length ? [] : chosen, from: from.value, to: to.value, level: level.value });
        if (stopped) return;
        const groups = new Map();
        for (const line of r.results) { if (!groups.has(line.name)) groups.set(line.name, []); groups.get(line.name).push(line); }
        say(st, `${r.results.length} matching line${r.results.length === 1 ? '' : 's'}${r.truncated ? ' (more matches were left out: narrow the search or the dates)' : ''}. Newest first.`);
        results.replaceChildren(...(r.results.length ? [...groups].map(([name, lines]) => h('details', { class: 'details-panel', open: true },
          h('summary', {}, `${name} · ${lines.length}${(r.files.find(f => f.name === name)?.hits || 0) > lines.length ? ` of ${r.files.find(f => f.name === name).hits}` : ''}`),
          h('div', { class: 'console short pt-console' }, lines.map(l => h('div', { class: `ln k-${l.kind === 'error' ? 'error' : l.kind === 'warning' ? 'warning' : 'normal'}` }, l.line ? h('span', { class: 'pt-lineno' }, `${l.line}  `) : null, highlight(l.text, r.q)))))) : [h('p', { class: 'empty' }, 'No lines match.')]));
      } catch (e) { say(st, e.message, true); } finally { go.disabled = false; }
    });
    setTimeout(() => q.focus(), 50);
    return () => { stopped = true; };
  }

  // ---------- quick switcher (Ctrl+K) ----------
  let index = null;
  function pages() {
    const nav = window.PanelNavigation, out = [];
    for (const path of nav.pagePaths) {
      const r = nav.resolveRoute(path);
      out.push({ kind: 'Page', label: r.workspace && r.section !== 'overview' ? `${r.workspace.name} → ${r.title}` : !r.workspace && r.parentPath && r.parentPath !== '/' ? `${r.parentLabel} → ${r.title}` : r.title, href: path });
    }
    out.push({ kind: 'Page', label: 'Turbo (gaming mode)', href: '/turbo' });
    return out;
  }
  async function items() {
    if (!index) {
      const data = await api('/api/search-index').catch(() => ({ projects: [], repos: [] }));
      index = [...pages(), ...data.projects.map(p => ({ kind: 'Project', label: p.name, detail: WORKSPACE_NAMES[p.workspace] || '', href: `/${p.workspace}/projects` })),
        ...data.repos.map(r => ({ kind: 'Repo', label: r.name, detail: r.rel, href: '/repos', repo: r.name }))];
      setTimeout(() => { index = null; }, 120000);
    }
    return index;
  }
  function score(item, words) {
    const text = `${item.label} ${item.detail || ''} ${item.kind}`.toLowerCase();
    let s = 0;
    for (const w of words) { const i = text.indexOf(w); if (i < 0) return -1; s += i === 0 ? 3 : text[i - 1] === ' ' ? 2 : 1; }
    return s + (item.kind === 'Page' ? 1 : 0);
  }
  async function openSwitcher() {
    if (document.getElementById('pt-switcher')) return;
    const input = h('input', { type: 'search', placeholder: 'Jump to a page, project or repo…', 'aria-label': 'Jump to', autocomplete: 'off' });
    const list = h('ul', { class: 'pt-switch-list', role: 'listbox', id: 'pt-switch-list' });
    const dialog = h('dialog', { id: 'pt-switcher', class: 'pt-switcher', 'aria-label': 'Quick switcher' }, input, list, h('p', { class: 'hint' }, '↑ ↓ to choose · Enter to open · Esc to close'));
    document.body.append(dialog);
    dialog.addEventListener('close', () => dialog.remove());
    dialog.showModal();
    input.setAttribute('aria-controls', 'pt-switch-list');
    const all = await items();
    let shown = [], active = 0;
    function draw() {
      const words = input.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
      shown = (words.length ? all.map(i => [i, score(i, words)]).filter(([, s]) => s >= 0).sort((a, b) => b[1] - a[1]).map(([i]) => i) : all.filter(i => i.kind === 'Page')).slice(0, 12);
      active = Math.min(active, Math.max(0, shown.length - 1));
      list.replaceChildren(...(shown.length ? shown.map((item, i) => h('li', { role: 'option', 'aria-selected': String(i === active), class: i === active ? 'active' : '', onclick: () => go(item), onmousemove: () => { if (active !== i) { active = i; draw(); } } },
        h('span', { class: 'chip' }, item.kind), h('span', {}, item.label), item.detail ? h('span', { class: 'hint' }, item.detail) : null)) : [h('li', { class: 'hint' }, 'Nothing matches.')]));
    }
    function go(item) {
      dialog.close();
      if (item.repo) try { sessionStorage.setItem('mcp.repos.search', item.repo); } catch { }
      const a = h('a', { href: item.href, 'data-link': true, hidden: true });
      document.body.append(a); a.click(); a.remove();
    }
    input.addEventListener('input', () => { active = 0; draw(); });
    input.addEventListener('keydown', event => {
      if (event.key === 'ArrowDown') { event.preventDefault(); active = Math.min(shown.length - 1, active + 1); draw(); }
      else if (event.key === 'ArrowUp') { event.preventDefault(); active = Math.max(0, active - 1); draw(); }
      else if (event.key === 'Enter' && shown[active]) { event.preventDefault(); go(shown[active]); }
    });
    draw();
  }
  document.addEventListener('keydown', event => {
    if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === 'k') { event.preventDefault(); openSwitcher(); }
  });
  const foot = document.querySelector('.environment-label');
  if (foot) foot.after(h('button', { class: 'btn quiet small pt-jump', type: 'button', title: 'Quick switcher (Ctrl+K)', onclick: openSwitcher }, 'Jump to…', h('kbd', {}, 'Ctrl K')));

  window.PanelTools = { alertsView, scheduleView, activityView, logSearchView, openSwitcher, drawAlertCount };
})();
