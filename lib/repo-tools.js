'use strict';
// GitLab & repos extras:
//  - Stale branch report: local branches with no commit for a while, and branches whose GitLab copy
//    was deleted ("gone"). Read-only (git for-each-ref).
//  - One-click GitLab setup: for a repo that is not on GitLab yet, creates a private GitLab project
//    and adds it as a remote, after you confirm. Pushing is a separate button. The GitLab token lives
//    in the Windows user environment variable GITLAB_TOKEN (like the RCON passwords), never in files,
//    and is only ever sent to the GitLab host you chose.
//  - Daily repo check: a summary of the read-only "Check for updates" job, for Scheduled tasks.
const fs = require('node:fs/promises');
const path = require('node:path');
const win = require('./winproc');
const { forgetDetails } = require('./repos');

const GIT_ENV = { GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GIT_SSH_COMMAND: 'ssh -o BatchMode=yes -o ConnectTimeout=20' };
const TOKEN_VAR = 'GITLAB_TOKEN';
const STALE_CACHE_MS = 10 * 60000;
const SIZE_CACHE_MS = 6 * 60 * 60 * 1000;
const DEPENDENCY_DIRS = new Set(['node_modules', 'vendor', '.venv', 'venv', '__pycache__', 'dist', 'build', '.next', 'target']);
const fail = (status, message) => Object.assign(new Error(message), { status });
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

