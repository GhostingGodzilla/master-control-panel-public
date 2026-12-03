'use strict';
// Finds git checkouts and turns their remotes into clickable GitLab/GitHub links. It reads .git
// files directly (no git process per repo), so scanning a few hundred repos takes a few seconds.
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { run } = require('./winproc');
const SKIP = new Set(['node_modules', 'vendor', '.git', '.temp', '.test-tmp', '.mcp-data', '.next', '.turbo', 'homedir', 'mail', 'internal_data']);
const MAX_DEPTH = 5;

function idFor(dir) { return crypto.createHash('sha1').update(path.resolve(dir).toLowerCase()).digest('hex').slice(0, 12); }

// "gitHosts" in projects.json gives your own git server a friendly name: { "gitlab.example.com": "Work GitLab" }.
let names = new Map();
function nameHosts(hosts = {}) { names = new Map(Object.entries(hosts || {}).map(([host, name]) => [host.toLowerCase(), String(name)])); }

function provider(host) {
  if (names.has(host)) return names.get(host);
  if (host === 'github.com') return 'GitHub';
  if (host === 'gitlab.com') return 'GitLab.com';
  if (/gitlab/i.test(host)) return `GitLab (${host})`;
  return host;
}

// git@host:group/repo.git, ssh://git@host:22/group/repo.git and https://host/group/repo.git all
// become https://host/group/repo. A separate SSH host such as ssh.gitlab.example.com has its website
// at the name without "ssh.". Credentials in https remotes are never shown.
function describeRemote(url) {
  let host, repoPath, display = url;
  const scp = /^([^@\s/]+)@([^:\s/]+):(?!\/\/)(.+)$/.exec(url);
  if (scp) { host = scp[2]; repoPath = scp[3]; }
  else {
    try {
      const parsed = new URL(url);
      if (!['http:', 'https:', 'ssh:', 'git:'].includes(parsed.protocol)) throw new Error();
      host = parsed.hostname; repoPath = parsed.pathname;
      if (parsed.password || (parsed.username && /^https?:$/.test(parsed.protocol))) { parsed.username = ''; parsed.password = ''; display = parsed.href; }
    } catch { return { url: display, web: null, provider: 'Local path' }; }
  }
  host = host.toLowerCase().replace(/^ssh\./, '');
  repoPath = repoPath.replace(/^\/+/, '').replace(/\.git\/?$/, '').replace(/\/+$/, '');
  return { url: display, web: `https://${host}/${repoPath}`, provider: provider(host), path: repoPath };
}

function parseRemotes(text) {
  const remotes = []; let current = null;
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim();
    const section = /^\[remote\s+"([^"]+)"\]$/.exec(line);
    if (section) { current = { name: section[1], urls: [] }; remotes.push(current); continue; }
    if (line.startsWith('[')) { current = null; continue; }
    const kv = current && /^(url|pushurl)\s*=\s*(.+)$/i.exec(line);
    if (kv) current.urls.push(kv[2].trim());
  }
  const links = [], seen = new Set();
  for (const remote of remotes) {
    for (const url of remote.urls) {
      const link = { name: remote.name, ...describeRemote(url) };
      const key = link.web || link.url;
      if (seen.has(key)) continue;
      seen.add(key); links.push(link);
    }
  }
  return links;
}

async function readGit(dir) {
  const gitPath = path.join(dir, '.git');
  let stat;
  try { stat = await fs.stat(gitPath); } catch { return null; }
  let gitDir = gitPath, commonDir = gitPath, worktree = false;
  if (stat.isFile()) {
    const m = /gitdir:\s*(.+)/.exec(await fs.readFile(gitPath, 'utf8').catch(() => ''));
    if (!m) return null;
    gitDir = path.resolve(dir, m[1].trim()); worktree = true;
    try { commonDir = path.resolve(gitDir, (await fs.readFile(path.join(gitDir, 'commondir'), 'utf8')).trim()); } catch { commonDir = gitDir; }
  }
  const head = (await fs.readFile(path.join(gitDir, 'HEAD'), 'utf8').catch(() => '')).trim();
  const ref = /^ref: refs\/heads\/(.+)$/.exec(head);
  const branch = ref ? ref[1] : head ? `detached at ${head.slice(0, 8)}` : '';
  const remotes = parseRemotes(await fs.readFile(path.join(commonDir, 'config'), 'utf8').catch(() => ''));
  return { branch, remotes, worktree };
}

// "Open in GitLab.url" shortcuts sit in many project folders.
async function shortcutUrl(dir) {
  const text = await fs.readFile(path.join(dir, 'Open in GitLab.url'), 'utf8').catch(() => '');
  const m = /^URL=(https?:\/\/\S+)/m.exec(text);
  return m ? m[1] : null;
}

// Last commit and uncommitted-change count need git itself; cached because they are slower.
const detailCache = new Map();
async function gitDetails(dir) {
  const hit = detailCache.get(dir);
  if (hit && Date.now() - hit.at < 120000) return hit.value;
  const [log, status] = await Promise.all([
    run('git', ['-C', dir, 'log', '-1', '--format=%cs%x09%s'], { timeout: 8000 }),
    run('git', ['-C', dir, 'status', '--porcelain=v1', '--untracked-files=normal'], { timeout: 12000 })
  ]);
  const [date, ...subject] = log.code === 0 ? log.stdout.trim().split('\t') : [];
  const value = { lastCommit: date ? { date, subject: subject.join('\t') } : null, changes: status.code === 0 ? status.stdout.split(/\r?\n/).filter(Boolean).length : null };
  detailCache.set(dir, { at: Date.now(), value });
  return value;
}

function forgetDetails(dir) { detailCache.delete(dir); }

async function scan(base) {
  const found = [];
  async function walk(dir, depth) {
    let entries;
    try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return; }
    if (entries.some(e => e.name === '.git')) {
      const git = await readGit(dir);
      if (git) found.push({ dir, git });
    }
    if (depth >= MAX_DEPTH) return;
    await Promise.all(entries.filter(e => e.isDirectory() && !e.isSymbolicLink() && !SKIP.has(e.name)).map(e => walk(path.join(dir, e.name), depth + 1)));
  }
  await walk(base, 0);
  const repos = await Promise.all(found.map(async ({ dir, git }) => {
    const rel = path.relative(base, dir) || '.';
    const parts = rel.split(path.sep);
    return {
      // Grouped by parent folder (up to 3 levels): Work\Team\tools\app is in "Work / Team / tools".
      id: idFor(dir), path: dir, rel, name: path.basename(dir), group: parts.length > 1 ? parts.slice(0, Math.min(3, parts.length - 1)).join(' / ') : '(top level)',
      branch: git.branch, worktree: git.worktree, upstream: parts.includes('.plugin-upstream'),
      remotes: git.remotes, shortcut: await shortcutUrl(dir)
    };
  }));
  return repos.sort((a, b) => a.rel.localeCompare(b.rel, undefined, { sensitivity: 'base' }));
}

module.exports = { nameHosts, idFor, describeRemote, parseRemotes, readGit, shortcutUrl, gitDetails, forgetDetails, scan };
