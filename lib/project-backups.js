'use strict';
const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const win = require('./winproc');
const DAY = 86400000;
const EXCLUDED = new Set(['.git', 'node_modules', '.mcp-data', '.test-tmp', '.cache', '__pycache__', '.venv', 'venv', 'vendor', 'dist', 'build', 'target', '.next', '.nuxt', 'coverage']);
// Windows' own tar: Git for Windows may put another one first on PATH, and that one cannot make ZIP files.
const TAR = path.join(process.env.SystemRoot || 'C:/Windows', 'System32', 'tar.exe');
const PANEL_FILES = ['projects.json', '.mcp-data/daily-hub.json', '.mcp-data/pc-monitor.json', '.mcp-data/pc-apps.json', '.mcp-data/local-ai.json', '.mcp-data/project-backups.json'];
const fail = (status, message) => Object.assign(new Error(message), { status });
const key = p => path.resolve(p).toLowerCase();
const inside = (root, candidate) => { const relative = path.relative(key(root), key(candidate)); return relative === '' || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative)); };
const uuid = value => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
async function plainPath(target, allowMissing = false) {
  const absolute = path.resolve(target), parts = path.relative(path.parse(absolute).root, absolute).split(path.sep).filter(Boolean);
  let current = path.parse(absolute).root;
  for (const part of parts) {
    current = path.join(current, part);
    try { if ((await fs.lstat(current)).isSymbolicLink()) throw fail(400, 'Backup paths cannot use symbolic links or junctions.'); }
    catch (e) { if (allowMissing && e.code === 'ENOENT') return absolute; throw e; }
  }
  return absolute;
}
async function sha256(file) {
  return new Promise((resolve, reject) => { const hash = crypto.createHash('sha256'), stream = fsSync.createReadStream(file); stream.on('data', chunk => hash.update(chunk)); stream.once('error', reject); stream.once('end', () => resolve(hash.digest('hex'))); });
}
class ProjectBackups {
  constructor({ dataDir, registry, run = win.run, open = win.openTarget }) {
    this.dataDir = dataDir; this.registry = registry; this.run = run; this.open = open;
    this.file = path.join(dataDir, 'project-backups.json'); this.busy = false; this.job = null;
    this.state = { settings: { enabled: false, destination: '', sourceIds: [], keep: 7 }, archives: [], lastAttemptAt: null, lastSuccessAt: null, lastError: null };
    this.ready = fs.readFile(this.file, 'utf8').then(text => { const saved = JSON.parse(text); this.state = { ...this.state, ...saved, settings: { ...this.state.settings, ...saved.settings }, archives: Array.isArray(saved.archives) ? saved.archives : [] }; }).catch(e => { if (e.code !== 'ENOENT') throw e; });
  }
  async save() {
    const snapshot = JSON.stringify(this.state, null, 2), prior = this.saving || Promise.resolve();
    this.saving = prior.catch(() => {}).then(async () => { await fs.mkdir(this.dataDir, { recursive: true }); const temporary = this.file + '.tmp'; await fs.writeFile(temporary, snapshot); await fs.rename(temporary, this.file); }); return this.saving;
  }
  async sources() {
    const result = [], seen = new Set();
    for (const project of this.registry.projects || []) {
      if (project.git === false || !project.id || !project.path || seen.has(key(project.path))) continue;
      try {
        await plainPath(project.path);
        if (!(await fs.stat(project.path)).isDirectory()) continue;
        const git = await fs.stat(path.join(project.path, '.git'));
        if (!git.isDirectory() && !git.isFile()) continue;
        result.push({ id: project.id, name: project.name, path: path.resolve(project.path) }); seen.add(key(project.path));
      } catch (e) { if (!['ENOENT', 'ENOTDIR'].includes(e.code) && e.status !== 400) throw e; }
    }
    if (this.registry.root) {
      try {
        const panel = await plainPath(this.registry.root);
        if ((await fs.stat(path.join(panel, 'projects.json')).catch(() => fs.stat(path.join(panel, '.mcp-data')))) && !seen.has(key(panel))) result.push({ id: 'panel-data', name: 'Panel settings & personal data', path: panel, kind: 'panel-data' });
      } catch (e) { if (!['ENOENT', 'ENOTDIR'].includes(e.code) && e.status !== 400) throw e; }
    }
    return result;
  }
  async validateSettings(input) {
    if (typeof input.enabled !== 'boolean' || !Array.isArray(input.sourceIds) || input.sourceIds.length > 50 || input.sourceIds.some(id => typeof id !== 'string') || ![3,7,14,30].includes(input.keep)) throw fail(400, 'Choose projects, a destination and a supported retention count.');
    const ids = [...new Set(input.sourceIds)], available = await this.sources();
    const selected = ids.map(id => available.find(item => item.id === id));
    if (selected.some(item => !item)) throw fail(400, 'Only registered Git project folders can be backed up.');
    for (let i=0;i<selected.length;i++) for(let j=i+1;j<selected.length;j++) if(inside(selected[i].path, selected[j].path) || inside(selected[j].path, selected[i].path)) throw fail(400, 'Choose one project for overlapping folders, rather than backing up the same files twice.');
    let destination = typeof input.destination === 'string' ? input.destination.trim() : '';
    if (destination) {
      if (!path.isAbsolute(destination) || /^\\\\/.test(destination) || /[\0\r\n]/.test(destination)) throw fail(400, 'Use an absolute folder on a local drive for backups.');
      destination = path.resolve(destination);
      if (key(destination) === key(path.parse(destination).root)) throw fail(400, 'Choose a backup folder, not a drive root.');
      await plainPath(destination, true);
      for (const item of available) if (inside(item.path, destination) || inside(destination, item.path)) throw fail(400, 'The backup destination must be separate from registered project folders.');
    }
    if (input.enabled && (!destination || !ids.length)) throw fail(400, 'Choose at least one project and a backup destination before enabling daily backups.');
    return { enabled: input.enabled, destination, sourceIds: ids, keep: input.keep };
  }
  async view() {
    await this.ready;
    return { ...this.state, sources: await this.sources(), busy: this.busy, job: this.job, exclusions: [...EXCLUDED], note: 'Daily backups run while the panel is running. Archives include project files, not Git history, dependencies or generated build/cache folders. Restores always create a separate copy.' };
  }
  start() {
    const tick = async () => { try { await this.ready; if (this.state.settings.enabled && !this.busy && (!this.state.lastAttemptAt || Date.now() - this.state.lastAttemptAt >= DAY)) this.launchBackup(); } catch(e) { this.state.lastError = e.message; } };
    this.timer = setInterval(tick, 60000); this.timer.unref(); tick();
  }
  stop() { clearInterval(this.timer); }
  async files(source, kind) {
    const entries = []; let bytes = 0;
    if (kind === 'panel-data') {
      for (const relative of PANEL_FILES) {
        try {
          const full = await plainPath(path.join(source, relative)), stat = await fs.stat(full);
          if (stat.isFile()) { entries.push('./' + relative); bytes += stat.size; }
        } catch (e) { if (e.code !== 'ENOENT') throw e; }
      }
      return { entries, bytes };
    }
    const walk = async relative => {
      const folder = path.join(source, relative);
      for (const entry of await fs.readdir(folder, { withFileTypes: true })) {
        if (EXCLUDED.has(entry.name.toLowerCase())) continue;
        if (/[\r\n\0]/.test(entry.name)) throw fail(400, 'A project filename contains unsupported control characters.');
        const rel = path.join(relative, entry.name), full = path.join(source, rel), stat = await fs.lstat(full);
        if (stat.isSymbolicLink()) continue;
        if (stat.isDirectory()) await walk(rel);
        else if (stat.isFile()) { entries.push('./' + rel.split(path.sep).join('/')); bytes += stat.size; }
        if (entries.length > 50000 || bytes > 20 * 1024 ** 3) throw fail(413, 'This project exceeds the backup limit (50,000 files or 20 GB). Choose a smaller registered project.');
      }
    };
    await walk(''); return { entries, bytes };
  }
  async verify(archive, expectedEntries) {
    const listing = await this.run(TAR, ['-tf', archive], { timeout: 120000 });
    if (listing.code) throw new Error('The backup archive could not be read.');
    const names = listing.stdout.split(/\r?\n/).filter(Boolean).map(name => name.replace(/^\.\//, ''));
    if (!names.length || names.some(name => name.startsWith('/') || name.includes('\\') || name.split('/').includes('..') || /^[A-Za-z]:/.test(name) || /[\0\r\n]/.test(name))) throw new Error('The backup archive contains unsafe paths.');
    const verbose = await this.run(TAR, ['-tvf', archive], { timeout: 120000 });
    if (verbose.code || verbose.stdout.split(/\r?\n/).filter(Boolean).some(line => !line.startsWith('-'))) throw new Error('Only regular project files may be restored from this archive.');
    if (expectedEntries) {
      const expected = new Set(expectedEntries.map(name => name.replace(/^\.\//, '')));
      if (names.length !== expected.size || names.some(name => !expected.has(name))) throw new Error('The archive did not contain the expected project files.');
    }
    return names;
  }
  async destination() {
    const settings = await this.validateSettings(this.state.settings);
    if (!settings.destination || !settings.sourceIds.length) throw fail(400, 'Configure a destination and project selection first.');
    await fs.mkdir(settings.destination, { recursive: true }); await plainPath(settings.destination);
    const archives = path.join(settings.destination, 'archives'); await fs.mkdir(archives, { recursive: true }); await plainPath(archives);
    return { ...settings, archives };
  }
  launchBackup() {
    if (this.busy) throw fail(409, 'A backup or restore is already running.');
    this.busy = true; this.job = { running: true, type: 'backup', message: 'Preparing selected project backups...', results: [] };
    this.operation = this.backup().catch(async e => { this.state.lastError = e.message; this.job = { ...this.job, running: false, error: e.message }; await this.save(); }).finally(() => { this.busy = false; });
    // The operation is observed here even if the caller only polls progress.
    this.operation.catch(() => {}); return this.job;
  }
  async backup() {
    await this.ready; this.state.lastAttemptAt = Date.now(); this.state.lastError = null; await this.save();
    const settings = await this.destination(), available = await this.sources();
    for (const id of settings.sourceIds) {
      const source = available.find(item => item.id === id); if (!source) throw new Error('A selected project is no longer available.');
      this.job.message = `Backing up ${source.name}...`;
      const idArchive = crypto.randomUUID(), temporary = path.join(settings.archives, idArchive + '.pending.zip'), final = path.join(settings.archives, idArchive + '.zip'), list = path.join(this.dataDir, idArchive + '.filelist');
      try {
        await plainPath(source.path); const files = await this.files(source.path, source.kind); if (!files.entries.length) throw new Error(`${source.name} has no project files to archive.`);
        await fs.mkdir(this.dataDir, { recursive: true }); await fs.writeFile(list, files.entries.join('\0') + '\0');
        const result = await this.run(TAR, ['-a','-cf',temporary,'-C',source.path,'--null','-T',list], { timeout: 600000 });
        if (result.code) throw new Error(`Could not archive ${source.name}. Save open files and try again.`);
        await this.verify(temporary, files.entries); const digest = await sha256(temporary), stat = await fs.stat(temporary); await fs.rename(temporary, final);
        const record = { id: idArchive, sourceId: id, kind: source.kind || 'code', name: source.name, sourcePath: source.path, destination: settings.destination, at: Date.now(), bytes: stat.size, files: files.entries.length, sha256: digest };
        this.state.archives.unshift(record); this.job.results.push({ sourceId:id, name:source.name, ok:true }); await this.save();
      } catch(e) { this.job.results.push({sourceId:id,name:source.name,ok:false,message:e.message}); }
      finally { await fs.rm(list,{force:true}); await fs.rm(temporary,{force:true}); }
    }
    const failures = this.job.results.filter(item=>!item.ok);
    if (!failures.length) this.state.lastSuccessAt = Date.now();
    this.state.lastError = failures.length ? failures.map(item=>`${item.name}: ${item.message}`).join('; ') : null;
    await this.retain(settings); await this.save();
    this.job.running = false; this.job.message = `Project backups finished: ${this.job.results.length-failures.length} completed, ${failures.length} failed.`;
  }
  async retain(settings) {
    for (const sourceId of settings.sourceIds) {
      const records = this.state.archives.filter(item=>item.sourceId===sourceId && key(item.destination)===key(settings.destination)).sort((a,b)=>b.at-a.at);
      for (const record of records.slice(settings.keep)) {
        if (!uuid(record.id)) continue;
        const file=path.join(settings.archives,record.id+'.zip'); if(!inside(settings.archives,file))throw new Error('Invalid retention path.');
        try { await plainPath(file); await fs.unlink(file); } catch (e) { if (e.code !== 'ENOENT') throw e; }
        this.state.archives=this.state.archives.filter(item=>item.id!==record.id);
      }
    }
  }
  async restore(record) {
    let folder;
    try {
      await plainPath(record.destination);
      const archive=path.join(record.destination,'archives',record.id+'.zip');await plainPath(archive);
      if (await sha256(archive)!==record.sha256) throw new Error('The archive checksum does not match. The original project has not been changed.');
      await this.verify(archive);
      const restoreRoot=path.join(record.destination,'restored');await fs.mkdir(restoreRoot,{recursive:true});await plainPath(restoreRoot);
      folder=await fs.mkdtemp(path.join(restoreRoot,'project-')); if(!inside(restoreRoot,folder))throw new Error('Invalid restore path.');
      const result=await this.run(TAR,['-xf',archive,'-C',folder],{timeout:600000});if(result.code)throw new Error('Restoring the project copy failed.');
      await plainPath(folder); this.job={running:false,type:'restore',message:`Restored a separate copy of ${record.name}.`,path:folder};
      return folder;
    } catch(e) { this.job={running:false,type:'restore',error:e.message,message:'Restore did not complete. Original project files were not changed.'}; throw e; }
    finally {this.busy=false;}
  }
  async act(body) {
    await this.ready;
    if(this.busy)throw fail(409,'Wait for the backup or restore to finish.');
    if(body.action==='settings') { this.busy=true; try {const settings=await this.validateSettings(body);this.state.settings=settings;await this.save();return{message:'Project backup settings saved.'};} finally { this.busy=false; } }
    if(body.action==='backup')return{job:this.launchBackup(),message:'Project backup started.'};
    if(body.action==='restore') {
      if(!uuid(body.id))throw fail(400,'Choose an archive from the backup list.');const record=this.state.archives.find(item=>item.id===body.id);if(!record)throw fail(404,'Backup not found.');
      this.busy=true;this.job={running:true,type:'restore',message:`Restoring a separate copy of ${record.name}...`};this.operation=this.restore(record).catch(()=>{});return{message:'Restore started. The original project will not be overwritten.'};
    }
    if(body.action==='open-destination') {if(!this.state.settings.destination)throw fail(400,'Configure a backup destination first.');await plainPath(this.state.settings.destination);await this.open(this.state.settings.destination);return{message:'Opened the backup folder.'};}
    if(body.action==='open-restored') {const folder=this.job?.type==='restore'&&!this.job.running&&this.job.path;if(!folder)throw fail(404,'No restored copy is available in this session.');await plainPath(folder);await this.open(folder);return{message:'Opened the restored project copy.'};}
    throw fail(400,'Unknown project backup action.');
  }
}
module.exports={ProjectBackups,EXCLUDED,inside,plainPath};
