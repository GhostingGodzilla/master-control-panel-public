'use strict';
// Master Control Panel: one local website (http://127.0.0.1:38761) for this PC, its projects and the
// servers it runs. It binds to this PC only, accepts writes from its own pages only, and can open or
// start only what projects.json and the add-ons list. Optional parts live in addons/ (lib/addons.js).
const http = require('node:http');
const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { Addons, findPath } = require('./lib/addons');
const { Setup, readConfig, mergeConfig } = require('./lib/setup');
const { Registry } = require('./lib/registry');
const { Services } = require('./lib/services');
const { tail } = require('./lib/tail');
const { classifyGeneric } = require('./lib/log-format');
const { RepoSync } = require('./lib/sync');
const repos = require('./lib/repos');
const win = require('./lib/winproc');
const { DailyHub } = require('./lib/daily-hub');
const { SystemTools } = require('./lib/system-tools');
const { ProjectBackups } = require('./lib/project-backups');
const { PCMonitor } = require('./lib/pc-monitor');
const { PCSpecs } = require('./lib/pc-specs');
const { PCApps } = require('./lib/pc-apps');
const { PCHardware } = require('./lib/pc-hardware');
const { PCPerformance } = require('./lib/pc-performance');
const { PCStability } = require('./lib/pc-stability');
const { PCNetwork } = require('./lib/pc-network');
const { PCDisk } = require('./lib/pc-disk');
const { ActivityLog } = require('./lib/activity');
const { Scheduler } = require('./lib/scheduler');
const { Alerts } = require('./lib/alerts');
const { LogSearch } = require('./lib/log-search');
const { RepoTools } = require('./lib/repo-tools');
const { toast } = require('./lib/toast');
const { Turbo } = require('./lib/turbo');
const { LocalAI } = require('./lib/local-ai');
const { PanelSettings } = require('./lib/panel-settings');
const { PanelData } = require('./lib/panel-data');
const navigation = require('./public/navigation');
// MCP_PORT runs a second copy beside the normal one, for example while testing an update.
const DEFAULT_PORT = Number(process.env.MCP_PORT) || 38761;
const ROOT = __dirname;
const APP = 'master-control-panel';
const TYPES = { '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json; charset=utf-8' };

function httpError(status, message) { return Object.assign(new Error(message), { status }); }

