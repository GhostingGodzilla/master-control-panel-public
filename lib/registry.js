'use strict';
// projects.json, resolved. Also the allowlist of folders and files the page may ask to open:
// the browser only ever sends an id such as "project:my-site", never a path.
const fsSync = require('node:fs');
const path = require('node:path');
const repos = require('./repos');

function httpError(status, message) { return Object.assign(new Error(message), { status }); }

class Registry {
  constructor(config, { root, dataDir }) {
    this.config = config;
    this.root = root;
    this.dataDir = dataDir;
    this.base = path.resolve(root, config.base || '..');
    this.targets = new Map();
    this.logClassifiers = {};   // an add-on colours its own log lines: { format: line => kind }
    this.workspaces = config.workspaces || [];
    this.logs = new Map((config.logs || []).map(l => [l.id, { ...l, path: this.resolve(l.path) }]));
    this.projects = (config.projects || []).map(p => ({ ...p, path: this.resolve(p.path) }));
    for (const p of this.projects) {
      this.allow(`project:${p.id}`, p.path);
      for (const doc of p.docs || []) this.allow(`project:${p.id}:doc:${doc}`, path.join(p.path, doc));
    }
    (config.places || []).forEach((place, i) => this.allow(`place:${i}`, this.resolve(place.path)));
    for (const [id, log] of this.logs) this.allow(`log:${id}`, log.path);
    this.allow('panel', root);
    this.allow('panel:base', this.base);
    this.allow('panel:projects', path.join(root, 'projects.json'));
    this.allow('panel:readme', path.join(root, 'README.md'));
  }
  // Drive paths and %ENV% stay absolute, $data/ is this panel's data folder, anything else is under the projects folder.
  resolve(value) {
    let p = String(value).replace(/%([A-Za-z0-9_]+)%/g, (m, name) => process.env[name] ?? m);
    if (p.startsWith('$data/')) return path.join(this.dataDir, p.slice(6));
    return path.isAbsolute(p) ? path.normalize(p) : path.join(this.base, p);
  }
  allow(id, target) { this.targets.set(id, target); }
  target(id) {
    const target = this.targets.get(id);
    if (!target) throw httpError(404, 'That item is not in the panel registry.');
    if (!fsSync.existsSync(target)) throw httpError(404, `Not found on this computer: ${target}`);
    return target;
  }

  places() {
    return (this.config.places || []).map((place, i) => {
      const full = this.resolve(place.path);
      return { name: place.name, note: place.note, path: full, target: `place:${i}`, repos: Boolean(place.repos), exists: fsSync.existsSync(full) };
    });
  }

  async project(p, withDetails = true) {
    let exists = false, isDir = false;
    try { const stat = fsSync.statSync(p.path); exists = true; isDir = stat.isDirectory(); } catch { }
    const git = exists && isDir ? await repos.readGit(p.path) : null;
    const details = git && withDetails ? await repos.gitDetails(p.path) : null;
    return {
      id: p.id, workspace: p.workspace, name: p.name, description: p.description || '', note: p.note || '',
      path: p.path, target: `project:${p.id}`, exists, isDir,
      git: git ? { ...git, ...details } : null, gitExpected: p.git !== false,
      shortcut: exists && isDir ? await repos.shortcutUrl(p.path) : null,
      urls: p.urls || [], services: p.services || [], logs: (p.logs || []).filter(id => this.logs.has(id)),
      docs: (p.docs || []).map(doc => ({ name: doc, target: `project:${p.id}:doc:${doc}`, exists: fsSync.existsSync(path.join(p.path, doc)) })).filter(d => d.exists)
    };
  }
  // Project folders that should be on GitLab but are not git repos yet (the repo scan cannot see them).
  async notInGit() {
    const list = await Promise.all(this.projects.filter(p => p.git !== false).map(async p => {
      try { if (!fsSync.statSync(p.path).isDirectory()) return null; } catch { return null; }
      return (await repos.readGit(p.path)) ? null : { id: p.id, name: p.name, path: p.path, target: `project:${p.id}`, workspace: p.workspace };
    }));
    return list.filter(Boolean);
  }
  projectsIn(workspace) { return Promise.all(this.projects.filter(p => !workspace || p.workspace === workspace).map(p => this.project(p))); }
  logList(ids) { return (ids || [...this.logs.keys()]).filter(id => this.logs.has(id)).map(id => { const l = this.logs.get(id); return { id, name: l.name, path: l.path, target: `log:${id}` }; }); }
}
module.exports = { Registry };
