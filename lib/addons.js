'use strict';
// Add-ons: optional parts of the panel, one folder each in addons/. addon.json describes the add-on
// (name, pages, scripts, data files); index.js, when there is one, runs inside the panel and adds its
// API routes, scheduled tasks and alerts. Only add-ons switched on in Settings are loaded, and nothing
// from the others is run. Adding one means copying its folder into addons/ and switching it on.
// See docs/ADDONS.md for the format.
const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const path = require('node:path');

const ID = /^[a-z][a-z0-9-]{1,30}$/;
const FILE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const PAGE = /^\/[a-z][a-z0-9-]*(\/[a-z0-9-]+)*$/;
const DATA = /^[a-z0-9][a-z0-9-]*\.json$/;
const TYPES = { '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json; charset=utf-8', '.woff2': 'font/woff2' };
const fail = (status, message) => Object.assign(new Error(message), { status });
const texts = (value, pattern) => (Array.isArray(value) ? value : []).filter(v => typeof v === 'string' && pattern.test(v));

function readManifest(dir) {
  const id = path.basename(dir);
  if (!ID.test(id)) throw new Error('The folder name may only use small letters, numbers and dashes.');
  const raw = JSON.parse(fsSync.readFileSync(path.join(dir, 'addon.json'), 'utf8').replace(/^﻿/, ''));
  if (raw.id !== id) throw new Error(`addon.json says "${raw.id}", but the folder is called "${id}".`);
  if (typeof raw.name !== 'string' || !raw.name.trim()) throw new Error('addon.json needs a name.');
  const pages = (Array.isArray(raw.pages) ? raw.pages : []).map(p => {
    if (!PAGE.test(p?.path) || typeof p.title !== 'string') throw new Error(`The page ${JSON.stringify(p?.path)} needs a path such as "/${id}" and a title.`);
    return { path: p.path, title: p.title, ...(p.tab ? { tab: String(p.tab) } : {}) };
  });
  const sections = list => (Array.isArray(list) ? list : []).map(s => {
    if (!ID.test(s?.id) || typeof s.label !== 'string') throw new Error(`The workspace section ${JSON.stringify(s?.id)} needs an id and a label.`);
    return { id: s.id, label: s.label, description: String(s.description || ''), icon: String(s.icon || s.label.slice(0, 2).toUpperCase()) };
  });
  return {
    id, name: raw.name.trim(), version: String(raw.version || '1.0.0'), description: String(raw.description || ''), icon: String(raw.icon || raw.name.slice(0, 2).toUpperCase()).slice(0, 4),
    private: raw.private === true, order: Number.isFinite(raw.order) ? raw.order : 150, quick: raw.quick ? String(raw.quick) : '', needs: raw.needs ? String(raw.needs) : '',
    workspace: raw.workspace ? { label: String(raw.workspace.label || raw.name.toUpperCase()), description: String(raw.workspace.description || raw.description || ''), sections: sections(raw.workspace.sections) } : null,
    everyWorkspace: sections(raw.everyWorkspace), pages,
    scripts: texts(raw.scripts, FILE), styles: texts(raw.styles, FILE), data: texts(raw.data, DATA), detect: texts(raw.detect, /^.{3,200}$/),
    settings: (Array.isArray(raw.settings) ? raw.settings : []).filter(s => /^[A-Za-z][A-Za-z0-9]{0,40}$/.test(s?.key)).map(s => ({ key: s.key, label: String(s.label || s.key), hint: String(s.hint || ''), default: String(s.default ?? '') }))
  };
}

// Every folder in addons/, including ones whose addon.json cannot be used (with the reason).
function readAddons(dir) {
  let names = [];
  try { names = fsSync.readdirSync(dir, { withFileTypes: true }).filter(e => e.isDirectory() && !e.name.startsWith('.')).map(e => e.name); } catch { }
  return names.map(name => {
    const folder = path.join(dir, name);
    try { return { id: name, dir: folder, manifest: readManifest(folder), error: null }; }
    catch (error) { return { id: name, dir: folder, manifest: null, error: error.code === 'ENOENT' ? 'This folder has no addon.json.' : error.message }; }
  }).sort((a, b) => (a.manifest?.order ?? 999) - (b.manifest?.order ?? 999) || a.id.localeCompare(b.id));
}