// "My Project!" -> "my-project"
function slug(name) { return String(name).toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[-._]+|[-._]+$/g, '').slice(0, 100) || 'project'; }
function cleanHost(value) {
  let url;
  try { url = new URL(String(value || '').trim()); } catch { throw fail(400, 'Enter the GitLab address, for example https://gitlab.com'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname.replace(/\/$/, '') || url.search) throw fail(400, 'Use an https address with no path, for example https://gitlab.com');
  return url.origin;
}
function formatBytes(value) {
  const bytes = Number(value) || 0;
  if (bytes >= 1024 ** 3) return (bytes / 1024 ** 3).toFixed(1).replace(/\.0$/, '') + ' GB';
  if (bytes >= 1024 ** 2) return (bytes / 1024 ** 2).toFixed(1).replace(/\.0$/, '') + ' MB';
  if (bytes >= 1024) return (bytes / 1024).toFixed(1).replace(/\.0$/, '') + ' KB';
  return bytes + ' B';
}
async function sumDir(dir, { skipDir = new Set(), includeRoot = true } = {}) {
  let total = 0;
  const queue = [dir];
  while (queue.length) {
    const current = queue.pop();
    let entries;
    try { entries = await fs.readdir(current, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === '.git' || skipDir.has(entry.name)) continue;
        queue.push(full);
      } else if (entry.isFile()) {
        try { total += (await fs.stat(full)).size; } catch { }
      }
    }
  }
  return total;
}
async function scanWorking(root) {
  const output = { bytes: 0, dependencies: 0, bigFiles: [] };
  const stack = [root];
  while (stack.length) {
    const current = stack.pop();
    let entries;
    try { entries = await fs.readdir(current, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(current, entry.name);
      if (entry.name === '.git') continue;
      if (entry.isDirectory()) {
        if (DEPENDENCY_DIRS.has(entry.name)) {
          output.dependencies += await sumDir(full);   // nested node_modules inside it count too
          continue;
        }
        stack.push(full);
        continue;
      }
      if (!entry.isFile()) continue;
      let stat;
      try { stat = await fs.stat(full); } catch { continue; }
      output.bytes += stat.size;
      if (stat.size >= 50 * 1024 * 1024) output.bigFiles.push({ path: full.replace(root + path.sep, '').replace(/\\/g, '/'), bytes: stat.size });
    }
  }
  output.bigFiles = output.bigFiles.sort((a, b) => b.bytes - a.bytes).slice(0, 5);
  return output;
}
// Parses `git for-each-ref` lines: name|unix time|upstream|track
function parseBranches(text, now, staleDays) {
  return String(text).split(/\r?\n/).filter(Boolean).map(line => {
    const [name, time, upstream, track] = line.split('|');
    const at = Number(time) * 1000, days = Math.floor((now - at) / 86400000);
    const gone = /\[gone\]/.test(track || '');
    return { name, at, days, upstream: upstream || '', gone, stale: days >= staleDays };
  });
}

class RepoTools {
  constructor({ dataDir, run = win.run, fetch: fetcher = fetch, now = Date.now, powershell = win.powershell, env = process.env }) {
    this.file = path.join(dataDir, 'repo-tools.json'); this.run = run; this.fetch = fetcher; this.now = now; this.ps = powershell; this.env = env;
    this.settings = { host: 'https://gitlab.com', namespace: '', protocol: 'https', staleDays: 60 };
    this.staleCache = null; this.stalePending = null; this.sizeReportCache = { at: 0, value: null };
    this.sizeReportRunning = false; this.sizeReportPromise = null; this.token = null;
    this.ready = fs.readFile(this.file, 'utf8').then(text => {
      const saved = JSON.parse(text);
      if (saved.settings) this.settings = { ...this.settings, ...saved.settings };
      if (saved.sizeReport && saved.sizeReport.value) this.sizeReportCache = saved.sizeReport;
    }).catch(() => { });
  }
  git(dir, args, timeout = 20000) { return this.run('git', ['-C', dir, ...args], { timeout, env: GIT_ENV }); }
  async save() {
    await fs.mkdir(path.dirname(this.file), { recursive: true });
    await fs.writeFile(`${this.file}.tmp`, JSON.stringify({ settings: this.settings, sizeReport: this.sizeReportCache }));
    await fs.rename(`${this.file}.tmp`, this.file);
  }

  // ---------- repository size report ----------
  async sizeReport(repos, refresh = false) {
    await this.ready;
    const cached = this.sizeReportCache && this.sizeReportCache.value;
    if (!refresh && cached && this.now() - this.sizeReportCache.at < SIZE_CACHE_MS) return cached;
    if (this.sizeReportRunning) return { ...(this.sizeReportCache.value || { repos: [], totals: { git: 0, work: 0, dependencies: 0, total: 0 } }), running: true };
    const last = cached ? { ...cached, running: true } : { at: this.now(), running: true, repos: [], totals: { git: 0, work: 0, dependencies: 0, total: 0 } };
    this.sizeReportRunning = true;
    this.sizeReportPromise = (async () => {
      const report = await this.collectSizeReport(repos);
      this.sizeReportCache = { at: this.now(), value: report };
      await this.save();
      return report;
    })().finally(() => {
      this.sizeReportRunning = false; this.sizeReportPromise = null;
    });
    return last;
  }
  async collectSizeReport(repos) {
    const report = { at: this.now(), running: false, repos: [], totals: { git: 0, work: 0, dependencies: 0, total: 0 } };
    const entries = await Promise.all((repos || []).map(async repo => {
      let git = 0; let work = 0; let dependencies = 0; let bigFiles = [];
      const gitDir = path.join(repo.path, '.git');
      try { git = await sumDir(gitDir, { skipDeps: true }); } catch { git = 0; }
      const walk = await scanWorking(repo.path);
      work = walk.bytes; dependencies = walk.dependencies; bigFiles = walk.bigFiles;
      const total = git + work + dependencies;
      let flag = '';
      if (git > 500 * 1024 * 1024) flag = 'History is over 500 MB.';
      else if (git > 100 * 1024 * 1024 && git > work && work > 0) flag = 'History is larger than the files: old large files may still be in it.';
      else {
        const giant = bigFiles.find(item => item.bytes >= 100 * 1024 * 1024);
        if (giant) flag = `Contains a ${formatBytes(giant.bytes)} file; large files slow down backups.`;
      }
      return { id: repo.id, name: repo.name, path: repo.path, git, work, dependencies, total, bigFiles: bigFiles.slice(0, 5), flag };
    }));
    report.repos = entries.sort((a, b) => b.total - a.total || a.name.localeCompare(b.name));
    report.totals = report.repos.reduce((sum, item) => ({ git: sum.git + item.git, work: sum.work + item.work, dependencies: sum.dependencies + item.dependencies, total: sum.total + item.total }), { git: 0, work: 0, dependencies: 0, total: 0 });
    return report;
  }

  // ---------- stale branches ----------
  async staleBranches(repos, force = false) {
    await this.ready;
    if (!force && this.staleCache && this.now() - this.staleCache.at < STALE_CACHE_MS) return this.staleCache.value;
    if (this.stalePending) return this.stalePending;
    this.stalePending = (async () => {
      const now = this.now(), days = this.settings.staleDays, out = [];
      const queue = [...repos];
      const worker = async () => {
        for (let repo = queue.shift(); repo; repo = queue.shift()) {
          const r = await this.git(repo.path, ['for-each-ref', '--format=%(refname:short)|%(committerdate:unix)|%(upstream:short)|%(upstream:track)', 'refs/heads']);
          if (r.code) continue;
          const branches = parseBranches(r.stdout, now, days).filter(b => b.name !== repo.branch && (b.stale || b.gone));
          if (branches.length) out.push({ id: repo.id, name: repo.name, rel: repo.rel, current: repo.branch, branches: branches.sort((a, b) => b.days - a.days) });
        }
      };
      await Promise.all(Array.from({ length: Math.min(6, repos.length) }, worker));
      out.sort((a, b) => b.branches.length - a.branches.length || a.rel.localeCompare(b.rel));
      const value = { at: now, staleDays: days, repos: out, branchCount: out.reduce((n, r) => n + r.branches.length, 0) };
      this.staleCache = { at: now, value };
      return value;
    })().finally(() => { this.stalePending = null; });
    return this.stalePending;
  }

  // ---------- GitLab token ----------
  async readToken() {
    if (this.token !== null) return this.token;
    let value = this.env[TOKEN_VAR] || '';
    if (!value) {
      const reg = await this.run('reg.exe', ['query', 'HKCU\\Environment', '/v', TOKEN_VAR], { timeout: 5000 });
      const m = new RegExp(`^\\s*${TOKEN_VAR}\\s+REG_(?:EXPAND_)?SZ\\s+(.*?)\\r?$`, 'im').exec(reg.stdout || '');
      if (m) value = m[1].trim();
    }
    this.token = value;
    return value;
  }
  async saveToken(token) {
    if (typeof token !== 'string' || !/^[A-Za-z0-9_.-]{20,200}$/.test(token.trim())) throw fail(400, 'Paste a GitLab personal access token (letters, digits, dashes and underscores).');
    const script = `$t = [Console]::In.ReadLine(); [Environment]::SetEnvironmentVariable('${TOKEN_VAR}', $t, 'User')`;
    const result = await this.ps(script, { input: `${token.trim()}\n`, timeout: 60000 });
    if (result.code !== 0) throw fail(500, 'Windows did not save the token.');
    this.token = token.trim();
    return { message: 'GitLab token saved in your Windows user settings (GITLAB_TOKEN). It is never written to a file.' };
  }
  async gitlab(route, { method = 'GET', body } = {}) {
    const token = await this.readToken();
    if (!token) throw fail(428, 'Add a GitLab personal access token first (scope: api).');
    let response;
    try {
      response = await this.fetch(`${this.settings.host}/api/v4${route}`, { method, headers: { 'PRIVATE-TOKEN': token, 'Content-Type': 'application/json', 'User-Agent': 'MasterControlPanel' }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(20000) });
    } catch (error) { throw fail(502, `Could not reach ${this.settings.host}: ${error.message}`); }
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const detail = typeof data.message === 'string' ? data.message : data.message ? JSON.stringify(data.message) : data.error || `status ${response.status}`;
      throw fail(response.status === 401 ? 401 : 502, response.status === 401 ? 'GitLab refused the token. Create a new one with the api scope.' : `GitLab: ${detail}`);
    }
    return data;
  }
  async status() {
    await this.ready;
    const token = await this.readToken();
    let user = null, error = null;
    if (token) { try { const u = await this.gitlab('/user'); user = { username: u.username, name: u.name }; } catch (e) { error = e.message; } }
    return { settings: this.settings, tokenSet: Boolean(token), user, error };
  }

  // ---------- GitLab setup ----------
  // repo: an entry from the repo scan ({ id, path, name, branch, remotes }).
  async createProject(repo, { name, visibility = 'private' } = {}) {
    await this.ready;
    if (!repo) throw fail(404, 'Choose a repo from the list.');
    if (repo.remotes.some(r => /GitLab/.test(r.provider))) throw fail(409, 'This repo already has a GitLab remote.');
    if (!['private', 'internal'].includes(visibility)) throw fail(400, 'Choose private or internal.');
    const title = String(name || repo.name).trim().slice(0, 100) || repo.name;
    const body = { name: title, path: slug(title), visibility };
    if (this.settings.namespace) {
      const ns = (await this.gitlab(`/namespaces?search=${encodeURIComponent(this.settings.namespace)}`)).find(n => n.full_path === this.settings.namespace);
      if (!ns) throw fail(404, `GitLab group ${this.settings.namespace} was not found, or the token cannot see it.`);
      body.namespace_id = ns.id;
    }
    const project = await this.gitlab('/projects', { method: 'POST', body });
    const url = this.settings.protocol === 'ssh' ? project.ssh_url_to_repo : project.http_url_to_repo;
    const remote = repo.remotes.some(r => r.name === 'origin') ? 'gitlab' : 'origin';
    const add = await this.git(repo.path, ['remote', 'add', remote, url]);
    forgetDetails(repo.path);
    if (add.code) throw fail(500, `The GitLab project was created (${project.web_url}) but adding the remote failed: ${add.stderr.trim()}`);
    return { message: `Created ${project.path_with_namespace} on GitLab and added it as "${remote}". Press Push to upload ${repo.branch || 'the branch'}.`, web: project.web_url, remote };
  }
  async push(repo, remote) {
    if (!repo) throw fail(404, 'Choose a repo from the list.');
    if (!/^[\w.-]{1,40}$/.test(String(remote))) throw fail(400, 'Choose a remote.');
    if (!repo.remotes.some(r => r.name === remote && /GitLab/.test(r.provider))) throw fail(400, 'Push is only for the GitLab remote this page added.');
    if (!repo.branch) throw fail(409, 'Check out a branch first.');
    const result = await this.git(repo.path, ['push', '-u', remote, repo.branch], 300000);
    forgetDetails(repo.path);
    if (result.code) throw fail(502, `Push failed: ${(result.stderr || result.stdout).split(/\r?\n/).filter(Boolean).slice(-2).join(' ')}`);
    return { message: `Pushed ${repo.branch} to ${remote}.` };
  }
  async saveSettings(input) {
    await this.ready;
    const next = { ...this.settings };
    if (input.host !== undefined) next.host = cleanHost(input.host);
    if (input.namespace !== undefined) {
      const ns = String(input.namespace).trim().replace(/^\/+|\/+$/g, '');
      if (ns && !/^[\w.-]+(\/[\w.-]+)*$/.test(ns)) throw fail(400, 'Use a group path such as my-group or my-group/sub-group, or leave it empty for your own account.');
      next.namespace = ns;
    }
    if (input.protocol !== undefined) { if (!['https', 'ssh'].includes(input.protocol)) throw fail(400, 'Choose https or ssh.'); next.protocol = input.protocol; }
    if (input.staleDays !== undefined) { const d = Number(input.staleDays); if (!Number.isInteger(d) || d < 7 || d > 730) throw fail(400, 'Choose 7 to 730 days.'); next.staleDays = d; this.staleCache = null; }
    if (next.host !== this.settings.host) this.token = null;
    this.settings = next;
    await this.save();
    return { message: 'GitLab settings saved.' };
  }

  // ---------- daily check summary ----------
  static summary(results, repos) {
    const counts = { behind: 0, ahead: 0, error: 0, current: 0, 'no-upstream': 0 };
    const names = { behind: [], ahead: [], error: [] };
    for (const repo of repos) {
      const r = results[repo.id];
      if (!r) continue;
      counts[r.state] = (counts[r.state] || 0) + 1;
      if (names[r.state]) names[r.state].push(repo.name);
    }
    const parts = [`${plural(repos.length, 'repo')} checked`];
    if (counts.behind) parts.push(`${counts.behind} behind GitLab (${names.behind.slice(0, 5).join(', ')}${names.behind.length > 5 ? '…' : ''})`);
    if (counts.ahead) parts.push(`${counts.ahead} with unpushed commits (${names.ahead.slice(0, 5).join(', ')}${names.ahead.length > 5 ? '…' : ''})`);
    if (counts.error) parts.push(`${counts.error} could not be reached`);
    if (!counts.behind && !counts.ahead && !counts.error) parts.push('everything is up to date');
    return { text: `${parts.join(', ')}.`, counts, names };
  }
}

module.exports = { RepoTools, parseBranches, slug, cleanHost };
