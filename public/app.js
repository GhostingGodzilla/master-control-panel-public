'use strict';
(() => {
  // ---------- helpers ----------
  const $ = (selector, root = document) => root.querySelector(selector);
  function h(tag, props, ...children) {
    const el = document.createElement(tag);
    for (const [key, value] of Object.entries(props || {})) {
      if (value == null || value === false) continue;
      if (key === 'class') el.className = value;
      else if (key === 'text') el.textContent = value;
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
  function toast(message, kind = 'info') {
    if (!message) return;
    const el = h('div', { class: `toast ${kind}` }, message);
    $('#toasts').append(el);
    setTimeout(() => el.remove(), kind === 'error' ? 8000 : 4500);
  }
  async function copyText(text) {
    try { await navigator.clipboard.writeText(text); return true; } catch { }
    const area = h('textarea', {}, text); document.body.append(area); area.select();
    let ok = false; try { ok = document.execCommand('copy'); } catch { }
    area.remove(); return ok;
  }
  const store = {
    get(key, fallback) { try { return localStorage.getItem(key) ?? fallback; } catch { return fallback; } },
    set(key, value) { try { localStorage.setItem(key, value); } catch { } }
  };
  // Theme: the server renders <html data-theme> from the saved preference, so there is no flash of
  // the wrong theme. The sidebar toggle updates it instantly and saves it for this PC through
  // /api/settings, so the choice follows the Windows account in any browser.
  const currentTheme = () => document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
  function applyTheme(theme, persist) {
    const next = theme === 'light' ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', next === 'light' ? '#eef1f6' : '#10151d');
    const button = $('#theme-toggle');
    if (button) {
      button.textContent = next === 'light' ? '☀ Light' : '🌙 Dark';
      button.setAttribute('aria-pressed', String(next === 'light'));
      button.title = next === 'light' ? 'Switch to the dark theme' : 'Switch to the light theme';
    }
    if (persist) post('/api/settings', { theme: next }).catch(() => { });
  }
  function openTarget(target, how = 'folder') { return post('/api/open', { target, how }).then(r => toast(r.message), e => toast(e.message, 'error')); }
  function flash(button, text) {
    if (!button.dataset.label) button.dataset.label = button.textContent;
    button.textContent = text;
    clearTimeout(button._flash); button._flash = setTimeout(() => { button.textContent = button.dataset.label; }, 2500);
  }
  function ago(ms) {
    const minutes = Math.floor((Date.now() - ms) / 60000);
    if (minutes < 1) return 'just now';
    if (minutes < 60) return `${minutes}m ago`;
    const hours = Math.floor(minutes / 60);
    return hours < 48 ? `${hours}h ago` : `${Math.floor(hours / 24)}d ago`;
  }
  function poller(fn, ms) {
    let stopped = false, timer = null, running = false;
    const tick = async () => {
      if (stopped || running) return;
      running = true; clearTimeout(timer);
      let delay = ms;
      try { const result = await fn(); if (typeof result === 'number') delay = result; } catch (error) { console.warn(error); }
      running = false;
      if (!stopped) timer = setTimeout(tick, delay);
    };
    tick();
    return { stop() { stopped = true; clearTimeout(timer); }, now() { if (!running) tick(); } };
  }

  // ---------- dialogs ----------
  function modal(build, wide = false) {
    return new Promise(resolve => {
      const dialog = $('#dialog');
      let done = false;
      const close = value => { if (done) return; done = true; if (dialog.open) dialog.close(); resolve(value); };
      dialog.className = wide ? 'wide' : '';
      dialog.replaceChildren(...[].concat(build(close)));
      dialog.onclose = () => close(undefined);
      dialog.showModal();
      const focus = dialog.querySelector('input, select, button.primary, button');
      if (focus) focus.focus();
    });
  }
  function choose(title, lines, buttons) {
    return modal(close => [
      h('h2', {}, title),
      ...[].concat(lines).filter(Boolean).map(line => h('p', {}, line)),
      h('div', { class: 'dialog-actions' }, buttons.map(b => h('button', { type: 'button', class: `btn ${b.kind || 'quiet'}`, onclick: () => close(b.value) }, b.label)))
    ]);
  }
  const confirmBox = (title, lines, yes = 'Yes', kind = 'primary') => choose(title, lines, [{ label: 'Cancel', value: false }, { label: yes, value: true, kind }]);

  // ---------- console ----------
  const ALWAYS = ['error', 'warning', 'load', 'panel', 'you', 'reply'];
  function makeConsole(short = false) {
    const box = h('div', { class: `console${short ? ' short' : ''}`, role: 'log', tabindex: '0' });
    const follow = h('input', { type: 'checkbox', checked: true });
    const errorsOnly = h('input', { type: 'checkbox' });
    let count = 0;
    const scroll = () => { if (follow.checked) box.scrollTop = box.scrollHeight; };
    errorsOnly.addEventListener('change', () => { box.classList.toggle('errors-only', errorsOnly.checked); scroll(); });
    follow.addEventListener('change', scroll);
    function line(text, kind) { return h('div', { class: `ln k-${kind || 'normal'}` }, text || '\u00a0'); }
    function trim() { while (count > 4000) { for (let i = 0; i < 800 && box.firstChild; i++) box.firstChild.remove(); count -= 800; } }
    return {
      box, follow, errorsOnly,
      add(text, kind) { box.append(line(text, kind)); count++; trim(); scroll(); },
      addMany(lines) {
        if (!lines.length) return;
        const fragment = document.createDocumentFragment();
        for (const l of lines) fragment.append(line(l.t, l.k));
        box.append(fragment); count += lines.length; trim(); scroll();
      },
      clear() { box.replaceChildren(); count = 0; },
      controls(...extra) {
        return [
          h('label', { class: 'check' }, errorsOnly, 'Errors only'),
          h('label', { class: 'check' }, follow, 'Auto-scroll'),
          h('button', { class: 'btn quiet', type: 'button', onclick: () => this.clear() }, 'Clear'), ...extra
        ];
      }
    };
  }

  // ---------- shared pieces ----------
  // GitLab colour code, the same on project cards and the repos page: orange = not on GitLab yet,
  // purple = GitHub only, nothing extra = on GitLab. Folders marked "git": false are never flagged.
  const GL = {
    gitlab: { cls: 'gl-ok', badge: 'on', label: 'On GitLab', tip: 'Connected to GitLab.' },
    github: { cls: 'gl-github', badge: 'gh-only', label: 'GitHub only', tip: 'On GitHub but not on GitLab. Add a GitLab remote to mirror it.' },
    none: { cls: 'gl-none', badge: 'needs', label: 'Not on GitLab yet', tip: 'A git repo with no remote. Create the GitLab project, then add it as origin.' },
    'not-git': { cls: 'gl-none', badge: 'needs', label: 'Not on GitLab yet', tip: 'Not a git repo yet. Run git init, create the GitLab project, then add it as origin.' }
  };
  function glStatus(remotes, isGit = true, expected = true) {
    if (!isGit) return expected ? 'not-git' : null;
    if (remotes.some(r => /GitLab/.test(r.provider))) return 'gitlab';
    if (remotes.some(r => r.provider === 'GitHub')) return 'github';
    return 'none';
  }
  function glBadge(key) { const s = GL[key]; return s ? h('span', { class: `badge ${s.badge}`, title: s.tip }, s.label) : null; }
  function badgeFor(link) {
    const cls = link.provider === 'GitHub' ? 'gh' : /^GitLab(\.com$| \()/.test(link.provider) ? 'gl' : /GitLab/.test(link.provider) ? 'own' : 'none';
    return h('span', { class: `badge ${cls}` }, link.provider);
  }
  function remoteLinks(remotes) {
    return remotes.map(r => h('span', { class: 'remote' }, badgeFor(r), r.web ? h('a', { href: r.web, target: '_blank', rel: 'noopener noreferrer', title: `${r.name}: ${r.url}` }, r.web.replace(/^https:\/\//, '')) : h('code', {}, r.url), r.name !== 'origin' ? h('span', { class: 'chip' }, r.name) : null));
  }
  function pathRow(target, fullPath, exists = true) {
    if (!exists) return [h('span', { class: 'path' }, fullPath), h('span', { class: 'missing' }, 'Not found on this PC')];
    const copy = h('button', { class: 'btn small quiet', type: 'button', onclick: async () => flash(copy, (await copyText(fullPath)) ? 'Copied' : 'Copy failed') }, 'Copy');
    return [h('span', { class: 'path' }, fullPath), h('button', { class: 'btn small quiet', type: 'button', onclick: () => openTarget(target, 'folder') }, 'Open'),
      h('button', { class: 'btn small quiet', type: 'button', onclick: () => openTarget(target, 'vscode') }, 'VS Code'), copy];
  }
  function serviceBadge(s, prefix = '') {
    if (!s) return null;
    if (s.busy) return h('span', { class: 'badge warn' }, `${prefix}Working…`);
    if (s.external) return h('span', { class: 'badge on', title: 'Started outside this panel' }, `${prefix}Running (outside panel)`);
    const starting = s.running && s.port && !s.responding;
    return h('span', { class: `badge ${starting ? 'warn' : s.running ? 'on' : 'off'}` }, prefix + (s.running ? (starting ? 'Starting' : 'Running') : 'Stopped'));
  }
  function projectCard(p, serviceState) {
    const rows = [h('dt', {}, 'Folder'), h('dd', {}, pathRow(p.target, p.path, p.exists))];
    const gl = p.exists && p.isDir ? glStatus(p.git?.remotes || [], Boolean(p.git), p.gitExpected) : null;
    if (p.exists && p.isDir) {
      rows.push(h('dt', {}, 'GitLab'));
      if (!p.git) rows.push(h('dd', {}, p.gitExpected ? h('span', { class: 'chip needs' }, 'Not a git repo yet. Set up: git init, create the GitLab project, add it as origin.') : h('span', { class: 'chip' }, 'Not tracked in git (by design)')));
      else {
        const links = remoteLinks(p.git.remotes);
        if (!p.git.remotes.length) links.push(h('span', { class: 'chip needs' }, 'No remote. Set up: create the GitLab project, then add it as origin.'));
        else if (gl === 'github') links.push(h('span', { class: 'chip gh-only' }, 'Not on GitLab: add a GitLab remote to mirror it.'));
        if (p.shortcut && !p.git.remotes.some(r => r.web === p.shortcut)) links.push(h('a', { href: p.shortcut, target: '_blank', rel: 'noopener noreferrer' }, 'Open in GitLab.url'));
        rows.push(h('dd', {}, links));
        const facts = [h('span', { class: 'chip', title: 'Current branch' }, `⎇ ${p.git.branch || 'unknown'}`)];
        if (p.git.lastCommit) facts.push(h('span', { class: 'chip', title: p.git.lastCommit.subject }, `last commit ${p.git.lastCommit.date}`));
        if (p.git.changes) facts.push(h('span', { class: 'chip warn' }, `${p.git.changes} uncommitted change${p.git.changes === 1 ? '' : 's'}`));
        rows.push(h('dt', {}, 'Branch'), h('dd', {}, facts));
      }
    }
    if (p.urls.length) rows.push(h('dt', {}, 'Open'), h('dd', {}, p.urls.map(u => u.internal ? h('a', { class: 'btn small primary', href: u.url }, u.name) : h('a', { class: 'btn small quiet', href: u.url, target: '_blank', rel: 'noopener noreferrer', title: u.url }, `${u.name} ↗`))));
    if (p.docs.length) rows.push(h('dt', {}, 'Docs'), h('dd', {}, p.docs.map(d => h('button', { class: 'btn small quiet', type: 'button', title: 'Open in VS Code', onclick: () => openTarget(d.target, 'vscode') }, d.name))));
    const badges = p.services.map(id => serviceState?.(id)).filter(Boolean).map(s => h('span', { title: s.name }, serviceBadge(s, `${s.name.replace(/\s*\(.*\)$/, '')}: `)));
    return h('article', { class: `project ${GL[gl]?.cls || ''}`, 'data-project': p.id },
      h('div', { class: 'project-head' }, h('h3', {}, p.name), h('div', { class: 'row' }, gl && gl !== 'gitlab' ? glBadge(gl) : null, badges)),
      p.description ? h('p', {}, p.description) : null,
      p.note ? h('p', { class: 'note' }, p.note) : null,
      h('dl', { class: 'where' }, rows));
  }
  function serviceCard(s, after) {
    const toggle = h('button', { class: `btn ${s.running ? 'red' : 'green'}`, type: 'button', disabled: s.busy || (s.running && s.external) || (!s.running && !s.exists) }, s.running ? 'Stop' : 'Start');
    toggle.addEventListener('click', async () => {
      const action = s.running ? 'stop' : 'start';
      const plainName = s.name.replace(/\s*\(.*\)$/, '');
      if (action === 'stop' && s.confirmStop && !(await confirmBox(`Stop ${plainName}?`, [s.confirmStop], `Stop ${plainName}`, 'red'))) return;
      const label = toggle.textContent, disabled = toggle.disabled;
      toggle.disabled = true; toggle.textContent = action === 'stop' ? 'Stopping…' : 'Starting…';
      try { toast((await post('/api/service', { id: s.id, action })).message); } catch (e) { toast(e.message, 'error'); }
      finally { toggle.disabled = disabled; toggle.textContent = label; after?.(); }
    });
    return h('div', { class: `service${s.busy || (s.running && s.port && !s.responding) ? ' service-warn' : s.running ? ' service-on' : ''}`, 'data-service': s.id },
      h('div', { class: 'service-head' }, h('span', { class: `light ${s.busy || (s.running && s.port && !s.responding) ? 'busy' : s.running ? 'on' : ''}` }), h('h3', {}, s.name), serviceBadge(s)),
      s.description ? h('p', {}, s.description) : null,
      s.detail ? h('p', { class: 'hint', 'data-service-detail': true }, s.detail) : null,
      h('div', { class: 'row' }, toggle, s.url ? h('a', { class: `btn quiet${s.running ? '' : ' disabled'}`, href: s.url, target: '_blank', rel: 'noopener noreferrer' }, 'Open ↗') : null,
        !s.exists ? h('span', { class: 'missing' }, 'Not installed') : null));
  }
  function logsPanel(logs) {
    if (!logs.length) return { el: null, stop() { } };
    const con = makeConsole(true);
    let active = logs[0], pos = -1, poll = null;
    const tabs = logs.map(log => h('button', { type: 'button', role: 'tab', 'aria-selected': String(log === active), onclick: () => select(log) }, log.name));
    const pathText = h('code', {}, active.path);
    function select(log) {
      active = log; pos = -1; con.clear(); pathText.textContent = log.path;
      tabs.forEach((t, i) => t.setAttribute('aria-selected', String(logs[i] === log)));
      poll?.now();
    }
    poll = poller(async () => {
      const log = active;
      const r = await api(`/api/log?id=${encodeURIComponent(log.id)}&pos=${pos}`);
      if (log !== active) return 0;
      if (r.missing) { if (pos !== 0) { con.add('This log file does not exist yet. It appears once the program writes to it.', 'panel'); pos = 0; } return 2000; }
      if (r.reset) con.add('==================== log rewritten ====================', 'panel');
      if (r.start && !r.lines.length) con.add('(log is empty)', 'panel');
      con.addMany(r.lines); pos = r.pos;
      return r.more ? 50 : 1500;
    }, 1500);
    const el = h('div', { class: 'console-wrap' }, h('div', { class: 'tabs', role: 'tablist' }, tabs), con.box,
      h('div', { class: 'command-bar' }, h('span', { class: 'hint' }, 'File: '), pathText, h('span', { class: 'spacer' }), ...con.controls(h('button', { class: 'btn quiet', type: 'button', onclick: () => openTarget(active.target, 'folder') }, 'Show file'))));
    return { el, stop: () => poll.stop() };
  }

  // ---------- navigation ----------
  const { WORKSPACES, NAV, TABS, resolveRoute } = window.PanelNavigation;
  // What an add-on's page script registered (addon-host.js). A hook that throws never breaks the page.
  const hook = (id, name, ...args) => { try { return window.PanelAddons.get(id)[name]?.(...args); } catch (error) { console.warn(`Add-on ${id}:`, error); return undefined; } };
  const hooks = (name, ...args) => window.PanelAddons.ids().flatMap(id => hook(id, name, ...args) || []);
  const hasDot = item => Boolean(item.addon && window.PanelAddons.get(item.addon).dot);
  const navDots = {};
  function revealCurrentLink(nav) {
    const current = nav.querySelector('[aria-current="page"]');
    if (!current || nav.scrollWidth <= nav.clientWidth) return;
    const bounds = nav.getBoundingClientRect(), link = current.getBoundingClientRect();
    if (link.left < bounds.left) nav.scrollLeft += link.left - bounds.left - 8;
    else if (link.right > bounds.right) nav.scrollLeft += link.right - bounds.right + 8;
  }
  function renderNav() {
    const route = resolveRoute(location.pathname);
    const current = route?.workspace ? `/${route.workspace.id}` : route?.section === 'pc' ? '/pc' : route?.section === 'addon' ? NAV.find(item => item.addon === route.addon)?.path : location.pathname;
    $('#nav').replaceChildren(...NAV.map(item => {
      const dot = hasDot(item) ? h('span', { class: `nav-dot ${overviewError ? 'warn' : navDots[item.addon] || ''}`, 'data-status': item.addon, title: overviewError ? 'Status out of date' : null, 'aria-hidden': 'true' }) : null;
      return h('a', { href: item.path, 'data-link': true, 'aria-current': item.path === current ? 'page' : null }, h('span', { class: 'nav-icon' }, item.icon), item.name, dot,
        item.count ? h('span', { class: 'nav-count', hidden: true, 'aria-label': 'alerts needing attention' }) : null);
    }));
    window.PanelPCBadge?.draw();
    window.PanelTools?.drawAlertCount();
    revealCurrentLink($('#nav'));
  }
  // Sidebar dots: an add-on answers 'on', 'warn', 'bad' or '' for its own menu entry.
  function setDot(id, state) {
    navDots[id] = state || '';
    const dot = $(`#nav [data-status="${id}"]`);
    if (dot) { dot.className = `nav-dot ${navDots[id]}`; dot.removeAttribute('title'); }
  }
  function setDots(overview) { for (const item of NAV) if (hasDot(item)) setDot(item.addon, hook(item.addon, 'dot', overview)); }
  function header(eyebrow, title, sub, actions) {
    return h('div', { class: 'page-head' }, h('div', {}, h('p', { class: 'eyebrow' }, eyebrow), h('h1', {}, title), sub ? h('p', { class: 'sub' }, sub) : null), actions ? h('div', { class: 'row' }, actions) : null);
  }
  const pageLink = (path, label, cls = 'section-link') => h('a', { class: cls, href: path, 'data-link': true }, label);
  function pageChrome(route) {
    const crumbs = [h('li', {}, route.path === '/' ? h('span', { 'aria-current': 'page' }, 'Overview') : pageLink('/', 'Overview', ''))];
    if (route.workspace) crumbs.push(h('li', {}, route.section === 'overview' ? h('span', { 'aria-current': 'page' }, route.workspace.name) : pageLink(`/${route.workspace.id}`, route.workspace.name, '')));
    if (route.path !== '/' && (!route.workspace || route.section !== 'overview')) crumbs.push(h('li', {}, h('span', { 'aria-current': 'page' }, route.title)));
    return h('div', { class: 'page-chrome' },
      h('div', { class: 'row' }, route.parentPath ? pageLink(route.parentPath, `← Back to ${route.parentLabel}`, 'back-link') : null,
        h('nav', { class: 'breadcrumbs', 'aria-label': 'Breadcrumb' }, h('ol', {}, crumbs))),
      h('span', { class: 'page-meta' }, 'Local workspace'));
  }
  function workspaceTabs(route) {
    return h('nav', { class: 'workspace-tabs', 'aria-label': `${route.workspace.name} pages` }, route.workspace.sections.map(section =>
      h('a', { href: section.path, 'data-link': true, 'aria-current': route.section === section.id ? 'page' : null }, section.label)));
  }
  function summaryCard(label, value, detail) {
    return h('div', { class: 'summary-card' }, h('span', { class: 'summary-label' }, label), h('strong', {}, value), h('span', { class: 'hint' }, detail));
  }
  function statCard(title) {
    const t = h('span', { class: 'stat-title' }, title), v = h('span', { class: 'stat-value c-dim' }, '…'), d = h('span', { class: 'stat-detail' }, '');
    const el = h('div', { class: 'stat' }, t, v, d);
    return { el, t, set(value, color, detail, tip) { v.textContent = value; v.className = `stat-value c-${color}`; d.textContent = detail || ''; el.title = tip || ''; } };
  }
  function serviceActivity(o) {
    const items = o.services.map(s => ({
      id: s.id, name: s.name, description: s.description, active: s.running, changing: s.busy,
      tone: s.busy || (s.running && s.port && !s.responding) ? 'warn' : s.running ? 'on' : 'off',
      label: s.busy ? 'Working…' : s.running ? (s.port && !s.responding ? 'Starting' : s.external ? 'Running (outside panel)' : 'Running') : 'Stopped',
      path: s.page || '/'
    }));
    return [...items, ...hooks('activity', o)];
  }

  // The shell and workspace summaries share one request every four seconds.
  const overviewWatchers = new Set();
  let latestOverview = null, overviewError = null, overviewCheckedAt = null, overviewPoll = null;
  function watchOverview(update, fail) {
    const watcher = { update, fail };
    overviewWatchers.add(watcher);
    if (latestOverview) update(latestOverview);
    if (overviewError) fail?.(overviewError);
    return { now: () => overviewPoll?.now(), stop: () => overviewWatchers.delete(watcher) };
  }
  function runningStatus() {
    const box = $('#running-status'), count = $('#running-count'), names = $('#running-names'), list = $('#running-list'), updated = $('#running-updated');
    const light = $('summary .light', box), panelOnline = $('.sidebar-foot .online');
    let previous = '';
    const checked = () => overviewCheckedAt ? new Date(overviewCheckedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : null;
    watchOverview(o => {
      const items = serviceActivity(o), active = items.filter(s => s.active), visible = items.filter(s => s.active || s.changing);
      const pending = visible.length - active.length;
      box.classList.remove('is-stale');
      box.classList.toggle('is-empty', !visible.length);
      box.hidden = !items.length;   // nothing to watch on this PC yet
      light.className = `light ${visible.some(s => s.tone === 'warn') ? 'busy' : active.length ? 'on' : ''}`;
      const countText = `${active.length} running${pending ? ` · ${pending} changing` : ''}`;
      if (count.textContent !== countText) count.textContent = countText;
      names.textContent = visible.length ? visible.map(s => s.name.replace(/\s*\(.*\)$/, '')).join(' · ') : 'No monitored background services are running';
      updated.textContent = `Checked ${checked()} · Updates every 4 seconds · Monitored services on this PC`;
      panelOnline.textContent = 'Panel online'; panelOnline.classList.remove('unreachable');
      const snapshot = JSON.stringify(visible);
      if (snapshot !== previous) {
        previous = snapshot;
        list.replaceChildren(...(visible.length ? visible.map(s => h('a', { class: 'running-item', href: s.path, 'data-link': true, 'data-running-service': s.id },
          h('span', { class: `light ${s.tone === 'on' ? 'on' : 'busy'}`, 'aria-hidden': 'true' }),
          h('div', {}, h('strong', {}, s.name), h('small', {}, s.description)), h('span', { class: `badge ${s.tone}` }, s.label)))
          : [h('p', { class: 'hint' }, 'Start a server or website service from its controls when you need it.')]));
      }
    }, error => {
      box.classList.add('is-stale'); box.classList.remove('is-empty');
      light.className = 'light busy';
      const countText = latestOverview ? 'Status out of date' : 'Status unavailable';
      if (count.textContent !== countText) count.textContent = countText;
      names.textContent = 'Cannot check background services';
      updated.textContent = `${checked() ? `Last checked ${checked()} · ` : ''}${error.message} · Retrying automatically`;
      list.replaceChildren(h('p', { class: 'hint' }, 'Current service status is unknown until the panel reconnects.'));
      previous = '';
      panelOnline.textContent = 'Panel unreachable'; panelOnline.classList.add('unreachable');
      for (const dot of $('#nav').querySelectorAll('[data-status]')) { dot.className = 'nav-dot warn'; dot.title = 'Status out of date'; }
    });
    overviewPoll = poller(async () => {
      let o;
      try {
        o = await request('/api/overview', { signal: AbortSignal.timeout(10000) });
        if (!o || !Array.isArray(o.services) || !Array.isArray(o.workspaces) || !Array.isArray(o.places) || !o.counts || typeof o.counts !== 'object') {
          throw new Error('The service status response is incomplete.');
        }
      }
      catch (error) {
        overviewError = error;
        for (const watcher of overviewWatchers) { try { watcher.fail?.(error); } catch (e) { console.warn(e); } }
        return;
      }
      latestOverview = o; overviewError = null; overviewCheckedAt = Date.now();
      setDots(o);
      for (const watcher of overviewWatchers) { try { watcher.update(o); } catch (e) { console.warn(e); } }
    }, 4000);
  }

  // ---------- overview ----------
  // "Your PC": hardware from /api/pc/specs, read once per visit (the panel keeps the reading for hours).
  // Cards are packed into columns (app.css), so a short card never leaves a gap beside a tall one.
  // Shown on the Overview and on My PC → Overview (my-pc.js, through window.PanelSpecs).
  function specCard(c) {
    return h('article', { class: 'spec-card', 'data-spec': c.id },
      h('span', { class: 'summary-label' }, c.label), h('strong', {}, c.value),
      (c.details || []).map(line => h('p', { class: 'spec-detail' }, line)),
      c.items?.length ? h('ul', { class: 'spec-list' }, c.items.map(i => h('li', { class: i.warn ? 'warn' : null }, h('span', {}, i.text), [].concat(i.meta ?? []).map(line => h('span', { class: 'spec-meta' }, line))))) : null,
      c.note ? h('p', { class: `spec-note${c.note.warn ? ' warn' : ''}` }, c.note.text) : null);
  }
  function specsSection({ link = ['/pc', 'Health & updates →'] } = {}) {
    const grid = h('div', { class: 'spec-grid', 'aria-busy': 'true' }, h('p', { class: 'loading-state', role: 'status' }, 'Reading your PC’s specs…'));
    const sub = h('p', {}, 'Hardware as Windows reports it.');
    const refresh = h('button', { class: 'btn small quiet', type: 'button', title: 'Read the specs from Windows again' }, 'Refresh');
    let stopped = false;
    async function load(again) {
      refresh.disabled = true;
      if (again) refresh.textContent = 'Reading…';
      try {
        const s = await api(`/api/pc/specs${again ? '?refresh=1' : ''}`);
        if (stopped) return;
        sub.textContent = [s.computer, `read ${ago(s.at)}`, s.stale ? `refresh failed: ${s.stale}` : null].filter(Boolean).join(' · ');
        grid.replaceChildren(...s.cards.map(specCard));
      } catch (error) {
        if (!stopped) grid.replaceChildren(h('div', { class: 'page-error', role: 'status' }, h('p', {}, `PC specs unavailable · ${error.message}`)));
      } finally {
        if (!stopped) { refresh.disabled = false; refresh.textContent = 'Refresh'; grid.removeAttribute('aria-busy'); }
      }
    }
    refresh.addEventListener('click', () => load(true));
    load(false);
    const el = h('section', { class: 'section', 'aria-labelledby': 'pc-specs-title' },
      h('div', { class: 'section-head' }, h('div', {}, h('h2', { id: 'pc-specs-title' }, 'Your PC'), sub), h('div', { class: 'row' }, refresh, link ? pageLink(...link) : null)), grid);
    return { el, stop() { stopped = true; } };
  }
  window.PanelSpecs = { section: specsSection };
  // Global health summary (server /api/health-summary): alerts, disk space, internet and services in
  // one card. It reuses cached server readings and is polled slowly, so it costs little.
  function healthSummaryCard() {
    const card = h('section', { class: 'section', id: 'health-summary' },
      h('div', { class: 'section-head' }, h('div', {}, h('h2', {}, 'Health summary'), h('p', {}, 'A quick read of the whole PC and panel.')), h('span', { class: 'hint', role: 'status' }, 'Checking…')),
      h('div', { class: 'health-card' }, h('p', { class: 'hint' }, 'Reading the health summary…')));
    const statusLine = card.querySelector('.section-head .hint');
    const body = card.querySelector('.health-card');
    const LIGHT = { ok: 'on', warn: 'busy', bad: '', unknown: 'busy' };
    let stopped = false;
    const render = s => {
      body.className = `health-card status-${s.status}`;
      const checks = (s.checks || []).map(c => h('a', { class: 'health-check', href: c.link || '#', ...(c.link ? { 'data-link': true } : {}) },
        h('span', { class: `light ${LIGHT[c.status] || 'busy'}`, 'aria-hidden': 'true' }),
        h('div', { class: 'health-check-body' }, h('strong', {}, c.label), h('span', {}, c.detail || '')),
        h('span', { class: 'health-check-value' }, c.value || '')));
      body.replaceChildren(
        h('div', { class: 'health-top' },
          h('div', { class: 'health-score' }, h('span', { class: `light ${LIGHT[s.status] || 'busy'}` }), h('strong', {}, s.label || '')),
          h('p', { class: 'hint' }, `Checked ${new Date(s.checkedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} · updates every 30 seconds`)),
        h('div', { class: 'health-checks' }, ...checks));
      statusLine.textContent = '';
    };
    const poll = poller(async () => {
      try { const s = await api('/api/health-summary'); if (!stopped) render(s); }
      catch (e) { if (!stopped) statusLine.textContent = `Health summary unavailable · ${e.message}`; }
      return 30000;
    }, 30000);
    return { el: card, stop() { stopped = true; poll.stop(); } };
  }
  // Shortcuts on the Overview: the panel's own two, and any add-on that gives a "quick" line.
  const QUICK = { '/daily': 'Tasks, notes and focus', '/pc': 'Updates, health and backups', ...Object.fromEntries((window.PANEL_ADDONS || []).filter(a => a.quick && a.pages?.length).map(a => [a.pages[0].path, a.quick])) };
  // First visit on a new PC: what the panel found, and the add-ons that match it.
  function welcomeCard() {
    const slot = h('div');
    Promise.all([api('/api/addons'), api('/api/setup')]).then(([a, setup]) => {
      const found = a.addons.filter(x => x.found && !x.on && !x.private), folder = setup.projectsFolder;
      const close = async () => { slot.remove(); await post('/api/setup', { action: 'welcomed' }).catch(() => { }); };
      const add = found.length ? h('button', { class: 'btn primary', type: 'button', onclick: async () => {
        add.disabled = true;
        try { for (const x of found) await post('/api/addons', { action: 'on', id: x.id }); await post('/api/setup', { action: 'welcomed' }); await restartPanel(); }
        catch (error) { add.disabled = false; toast(error.message, 'error'); }
      } }, `Add ${found.length === 1 ? found[0].name : 'these'} and restart the panel`) : null;
      slot.append(h('section', { class: 'section settings-card welcome-card', 'aria-labelledby': 'welcome-title' }, h('h2', { id: 'welcome-title' }, 'Welcome'),
        h('p', {}, 'Your PC’s hardware, health, updates and network are read automatically. Nothing needs to be set up first.'),
        h('p', {}, folder ? ['Your projects folder looks like ', h('code', {}, folder), '. You can change it in Settings.'] : 'No projects folder was found. Choose one in Settings if you want your git repos listed.'),
        found.length ? [h('p', {}, 'These optional add-ons match programs on this PC:'), h('ul', {}, found.map(x => h('li', {}, h('strong', {}, x.name), ` – ${x.description}`)))] : h('p', {}, 'Optional add-ons are in Settings.'),
        h('div', { class: 'row' }, add, pageLink('/settings', 'See all add-ons', 'btn quiet'), h('button', { class: 'btn quiet', type: 'button', onclick: close }, 'Close'))));
    }).catch(() => { });
    return slot;
  }
  function overviewView(view) {
    const specs = specsSection();
    const health = healthSummaryCard();
    const running = h('div', { class: 'grid' }), cards = h('div', { class: 'workspace-grid' }), places = h('tbody');
    const summary = h('div', { class: 'summary-grid' }, summaryCard('Panel', '—', 'Loading your panel…')), welcome = h('div');
    const connection = h('span', { class: 'hint', role: 'status' }, 'Connecting…');
    const editProjects = h('button', { class: 'btn small quiet', type: 'button', hidden: true, onclick: () => openTarget('panel:projects', 'vscode') }, 'Edit projects.json');
    let live, workspaces;
    view.append(
      header('WORKSPACE OVERVIEW', 'Master Control Panel', 'This PC, your projects, and the servers you run.', pageLink('/repos', 'Browse repositories →', 'btn quiet')),
      welcome, summary,
      health.el,
      live = h('section', { class: 'section', id: 'live-services' }, h('div', { class: 'section-head' }, h('div', {}, h('h2', {}, 'Live services'), h('p', {}, 'Running services are highlighted. They keep running when you leave the panel.')), connection), running),
      h('div', { class: 'personal-tools' }, NAV.filter(item => QUICK[item.path]).map(item =>
        pageLink(item.path, [h('span', { class: 'nav-icon' }, item.icon), h('span', {}, h('strong', {}, item.name), h('small', {}, QUICK[item.path])), h('span', { 'aria-hidden': 'true' }, '\u2192')], 'personal-tool'))),
      specs.el,
      workspaces = h('section', { class: 'section', hidden: true }, h('div', { class: 'section-head' }, h('div', {}, h('h2', {}, 'Your workspaces'), h('p', {}, 'A dedicated space for each project.')), resolveRoute('/planned') ? pageLink('/planned', 'View planned additions →') : null), cards),
      h('details', { class: 'section details-panel' }, h('summary', {}, 'Folders & panel settings'),
        h('p', { class: 'hint' }, 'Quick access to the folders and settings on this computer.'),
        h('div', { class: 'table-wrap' }, h('table', {}, h('thead', {}, h('tr', {}, h('th', {}, 'What'), h('th', {}, 'Location'), h('th', {}, 'Notes'))), places)),
        h('div', { class: 'row' }, h('p', { class: 'hint' }, 'Panel files: '), editProjects, h('button', { class: 'btn small quiet', type: 'button', onclick: () => openTarget('panel:readme', 'vscode') }, 'Panel README'))));
    let first = true, stopped = false, previous = '';
    const poll = watchOverview(o => {
      if (stopped) return;
      running.classList.remove('status-stale'); summary.classList.remove('status-stale');
      const services = serviceActivity(o), projects = Object.values(o.counts).reduce((a, b) => a + b, 0);
      summary.replaceChildren(...[o.workspaces.length && summaryCard('Workspaces', String(o.workspaces.length), 'Organized by project'),
        services.length && summaryCard('Services running', `${services.filter(s => s.active).length} / ${services.length}`, 'Live on this computer'),
        projects && summaryCard('Registered projects', String(projects), 'Folders, tools, and repositories')].filter(Boolean));
      summary.hidden = !summary.children.length; live.hidden = !services.length; workspaces.hidden = !o.workspaces.length;
      connection.textContent = `Updated ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
      // checkedAt and the like change on every poll; the cards are rebuilt only when something they show did.
      const snapshot = JSON.stringify([services, o.services]);
      if (snapshot !== previous) {
        previous = snapshot;
        running.replaceChildren(...[...hooks('cards', o), ...o.services.map(s => ({ active: s.running, el: serviceCard(s, () => poll.now()) }))].sort((a, b) => Number(b.active) - Number(a.active)).map(s => s.el));
      }
      const status = w => { const now = hook(w.id, 'status', o); return now ? { text: now.text, cls: `workspace-status ${now.cls || ''}` } : { text: w.short || w.name, cls: 'ws-label' }; };
      if (!first) for (const el of cards.querySelectorAll('[data-workspace-status]')) {
        const w = o.workspaces.find(x => x.id === el.dataset.workspaceStatus);
        if (w) { const now = status(w); el.textContent = now.text; el.className = now.cls; }
      }
      if (first) {
        first = false;
        editProjects.hidden = !o.editable;
        if (o.welcome) welcome.append(welcomeCard());
        cards.replaceChildren(...o.workspaces.map(w => { const now = status(w); return h('a', { class: 'workspace-card', href: `/${w.id}`, 'data-link': true },
          h('div', { class: 'workspace-card-top' }, h('span', { class: 'ws-icon' }, w.icon), h('span', { class: 'workspace-count' }, `${o.counts[w.id]} project${o.counts[w.id] === 1 ? '' : 's'}`)),
          h('h2', {}, w.name), h('p', {}, WORKSPACES.find(x => x.id === w.id)?.description || w.description),
          h('div', { class: 'workspace-card-footer' }, h('span', { class: now.cls, 'data-workspace-status': w.id }, now.text), h('span', {}, 'Open workspace →'))); }));
        places.replaceChildren(...o.places.map(p => h('tr', {}, h('td', {}, h('strong', {}, p.name)), h('td', {}, h('div', { class: 'row' }, pathRow(p.target, p.path, p.exists))), h('td', { class: 'hint' }, p.note || ''))));
      }
    }, error => { if (!stopped) { connection.textContent = `Status out of date · ${error.message}`; running.classList.add('status-stale'); summary.classList.add('status-stale'); } });
    return () => { stopped = true; poll.stop(); specs.stop(); health.stop(); };
  }

  // ---------- workspaces ----------
  function workspaceSection(container, id, section) {
    let stopped = false, logs = null, servicePoll = null;
    const serviceGrid = h('div', { class: 'grid' }), projectGrid = h('div', { class: 'grid projects' }, h('p', { class: 'hint' }, 'Loading projects…'));
    const logSlot = h('div');
    const loading = h('p', { class: 'loading-state', role: 'status' }, 'Loading workspace…');
    container.append(loading);
    let state = new Map(), data = null;
    function renderProjects() { projectGrid.replaceChildren(...(data.projects.length ? data.projects.map(p => projectCard(p, sid => state.get(sid))) : [h('p', { class: 'empty' }, 'No projects yet. Add one to projects.json (see the README).')])); }
    function renderServices() { serviceGrid.replaceChildren(...[...state.values()].map(s => serviceCard(s, () => servicePoll?.now()))); }
    api(`/api/workspace?id=${encodeURIComponent(id)}`).then(result => {
      if (stopped) return;
      data = result;
      state = new Map(result.services.map(s => [s.id, s]));
      loading.remove();
      if (section === 'projects') { renderProjects(); container.append(projectGrid); }
      if (section === 'services') {
        renderServices(); container.append(result.services.length ? serviceGrid : h('p', { class: 'empty' }, 'No services are configured for this workspace yet.'));
      }
      if (section !== 'logs' && result.services.length) {
        servicePoll = poller(async () => {
          const all = (await api('/api/services')).services.filter(s => state.has(s.id));
          if (stopped) return;
          const changed = all.some(s => JSON.stringify(s) !== JSON.stringify(state.get(s.id)));
          state = new Map(all.map(s => [s.id, s]));
          if (changed) { if (section === 'services') renderServices(); else renderProjects(); }
        }, 3000);
      }
      if (section === 'logs') {
        if (result.logs.length) { logs = logsPanel(result.logs); logSlot.append(logs.el); container.append(logSlot); }
        else container.append(h('p', { class: 'empty' }, 'No application logs are configured for this workspace yet.'));
      }
      const note = hook(id, 'note', section);
      if (note) container.append(note);
    }).catch(error => { if (!stopped) container.replaceChildren(h('div', { class: 'page-error', role: 'status' }, h('p', {}, error.message), h('button', { class: 'btn quiet', type: 'button', onclick: render }, 'Try again'))); });
    return { stop() { stopped = true; servicePoll?.stop(); logs?.stop(); } };
  }

  function workspaceOverview(view, route) {
    const ws = route.workspace;
    const summary = h('div', { class: 'summary-grid' }, summaryCard('Workspace', ws.name, 'Loading live status…'));
    const updated = h('p', { class: 'hint', role: 'status' }, 'Connecting to local services…');
    view.append(header(ws.label, ws.name, ws.description, hook(ws.id, 'headerAction')), summary,
      h('section', { class: 'section' }, h('div', { class: 'section-head' }, h('div', {}, h('h2', {}, 'Workspace tools'), h('p', {}, 'Choose a page to keep your work focused.'))),
        h('div', { class: 'workspace-actions' }, ws.sections.filter(s => s.id !== 'overview').map(s =>
          h('a', { class: 'destination-card', href: s.path, 'data-link': true }, h('span', { class: 'destination-icon' }, s.icon),
            h('h3', {}, s.label), h('p', {}, s.description), h('span', { class: 'destination-footer' }, s.id === 'planned' ? 'View future additions →' : 'Open page →'))))),
      updated);
    let stopped = false;
    const poll = watchOverview(o => {
      if (stopped) return;
      summary.classList.remove('status-stale');
      const projectCount = o.counts[ws.id] || 0;
      const cards = [summaryCard('Registered projects', String(projectCount), 'Folders, tools, and source code')];
      const services = o.services.filter(s => s.page === `/${ws.id}/services`);
      cards.push(...(hook(ws.id, 'summary', o) || [['Services running', `${services.filter(s => s.running).length} / ${services.length}`, 'Manage services on their own page'], ['Quick access', 'Projects & logs', 'Open your projects and read their logs']]).map(card => summaryCard(...card)));
      summary.replaceChildren(...cards);
      updated.textContent = `Status updated ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} · Services keep running when you leave this page.`;
    }, error => { if (!stopped) { updated.textContent = `Status out of date · ${error.message}`; summary.classList.add('status-stale'); } });
    return () => { stopped = true; poll.stop(); };
  }

  function addonPage(view, route, page) {
    if (page) return page(view, route);
    view.append(header((window.PANEL_ADDONS || []).find(a => a.id === route.addon)?.name || 'ADD-ON', route.title, 'This page could not load.'),
      h('div', { class: 'page-error', role: 'status' }, h('p', {}, 'The add-on did not provide this page. If it was just updated, restart the panel in Settings.')));
    return null;
  }
  function workspacePage(view, route) {
    if (route.section === 'overview') return workspaceOverview(view, route);
    // The add-on's own page, else one that an add-on gives every workspace, else the standard one.
    const page = window.PanelAddons.get(route.workspace.id).pages?.[route.section] || window.PanelAddons.ids().map(id => window.PanelAddons.get(id).everyWorkspace?.[route.section]).find(Boolean);
    if (page) return page(view, route);
    const section = route.workspace.sections.find(s => s.id === route.section);
    const body = h('div');
    view.append(header(route.workspace.name, section.label, section.description), body);
    const content = workspaceSection(body, route.workspace.id, route.section);
    return () => content.stop();
  }

  // ---------- GitLab & repos ----------
  // Folders are collapsed groups and each repo is a one-line row that opens for details, so the
  // page stays short even with 300 repos. Check / Update use /api/repos/sync (fast-forward only).
  const SYNC = {
    queued: ['warn', 'Waiting'], working: ['warn', 'Working…'], current: ['on', 'Up to date'], updated: ['on', 'Updated'],
    behind: ['warn', 'Update available'], ahead: ['own', 'Unpushed commits'], diverged: ['off', 'Needs a merge'], dirty: ['off', 'Uncommitted changes'],
    error: ['off', 'Error'], 'no-remote': ['none', 'No remote'], 'no-upstream': ['none', 'No upstream branch']
  };
  function reposView(view) {
    const search = h('input', { type: 'search', placeholder: 'Search by name, folder, branch or GitLab path…', 'aria-label': 'Search repositories' });
    const host = h('select', { 'aria-label': 'Hosted on' }, h('option', { value: 'All hosts' }, 'All hosts'));
    const syncFilter = h('select', { 'aria-label': 'Update status' }, [['', 'Any update status'], ['attention', 'Needs attention'], ['behind', 'Update available'], ['updated', 'Updated'], ['error', 'Errors']].map(([v, t]) => h('option', { value: v }, t)));
    const glFilter = h('select', { 'aria-label': 'GitLab status' }, [['', 'Any GitLab status'], ['needs', 'Not on GitLab yet'], ['github', 'GitHub only'], ['gitlab', 'On GitLab']].map(([v, t]) => h('option', { value: v }, t)));
    const legend = h('div', { class: 'gl-legend' }), links = h('span', { class: 'row' });
    const extras = h('input', { type: 'checkbox' });
    const rescan = h('button', { class: 'btn quiet', type: 'button' }, 'Rescan folders');
    const check = h('button', { class: 'btn steel', type: 'button', title: 'Fetch from GitLab/GitHub and show which repos have new commits. Changes nothing.' }, 'Check for updates');
    const pull = h('button', { class: 'btn primary', type: 'button', title: 'Fetch, then fast-forward every repo that is only behind' }, 'Update all from GitLab');
    const progress = h('span', { class: 'action-label' });
    const tally = h('div', { class: 'row' });
    const expand = h('button', { class: 'btn small quiet', type: 'button' }, 'Expand all');
    const collapse = h('button', { class: 'btn small quiet', type: 'button' }, 'Collapse all');
    const summary = h('p', { class: 'hint' }, 'Scanning your projects folder…');
    const list = h('div', { class: 'repo-groups' });
    const openGroups = new Set(), openRepos = new Set();
    let repos = [], notInGit = [], base = '', results = {}, job = null, syncPoll = null, stopped = false, gitlab = null;
    // The quick switcher (Ctrl+K) passes the repo it opened.
    try { const wanted = sessionStorage.getItem('mcp.repos.search'); if (wanted) { search.value = wanted; sessionStorage.removeItem('mcp.repos.search'); } } catch { }

    // ---- GitLab setup: token, host and group for "Set up on GitLab" ----
    const glStatusLine = h('p', { class: 'hint', role: 'status' }, 'Checking your GitLab settings…');
    const glHost = h('input', { type: 'text', 'aria-label': 'GitLab address', placeholder: 'https://gitlab.com' });
    const glGroup = h('input', { type: 'text', 'aria-label': 'GitLab group', placeholder: 'your own account' });
    const glProtocol = h('select', { 'aria-label': 'Remote address type' }, h('option', { value: 'https' }, 'HTTPS (Git Credential Manager)'), h('option', { value: 'ssh' }, 'SSH key'));
    const glToken = h('input', { type: 'password', autocomplete: 'off', 'aria-label': 'GitLab personal access token', placeholder: 'glpat-…' });
    async function loadGitlab() {
      try {
        gitlab = await api('/api/repos/gitlab');
        if (stopped) return;
        glHost.value = gitlab.settings.host; glGroup.value = gitlab.settings.namespace; glProtocol.value = gitlab.settings.protocol;
        glStatusLine.textContent = !gitlab.tokenSet ? 'No GitLab token yet. Add one to use “Set up on GitLab”.' : gitlab.user ? `Signed in to ${gitlab.settings.host} as ${gitlab.user.username}. New projects go to ${gitlab.settings.namespace || 'your own account'}.` : `Token saved, but GitLab did not accept it: ${gitlab.error}`;
        glStatusLine.className = gitlab.tokenSet && !gitlab.user ? 'c-red' : 'hint';
      } catch (e) { if (!stopped) glStatusLine.textContent = e.message; }
    }
    const gitlabPanel = h('details', { class: 'details-panel' }, h('summary', {}, 'GitLab setup for new projects'),
      glStatusLine,
      h('div', { class: 'form-grid' }, h('label', {}, 'GitLab address'), glHost, h('label', {}, 'Group (optional)'), glGroup, h('label', {}, 'Add remotes as'), glProtocol),
      h('div', { class: 'row' }, h('button', { class: 'btn quiet', type: 'button', onclick: async () => {
        try { toast((await post('/api/repos/tools', { action: 'settings', settings: { host: glHost.value, namespace: glGroup.value, protocol: glProtocol.value } })).message); loadGitlab(); } catch (e) { toast(e.message, 'error'); }
      } }, 'Save settings')),
      h('div', { class: 'form-grid' }, h('label', {}, 'Personal access token'), glToken),
      h('p', { class: 'hint' }, 'Create one on GitLab under Preferences → Access tokens with the api scope. It is saved as the Windows user setting GITLAB_TOKEN (like your RCON passwords), never in a file, and only sent to the GitLab address above.'),
      h('div', { class: 'row' }, h('button', { class: 'btn quiet', type: 'button', onclick: async () => {
        try { const r = await post('/api/repos/tools', { action: 'token', token: glToken.value }); glToken.value = ''; toast(r.message); loadGitlab(); } catch (e) { toast(e.message, 'error'); }
      } }, 'Save token')));
    async function setUpOnGitlab(r) {
      if (!gitlab?.user) { gitlabPanel.open = true; gitlabPanel.scrollIntoView({ behavior: 'smooth' }); toast('Add a working GitLab token first.', 'error'); return; }
      const name = await modal(close => {
        const input = h('input', { type: 'text', value: r.name, maxlength: '100', 'aria-label': 'Project name' });
        const vis = h('select', { 'aria-label': 'Visibility' }, h('option', { value: 'private' }, 'Private'), h('option', { value: 'internal' }, 'Internal'));
        return [h('h2', {}, `Create ${r.name} on GitLab?`),
          h('p', {}, `A new ${gitlab.settings.namespace ? `project in ${gitlab.settings.namespace}` : 'project in your account'} on ${gitlab.settings.host}, added to this repo as ${r.remotes.some(x => x.name === 'origin') ? 'the remote “gitlab” (origin stays as it is)' : 'origin'}. Nothing is uploaded until you press Push.`),
          h('div', { class: 'form-grid' }, h('label', {}, 'Project name'), input, h('label', {}, 'Visibility'), vis),
          h('div', { class: 'dialog-actions' }, h('button', { class: 'btn quiet', type: 'button', onclick: () => close(null) }, 'Cancel'), h('button', { class: 'btn primary', type: 'button', onclick: () => close({ name: input.value, visibility: vis.value }) }, 'Create project'))];
      });
      if (!name) return;
      try {
        const created = await post('/api/repos/tools', { action: 'create', id: r.id, ...name });
        toast(created.message);
        await load(true);
        if (await confirmBox('Push to GitLab now?', [`Uploads ${r.branch || 'the current branch'} to ${created.web}.`], 'Push')) toast((await post('/api/repos/tools', { action: 'push', id: r.id, remote: created.remote })).message);
        load(true);
      } catch (e) { toast(e.message, 'error'); }
    }

    // ---- Stale branch report ----
    const staleBox = h('div', {}, h('p', { class: 'hint' }, 'Open this to list branches.'));
    const staleDays = h('input', { type: 'number', min: '7', max: '730', value: '60', 'aria-label': 'Days without a commit', class: 'pt-num' });
    async function loadStale(refresh) {
      staleBox.replaceChildren(h('p', { class: 'hint', role: 'status' }, 'Reading branches…'));
      try {
        const s = await api(`/api/repos/stale${refresh ? '?refresh=1' : ''}`);
        if (stopped) return;
        staleDays.value = String(s.staleDays);
        staleBox.replaceChildren(h('p', { class: 'hint' }, s.branchCount ? `${s.branchCount} branch${s.branchCount === 1 ? '' : 'es'} in ${s.repos.length} repo${s.repos.length === 1 ? '' : 's'}: no commit for ${s.staleDays} days, or deleted on GitLab (“gone”). Nothing is deleted here.` : `No branch is older than ${s.staleDays} days. Nice.`),
          ...s.repos.map(repo => h('details', { class: 'repo' }, h('summary', {}, h('span', { class: 'repo-name' }, repo.name), h('span', { class: 'chip' }, repo.rel), h('span', { class: 'badge warn' }, `${repo.branches.length} stale`)),
            h('div', { class: 'table-wrap' }, h('table', {}, h('thead', {}, h('tr', {}, ['Branch', 'Last commit', 'On GitLab'].map(x => h('th', {}, x)))),
              h('tbody', {}, repo.branches.map(b => h('tr', {}, h('td', {}, h('code', {}, b.name)), h('td', {}, `${b.days} days ago`), h('td', {}, b.gone ? h('span', { class: 'badge off' }, 'gone (deleted there)') : b.upstream || h('span', { class: 'hint' }, 'local only'))))))),
            h('p', { class: 'hint' }, 'To delete one, run git branch -d <name> in that repo. It refuses branches with unmerged work.'))));
      } catch (e) { if (!stopped) staleBox.replaceChildren(h('p', { class: 'c-red' }, e.message)); }
    }
    const stalePanel = h('details', { class: 'details-panel' }, h('summary', {}, 'Stale branch report'),
      h('div', { class: 'row' }, h('label', { class: 'check' }, 'Stale after', staleDays, 'days'),
        h('button', { class: 'btn small quiet', type: 'button', onclick: async () => { try { await post('/api/repos/tools', { action: 'settings', settings: { staleDays: Number(staleDays.value) } }); loadStale(true); } catch (e) { toast(e.message, 'error'); } } }, 'Apply'),
        h('button', { class: 'btn small quiet', type: 'button', onclick: () => loadStale(true) }, 'Check again')), staleBox);
    stalePanel.addEventListener('toggle', () => { if (stalePanel.open && !stalePanel.dataset.loaded) { stalePanel.dataset.loaded = '1'; loadStale(false); } });
    // ---- Repository sizes (repo-sizes.js): history, files and dependencies per checkout ----
    const sizes = window.PanelRepoSizes?.section() || null;

    view.append(
      header('LOCAL FOLDER ↔ GITLAB', 'GitLab & repos', 'Every git checkout on this PC, where it lives, and where it is hosted. Open a folder group, then a repo, to see its links and buttons.'),
      h('section', { class: 'sync-box' },
        h('div', {}, h('h2', {}, 'Keep this PC up to date with GitLab'),
          h('p', { class: 'hint' }, 'Update pulls new commits into every repo shown below that is only behind GitLab. It never overwrites your work: repos with uncommitted changes or unpushed commits are skipped and listed so you can deal with them. ', pageLink('/schedule', 'Check every day automatically →'))),
        h('div', { class: 'row' }, check, pull, progress), tally),
      gitlabPanel, stalePanel, sizes?.el || null,
      h('div', { class: 'section' }, legend,
        h('div', { class: 'filters' }, search, host, glFilter, syncFilter, h('label', { class: 'check', title: 'Git worktrees and third-party upstream plugin clones' }, extras, 'Show worktrees & upstream clones'), rescan),
        h('div', { class: 'row between' }, summary, h('div', { class: 'row' }, expand, collapse,
          links)),
        list));

    const hostOf = r => r.remotes.length ? r.remotes.map(x => x.provider) : ['No remote'];
    const providers = r => [...new Set(r.remotes.map(x => x.provider))];
    const glOf = r => glStatus(r.remotes);
    const glMatch = key => !glFilter.value || (glFilter.value === 'needs' ? ['none', 'not-git'].includes(key) : glFilter.value === key);
    function drawLegend() {
      const shown = repos.filter(r => extras.checked || (!r.worktree && !r.upstream));
      const count = key => shown.filter(r => glOf(r) === key).length;
      const item = (value, key, n, text) => h('button', { class: `btn small quiet legend-item${glFilter.value === value ? ' active' : ''}`, type: 'button', title: GL[key].tip,
        onclick: () => { glFilter.value = glFilter.value === value ? '' : value; draw(); } }, h('span', { class: `swatch ${GL[key].cls}` }), text, h('strong', {}, String(n)));
      legend.replaceChildren(h('span', { class: 'hint' }, 'GitLab colour code:'),
        item('gitlab', 'gitlab', count('gitlab'), 'On GitLab'),
        item('github', 'github', count('github'), 'GitHub only'),
        item('needs', 'none', count('none') + notInGit.length, 'Not on GitLab yet'),
        h('span', { class: 'hint' }, 'Click one to show only those.'));
    }
    function syncBadge(id) {
      const result = results[id];
      if (!result) return null;
      const [cls, text] = SYNC[result.state] || ['none', result.state];
      return h('span', { class: `badge ${cls}`, title: result.message }, text);
    }
    function visible() {
      const q = search.value.trim().toLowerCase();
      return repos.filter(r => {
        if (!extras.checked && (r.worktree || r.upstream)) return false;
        if (host.value !== 'All hosts' && !hostOf(r).includes(host.value)) return false;
        if (!glMatch(glOf(r))) return false;
        const state = results[r.id]?.state;
        if (syncFilter.value === 'attention' && !['behind', 'diverged', 'dirty', 'error', 'ahead'].includes(state)) return false;
        if (['behind', 'updated', 'error'].includes(syncFilter.value) && state !== syncFilter.value) return false;
        return !q || [r.name, r.rel, r.branch, ...r.remotes.map(x => x.web || x.url)].join(' ').toLowerCase().includes(q);
      });
    }
    function repoRow(r) {
      const gl = glOf(r);
      const details = h('details', { class: `repo ${GL[gl].cls}`, open: openRepos.has(r.id) });
      details.addEventListener('toggle', () => { details.open ? openRepos.add(r.id) : openRepos.delete(r.id); });
      const result = results[r.id];
      const update = result?.state === 'behind' ? h('button', { class: 'btn small primary', type: 'button', disabled: Boolean(job?.running), onclick: event => { event.preventDefault(); startSync('pull', [r.id]); } }, 'Update') : null;
      const copy = h('button', { class: 'btn small quiet', type: 'button', onclick: async () => flash(copy, (await copyText(r.path)) ? 'Copied' : 'Copy failed') }, 'Copy path');
      details.append(
        h('summary', {}, h('span', { class: 'repo-name' }, r.name), h('span', { class: 'chip' }, `⎇ ${r.branch || '-'}`),
          r.worktree ? h('span', { class: 'chip' }, 'worktree') : null, r.upstream ? h('span', { class: 'chip' }, 'upstream') : null,
          h('span', { class: 'repo-hosts' }, gl !== 'gitlab' ? glBadge(gl) : null, r.remotes.length ? providers(r).map(p => badgeFor({ provider: p })) : null),
          syncBadge(r.id), update),
        h('dl', { class: 'where' },
          h('dt', {}, 'Folder'), h('dd', {}, h('span', { class: 'path' }, r.path)),
          h('dt', {}, ''), h('dd', {}, h('button', { class: 'btn small quiet', type: 'button', onclick: () => openTarget(`repo:${r.id}`, 'folder') }, 'Open folder'),
            h('button', { class: 'btn small quiet', type: 'button', onclick: () => openTarget(`repo:${r.id}`, 'vscode') }, 'VS Code'), copy),
          h('dt', {}, 'GitLab'), h('dd', {}, r.remotes.length ? remoteLinks(r.remotes) : null, gl === 'none' ? h('span', { class: 'chip needs' }, 'Set up: create the GitLab project, then add it as origin.') : gl === 'github' ? h('span', { class: 'chip gh-only' }, 'Not on GitLab: add a GitLab remote to mirror it.') : null,
            gl === 'none' || gl === 'github' ? h('button', { class: 'btn small primary', type: 'button', onclick: () => setUpOnGitlab(r) }, 'Set up on GitLab') : null),
          r.shortcut && !r.remotes.some(x => x.web === r.shortcut) ? [h('dt', {}, 'Shortcut'), h('dd', {}, h('a', { href: r.shortcut, target: '_blank', rel: 'noopener noreferrer' }, r.shortcut))] : null,
          result && result.message ? [h('dt', {}, 'Update'), h('dd', {}, h('span', {}, result.message), result.upstream ? h('span', { class: 'chip' }, result.upstream) : null)] : null));
      return details;
    }
    function draw() {
      const rows = visible();
      const searching = Boolean(search.value.trim()) || Boolean(syncFilter.value) || Boolean(glFilter.value);
      const groups = new Map();
      for (const r of rows) { if (!groups.has(r.group)) groups.set(r.group, []); groups.get(r.group).push(r); }
      drawLegend();
      summary.textContent = `${rows.length} of ${repos.length} repos under ${base}.`;
      // Project folders from projects.json that are not git repos at all, so the scan can't list them.
      const q = search.value.trim().toLowerCase();
      const loose = notInGit.filter(p => glMatch('not-git') && !syncFilter.value && host.value === 'All hosts' && (!q || `${p.name} ${p.path}`.toLowerCase().includes(q)));
      const looseGroup = loose.length ? h('details', { class: 'repo-group', open: searching || openGroups.has('(not git)') },
        h('summary', {}, h('span', { class: 'group-name' }, 'Project folders that are not git repos yet'), h('span', { class: 'chip' }, `${loose.length} folder${loose.length === 1 ? '' : 's'}`), h('span', { class: 'badge needs' }, `${loose.length} not on GitLab`)),
        h('div', { class: 'repo-list' }, loose.map(p => h('details', { class: 'repo gl-none' },
          h('summary', {}, h('span', { class: 'repo-name' }, p.name), h('span', { class: 'chip' }, p.workspace), h('span', { class: 'repo-hosts' }, glBadge('not-git'))),
          h('dl', { class: 'where' }, h('dt', {}, 'Folder'), h('dd', {}, pathRow(p.target, p.path)),
            h('dt', {}, 'Set up'), h('dd', {}, h('span', { class: 'chip needs' }, 'Run git init in this folder, create the GitLab project, then add it as origin.'))))))) : null;
      if (looseGroup) looseGroup.addEventListener('toggle', () => { if (!searching) looseGroup.open ? openGroups.add('(not git)') : openGroups.delete('(not git)'); });
      list.replaceChildren(...(looseGroup ? [looseGroup] : []), ...[...groups].map(([name, items]) => {
        const group = h('details', { class: 'repo-group', open: searching || openGroups.has(name) });
        group.addEventListener('toggle', () => { if (!searching) group.open ? openGroups.add(name) : openGroups.delete(name); if (group.open && !group.dataset.filled) fill(); });
        const counts = {};
        for (const r of items) { const s = results[r.id]?.state; if (s) counts[s] = (counts[s] || 0) + 1; }
        const flags = [['behind', 'warn', 'to update'], ['updated', 'on', 'updated'], ['dirty', 'off', 'with changes'], ['diverged', 'off', 'need a merge'], ['error', 'off', 'errors']]
          .filter(([s]) => counts[s]).map(([s, cls, text]) => h('span', { class: `badge ${cls}` }, `${counts[s]} ${text}`));
        const needs = items.filter(r => glOf(r) === 'none').length, githubOnly = items.filter(r => glOf(r) === 'github').length;
        if (githubOnly) flags.unshift(h('span', { class: 'badge gh-only' }, `${githubOnly} GitHub only`));
        if (needs) flags.unshift(h('span', { class: 'badge needs' }, `${needs} not on GitLab`));
        group.append(h('summary', {}, h('span', { class: 'group-name' }, name), h('span', { class: 'chip' }, `${items.length} repo${items.length === 1 ? '' : 's'}`), flags));
        const body = h('div', { class: 'repo-list' });
        group.append(body);
        // Rows are built when a group opens, so 300 collapsed repos cost nothing.
        function fill() { group.dataset.filled = '1'; body.replaceChildren(...items.map(repoRow)); }
        if (group.open) fill();
        return group;
      }));
      if (!rows.length && !looseGroup) list.append(h('p', { class: 'empty' }, 'No repos match.'));
    }
    function drawSync() {
      const running = Boolean(job?.running);
      check.disabled = pull.disabled = running || !repos.length;
      progress.textContent = running ? `${job.pull ? 'Updating' : 'Checking'} ${job.done} of ${job.total}…` : job ? `${job.pull ? 'Update' : 'Check'} finished ${new Date(job.finishedAt).toLocaleTimeString()}.` : '';
      const counts = {};
      for (const r of Object.values(results)) counts[r.state] = (counts[r.state] || 0) + 1;
      tally.replaceChildren(...Object.entries(SYNC).filter(([s]) => counts[s] && !['queued', 'working'].includes(s)).map(([s, [cls, text]]) =>
        h('button', { class: 'btn small quiet', type: 'button', title: 'Show only these', onclick: () => { syncFilter.value = ['behind', 'updated', 'error'].includes(s) ? s : 'attention'; draw(); } }, h('span', { class: `badge ${cls}` }, text), String(counts[s]))));
    }
    async function refreshSync() {
      const r = await api('/api/repos/sync');
      if (stopped) return null;
      job = r.job; results = r.results;
      drawSync(); draw();
      return job?.running ? 1000 : null;
    }
    function watch() {
      if (stopped) return;
      syncPoll?.stop();
      syncPoll = poller(async () => { if (stopped) return 60000; const next = await refreshSync(); if (!next) { syncPoll.stop(); if (job?.pull) toast('Update finished. Repos that were skipped are marked; open them to see why.'); } return next || 60000; }, 1000);
    }
    async function startSync(mode, ids) {
      if (mode === 'pull' && ids.length > 1 && !(await confirmBox('Update all from GitLab?', [`This fetches ${ids.length} repos and fast-forwards the ones that are only behind.`, 'Repos with uncommitted changes or unpushed commits are skipped, so none of your local work is changed.'], 'Update all'))) return;
      try { const r = await post('/api/repos/sync', { mode, ids }); if (stopped) return; job = r.job; results = r.results; drawSync(); draw(); watch(); }
      catch (e) { toast(e.message, 'error'); }
    }
    async function load(again) {
      rescan.disabled = true; summary.textContent = 'Scanning your projects folder…';
      try {
        const r = await api(`/api/repos${again ? '?refresh=1' : ''}`);
        if (stopped) return;
        repos = r.repos; notInGit = r.notInGit || []; base = r.base;
        const chosen = host.value, hosts = [...new Set(repos.flatMap(hostOf))].sort();
        host.replaceChildren(...['All hosts', ...hosts].map(v => h('option', { value: v, selected: v === chosen }, v)));
        links.replaceChildren(...(r.links || []).filter(p => p.exists).map(p => h('button', { class: 'btn small quiet', type: 'button', title: p.note || p.path, onclick: () => openTarget(p.target, 'vscode') }, p.name)),
          r.source === 'none' ? pageLink('/settings', 'Choose your projects folder →') : h('button', { class: 'btn small quiet', type: 'button', onclick: () => openTarget('panel:base', 'folder') }, 'Open projects folder'));
        await refreshSync();
        if (!stopped && job?.running) watch();
      } catch (e) { if (!stopped) summary.textContent = e.message; } finally { if (!stopped) rescan.disabled = false; }
    }
    // Check / Update apply to the repos the filters show (worktrees and upstream clones only when ticked).
    check.addEventListener('click', () => startSync('check', visible().map(r => r.id)));
    pull.addEventListener('click', () => startSync('pull', visible().map(r => r.id)));
    for (const el of [search, host, glFilter, syncFilter, extras]) el.addEventListener(el === search ? 'input' : 'change', draw);
    expand.addEventListener('click', () => { for (const r of visible()) openGroups.add(r.group); draw(); });
    collapse.addEventListener('click', () => { openGroups.clear(); openRepos.clear(); draw(); });
    rescan.addEventListener('click', () => load(true));
    load(false);
    loadGitlab();
    return () => { stopped = true; syncPoll?.stop(); sizes?.stop(); };
  }

  // ---------- router ----------
  let cleanup = null;
  function pcPage(view, route) {
    const tabs = h('nav', { class: 'workspace-tabs', 'aria-label': 'My PC pages' },
      [['/pc', 'Overview'], ['/pc/performance', 'Performance'], ['/pc/stability', 'Stability & security'], ['/pc/network', 'Network'], ['/pc/disk', 'Disk space'], ['/pc/updates', 'Updates'], ['/pc/history', 'History'], ['/pc/notifications', 'Notifications'], ['/pc/system', 'Resources & startup'], ['/pc/backups', 'Backups'], ['/pc/apps', 'App cleanup'], ['/pc/hardware', 'Hardware']].map(([path, label]) =>
        h('a', { href: path, 'data-link': true, 'aria-current': route.path === path ? 'page' : null }, label)));
    view.append(tabs); revealCurrentLink(tabs);
    if (route.pcSection === 'hardware') return window.pcHardwareView(view);
    // A page added by an update the running panel has not loaded yet (pages are read from disk on every
    // visit, but the server's routes and script list only at start): say so instead of a blank page.
    const page = name => typeof window[name] === 'function' ? window[name](view) : (view.append(header('MY COMPUTER', route.title, 'This page needs a panel restart.'),
      h('div', { class: 'page-error', role: 'status' }, h('p', {}, 'This page came with an update that the running panel has not loaded yet. Restart the panel in Settings.'))), null);
    if (route.pcSection === 'performance') return page('pcPerformanceView');
    if (route.pcSection === 'stability') return page('pcStabilityView');
    if (route.pcSection === 'network') return page('pcNetworkView');
    if (route.pcSection === 'disk') return page('pcDiskView');
    if (route.pcSection === 'apps') {
      view.append(header('MY COMPUTER', 'App cleanup', 'Review optional Windows apps, choose what to remove, and find reinstall links.'));
      return window.pcAppsView(view);
    }
    if (['history', 'notifications'].includes(route.pcSection)) return window.pcRecordsView(view, { section: route.pcSection });
    if (route.pcSection === 'system') return window.systemToolsView(view);
    const maintenance = window.myPCView(view, { section: route.pcSection || 'overview' });
    if (route.pcSection !== 'backups') return maintenance;
    const backup = window.projectBackupsView(view);
    return () => { maintenance?.(); backup?.(); };
  }
  function render() {
    if (typeof cleanup === 'function') cleanup();
    cleanup = null;
    const view = $('#view');
    view.replaceChildren();
    renderNav();
    const route = resolveRoute(location.pathname);
    if (!route) {
      document.title = 'Page not found · Master Control Panel';
      view.append(header('PAGE NOT FOUND', 'This page is unavailable', 'Use the overview to find a workspace.'), pageLink('/', '← Back to Overview', 'btn quiet'));
    } else {
      document.title = `${route.title}${route.workspace && route.section !== 'overview' ? ` · ${route.workspace.name}` : ''} · Master Control Panel`;
      view.append(pageChrome(route));
      if (route.workspace) { const tabs = workspaceTabs(route); view.append(tabs); revealCurrentLink(tabs); }
      else if (TABS[route.addon]) { const tabs = h('nav', { class: 'workspace-tabs', 'aria-label': `${NAV.find(item => item.addon === route.addon).name} pages` }, TABS[route.addon].map(tab => h('a', { href: tab.path, 'data-link': true, 'aria-current': route.path === tab.path ? 'page' : null }, tab.label))); view.append(tabs); revealCurrentLink(tabs); }
      const tools = window.PanelTools;
      const core = { daily: () => window.dailyHubView(view), pc: () => pcPage(view, route), turbo: () => window.turboView(view), repos: () => reposView(view), settings: () => window.settingsView(view),
        alerts: () => tools.alertsView(view), schedule: () => tools.scheduleView(view), activity: () => tools.activityView(view), 'log-search': () => tools.logSearchView(view) };
      cleanup = route.workspace ? workspacePage(view, route) : route.section === 'addon' ? addonPage(view, route, window.PanelAddons.get(route.addon).pages?.[route.page]) : core[route.section] ? core[route.section]() : overviewView(view);
    }
    window.scrollTo(0, 0);
    view.focus({ preventScroll: true });
  }
  document.addEventListener('click', event => {
    const a = event.target.closest('a[data-link]');
    if (!a || a.target || a.hasAttribute('download') || event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.button !== 0) return;
    event.preventDefault();
    if (a.getAttribute('href') === location.pathname) return;
    history.pushState({}, '', a.getAttribute('href'));
    render();
  });
  window.addEventListener('popstate', render);
  // Asks the panel to restart, waits for the new one and reloads the page. Servers and websites keep running.
  async function restartPanel() {
    const before = (await api('/api/addons')).startedAt;
    await post('/api/restart', {});
    toast('The panel is restarting…');
    for (let i = 0; i < 120; i++) {
      await new Promise(resolve => setTimeout(resolve, 500));
      const now = await api('/api/addons').catch(() => null);
      if (now && now.startedAt !== before) { location.reload(); return; }
    }
    throw new Error('The panel did not come back. Open “Start Master Control Panel” to start it.');
  }
  $('#stop-panel').addEventListener('click', async () => {
    if (!(await confirmBox('Stop the Master Control Panel?', ['Servers and websites keep running. Reopen the panel with “Start Master Control Panel”.'], 'Stop panel', 'red'))) return;
    try {
      await post('/api/shutdown', {});
      if (typeof cleanup === 'function') cleanup();
      cleanup = null;
      overviewPoll?.stop();
      overviewWatchers.clear();
      $('#running-status').hidden = true;
      $('.sidebar-foot .online').textContent = 'Panel stopped';
      $('.sidebar-foot .online').classList.add('unreachable');
      $('#view').replaceChildren(h('div', { class: 'stopped-panel' }, h('h1', {}, 'Panel stopped'), h('p', { class: 'sub' }, 'Your servers and websites are still running. Open “Start Master Control Panel” to start it again.')));
    } catch (e) { toast(e.message, 'error'); }
  });
  applyTheme(currentTheme(), false);
  $('#theme-toggle')?.addEventListener('click', () => applyTheme(currentTheme() === 'light' ? 'dark' : 'light', true));
  if ('serviceWorker' in navigator && (location.protocol === 'https:' || ['localhost', '127.0.0.1'].includes(location.hostname))) {
    window.addEventListener('load', () => { navigator.serviceWorker.register('/sw.js').catch(() => { }); });
  }
  // For add-on pages and settings.js, which load after this file (docs/ADDONS.md lists what each one does).
  window.PanelHost = { $, h, request, api, post, toast, copyText, store, openTarget, flash, ago, poller, modal, choose, confirmBox, makeConsole, logsPanel, serviceCard, header, pageLink, summaryCard, statCard, setDot, hasPage: path => Boolean(resolveRoute(path)), refresh: () => render(), currentTheme, applyTheme, restartPanel };
  document.addEventListener('DOMContentLoaded', () => { render(); runningStatus(); });
})();