const expand = value => String(value).replace(/%([A-Za-z0-9_]+)%/g, (m, name) => process.env[name] ?? m);
// "%ENV%" works, and "?:/xampp" means that folder on any drive.
function findPath(pattern, exists = fsSync.existsSync) {
  const value = expand(pattern);
  const candidates = value.startsWith('?:') ? [...'CDEFGHIJKLMNOPQRSTUVWXYZ'].map(letter => letter + value.slice(1)) : [value];
  return candidates.find(candidate => exists(candidate)) || null;
}

class Addons {
  // defaults: the add-ons that are on until someone changes them in Settings ("addons" in projects.json).
  constructor({ dir, dataDir, only = null, defaults = [] }) {
    this.dir = dir; this.file = path.join(dataDir, 'addons.json'); this.only = only; this.saving = Promise.resolve();
    this.installed = readAddons(dir);
    this.state = { enabled: null, settings: {} };
    try {
      const saved = JSON.parse(fsSync.readFileSync(this.file, 'utf8'));
      if (Array.isArray(saved.enabled)) this.state.enabled = saved.enabled.map(String);
      if (saved.settings && typeof saved.settings === 'object') this.state.settings = saved.settings;
    } catch { }
    this.defaults = Array.isArray(defaults) ? defaults.map(String) : [];
    this.loaded = new Map();   // id -> what index.js returned, for the add-ons running now
    this.failed = new Map();
    // Settings changes apply after a restart, so what runs now is fixed here.
    this.active = this.installed.filter(a => a.manifest && this.wanted(a.id));
    this.assets = new Map();
    for (const a of this.active) {
      let files = [];
      try { files = fsSync.readdirSync(path.join(a.dir, 'public'), { withFileTypes: true }).filter(e => e.isFile()).map(e => e.name); } catch { }
      for (const file of files) { const type = TYPES[path.extname(file).toLowerCase()]; if (type && FILE.test(file)) this.assets.set(`/addons/${a.id}/${file}`, [path.join(a.dir, 'public', file), type]); }
    }
  }
  wanted(id) {
    if (this.only === 'all') return true;
    return (this.only || this.state.enabled || this.defaults).includes(id);
  }
  isActive(id) { return this.active.some(a => a.id === id); }
  manifests() { return this.active.map(a => a.manifest); }
  // Defaults from addon.json, then the add-on's block in projects.json, then what was saved in Settings.
  settingsFor(manifest, block = {}) {
    const saved = this.state.settings[manifest.id] || {};
    return Object.fromEntries(manifest.settings.map(s => [s.key, [saved[s.key], block?.[s.key], s.default].find(v => typeof v === 'string' && v.trim()) || '']));
  }
  // What the browser needs to build the menu and pages of the running add-ons.
  client() {
    return this.manifests().map(({ id, name, icon, order, quick, workspace, everyWorkspace, pages }) => ({ id, name, icon, order, quick, workspace, everyWorkspace, pages }));
  }
  // Script and stylesheet tags for the page. The names were checked when addon.json was read.
  tags(nonce) {
    const own = kind => this.active.flatMap(a => a.manifest[kind].map(file => `/addons/${a.id}/${file}`)).filter(url => this.assets.has(url));
    return { styles: own('styles').map(url => `<link rel="stylesheet" href="${url}">`).join('\n  '), scripts: own('scripts').map(url => `<script nonce="${nonce}" src="${url}"></script>`).join('\n  ') };
  }
  // Runs index.js of every active add-on. One that fails is reported and left out; the panel still starts.
  async load(step, run) {
    for (const addon of this.active) {
      if (this.failed.has(addon.id)) continue;
      try {
        if (!fsSync.existsSync(path.join(addon.dir, 'index.js'))) continue;
        await run(require(addon.dir), addon, result => { if (result) this.loaded.set(addon.id, result); });
      } catch (error) {
        this.failed.set(addon.id, error.message);
        console.error(`Add-on ${addon.id} could not ${step}: ${error.stack || error.message}`);
      }
    }
  }
  route(method, pathname) {
    for (const part of this.loaded.values()) { const handler = part[method === 'POST' ? 'post' : 'get']?.[pathname]; if (handler) return handler; }
    return null;
  }
  limit(pathname) {
    for (const part of this.loaded.values()) if (part.limits?.[pathname]) return part.limits[pathname];
    return null;
  }
  busy() {
    for (const part of this.loaded.values()) { const reason = part.busy?.(); if (reason) return reason; }
    return null;
  }
  // Settings page. "on" is the saved choice; "running" is what this panel process loaded.
  view(config = {}) {
    const current = readAddons(this.dir);   // a folder added while the panel runs shows up straight away
    const list = current.map(({ id, dir, manifest, error }) => {
      if (!manifest) return { id, name: id, folder: dir, error, on: false, running: false };
      const values = this.settingsFor(manifest, config[id]);
      return {
        id, name: manifest.name, version: manifest.version, icon: manifest.icon, description: manifest.description, needs: manifest.needs, private: manifest.private, folder: dir,
        on: this.wanted(id), running: this.isActive(id) && !this.failed.has(id), error: this.failed.get(id) || null,
        found: manifest.detect.length ? manifest.detect.map(p => findPath(p)).find(Boolean) || null : null,
        path: manifest.workspace ? `/${id}` : manifest.pages[0]?.path || null,
        settings: manifest.settings.map(s => ({ ...s, value: values[s.key] }))
      };
    });
    return { addons: list, folder: this.dir, restart: this.needsRestart || list.some(a => a.on !== (this.isActive(a.id))) };
  }
  async act(body, config = {}) {
    const addon = readAddons(this.dir).find(a => a.id === String(body.id));
    if (!addon) throw fail(404, 'That add-on is not in the addons folder.');
    if (!addon.manifest) throw fail(400, addon.error);
    const name = addon.manifest.name;
    if (body.action === 'on' || body.action === 'off') {
      const ids = new Set(this.only === 'all' ? this.installed.map(a => a.id) : this.only || this.state.enabled || this.defaults);
      if (body.action === 'on') ids.add(addon.id); else ids.delete(addon.id);
      this.only = null; this.state.enabled = [...ids];
      await this.save();
      return { message: `${name} is ${body.action}. Restart the panel to apply it.`, ...this.view(config) };
    }
    if (body.action === 'settings') {
      const values = {};
      for (const s of addon.manifest.settings) {
        const value = body.values?.[s.key];
        if (value === undefined) continue;
        if (typeof value !== 'string' || value.length > 500 || /[\r\n\0]/.test(value)) throw fail(400, `Check “${s.label}”.`);
        values[s.key] = value.trim();
      }
      this.state.settings[addon.id] = { ...this.state.settings[addon.id], ...values };
      this.needsRestart = true;
      await this.save();
      return { message: `${name} settings saved. Restart the panel to apply them.`, ...this.view(config) };
    }
    throw fail(400, 'Unknown add-on action.');
  }
  save() {
    const snapshot = JSON.stringify({ enabled: this.state.enabled, settings: this.state.settings }, null, 2);
    this.saving = this.saving.catch(() => { }).then(async () => {
      await fs.mkdir(path.dirname(this.file), { recursive: true });
      await fs.writeFile(`${this.file}.tmp`, snapshot);
      await fs.rename(`${this.file}.tmp`, this.file);
    });
    return this.saving;
  }
}

module.exports = { Addons, readAddons, readManifest, findPath, expand };
