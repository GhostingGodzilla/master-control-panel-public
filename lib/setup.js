'use strict';
// What the panel works out about this PC on its own: the optional projects.json, and the folder that
// holds the user's projects. A folder chosen in Settings is kept in .mcp-data/setup.json; "base" in
// projects.json wins over both, because the paths in that file are relative to it.
const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const fail = (status, message) => Object.assign(new Error(message), { status });
const isFolder = dir => { try { return fsSync.statSync(dir).isDirectory(); } catch { return false; } };
const same = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();

async function readConfig(root) {
  let text;
  try { text = await fs.readFile(path.join(root, 'projects.json'), 'utf8'); } catch (error) { if (error.code === 'ENOENT') return {}; throw error; }
  try { return JSON.parse(text.replace(/^\uFEFF/, '')); } catch (error) { throw new Error(`projects.json is not valid JSON: ${error.message}`); }
}

// Entries an add-on contributes (XAMPP's services, a log, a project). Yours in projects.json win.
function mergeConfig(config, extra) {
  for (const key of ['services', 'logs', 'projects']) for (const item of extra?.[key] || []) {
    config[key] ||= [];
    if (!config[key].some(own => own.id === item.id)) config[key].push(item);
  }
  for (const place of extra?.places || []) if (!(config.places ||= []).some(own => own.name === place.name)) config.places.push(place);
  return config;
}

// Usual places for code on Windows, most specific first.
function candidates(home) {
  const inHome = [['source', 'repos'], ['Documents', 'GitHub'], ['Documents', 'GitLab'], ['Documents', 'Projects'], ['Documents', 'repos'], ['GitHub'], ['Projects'], ['repos'], ['dev'], ['code'], ['git'], ['workspace'], ['Desktop', 'Projects']].map(p => path.join(home, ...p));
  const onDrives = [...'CDEFGHIJK'].flatMap(letter => ['Projects', 'repos', 'dev', 'code', 'git', 'GitHub', 'xampp\\htdocs'].map(name => `${letter}:\\${name}`));
  return [...inHome, ...onDrives];
}
// A git checkout directly inside, or one folder further down.
function holdsRepos(dir) {
  const list = folder => { try { return fsSync.readdirSync(folder, { withFileTypes: true }).filter(e => e.isDirectory() && !e.name.startsWith('.') && e.name !== 'node_modules').slice(0, 60).map(e => path.join(folder, e.name)); } catch { return []; } };
  const first = list(dir);
  return first.some(d => fsSync.existsSync(path.join(d, '.git'))) || first.some(d => list(d).some(sub => fsSync.existsSync(path.join(sub, '.git'))));
}

class Setup {
  constructor({ root, dataDir, config = {}, home = os.homedir(), places = candidates(home) }) {
    this.root = root; this.config = config; this.home = home; this.places = places; this.file = path.join(dataDir, 'setup.json');
    this.state = { projectsFolder: null, welcomed: false };
    try { const saved = JSON.parse(fsSync.readFileSync(this.file, 'utf8')); this.state = { projectsFolder: typeof saved.projectsFolder === 'string' ? saved.projectsFolder : null, welcomed: saved.welcomed === true }; } catch { }
  }
  suggestions() { return this.found ||= this.places.filter(dir => isFolder(dir) && !same(dir, path.dirname(this.root)) && holdsRepos(dir)).slice(0, 6); }
  // { folder, source }: source is "projects.json", "chosen", "found" or "none".
  projects() {
    if (this.config.base) return { folder: path.resolve(this.root, this.config.base), source: 'projects.json' };
    if (this.state.projectsFolder) return { folder: this.state.projectsFolder, source: 'chosen' };
    const [folder] = this.suggestions();
    return folder ? { folder, source: 'found' } : { folder: path.join(this.home, 'Projects'), source: 'none' };
  }
  view() {
    const { folder, source } = this.projects();
    return { projectsFolder: source === 'none' ? '' : folder, source, exists: isFolder(folder), suggestions: source === 'projects.json' ? [] : this.suggestions(), welcome: !this.state.welcomed && !this.config.workspaces?.length };
  }
  async act(body) {
    if (body.action === 'welcomed') { this.state.welcomed = true; await this.save(); return { message: '' }; }
    if (body.action !== 'projects-folder') throw fail(400, 'Unknown setup action.');
    if (this.config.base) throw fail(409, 'The projects folder is set by "base" in projects.json. Change it there.');
    const typed = String(body.folder || '').trim().replace(/^"|"$/g, '');
    if (!typed) { this.state.projectsFolder = null; await this.save(); return { message: 'The panel looks for your projects folder by itself again.' }; }
    if (!path.isAbsolute(typed) || typed.length > 300) throw fail(400, 'Enter the whole path, for example C:\\Users\\You\\Projects.');
    const folder = path.normalize(typed).replace(/(?<=[^:])\\+$/, '');
    if (!isFolder(folder)) throw fail(400, `That folder does not exist: ${folder}`);
    if (same(folder, path.parse(folder).root) || same(folder, this.home) || /^[a-z]:\\windows(\\|$)/i.test(folder)) throw fail(400, 'Choose the folder that holds your projects. A whole drive or user folder takes too long to scan.');
    this.state.projectsFolder = folder;
    await this.save();
    return { message: `Projects folder set to ${folder}.` };
  }
  async save() {
    await fs.mkdir(path.dirname(this.file), { recursive: true });
    await fs.writeFile(`${this.file}.tmp`, JSON.stringify(this.state, null, 2));
    await fs.rename(`${this.file}.tmp`, this.file);
  }
}

module.exports = { Setup, readConfig, mergeConfig };