async function createServer(options = {}) {
  const startedAt = Date.now();
  const root = options.root || ROOT;
  const dataDir = options.dataDir || path.join(root, '.mcp-data');
  const config = structuredClone(options.config || await readConfig(root));
  const setup = options.setup || new Setup({ root, dataDir, config: structuredClone(config) });
  // options.addons: 'all' or a list of ids (tests). Normally the choice made in Settings, else "addons" in projects.json.
  const addons = new Addons({ dir: options.addonsDir || path.join(ROOT, 'addons'), dataDir, only: options.addons ?? null, defaults: config.addons });
  const settingsOf = addon => addons.settingsFor(addon.manifest, config[addon.id]);
  await addons.load('read its settings', async (entry, addon) => { if (entry.config) mergeConfig(config, await entry.config({ config, settings: settingsOf(addon), findPath })); });
  if (!config.places) mergeConfig(config, { places: [{ name: 'All projects', path: '.', note: 'Every git checkout in here is listed on GitLab & repos.' }, { name: 'This panel', path: root, note: 'The panel’s own files.' }] });
  config.base = setup.projects().folder;
  repos.nameHosts(config.gitHosts);
  const registry = new Registry(config, { root, dataDir });
  registry.allow('panel:addons', addons.dir);
  // A workspace in projects.json that no add-on provides gets its own plain pages.
  const own = (config.workspaces || []).filter(w => /^[a-z][a-z0-9-]{1,30}$/.test(w.id) && !addons.installed.some(a => a.id === w.id) && !navigation.has(`/${w.id}`))
    .map(w => ({ id: w.id, name: w.name, icon: w.icon || 'PR', order: 160, workspace: { label: w.label || '', description: w.description || '', sections: [{ id: 'services', label: 'Services', description: 'Start, stop and open the services in this workspace.', icon: 'SV' }] } }));
  const menu = [...addons.client(), ...own];
  const pages = navigation.build(menu);
  registry.workspaces = pages.WORKSPACES.map(w => ({ id: w.id, name: w.name, short: w.name, icon: w.icon, label: w.label, description: w.description, ...(config.workspaces || []).find(c => c.id === w.id) }));
  const assets = new Map(fsSync.readdirSync(path.join(ROOT, 'public')).filter(name => TYPES[path.extname(name)]).map(name => [`/${name}`, [path.join(ROOT, 'public', name), TYPES[path.extname(name)]]]));
  for (const [url, asset] of addons.assets) assets.set(url, asset);
  // Appearance (theme) and the panel-data backup/restore tool, both keyed to this data folder.
  const panelSettings = options.panelSettings || new PanelSettings({ dataDir });
  const panelData = options.panelData || new PanelData({
    dataDir, files: addons.installed.flatMap(a => a.manifest?.data || []),
    // Restore first pauses the background writers (they keep saving their in-memory state, which
    // would overwrite the restored files), then reloads the appearance setting if it was restored.
    beforeWrite: async () => {
      for (const part of addons.loaded.values()) { try { await (part.pause || part.stop)?.(); } catch { } }
      for (const mod of [pc, pcNetwork, pcPerformance, pcStability, pcHardware, scheduler, turbo]) { try { await mod?.stop?.(); } catch { } }
      try { clearTimeout(activity.timer); activity.timer = null; } catch { }
      await new Promise(resolve => setTimeout(resolve, 150));
    },
    onRestore: async names => { if (names.includes('panel-settings.json')) await panelSettings.reload().catch(() => { }); }
  });
  const resolve = value => registry.resolve(value);
  const services = new Services(config.services || [], { resolve, dataDir });
  const open = options.open || win.openTarget;
  const index = await fs.readFile(path.join(ROOT, 'public', 'index.html'), 'utf8');
  const sync = options.sync || new RepoSync();
  const localAI = options.localAI || new LocalAI({ dataDir });
  const pc = options.pc || new PCMonitor({ dataDir, localAI, backup: config.backup });
  const pcSpecs = options.pcSpecs || new PCSpecs({ dataDir });
  const pcApps = options.pcApps || new PCApps({ dataDir });
  const activity = options.activity || new ActivityLog({ dataDir });
  const turbo = options.turbo || new Turbo({ dataDir, localAI, onEvent: e => activity.record({ source: 'turbo', link: '/turbo', ...e }) });
  pc.deferChecks = () => turbo.active;   // the daily maintenance scan waits while Turbo is on
  const daily = options.daily || new DailyHub({ dataDir });
  const systemTools = options.systemTools || new SystemTools({ registry, localAI, turbo, dataDir });
  turbo.resources ||= () => systemTools.sampleResources();   // per-program CPU and memory for the Turbo page
  const projectBackups = options.projectBackups || new ProjectBackups({ dataDir, registry });
  const notify = options.notify || toast;
  const scheduler = options.scheduler || new Scheduler({ dataDir, activity, notify });
  const alerts = options.alerts || new Alerts({ dataDir });
  const pcHardware = options.pcHardware || new PCHardware({ dataDir, specs: pcSpecs, activity });
  // My PC → Performance, Stability & security, Network and Disk space. Performance marks Turbo sessions
  // (the one running now first) on its history.
  const pcPerformance = options.pcPerformance || new PCPerformance({ dataDir, activity,
    sessions: () => [turbo.state?.on ? { since: turbo.state.since, until: null, games: turbo.state.seenGames || [] } : null, ...(turbo.history || [])].filter(Boolean) });
  const pcStability = options.pcStability || new PCStability({ dataDir, activity });
  const pcNetwork = options.pcNetwork || new PCNetwork({ dataDir, activity });
  const pcDisk = options.pcDisk || new PCDisk({ dataDir, labels: () => Object.fromEntries(Object.values(pcHardware.data?.volumes || {}).map(v => [v.drive, v.label || ''])) });
  const repoTools = options.repoTools || new RepoTools({ dataDir });
  const logSearch = new LogSearch({ logs: async () => {
    const owner = id => registry.projects.find(p => (p.logs || []).includes(id));
    const list = [...registry.logs.values()].map(l => ({ id: l.id, name: l.name, path: l.path, workspace: owner(l.id)?.workspace || '', project: owner(l.id)?.name || '' }));
    for (const part of addons.loaded.values()) list.push(...(part.logs?.() || []));
    return list;
  } });
  let lastRepoCheck = null;
  let repoCache = { at: 0, list: null, pending: null };

  function scanRepos(refresh) {
    if (repoCache.list && !refresh && Date.now() - repoCache.at < 600000) return repoCache;
    if (!repoCache.pending) {
      repoCache.pending = repos.scan(registry.base).then(list => {
        for (const repo of list) registry.allow(`repo:${repo.id}`, repo.path);
        repoCache = { at: Date.now(), list, pending: null };
        return repoCache;
      }, error => { repoCache.pending = null; throw error; });
    }
    return repoCache.pending;
  }

  // ---------- scheduled task types ----------
  scheduler.register('repo-check', { label: 'Check every repo against GitLab', source: 'repos', link: '/repos', catchUp: true, defaults: { schedule: { every: 'day', time: '09:00' } },
    description: 'Fetches every repo (read-only, nothing is pulled) and reports which are behind or have unpushed work.',
    run: async () => {
      const list = (await scanRepos(true)).list.filter(r => r.remotes.length && !r.worktree && !r.upstream);
      sync.start(list, false);
      for (let i = 0; i < 1200 && sync.job?.running; i++) await new Promise(r => setTimeout(r, 1000));
      const summary = RepoTools.summary(sync.view().results, list);
      lastRepoCheck = { at: Date.now(), ...summary };
      return summary.text;
    } });

  // ---------- alert sources ----------
  alerts.add('pc', async () => [
    ...(await pc.notificationsView()).alerts.map(a => ({ id: a.id, level: a.kind === 'disk' ? 'warn' : 'info', title: a.text, detail: 'From My PC maintenance checks.', at: a.at || null, link: '/pc/notifications' })),
    ...pcHardware.alerts(), ...pcStability.alerts(), ...pcPerformance.alerts(), ...pcNetwork.alerts()
  ]);
  const workspaceOf = source => registry.workspaces.some(w => w.id === source) ? source : '';
  alerts.add('schedule', () => scheduler.view().tasks.filter(t => t.enabled && t.last && !t.last.ok).map(t => ({ id: `task:${t.id}:${t.last.at}`, level: 'warn', workspace: workspaceOf(scheduler.types?.get?.(t.type)?.source), title: `Scheduled task failed: ${t.label}`, detail: t.last.message, at: t.last.at, link: '/schedule' })));
  alerts.add('repos', () => lastRepoCheck && (lastRepoCheck.counts.behind || lastRepoCheck.counts.ahead) ? [{ id: `repo-check:${lastRepoCheck.at}`, level: 'info', title: 'Repos need attention', detail: lastRepoCheck.text, at: lastRepoCheck.at, link: '/repos' }] : []);

  // ---------- add-ons ----------
  // The Services page a service belongs to: its own workspace, or the first one that lists it.
  const servicePage = id => {
    const service = services.list.find(s => s.id === id);
    const owner = [service?.workspace, ...registry.projects.filter(p => (p.services || []).includes(id)).map(p => p.workspace)].find(w => w && pages.has(`/${w}/services`));
    return owner ? `/${owner}/services` : '/';
  };
  for (const addon of addons.installed) if (addon.manifest) activity.addSource(addon.id, addon.manifest.name);
  await addons.load('start', async (entry, addon, keep) => {
    const record = event => activity.record({ source: addon.id, ...event });
    if (entry.create) keep(await entry.create({
      dir: addon.dir, settings: settingsOf(addon), config, options, root, dataDir, port: DEFAULT_PORT,
      registry, services, scheduler, alerts, activity, turbo, pcPerformance, localAI, notify, open, httpError,
      hasPage: pages.has, record,
      // Answers with the result and adds its message to the Activity timeline.
      logged(result, link, level = 'info') { if (result?.message) record({ level, text: result.message, link }); return result; }
    }));
  });
  if (addons.failed.size) alerts.add('addons', () => [...addons.failed].map(([id, message]) => ({ id, level: 'error', title: `The add-on “${addons.installed.find(a => a.id === id)?.manifest?.name || id}” could not start`, detail: message, at: startedAt, link: '/settings' })));

  async function overview() {
    const [serviceList, ...parts] = await Promise.all([
      services.statusAll(),
      ...[...addons.loaded].filter(([, part]) => part.overview).map(([id, part]) => part.overview().catch(error => { console.error(`Add-on ${id}: ${error.message}`); return {}; }))
    ]);
    const counts = Object.fromEntries(registry.workspaces.map(w => [w.id, registry.projects.filter(p => p.workspace === w.id).length]));
    const alertCount = await alerts.count().catch(() => 0);
    return { workspaces: registry.workspaces, counts, services: serviceList.map(s => ({ ...s, page: servicePage(s.id) })), places: registry.places(), base: registry.base, root, alertCount, welcome: setup.view().welcome, editable: fsSync.existsSync(path.join(root, 'projects.json')), ...Object.assign({}, ...parts) };
  }

  // One cheap, at-a-glance read of the whole PC and panel for the Overview health card. It reuses
  // cached readings (alerts, services, drive free space, network samples) and never starts a scan.
  async function healthSummary() {
    const [alertsView, serviceList, drives, net] = await Promise.all([
      alerts.view().catch(() => ({ counts: { error: 0, warn: 0, info: 0 } })),
      services.statusAll().catch(() => []),
      pcDisk.drives().catch(() => []),
      pcNetwork.view({ range: '24h' }).catch(() => null)
    ]);
    const counts = alertsView.counts || { error: 0, warn: 0, info: 0 };
    const checks = [];
    checks.push({
      id: 'alerts', label: 'Alerts', link: '/alerts',
      status: counts.error ? 'bad' : counts.warn ? 'warn' : 'ok',
      value: String(counts.error + counts.warn),
      detail: counts.error ? `${counts.error} error${counts.error === 1 ? '' : 's'}, ${counts.warn} warning${counts.warn === 1 ? '' : 's'}`
        : counts.warn ? `${counts.warn} warning${counts.warn === 1 ? '' : 's'}` : 'Nothing needs attention'
    });
    const lowest = drives.filter(d => d && d.total > 0).map(d => ({ ...d, freePct: d.free / d.total * 100 })).sort((a, b) => a.freePct - b.freePct)[0];
    checks.push(lowest ? {
      id: 'disk', label: 'Disk space', link: '/pc/disk',
      status: lowest.freePct < 5 ? 'bad' : lowest.freePct < 15 ? 'warn' : 'ok',
      value: `${lowest.freePct.toFixed(0)}% free`,
      detail: `${lowest.drive} ${lowest.label || ''}`.trim() + ` · ${(lowest.free / 1024 ** 3).toFixed(1)} GB free of ${(lowest.total / 1024 ** 3).toFixed(0)} GB`
    } : { id: 'disk', label: 'Disk space', link: '/pc/disk', status: 'unknown', value: '—', detail: 'No drives reported' });
    if (!net || !net.minutes) {
      checks.push({ id: 'internet', label: 'Internet', link: '/pc/network', status: 'unknown', value: '—', detail: 'No readings yet' });
    } else {
      const ongoing = (net.outages || []).find(o => o.ongoing);
      const loss = net.summary?.internetLoss;
      checks.push({
        id: 'internet', label: 'Internet', link: '/pc/network',
        status: ongoing ? 'bad' : loss != null && loss >= 5 ? 'warn' : 'ok',
        value: net.summary?.internetMs != null ? `${Math.round(net.summary.internetMs)} ms` : '—',
        detail: ongoing ? `Outage: ${ongoing.cause || 'no internet'}` : loss ? `${loss}% of pings lost` : 'Reachable'
      });
    }
    if (serviceList.length) {
      const running = serviceList.filter(s => s.running).length;
      const starting = serviceList.filter(s => s.running && s.port && !s.responding).length;
      checks.push({
        id: 'services', label: 'Services', link: servicePage(serviceList[0].id),
        status: starting ? 'warn' : 'ok',
        value: `${running} / ${serviceList.length}`,
        detail: starting ? `${starting} starting` : `${serviceList.length - running} stopped (start when needed)`
      });
    }
    const rank = { ok: 0, unknown: 1, warn: 2, bad: 3 };
    const status = checks.reduce((worst, c) => rank[c.status] > rank[worst] ? c.status : worst, 'ok');
    const label = status === 'bad' ? 'Needs attention' : status === 'warn' ? 'Check soon' : status === 'unknown' ? 'Limited data' : 'All good';
    return { status, label, checks, counts, checkedAt: Date.now() };
  }

  async function workspace(id) {
    const ws = registry.workspaces.find(w => w.id === id);
    if (!ws) throw httpError(404, 'Unknown workspace.');
    const projects = await registry.projectsIn(id);
    const serviceIds = [...new Set(projects.flatMap(p => p.services))];
    const logIds = [...new Set(projects.flatMap(p => p.logs))];
    return { workspace: ws, projects, services: await Promise.all(serviceIds.map(s => services.status(s))), logs: registry.logList(logIds) };
  }

  async function busyReason() {
    if (projectBackups.busy) return 'Wait for project backup or restore to finish.';
    await daily.queue;
    await pc.saving;
    if (localAI.busy || localAI.job?.running) return 'Wait for the AI operation or model download to finish before stopping the panel.';
    if (pc.job?.running || pc.install?.running) return 'Wait for the PC check or installer to finish before stopping the panel.';
    if (pcApps.job || pcApps.preparing) return 'Apps are being removed. Wait for that to finish before stopping the panel.';
    if (scheduler.running?.size) return 'A scheduled task is running. Wait for it to finish (see Scheduled tasks).';
    return addons.busy();
  }
  // Restart waits for this process to end before the new one starts, so both never write the same files.
  const relaunch = options.relaunch || (() => win.detached(process.execPath, [path.join(ROOT, 'scripts', 'launch.js'), '--no-browser', `--after=${process.pid}`], { cwd: ROOT }));

  const server = http.createServer(async (req, res) => {
    // A request that arrives while the panel is stopping finds no address: answer instead of crashing.
    const port = server.address()?.port;
    if (!port) { res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8' }); return res.end('{"error":"The panel is stopping."}'); }
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');   // other websites cannot load the panel's scripts or videos
    function json(status, value) { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(value)); }
    try {
      if (![`127.0.0.1:${port}`, `localhost:${port}`].includes(req.headers.host)) return json(403, { error: `Open the panel at http://127.0.0.1:${port}.` });
      const origin = `http://${req.headers.host}`;
      const url = new URL(req.url, origin);
      const route = url.pathname;

      // The page policy: scripts run only with this answer's nonce, and nothing loads from other sites.
      const policy = () => {
        const nonce = crypto.randomBytes(24).toString('hex');
        return { nonce, csp: `default-src 'none'; connect-src 'self'; img-src 'self' data:; media-src 'self' blob:; frame-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; style-src 'self'; script-src 'nonce-${nonce}'; manifest-src 'self'; worker-src 'self'` };
      };
      // An add-on's handler returns the JSON to send, or answers through res itself.
      const answer = async (handler, extra = {}) => {
        const value = await handler({ req, res, url, route, query: url.searchParams, origin, json, policy, ...extra });
        if (value !== undefined && !res.headersSent) json(200, value);
      };

      if (req.method === 'POST') {
        if (req.headers.origin !== origin || !String(req.headers['content-type']).startsWith('application/json')) return json(403, { error: 'Local panel requests only.' });
        const chunks = []; let bytes = 0;
        const limit = addons.limit(route) || { bytes: route === '/api/panel-data' ? 24 * 1024 * 1024 : 32768 };
        for await (const chunk of req) {
          bytes += chunk.length;
          if (bytes > limit.bytes) return json(413, { error: limit.message || 'Request too large.' });
          chunks.push(chunk);
        }
        let body;
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { return json(400, { error: 'Invalid JSON.' }); }
        if (!body || typeof body !== 'object') return json(400, { error: 'Invalid request.' });

        // Answers with the result and adds its message to the Activity timeline.
        const logged = (source, result, link, level = 'info') => { if (result?.message) activity.record({ source, level, text: result.message, link }); return json(200, result); };
        if (route === '/api/settings') { const view = await panelSettings.setTheme(body.theme); return json(200, { ...view, message: `Theme set to ${view.theme}.` }); }
        if (route === '/api/panel-data') {
          const result = await panelData.restore(body);
          result.message += ' Restart the panel to load the restored data and resume monitoring.';
          return json(200, result);
        }
        if (route === '/api/addons') return json(200, await addons.act(body, config));
        if (route === '/api/setup') {
          const result = await setup.act(body);
          if (body.action === 'projects-folder') { registry.base = setup.projects().folder; registry.allow('panel:base', registry.base); repoCache = { at: 0, list: null, pending: null }; }
          return json(200, { ...result, ...setup.view() });
        }
        if (route === '/api/daily/action') return json(200, await daily.act(body));
        if (route === '/api/pc/system/action') return json(200, await systemTools.act(body));
        if (route === '/api/pc/project-backups') return logged('pc', await projectBackups.act(body), '/pc/backups');
        if (route === '/api/pc/action') return logged('pc', await pc.act(body), '/pc/updates');
        if (route === '/api/pc/apps') return logged('pc', await pcApps.act(body), '/pc/apps');
        if (route === '/api/pc/hardware') return json(200, await pcHardware.act(body));
        // Clearing caches goes to Activity; scans and opening folders do not.
        if (route === '/api/pc/disk') { const result = await pcDisk.act(body); return body.action === 'clear' ? logged('pc', result, '/pc/disk') : json(200, result); }
        if (route === '/api/turbo') { const result = await turbo.act(body); if (body.action !== 'settings') activity.record({ source: 'turbo', text: result.message, link: '/turbo' }); return json(200, { ...result, state: turbo.view() }); }
        if (route === '/api/schedule') return json(200, await scheduler.act(body));
        if (route === '/api/alerts') return json(200, await alerts.act(body));
        if (route === '/api/log-search') return json(200, await logSearch.search(body));
        if (route === '/api/repos/tools') {
          const findRepo = async () => (await scanRepos(true)).list.find(r => r.id === String(body.id));
          if (body.action === 'settings') return json(200, await repoTools.saveSettings(body.settings || {}));
          if (body.action === 'token') return logged('repos', await repoTools.saveToken(body.token), '/repos');
          if (body.action === 'create') return logged('repos', await repoTools.createProject(await findRepo(), { name: body.name, visibility: body.visibility }), '/repos', 'ok');
          if (body.action === 'push') return logged('repos', await repoTools.push(await findRepo(), body.remote), '/repos', 'ok');
          return json(400, { error: 'Unknown repo action.' });
        }
        if (route === '/api/ai/action') return json(200, await localAI.act(body));
        if (route === '/api/ai/chat') return json(200, await localAI.chat(body));
        if (route === '/api/open') {
          const how = ['folder', 'vscode', 'default'].includes(body.how) ? body.how : 'folder';
          if (typeof body.target === 'string' && body.target.startsWith('repo:')) await scanRepos(false);
          const target = registry.target(String(body.target));
          await open(target, how);
          return json(200, { message: how === 'vscode' ? 'Opening in VS Code…' : 'Opening…', path: target });
        }
        if (route === '/api/repos/sync') {
          if (!['check', 'pull'].includes(body.mode) || !Array.isArray(body.ids)) return json(400, { error: 'Choose check or update and the repos to include.' });
          const { list } = await scanRepos(false);
          const wanted = new Set(body.ids.map(String));
          const result = sync.start(list.filter(r => wanted.has(r.id)), body.mode === 'pull');
          activity.record({ source: 'repos', text: `${body.mode === 'pull' ? 'Updating' : 'Checking'} ${wanted.size} repo${wanted.size === 1 ? '' : 's'} from GitLab.`, link: '/repos' });
          return json(200, result);
        }
        if (route === '/api/service') {
          const id = String(body.id);
          if (body.action === 'start') return logged('services', await services.start(id), servicePage(id));
          if (body.action === 'stop') { const result = await services.stop(id); for (const part of addons.loaded.values()) part.serviceStopped?.(id); return logged('services', result, servicePage(id)); }
          return json(400, { error: 'Unknown service action.' });
        }
        if (route === '/api/shutdown' || route === '/api/restart') {
          const reason = await busyReason();
          if (reason) return json(409, { error: reason });
          await activity.flush().catch(() => { });
          if (route === '/api/restart') server.once('close', () => relaunch());
          json(200, { stopped: true });
          server.close(); server.closeIdleConnections?.();
          return;
        }
        const action = addons.route('POST', route);
        if (action) return await answer(action, { body });
        return json(404, { error: 'Not found.' });
      }
      if (req.method !== 'GET') return json(405, { error: 'Method not allowed.' });

      if (route === '/api/addons') return json(200, { ...addons.view(config), startedAt });
      if (route === '/api/setup') return json(200, setup.view());
      if (route === '/api/daily') return json(200, await daily.view());
      if (route === '/api/daily/archive') return json(200, await daily.archive(url.searchParams.has('date') ? { date: url.searchParams.get('date') } : { q: url.searchParams.get('q') }));
      if (route === '/api/pc/hardware') return json(200, await pcHardware.view());
      if (route === '/api/pc/performance') return json(200, await pcPerformance.view({ range: url.searchParams.get('range') || '24h' }));
      if (route === '/api/pc/performance/live') return json(200, await pcPerformance.live());
      if (route === '/api/pc/performance/process') return json(200, await pcPerformance.processView({ name: url.searchParams.get('name') || '', range: url.searchParams.get('range') || '24h' }));
      if (route === '/api/pc/stability') return json(200, await pcStability.view({ days: Number(url.searchParams.get('days') || 30), refresh: url.searchParams.get('refresh') === '1' }));
      if (route === '/api/pc/devices') return json(200, await pcStability.devices({ refresh: url.searchParams.get('refresh') === '1' }));
      if (route === '/api/pc/network') return json(200, await pcNetwork.view({ range: url.searchParams.get('range') || '24h' }));
      if (route === '/api/pc/network/live') return json(200, await pcNetwork.live());
      if (route === '/api/pc/network/ports') return json(200, await pcNetwork.ports({ refresh: url.searchParams.get('refresh') === '1' }));
      if (route === '/api/pc/disk') return json(200, await pcDisk.view());
      if (route === '/api/pc/disk/folder') return json(200, await pcDisk.folder({ root: url.searchParams.get('root') || '', dir: url.searchParams.get('dir') || '' }));
      if (route === '/api/pc/disk/cleanup') return json(200, await pcDisk.cleanup({ refresh: url.searchParams.get('refresh') === '1' }));
      if (route === '/api/turbo/games') return json(200, { games: await turbo.launchable(url.searchParams.get('refresh') === '1') });
      if (route === '/api/repos/sizes') return json(200, await repoTools.sizeReport((await scanRepos(false)).list.filter(r => !r.worktree && !r.upstream), url.searchParams.get('refresh') === '1'));
      if (route === '/api/schedule') { await scheduler.ready; return json(200, scheduler.view()); }
      if (route === '/api/alerts') return json(200, await alerts.view({ workspace: url.searchParams.get('workspace') || '' }));
      if (route === '/api/activity') return json(200, await activity.view(Object.fromEntries(['source', 'level', 'q', 'limit'].map(k => [k, url.searchParams.get(k) || '']))));
      if (route === '/api/log-search/logs') return json(200, { logs: await logSearch.list() });
      if (route === '/api/search-index') {
        return json(200, { projects: registry.projects.map(p => ({ id: p.id, name: p.name, workspace: p.workspace, description: p.description || '' })),
          repos: (repoCache.list || []).filter(r => !r.worktree && !r.upstream).map(r => ({ id: r.id, name: r.name, rel: r.rel })) });
      }
      if (route === '/api/repos/gitlab') return json(200, await repoTools.status());
      if (route === '/api/repos/stale') return json(200, await repoTools.staleBranches((await scanRepos(false)).list.filter(r => !r.worktree && !r.upstream), url.searchParams.get('refresh') === '1'));
      if (route === '/api/pc/system') return json(200, await systemTools.view());
      if (route === '/api/pc/project-backups') return json(200, await projectBackups.view());
      if (route === '/api/pc/history') return json(200, await pc.historyView());
      if (route === '/api/pc/notifications') return json(200, await pc.notificationsView());
      if (route === '/api/pc/status') return json(200, await pc.view());
      if (route === '/api/pc/specs') return json(200, await pcSpecs.view({ refresh: url.searchParams.get('refresh') === '1' }));
      if (route === '/api/pc/apps') return json(200, await pcApps.view());
      if (route === '/api/turbo') { await turbo.ready; return json(200, turbo.view()); }
      if (route === '/api/turbo/preview') return json(200, await turbo.preview());
      if (route === '/api/turbo/usage') return json(200, await turbo.usage());
      if (route === '/api/ai/status') return json(200, await localAI.status());
      if (route === '/api/health') return json(200, { app: APP, root });
      if (route === '/api/settings') return json(200, await panelSettings.view());
      if (route === '/api/health-summary') return json(200, await healthSummary());
      if (route === '/api/panel-data') { res.setHeader('Content-Disposition', `attachment; filename="master-control-panel-backup-${new Date().toISOString().slice(0, 10)}.json"`); return json(200, await panelData.export()); }
      if (route === '/api/overview') return json(200, await overview());
      if (route === '/api/workspace') return json(200, await workspace(url.searchParams.get('id')));
      if (route === '/api/services') return json(200, { services: await services.statusAll() });
      if (route === '/api/repos') {
        const result = await scanRepos(url.searchParams.get('refresh') === '1');
        return json(200, { base: registry.base, scannedAt: result.at, repos: result.list, notInGit: await registry.notInGit(), source: setup.projects().source, links: registry.places().filter(p => p.repos) });
      }
      if (route === '/api/repos/sync') return json(200, sync.view());
      if (route === '/api/log') {
        const log = registry.logs.get(url.searchParams.get('id'));
        if (!log) return json(404, { error: 'Unknown log.' });
        const result = await tail(log.path, Number(url.searchParams.get('pos') ?? -1));
        const kind = registry.logClassifiers[log.format] || classifyGeneric;
        return json(200, { ...result, path: log.path, lines: result.lines.map(t => ({ t, k: kind(t) })) });
      }
      if (route === '/addons.js') { res.writeHead(200, { 'Content-Type': TYPES['.js'] }); return res.end(`window.PANEL_ADDONS = ${JSON.stringify(menu)};`); }
      const view = addons.route('GET', route);
      if (view) return await answer(view);

      if (pages.has(route)) {
        const { nonce, csp } = policy(), tags = addons.tags(nonce);
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': csp });
        const theme = await panelSettings.theme().catch(() => 'dark');
        return res.end(index.replace('{{ADDON_STYLES}}', () => tags.styles).replace('{{ADDON_SCRIPTS}}', () => tags.scripts).replaceAll('{{NONCE}}', nonce).replaceAll('{{THEME}}', theme === 'light' ? 'light' : 'dark'));
      }
      const asset = assets.get(route);
      if (asset) {
        res.writeHead(200, { 'Content-Type': asset[1] });
        return res.end(await fs.readFile(asset[0]));
      }
      return json(404, { error: 'Not found.' });
    } catch (error) {
      if (!res.headersSent) json(error.status || 500, { error: error.message, ...(error.needPassword ? { needPassword: true } : {}) });
      else res.end();
    }
  });
  server.requestTimeout = 60000;
  server.on('close', () => {
    for (const part of addons.loaded.values()) Promise.resolve().then(() => part.stop?.()).catch(() => { });
    pc.stop?.(); daily.stop?.(); projectBackups.stop?.();
    scheduler.stop?.(); pcHardware.stop?.(); turbo.unwatch?.(); activity.flush?.().catch(() => { });
    Promise.resolve(pcPerformance.stop?.()).catch(() => { }); pcStability.stop?.(); Promise.resolve(pcNetwork.stop?.()).catch(() => { }); pcDisk.stop?.();
  });
  if (options.monitorPC) {
    pc.start(); daily.start(); projectBackups.start();
    scheduler.start(); pcHardware.start();
    pcPerformance.start(); pcStability.start(); pcNetwork.start();
    for (const [id, part] of addons.loaded) { try { part.start?.(); } catch (error) { addons.failed.set(id, error.message); console.error(`Add-on ${id} could not start: ${error.message}`); } }
    activity.record({ source: 'panel', text: 'The panel started.' });
  }
  // Turbo keeps its state when the panel stops; the real panel picks it up again on start.
  server.on('close', () => turbo.stop());
  if (options.monitorPC) turbo.resume().catch(() => { });
  return { server, registry, services, scheduler, alerts, activity, panelSettings, panelData, healthSummary, addons, setup, ...Object.assign({}, ...[...addons.loaded.values()].map(part => part.expose)) };
}

if (require.main === module) {
  createServer({ monitorPC: true }).then(({ server }) => {
    server.on('error', error => { console.error(`Could not start the Master Control Panel: ${error.message}`); process.exitCode = 1; });
    server.listen(DEFAULT_PORT, '127.0.0.1', () => console.log(`Master Control Panel: http://127.0.0.1:${DEFAULT_PORT}`));
  }).catch(error => { console.error(`Could not load the Master Control Panel: ${error.message}`); process.exitCode = 1; });
}
module.exports = { createServer, DEFAULT_PORT, APP };
