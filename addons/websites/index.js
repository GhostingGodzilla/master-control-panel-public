'use strict';
// Websites: XAMPP's Apache and MySQL, local site checks, database backups and grouped PHP errors.
const fs = require('node:fs');
const path = require('node:path');
const { WebsiteTools } = require('./lib/websites');
const MB = bytes => `${(bytes / 1024 / 1024).toFixed(1)} MB`;

// The folder in Settings, else the one projects.json starts Apache from, else a search of every drive.
function xamppFolder({ settings, config, findPath }) {
  if (settings.xampp) return path.resolve(settings.xampp);
  const apache = (config.services || []).find(s => s.id === 'apache')?.exe;
  if (apache) return path.resolve(apache, '..', '..', '..');
  const found = findPath('?:/xampp/apache/bin/httpd.exe');
  return found ? path.resolve(found, '..', '..', '..') : null;
}

// Added unless projects.json already has an entry with the same id.
exports.config = context => {
  const root = xamppFolder(context);
  if (!root || !fs.existsSync(root)) return null;
  const at = (...parts) => path.join(root, ...parts);
  return {
    services: [
      { id: 'apache', workspace: 'websites', name: 'Apache (XAMPP)', description: 'Serves your localhost websites.', exe: at('apache', 'bin', 'httpd.exe'), cwd: at('apache'), image: 'httpd.exe', port: 80, stop: 'image', url: 'http://localhost/', confirmStop: 'Every localhost website goes offline. Nothing else is stopped.' },
      { id: 'mysql', workspace: 'websites', name: 'MySQL (XAMPP)', description: 'Database for your local PHP sites.', exe: at('mysql', 'bin', 'mysqld.exe'), args: [`--defaults-file=${at('mysql', 'bin', 'my.ini')}`, '--standalone'], cwd: at('mysql'), image: 'mysqld.exe', port: 3306, stop: 'mysql' }
    ],
    logs: [{ id: 'apache-error', name: 'Apache errors', path: at('apache', 'logs', 'error.log') }, { id: 'apache-access', name: 'Apache requests', path: at('apache', 'logs', 'access.log') }, { id: 'mysql-error', name: 'MySQL errors', path: at('mysql', 'data', 'mysql_error.log') }],
    projects: [{ id: 'xampp', git: false, workspace: 'websites', name: 'XAMPP', path: root, description: `Apache and MySQL for your local PHP sites. Sites live in ${at('htdocs')}.`, services: ['apache', 'mysql'], logs: ['apache-error', 'mysql-error', 'apache-access'], urls: [{ name: 'phpMyAdmin (database manager)', url: 'http://localhost/phpmyadmin/' }] }],
    places: [{ name: 'XAMPP web root', path: at('htdocs'), note: 'Your local websites.' }]
  };
};

exports.create = context => {
  const { options, registry, services, dataDir, scheduler, alerts, logged } = context;
  const root = xamppFolder(context);
  const websites = options.websites || new WebsiteTools({ registry, services, dataDir, xampp: root });
  scheduler.register('mysql-backup', { label: 'Back up MySQL databases', source: 'websites', link: '/websites/backups', catchUp: true, defaults: { schedule: { every: 'day', time: '03:30' } },
    description: 'Every local database to a compressed file, keeping the newest copies. MySQL must be running.',
    run: async () => { const job = await websites.backupNow(); const ok = job.databases.filter(d => d.ok); return `${ok.length} of ${job.total} databases backed up (${MB(ok.reduce((n, d) => n + (d.bytes || 0), 0))}) in ${job.name}.${ok.length < job.total ? ` Failed: ${job.databases.filter(d => !d.ok).map(d => d.name).join(', ')}.` : ''}`; } });
  alerts.add('websites', async () => {
    await websites.ready;
    const out = [], statuses = new Map((await services.statusAll()).map(s => [s.id, s]));
    for (const site of websites.sites()) {
      const history = websites.state.results[site.url] || [], last = history.at(-1);
      if (!last || last.ok) continue;
      // A site that needs a stopped service (Apache, MySQL, its own server) is offline by choice, not broken.
      const needs = [...(registry.projects.find(p => p.id === site.project)?.services || []).map(id => statuses.get(id)), statuses.get(site.project)].filter(Boolean);
      const service = needs.find(s => !s.running);
      const since = [...websites.state.events].reverse().find(e => e.url === site.url && e.kind === 'down')?.at || last.checkedAt;
      const stopped = Boolean(service);
      out.push({ id: `site:${site.url}`, level: stopped ? 'info' : 'error', workspace: site.workspace, title: stopped ? `${site.name} is offline: ${service.name} is stopped` : `${site.name} is not responding`, detail: stopped ? 'Start it on the Services page when you need it.' : `${last.error || `HTTP ${last.status}`} at ${site.url}`, at: since,
        link: site.workspace === 'websites' ? '/websites/sites' : context.hasPage(`/${site.workspace}/services`) ? `/${site.workspace}/services` : '/websites/sites' });
    }
    const lastBackup = websites.state.last;
    if (lastBackup && lastBackup.ok === false) out.push({ id: `mysql-backup:${lastBackup.at}`, level: 'warn', workspace: 'websites', title: 'The last MySQL backup failed', detail: lastBackup.error || lastBackup.databases?.filter(d => !d.ok).map(d => `${d.name}: ${d.error}`).join('; ') || '', at: lastBackup.finishedAt || lastBackup.at, link: '/websites/backups' });
    return out;
  });
  return {
    expose: { websites },
    start: () => websites.start(),
    stop: () => websites.stop(),
    busy: () => websites.job?.running ? 'A MySQL backup is running. Wait for it to finish.' : null,
    get: { '/api/websites': () => websites.view() },
    post: { '/api/websites/action': async ({ body }) => logged(await websites.act(body), '/websites') }
  };
};
