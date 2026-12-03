'use strict';
// "Update from GitLab": fetches each checkout's upstream and fast-forwards it when it is only
// behind. It never merges, rebases, resets or stashes, so local work cannot be overwritten:
// repos with uncommitted changes or unpushed commits are reported and left exactly as they are.
const { run } = require('./winproc');
const { forgetDetails } = require('./repos');
// No password prompts from a background job: fail fast instead of waiting for input nobody sees.
const GIT_ENV = { GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GIT_SSH_COMMAND: 'ssh -o BatchMode=yes -o ConnectTimeout=20' };
const CONCURRENCY = 6;

function httpError(status, message) { return Object.assign(new Error(message), { status }); }
function firstLine(text) { return String(text).split(/\r?\n/).map(l => l.trim()).find(Boolean) || ''; }
const git = (dir, args, timeout = 20000) => run('git', ['-C', dir, ...args], { timeout, env: GIT_ENV });
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

async function syncRepo(repo, pull, gitRun = git) {
  if (!repo.remotes.length) return { state: 'no-remote', message: 'No remote: this folder is not on GitLab yet.' };
  const upstream = await gitRun(repo.path, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']);
  if (upstream.code) return { state: 'no-upstream', message: `You are on ${repo.branch ? `branch ${repo.branch}` : 'a branch'}, which only exists on this PC (not linked to a GitLab branch), so there is nothing to pull. Switch to main/master to update it.` };
  const fetch = await gitRun(repo.path, ['fetch', '--quiet'], 120000);
  if (fetch.code) return { state: 'error', message: `Could not reach the remote: ${firstLine(fetch.stderr) || 'git fetch failed'}` };
  const counts = (await gitRun(repo.path, ['rev-list', '--left-right', '--count', 'HEAD...@{u}'])).stdout.trim().split(/\s+/).map(Number);
  const [ahead = 0, behind = 0] = counts;
  const dirty = (await gitRun(repo.path, ['status', '--porcelain', '--untracked-files=no'])).stdout.split(/\r?\n/).filter(Boolean).length;
  const base = { ahead, behind, dirty, upstream: upstream.stdout.trim() };
  if (!behind) return { ...base, state: ahead ? 'ahead' : 'current', message: ahead ? `Up to date with GitLab; ${plural(ahead, 'local commit')} not pushed yet.` : 'Up to date.' };
  if (!pull) return { ...base, state: 'behind', message: `${plural(behind, 'new commit')} on ${base.upstream}.` };
  if (ahead) return { ...base, state: 'diverged', message: `Not updated: GitLab has ${plural(behind, 'new commit')} and this PC has ${plural(ahead, 'unpushed commit')}. Merge them yourself.` };
  if (dirty) return { ...base, state: 'dirty', message: `Not updated: ${plural(dirty, 'uncommitted change')} here. Commit or stash them first so nothing is lost.` };
  const merge = await gitRun(repo.path, ['merge', '--ff-only', '--quiet', '@{u}'], 60000);
  forgetDetails(repo.path);
  if (merge.code) return { ...base, state: 'error', message: `Not updated: ${firstLine(merge.stderr) || 'fast-forward failed'}` };
  return { ...base, behind: 0, state: 'updated', message: `Updated: pulled ${plural(behind, 'commit')} from ${base.upstream}.` };
}

class RepoSync {
  constructor(gitRun = git) { this.gitRun = gitRun; this.job = null; this.results = new Map(); }
  start(repos, pull) {
    if (this.job?.running) throw httpError(409, 'An update is already running. Wait for it to finish.');
    if (!repos.length) throw httpError(400, 'No repos to check.');
    const job = this.job = { pull, total: repos.length, done: 0, running: true, startedAt: Date.now(), finishedAt: null };
    for (const repo of repos) this.results.set(repo.id, { state: 'queued', message: 'Waiting…' });
    const queue = [...repos];
    const worker = async () => {
      for (let repo = queue.shift(); repo; repo = queue.shift()) {
        this.results.set(repo.id, { state: 'working', message: pull ? 'Updating…' : 'Checking…' });
        let result;
        try { result = await syncRepo(repo, pull, this.gitRun); } catch (error) { result = { state: 'error', message: error.message }; }
        this.results.set(repo.id, { ...result, at: Date.now() });
        job.done++;
      }
    };
    Promise.all(Array.from({ length: Math.min(CONCURRENCY, repos.length) }, worker)).finally(() => { job.running = false; job.finishedAt = Date.now(); });
    return this.view();
  }
  view() { return { job: this.job, results: Object.fromEntries(this.results) }; }
}
module.exports = { RepoSync, syncRepo };
