'use strict';
// The Video Manager queue, watch folder, safety gates and server routes, with fake processes and a
// fake fetch. Synthetic files only: no FFmpeg, Python, Ollama, GPU or Google account is used.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { VideoManager, PUBLIC_PHRASE, UPLOAD_PHRASE } = require('../lib/video-manager');
const { MemoryVault } = require('../lib/video-vault');
const { YouTubeClient, SCOPE_UPLOAD } = require('../lib/video-youtube');
const { createServer } = require('../../../server');
const { PanelData } = require('../../../lib/panel-data');

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, ms = 3000) { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await sleep(10); } throw new Error(`timed out waiting for ${fn}`); }
const DEPS = { checkedAt: 1, ffmpeg: { ok: true, path: 'ffmpeg.exe', encoders: { h264_nvenc: true, libx264: true }, filters: {} }, ffprobe: { ok: true, path: 'ffprobe.exe' }, python: { ok: false }, packages: {}, nvenc: null };
const PROBE = JSON.stringify({ format: { duration: '120.0' }, streams: [{ codec_type: 'video', codec_name: 'h264', width: 1920, height: 1080, avg_frame_rate: '60/1' }, { codec_type: 'audio', codec_name: 'aac' }] });

async function setup(t, options = {}) {
  const base = path.join(__dirname, '..', '..', '..', '.test-tmp');
  await fs.mkdir(base, { recursive: true });
  const dir = await fs.mkdtemp(path.join(base, 'vm-'));
  const watch = path.join(dir, 'watch'), output = path.join(dir, 'out'), dataDir = path.join(dir, 'data');
  await fs.mkdir(watch); await fs.mkdir(dataDir);
  let clock = 1_000_000;
  const records = [], toasts = [], execs = [];
  const make = (extra = {}) => new VideoManager({ dataDir, config: { watchFolder: watch, outputFolder: output }, now: () => clock, vault: options.vault || new MemoryVault(),
    activity: { record: e => records.push(e) }, notify: async (a, b) => toasts.push([a, b]), turbo: options.turbo || { active: false },
    execImpl: options.execImpl || (async (file, args) => { execs.push([file, args]); return { code: 0, stdout: PROBE, stderrTail: [] }; }), ...options.extra, ...extra });
  const mgr = make();
  t.after(async () => { await mgr.stop().catch(() => { }); await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });
  await mgr.ready;
  return { mgr, make, dir, watch, output, dataDir, records, toasts, execs, advance: ms => { clock += ms; }, now: () => clock };
}
async function addVideo(env, name = 'match.mp4', bytes = 4096) {
  const file = path.join(env.watch, name);
  await fs.writeFile(file, Buffer.alloc(bytes, name.length));
  return file;
}
async function scanned(env, name) {
  await addVideo(env, name);
  await env.mgr.scan(); env.advance(60_000); await env.mgr.scan();
  return Object.values(env.mgr.state.media).find(m => m.name === name);
}

test('constructing the manager starts nothing: no scans, programs or network', async t => {
  let calls = 0;
  const env = await setup(t, { execImpl: async () => { calls++; return { code: 0, stdout: '', stderrTail: [] }; }, extra: { fetch: async () => { calls++; throw new Error('no network'); }, win: { run: async () => { calls++; return { code: 1, stdout: '' }; }, processList: async () => new Map() } } });
  await addVideo(env, 'a.mp4');
  const view = await env.mgr.view();
  assert.equal(calls, 0);
  assert.equal(view.media.length, 0, 'the folder is only read by scan()');
  assert.equal(view.settings.watch.autoProfile, 'youtube');
  assert.equal(view.deps, null);
  assert.equal(view.realUploads.enabled, false, 'real uploads start off');
  await env.mgr.stop();
  await assert.rejects(fs.stat(env.mgr.file), e => e.code === 'ENOENT', 'stopping an unused manager creates no state file');
});

test('the watch folder only takes finished files, and never queues the same video twice', async t => {
  const env = await setup(t);
  const file = await addVideo(env, 'match.mp4');
  await addVideo(env, 'notes.veg');
  let r = await env.mgr.scan();
  assert.equal(r.added, 0); assert.equal(r.waiting, 1, 'a new file waits until it stops changing');
  env.advance(10_000); await fs.appendFile(file, 'more');
  env.advance(50_000); r = await env.mgr.scan();
  assert.equal(r.added, 0, 'it grew, so the wait starts again');
  env.advance(60_000); r = await env.mgr.scan();
  assert.equal(r.added, 1);
  const m = Object.values(env.mgr.state.media)[0];
  assert.equal(m.status, 'waiting');
  assert.deepEqual(env.mgr.state.jobs.map(j => [j.type, j.params.profile]), [['probe', 'youtube']]);
  env.advance(60_000); await env.mgr.scan();
  assert.equal(Object.keys(env.mgr.state.media).length, 1, 'a known file is not added again');
  await fs.copyFile(file, path.join(env.watch, 'copy of match.mp4'));
  await env.mgr.scan(); env.advance(60_000); await env.mgr.scan();
  const copy = Object.values(env.mgr.state.media).find(x => x.name === 'copy of match.mp4');
  assert.equal(copy.status, 'waiting', 'sample matches still need a full hash');
  env.mgr.state.deps = DEPS;
  await env.mgr.run(env.mgr.state.jobs.find(j => j.mediaId === m.id && j.type === 'probe'));
  await env.mgr.run(env.mgr.state.jobs.find(j => j.mediaId === copy.id && j.type === 'probe'));
  assert.equal(copy.status, 'duplicate'); assert.equal(copy.duplicateOf, m.id);
  assert.ok(!env.mgr.state.jobs.some(j => j.mediaId === copy.id && j.type !== 'probe'), 'copies are fingerprinted but not processed');
  await fs.rm(path.join(env.watch, 'copy of match.mp4'));
  await fs.rename(file, path.join(env.watch, 'renamed.mp4'));
  await env.mgr.scan(); assert.equal(m.status, 'missing');
  env.advance(60_000); await env.mgr.scan(); env.advance(60_000); await env.mgr.scan();
  assert.equal(m.name, 'renamed.mp4', 'a renamed video keeps its record');
  env.mgr.queueJob(m, 'probe', { profile: 'youtube' });
  const again = env.mgr.queueJob(m, 'probe', { profile: 'youtube' });
  assert.equal(again.duplicate, true, 'an active job with the same inputs is reused');
});

test('jobs survive a restart, probe fingerprints the file and queues the profile steps', async t => {
  const env = await setup(t);
  const m = await scanned(env, 'session.mp4');
  env.mgr.state.deps = DEPS;
  const job = env.mgr.state.jobs[0];
  job.status = 'running';
  await env.mgr.flush();
  const restarted = env.make();
  await restarted.ready;
  const recovered = restarted.state.jobs.find(j => j.id === job.id);
  assert.equal(recovered.status, 'queued');
  assert.equal(recovered.recovered, 1);
  await restarted.tick();
  await until(() => restarted.job(job.id).status === 'done');
  const rm = restarted.state.media[m.id];
  assert.equal(rm.status, 'ready'); assert.match(rm.sha256, /^sha256:/); assert.equal(rm.probe.duration, 120);
  const types = restarted.state.jobs.filter(j => j.status === 'queued').map(j => j.type).sort();
  assert.deepEqual(types, ['scenes', 'silence', 'thumbnails', 'transcribe'], 'AI metadata is skipped while local AI is off');
  await restarted.stop();
});

test('missing tools block a job with the setup hint, and it continues after the tools are found', async t => {
  const env = await setup(t);
  const m = await scanned(env, 'clip.mp4');
  env.mgr.state.deps = { ...DEPS, ffprobe: { ok: false }, ffmpeg: { ok: false } };
  await env.mgr.tick();
  const job = env.mgr.state.jobs[0];
  assert.equal(job.status, 'blocked'); assert.match(job.message, /ffprobe.*Settings → Dependencies/);
  assert.ok((await env.mgr.alerts()).some(a => /waiting/.test(a.title)));
  const exe = path.join(env.dir, 'ffprobe.exe'); await fs.writeFile(exe, '');
  const ffmpegExe = path.join(env.dir, 'ffmpeg.exe'); await fs.writeFile(ffmpegExe, '');
  env.mgr.config = { ...env.mgr.config, ffmpeg: ffmpegExe, ffprobe: exe };
  env.mgr.win = { run: async (file, args) => file.endsWith('.exe') && args.includes('-version') ? { code: 0, stdout: `${path.basename(file, '.exe')} version 7.1-full_build` } : file.endsWith('ffmpeg.exe') ? { code: 0, stdout: args.includes('-encoders') ? ' V....D h264_nvenc   NVIDIA\n V....D libx264  x264' : ' ... loudnorm  A->A\n ... silencedetect A->A' } : { code: 1, stdout: '' }, processList: async () => new Map() };
  const deps = await env.mgr.checkDeps();
  assert.equal(deps.ffprobe.ok, true); assert.equal(deps.ffmpeg.encoders.h264_nvenc, true); assert.equal(deps.python.ok, false);
  assert.equal(job.status, 'queued', 'found tools release the waiting job');
  assert.equal(env.mgr.encoder(), 'h264_nvenc');
  assert.ok(m);
});

test('processing pauses while gaming: running steps stop and go back into the queue', async t => {
  const turbo = { active: false };
  const env = await setup(t, { turbo, execImpl: (file, args, o) => new Promise((resolve, reject) => o.signal.addEventListener('abort', () => reject(o.signal.reason))) });
  await scanned(env, 'long.mp4');
  env.mgr.state.deps = DEPS;
  await env.mgr.tick();
  const job = env.mgr.state.jobs[0];
  await until(() => job.status === 'running');
  turbo.active = true;
  await env.mgr.tick();
  await until(() => !env.mgr.running.size);
  assert.equal(job.status, 'queued'); assert.equal(job.attempts, 0, 'a gaming pause does not use up a retry');
  assert.match(job.message, /Paused while gaming \(Turbo is on\)/);
  await env.mgr.tick();
  assert.equal(env.mgr.running.size, 0, 'nothing starts while gaming');
  assert.ok(env.records.some(r => /paused: Turbo is on/.test(r.text)));
  turbo.active = false;
  await env.mgr.act({ action: 'pause', paused: true });
  await env.mgr.tick();
  assert.equal(env.mgr.running.size, 0, 'a paused queue starts nothing');
});

test('failures retry with backoff, then fail, raise an alert and notify', async t => {
  const env = await setup(t, { execImpl: async () => ({ code: 1, stdout: '', stderrTail: ['moov atom not found'] }) });
  await scanned(env, 'broken.mp4');
  env.mgr.state.deps = DEPS;
  const job = env.mgr.state.jobs[0];
  for (let i = 0; i < 3; i++) { await env.mgr.tick(); await until(() => !env.mgr.running.size && job.status !== 'running'); env.advance(4 * 3600e3); }
  assert.equal(job.status, 'failed'); assert.equal(job.attempts, 3);
  assert.match(job.message, /still be recording or exporting/);
  assert.ok((await env.mgr.alerts()).some(a => a.level === 'error' && /failed/.test(a.title)));
  const retry = await env.mgr.act({ action: 'retry', jobId: job.id });
  assert.match(retry.message, /queued again/); assert.equal(job.attempts, 0);
});

test('streaming only serves known files inside the configured folders', async t => {
  const env = await setup(t);
  const m = await scanned(env, 'view.mp4');
  const outside = path.join(env.dir, 'secret.mp4'); await fs.writeFile(outside, 'x');
  m.artifacts.push({ id: 'abcdefabcdef0001', kind: 'render', name: 'secret.mp4', path: outside, size: 1, at: 1, meta: {} });
  const res = { headers: {}, writeHead(status, h) { this.status = status; Object.assign(this.headers, h); }, end() { this.ended = true; }, on() { } };
  await env.mgr.stream({ headers: {} , method: 'HEAD' }, res, new URL(`http://x/api/video/stream?media=${m.id}`));
  assert.equal(res.status, 200);
  await assert.rejects(env.mgr.stream({ headers: {} }, res, new URL('http://x/api/video/stream?artifact=abcdefabcdef0001')), e => e.status === 403);
  await assert.rejects(env.mgr.stream({ headers: {} }, res, new URL('http://x/api/video/stream?media=../../etc')), e => e.status === 404);
  await assert.rejects(env.mgr.stream({ headers: { 'sec-fetch-site': 'cross-site' } }, res, new URL(`http://x/api/video/stream?media=${m.id}`)), e => e.status === 403);
  await env.mgr.flush();
  const restored = env.make(); await restored.ready;
  assert.equal(restored.state.media[m.id].artifacts.length, 0, 'artifacts outside the folders are dropped when loading saved or restored data');
});

test('uploads: dry run, signed approval bound to every detail, typed confirmations, explicit unlisted', async t => {
  const sent = [];
  let returnedPrivacy = null;
  const vault = new MemoryVault({ client: { id: 'abc.apps.googleusercontent.com', secret: 'GOCSPX-topsecret' }, tokens: { access: 'ya29.token', refresh: '1//refresh-abcdefghijklmnopqrstuvwxyz', expiresAt: Date.now() + 3600e3, scopes: [SCOPE_UPLOAD] } });
  const fetcher = async (url, opts) => {
    if (opts.method === 'POST') { const body = JSON.parse(opts.body); sent.push(body); return new Response(null, { status: 200, headers: { Location: 'https://www.googleapis.com/upload/youtube/v3/videos?upload_id=SECRET123' } }); }
    return new Response(JSON.stringify({ id: 'vidXYZ', status: { privacyStatus: returnedPrivacy || sent.at(-1).status.privacyStatus, uploadStatus: 'uploaded' } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  const env = await setup(t, { vault, extra: { youtube: new YouTubeClient({ vault, fetch: fetcher }) } });
  const m = await scanned(env, 'upload me.mp4');
  env.mgr.state.deps = DEPS;
  await env.mgr.tick(); await until(() => m.status === 'ready');
  for (const j of env.mgr.state.jobs.filter(x => x.status === 'queued')) await env.mgr.act({ action: 'cancel', jobId: j.id });
  const mid = m.id;
  await env.mgr.act({ action: 'draft', mediaId: mid, draft: { title: 'Ranked match', description: 'Good game', tags: 'rust, pvp', categoryId: '20' } });
  assert.equal(env.mgr.cleanDraft({}, m).privacy, 'unlisted', 'unlisted is the default');
  await assert.rejects(env.mgr.act({ action: 'draft', mediaId: mid, draft: { privacy: 'everyone' } }), e => e.status === 400, 'unknown visibility is refused, not replaced');
  await assert.rejects(env.mgr.act({ action: 'draft', mediaId: mid, draft: { title: '<script>' } }), e => e.status === 400);
  await assert.rejects(env.mgr.act({ action: 'approve', mediaId: mid }), e => e.status === 409, 'approval needs a dry run first');
  const dry = await env.mgr.act({ action: 'dry-run', mediaId: mid });
  assert.equal(dry.dryRun.ok, true);
  assert.equal(dry.dryRun.preview.request.body.status.privacyStatus, 'unlisted');
  assert.ok(dry.dryRun.warnings.some(w => /Real uploads are off/.test(w)));
  assert.equal(sent.length, 0, 'a dry run sends nothing');
  await env.mgr.act({ action: 'approve', mediaId: mid });
  const changed = await env.mgr.act({ action: 'draft', mediaId: mid, draft: { title: 'Ranked match (edited)' } });
  assert.match(changed.message, /approval was cleared/);
  await assert.rejects(env.mgr.act({ action: 'approve', mediaId: mid }), e => e.status === 409, 'the old dry run no longer matches');
  await env.mgr.act({ action: 'dry-run', mediaId: mid });
  await env.mgr.act({ action: 'approve', mediaId: mid });
  await assert.rejects(env.mgr.act({ action: 'upload', mediaId: mid }), e => e.status === 403 && /Real uploads are off/.test(e.message));
  await assert.rejects(env.mgr.act({ action: 'real-uploads', enabled: true, phrase: 'yes' }), e => e.status === 400);
  await env.mgr.act({ action: 'real-uploads', enabled: true, phrase: UPLOAD_PHRASE });
  await assert.rejects(env.mgr.act({ action: 'upload', mediaId: mid }), e => e.status === 409 && /Connect YouTube/.test(e.message));
  env.mgr.state.account.connected = true;
  // A hand-edited or restored approval without the vault key is refused.
  const real = m.approval;
  m.approval = { ...real, sig: 'ab'.repeat(32) };
  await assert.rejects(env.mgr.act({ action: 'upload', mediaId: mid }), e => e.status === 403 && /Approve this exact upload/.test(e.message));
  m.approval = real;
  const queued = await env.mgr.act({ action: 'upload', mediaId: mid });
  assert.match(queued.message, /queued as unlisted/);
  await env.mgr.tick();
  const job = env.mgr.job(queued.job);
  await until(() => job.status === 'done');
  assert.equal(sent.length, 1); assert.equal(sent[0].status.privacyStatus, 'unlisted'); assert.equal(sent[0].snippet.title, 'Ranked match (edited)');
  const entry = env.mgr.state.history.find(h => h.kind === 'upload');
  assert.equal(entry.status, 'uploaded'); assert.equal(entry.url, 'https://youtu.be/vidXYZ');
  assert.equal(m.approval, null, 'one approval allows one upload');
  assert.deepEqual((await vault.read()).sessions, {}, 'the session URI is removed after the upload');
  const dup = await env.mgr.act({ action: 'dry-run', mediaId: mid });
  assert.ok(dup.dryRun.blockers.some(b => /already uploaded/.test(b)), 'the same file is not uploaded twice by accident');
  // Public needs its own typed confirmation; a different returned visibility is reported, never changed.
  await env.mgr.act({ action: 'draft', mediaId: mid, draft: { privacy: 'public', allowDuplicate: true } });
  assert.ok((await env.mgr.act({ action: 'dry-run', mediaId: mid })).dryRun.warnings.some(w => w.includes(PUBLIC_PHRASE)));
  await assert.rejects(env.mgr.act({ action: 'approve', mediaId: mid }), e => e.status === 400 && e.message.includes(PUBLIC_PHRASE));
  await env.mgr.act({ action: 'approve', mediaId: mid, phrase: PUBLIC_PHRASE });
  returnedPrivacy = 'private';
  const second = await env.mgr.act({ action: 'upload', mediaId: mid });
  await env.mgr.tick();
  await until(() => env.mgr.job(second.job).status === 'done');
  assert.equal(sent[1].status.privacyStatus, 'public');
  assert.equal(env.mgr.state.history[0].status, 'privacy-mismatch');
  assert.ok((await env.mgr.alerts()).some(a => /visibility differs/.test(a.title)));
  // Nothing secret reaches the view, the saved JSON or the job log.
  await env.mgr.flush();
  const text = JSON.stringify(await env.mgr.view()) + JSON.stringify(await env.mgr.mediaView(mid)) + await fs.readFile(path.join(env.dataDir, 'video-manager.json'), 'utf8');
  for (const secret of ['GOCSPX-topsecret', 'ya29.token', '1//refresh', 'SECRET123']) assert.ok(!text.includes(secret), `${secret} must not leak`);
  await env.mgr.log(job, 'retrying https://www.googleapis.com/upload/youtube/v3/videos?upload_id=SECRET123 with Bearer ya29.token');
  const log = await env.mgr.logTail(job.id, -1);
  assert.ok(log.lines.every(l => !l.includes('SECRET123') && !l.includes('ya29.token')));
});

test('cuts, highlights and settings are validated; profiles cannot default to public', async t => {
  const env = await setup(t);
  const m = await scanned(env, 'edit.mp4');
  env.mgr.state.deps = DEPS;
  await env.mgr.tick(); await until(() => m.status === 'ready');
  await assert.rejects(env.mgr.act({ action: 'cuts', mediaId: m.id, cuts: [{ start: 5, end: 500, decision: 'approved' }] }), e => e.status === 400);
  await assert.rejects(env.mgr.act({ action: 'cuts', mediaId: m.id, cuts: [{ start: 5, end: 9, decision: 'maybe' }] }), e => e.status === 400);
  const saved = await env.mgr.act({ action: 'cuts', mediaId: m.id, cuts: [{ start: 5, end: 9, decision: 'approved' }, { start: 20, end: 30, decision: 'pending' }] });
  assert.match(saved.message, /1 approved, 1 undecided/);
  const render = await env.mgr.act({ action: 'render', mediaId: m.id, normalize: true });
  assert.match(render.message, /1 approved cuts\. 1 undecided cuts are kept/);
  assert.deepEqual(env.mgr.job(render.job).params.cuts, [[5, 9]], 'the render uses only approved cuts');
  await assert.rejects(env.mgr.act({ action: 'short', mediaId: m.id, start: 0, end: 200 }), e => e.status === 400);
  await assert.rejects(env.mgr.act({ action: 'settings', settings: { limits: { priority: 'realtime' } } }), e => e.status === 400);
  await assert.rejects(env.mgr.act({ action: 'profile-save', profile: { id: 'youtube', upload: { privacy: 'public' } } }), e => e.status === 400 && /never|Public/.test(e.message));
  const s = await env.mgr.act({ action: 'settings', settings: { limits: { maxJobs: 9, cpuThreads: 6 } } });
  assert.equal(s.settings.limits.maxJobs, 3); assert.equal(s.settings.limits.cpuThreads, 6);
  await assert.rejects(env.mgr.act({ action: 'profile-delete', id: 'youtube' }), e => e.status === 400);
  const p = await env.mgr.act({ action: 'profile-save', profile: { name: 'Podcast', steps: ['transcribe', 'render', 'bogus'] } });
  assert.deepEqual(p.profile.steps, ['transcribe', 'render']);
});

test('server: Video Manager pages, media playback policy, larger action bodies, OAuth callback and shutdown', async t => {
  const base = path.join(__dirname, '..', '..', '..', '.test-tmp');
  await fs.mkdir(base, { recursive: true });
  const dir = await fs.mkdtemp(path.join(base, 'vm-server-'));
  let app;
  t.after(async () => {
    if (app) { await app.video.stop(); await new Promise(r => { app.server.close(r); app.server.closeAllConnections(); }); }
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  await fs.mkdir(path.join(dir, 'watch'));
  const config = { base: dir, workspaces: [], services: [], logs: [], projects: [], places: [], video: { watchFolder: path.join(dir, 'watch'), outputFolder: path.join(dir, 'out'), python: 42 } };
  app = await createServer({ addons: ['video'], config, dataDir: path.join(dir, 'data') });
  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${app.server.address().port}`;
  const post = (body, raw) => fetch(`${origin}/api/video/action`, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: raw || JSON.stringify(body) });
  for (const route of ['/video', '/video/editor', '/video/uploader', '/video/highlights', '/video/shorts', '/video/thumbnails', '/video/meetings', '/video/history', '/video/models', '/video/settings']) {
    const page = await fetch(`${origin}${route}`);
    assert.equal(page.status, 200, route);
    assert.match(page.headers.get('content-security-policy'), /media-src 'self' blob:/);
    assert.match(await page.text(), /video-manager\.js/);
  }
  for (const asset of ['/addons/video/video-manager.js', '/addons/video/video-manager.css']) assert.equal((await fetch(`${origin}${asset}`)).status, 200);
  const view = await (await fetch(`${origin}/api/video`)).json();
  assert.equal(view.paths.watch, path.join(dir, 'watch'));
  assert.equal(view.redirectUri, 'http://127.0.0.1:38761/api/video/youtube/callback');
  assert.equal((await post({ action: 'settings', settings: { limits: { maxJobs: 2 } } })).status, 200);
  const big = await post(null, JSON.stringify({ action: 'cuts', mediaId: 'abcdefabcdef', cuts: Array.from({ length: 1500 }, () => ({ start: 1, end: 2, decision: 'pending', pad: 'x'.repeat(40) })) }));
  assert.equal(big.status, 404, 'edit lists larger than 32 KB reach the Video Manager');
  assert.equal((await fetch(`${origin}/api/video/stream?media=abcdefabcdef`)).status, 404);
  const cross = await fetch(`${origin}/api/video/stream?media=abcdefabcdef`, { headers: { 'Sec-Fetch-Site': 'cross-site' } });
  assert.equal(cross.status, 403);
  const callback = await fetch(`${origin}/api/video/youtube/callback?state=forged&code=4/SECRETCODE`, { redirect: 'manual' });
  assert.equal(callback.status, 303);
  assert.equal(callback.headers.get('location'), '/video/uploader?youtube=failed');
  assert.ok(!JSON.stringify(await (await fetch(`${origin}/api/video`)).json()).includes('SECRETCODE'));
  const foreign = await fetch(`${origin}/api/video/action`, { method: 'POST', headers: { Origin: 'https://example.com', 'Content-Type': 'application/json' }, body: '{"action":"scan"}' });
  assert.equal(foreign.status, 403);
  app.video.running.set('x', { job: { type: 'render', mediaId: 'none' } });
  const stop = await fetch(`${origin}/api/shutdown`, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(stop.status, 409); assert.match((await stop.json()).error, /Video Manager is running/);
  app.video.running.clear();
});

test('processing chain with a fake FFmpeg: silences become pending cuts, renders go to the output folder, originals stay identical', async t => {
  const calls = [];
  let hang = false;
  const execImpl = async (file, args, o) => {
    calls.push(args);
    if (hang) return new Promise((resolve, reject) => o.signal.addEventListener('abort', () => reject(o.signal.reason)));
    if (args.includes('-show_streams')) return { code: 0, stdout: PROBE, stderrTail: [] };
    const af = args[args.indexOf('-af') + 1] || '';
    if (af.startsWith('silencedetect')) { for (const l of ['[silencedetect] silence_start: 30', '[silencedetect] silence_end: 40 | silence_duration: 10', '[silencedetect] silence_start: 80', '[silencedetect] silence_end: 83.5']) o.onStderr(l); o.onStdout('out_time_us=60000000'); return { code: 0, stdout: '', stderrTail: [] }; }
    if (af.includes('print_format=json')) { o.onStderr('{ "input_i" : "-25.0", "input_tp" : "-3.0", "input_lra" : "5.0", "input_thresh" : "-35.0", "target_offset" : "0.2" }'); return { code: 0, stdout: '', stderrTail: [] }; }
    await fs.writeFile(args.at(-1), 'rendered');   // FFmpeg's output file is always the last argument
    return { code: 0, stdout: '', stderrTail: [] };
  };
  const env = await setup(t, { execImpl });
  const m = await scanned(env, 'talk.mp4');
  const original = await fs.readFile(m.path);
  env.mgr.state.deps = DEPS;
  await env.mgr.tick(); await until(() => m.status === 'ready');
  for (const j of env.mgr.state.jobs.filter(x => x.status === 'queued' && x.type !== 'silence')) await env.mgr.act({ action: 'cancel', jobId: j.id });
  const silence = env.mgr.state.jobs.find(j => j.type === 'silence');
  await env.mgr.tick(); await until(() => silence.status === 'done');
  assert.deepEqual(m.cuts.map(c => [c.kind, c.start, c.end, c.decision]), [['silence', 30.35, 39.65, 'pending'], ['silence', 80.35, 83.15, 'pending']]);
  assert.ok(env.toasts.some(([title]) => /review/.test(title)), 'you are told that cuts wait for review');
  await env.mgr.act({ action: 'cuts', mediaId: m.id, cuts: m.cuts.map((c, i) => ({ id: c.id, start: c.start, end: c.end, decision: i === 0 ? 'approved' : 'pending' })) });
  await fs.mkdir(env.mgr.mediaDataDir(m.id), { recursive: true });
  await fs.writeFile(path.join(env.mgr.mediaDataDir(m.id), 'transcript.json'), JSON.stringify({ language: 'en', segments: [
    { start: 10, end: 11, text: 'before', words: [{ start: 10, end: 11, word: ' before' }] },
    { start: 35, end: 36, text: 'removed', words: [{ start: 35, end: 36, word: ' removed' }] },
    { start: 50, end: 51, text: 'after', words: [{ start: 50, end: 51, word: ' after' }] }
  ] }));
  const queued = await env.mgr.act({ action: 'render', mediaId: m.id, normalize: true, denoise: true });
  await env.mgr.tick();
  const render = env.mgr.job(queued.job);
  await until(() => render.status === 'done');
  const renderArgs = calls.at(-1);
  assert.match(renderArgs[renderArgs.indexOf('-vf') + 1], /between\(t,0\.000,30\.350\)\+between\(t,39\.650,120\.000\)/, 'only the approved cut is removed');
  assert.match(renderArgs[renderArgs.indexOf('-af') + 1], /afftdn.*loudnorm=I=-14.*measured_I=-25\.0/);
  const art = m.artifacts.find(a => a.kind === 'render');
  assert.ok(art.path.startsWith(env.output), 'the edit is written to the output folder');
  assert.equal(art.name, 'talk (edited).mp4');
  const captions = m.artifacts.find(a => a.kind === 'subtitles-srt' && a.meta?.forArtifactId === art.id);
  const srt = await fs.readFile(captions.path, 'utf8');
  assert.ok(!srt.includes('removed')); assert.match(srt, /00:00:40,700 --> 00:00:41,700/);
  await env.mgr.act({ action: 'draft', mediaId: m.id, draft: { fileArtifactId: art.id } });
  assert.equal(m.draft.captionsArtifactId, captions.id, 'the uploader selects captions retimed for the selected output');
  assert.deepEqual(await fs.readFile(m.path), original, 'the original is unchanged');
  assert.ok(!(await fs.readdir(path.dirname(art.path))).some(n => n.includes('.partial')), 'no partial files are left behind');
  hang = true;
  const again = await env.mgr.act({ action: 'render', mediaId: m.id, normalize: false, denoise: true });
  await env.mgr.tick(); const job = env.mgr.job(again.job);
  await until(() => job.status === 'running');
  await env.mgr.act({ action: 'cancel', jobId: job.id });
  await until(() => job.status === 'cancelled');
  assert.ok(!(await fs.readdir(path.dirname(art.path))).some(n => n.includes('.partial')), 'a cancelled render leaves no partial file');
  assert.equal(m.artifacts.filter(a => a.kind === 'render').length, 1);
});

async function uploadFixture(t, youtube) {
  const env = await setup(t, { extra: { youtube } });
  env.mgr.state.settings.watch.autoProfile = 'manual';
  const m = await scanned(env, 'upload.mp4');
  env.mgr.state.deps = DEPS;
  await env.mgr.run(env.mgr.state.jobs[0]);
  env.mgr.state.account.connected = true;
  env.mgr.state.account.connectionId = 'ab'.repeat(8);
  await env.mgr.act({ action: 'real-uploads', enabled: true, phrase: UPLOAD_PHRASE });
  const approve = async () => { await env.mgr.act({ action: 'dry-run', mediaId: m.id }); await env.mgr.act({ action: 'approve', mediaId: m.id }); };
  return { ...env, m, approve };
}

test('a sample collision never makes a different edit disappear as a duplicate', async t => {
  const env = await setup(t);
  env.mgr.state.settings.watch.autoProfile = 'manual'; env.mgr.state.deps = DEPS;
  const original = Buffer.alloc(8 * 1024 * 1024, 1), changed = Buffer.from(original); changed[2 * 1024 * 1024] = 9;
  await fs.writeFile(path.join(env.watch, 'original.mp4'), original); await fs.writeFile(path.join(env.watch, 'edit.mp4'), changed);
  await env.mgr.scan(); env.advance(60_000); await env.mgr.scan();
  const all = Object.values(env.mgr.state.media);
  assert.equal(all[0].fingerprint, all[1].fingerprint, 'the edits deliberately differ outside the samples');
  for (const j of [...env.mgr.state.jobs]) await env.mgr.run(j);
  assert.ok(all.every(m => m.status === 'ready')); assert.notEqual(all[0].sha256, all[1].sha256);
});

test('upload checks the actual bytes again, even if size and timestamps were preserved', async t => {
  let starts = 0;
  const env = await uploadFixture(t, { startSession: async () => { starts++; throw new Error('should not upload'); } });
  const fixed = new Date('2026-01-01T00:00:00.000Z');
  await fs.utimes(env.m.path, fixed, fixed); env.m.mtimeMs = fixed.getTime();
  await env.approve();
  const before = await fs.stat(env.m.path);
  await fs.writeFile(env.m.path, Buffer.alloc(before.size, 250)); await fs.utimes(env.m.path, fixed, fixed);
  assert.equal((await fs.stat(env.m.path)).mtimeMs, before.mtimeMs);
  const queued = await env.mgr.act({ action: 'upload', mediaId: env.m.id });
  await env.mgr.tick(); await until(() => env.mgr.job(queued.job).status === 'blocked');
  assert.equal(starts, 0); assert.equal(env.m.approval, null);
});

test('cancelled uploads keep their session; a status check recovers a lost completion without uploading', async t => {
  let sending = false, starts = 0, puts = 0;
  const youtube = {
    startSession: async () => { starts++; return 'https://www.googleapis.com/upload/youtube/v3/videos?upload_id=synthetic'; },
    sendFile: ({ signal }) => { puts++; sending = true; return new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })); },
    queryOffset: async () => ({ done: true, video: { id: 'recovered', status: { privacyStatus: 'unlisted' } } })
  };
  const env = await uploadFixture(t, youtube); await env.approve();
  const { job: id } = await env.mgr.act({ action: 'upload', mediaId: env.m.id });
  await env.mgr.tick(); await until(() => sending);
  await assert.rejects(env.mgr.act({ action: 'draft', mediaId: env.m.id, draft: { title: 'changed' } }), e => e.status === 409);
  await env.mgr.act({ action: 'cancel', jobId: id }); await until(() => env.mgr.job(id).status === 'cancelled');
  assert.ok((await env.mgr.vault.read()).sessions[id], 'the final PUT may have succeeded despite cancellation');
  await env.mgr.act({ action: 'upload-status', jobId: id });
  assert.equal(env.mgr.job(id).status, 'done'); assert.equal(starts, 1); assert.equal(puts, 1);
  const disk = JSON.parse(await fs.readFile(env.mgr.file, 'utf8'));
  assert.equal(disk.history[0].videoId, 'recovered'); assert.equal(disk.media[env.m.id].approval, null);
  assert.deepEqual((await env.mgr.vault.read()).sessions, {});
  assert.ok((await env.mgr.act({ action: 'dry-run', mediaId: env.m.id })).dryRun.blockers.some(x => /already uploaded/.test(x)));
});

test('expired sessions require an explicit Studio check instead of automatically creating another video', async t => {
  let starts = 0;
  const expired = () => Object.assign(new Error('expired'), { status: 410, expired: true });
  const youtube = { startSession: async () => { starts++; return 'https://www.googleapis.com/upload/youtube/v3/videos?upload_id=old'; }, sendFile: async () => { throw expired(); }, queryOffset: async () => { throw expired(); } };
  const env = await uploadFixture(t, youtube); await env.approve();
  const { job: id } = await env.mgr.act({ action: 'upload', mediaId: env.m.id });
  await env.mgr.tick(); await until(() => env.mgr.job(id).status === 'blocked');
  assert.equal((await env.mgr.act({ action: 'upload-status', jobId: id })).expired, true);
  assert.ok((await env.mgr.vault.read()).sessions[id]); assert.equal(starts, 1);
  await env.mgr.act({ action: 'upload-status', jobId: id, phrase: 'CHECKED YOUTUBE STUDIO' });
  assert.deepEqual((await env.mgr.vault.read()).sessions, {}); assert.equal(env.m.approval, null); assert.equal(starts, 1);
});

test('backups and restores remove upload authority and restore the queue paused', async t => {
  const env = await setup(t), m = await scanned(env, 'backup.mp4');
  m.approval = { sig: 'previously-valid', hash: 'h' }; m.dryRun = { ok: true };
  env.mgr.state.realUploads = { enabled: true, sig: 'previously-valid' };
  env.mgr.queueJob(m, 'upload'); await env.mgr.flush();
  const data = new PanelData({ dataDir: env.dataDir, files: ['video-manager.json'] });
  const backup = await data.export(), clean = backup.files['video-manager.json'];
  assert.equal(clean.realUploads, null); assert.equal(clean.media[m.id].approval, null); assert.equal(clean.paused, true);
  assert.equal(clean.jobs.find(j => j.type === 'upload').status, 'cancelled');
  // Also strip authority from older backups, even if their signatures would still be valid locally.
  await data.restore({ files: { 'video-manager.json': env.mgr.state } });
  const restored = JSON.parse(await fs.readFile(env.mgr.file, 'utf8'));
  assert.equal(restored.realUploads, null); assert.equal(restored.media[m.id].dryRun, null); assert.equal(restored.account.connected, false);
});

test('resource accounting includes descendants and applies FFmpeg thread limits', async t => {
  const priorities = [], invocations = [];
  const env = await setup(t, { extra: { setPriority: pid => priorities.push(pid), win: { powershell: async () => ({ stdout: JSON.stringify([
    { ProcessId: 10, ParentProcessId: 1, WorkingSetSize: 100 }, { ProcessId: 11, ParentProcessId: 10, WorkingSetSize: 200 },
    { ProcessId: 12, ParentProcessId: 11, WorkingSetSize: 300 }, { ProcessId: 20, ParentProcessId: 1, WorkingSetSize: 9999 }
  ]) }) } }, execImpl: async (file, args) => { invocations.push(args); return { code: 0 }; } });
  assert.equal(await env.mgr.memoryOf(10), 600); assert.deepEqual(priorities, [10, 11, 12]);
  env.mgr.state.deps = DEPS;
  const ac = new AbortController(), entry = { job: { id: 'ab'.repeat(8) }, ac, logged: 0 };
  await env.mgr.exec(entry, 'ffmpeg.exe', ['-i', 'synthetic.mp4']);
  assert.deepEqual(invocations[0].slice(0, 6), ['-threads', '8', '-filter_threads', '8', '-filter_complex_threads', '8']);
  ac.abort(new Error('gaming pause'));
  await assert.rejects(env.mgr.exec(entry, 'ffmpeg.exe', []), /gaming pause/); assert.equal(invocations.length, 1);
});

test('output junctions cannot direct writes or deletes into the watch folder', async t => {
  const env = await setup(t), m = await scanned(env, 'original.mp4');
  await fs.symlink(env.watch, env.output, 'junction');
  await assert.rejects(env.mgr.mediaOutDir(m), /overlapping/);
  m.artifacts.push({ id: 'cd'.repeat(8), path: m.path, kind: 'render' });
  await assert.rejects(env.mgr.removeArtifacts(m, 'render'), /overlapping/);
  assert.equal((await fs.stat(m.path)).size, 4096);
});

test('Shorts thumbnails wait for processing and reuse only the exact approved image', async t => {
  let videoUploads = 0, thumbnails = 0;
  const youtube = { startSession: async () => 'https://www.googleapis.com/upload/youtube/v3/videos?upload_id=short', sendFile: async () => { videoUploads++; return { id: 'short-video', status: { privacyStatus: 'unlisted' } }; }, setThumbnail: async () => { thumbnails++; } };
  const env = await uploadFixture(t, youtube), out = await env.mgr.mediaOutDir(env.m);
  const video = path.join(out, 'short.mp4'), jpg = path.join(out, 'thumb.jpg');
  await fs.writeFile(video, 'synthetic short'); await fs.writeFile(jpg, 'approved image');
  const short = await env.mgr.addArtifact(env.m, 'short', video, { duration: 30 });
  const thumb = await env.mgr.addArtifact(env.m, 'thumbnail', jpg);
  await env.mgr.act({ action: 'draft', mediaId: env.m.id, draft: { fileArtifactId: short.id, thumbnailArtifactId: thumb.id } });
  await env.approve();
  const queued = await env.mgr.act({ action: 'upload', mediaId: env.m.id }); await env.mgr.tick();
  await until(() => env.mgr.job(queued.job).status === 'done');
  const entry = env.mgr.state.history.find(h => h.kind === 'upload');
  assert.equal(entry.thumbnail, 'pending-processing'); assert.equal(thumbnails, 0);
  await assert.rejects(env.mgr.act({ action: 'youtube-thumbnail', historyId: entry.id }), /PROCESSING COMPLETE/);
  await fs.writeFile(jpg, 'a different image');
  const apply = await env.mgr.act({ action: 'youtube-thumbnail', historyId: entry.id, phrase: 'PROCESSING COMPLETE' });
  await env.mgr.tick(); await until(() => env.mgr.job(apply.job).status === 'blocked');
  assert.equal(thumbnails, 0, 'a changed image is never submitted under the old approval');
  await fs.writeFile(jpg, 'approved image');
  await env.mgr.act({ action: 'retry', jobId: apply.job }); await env.mgr.tick();
  await until(() => env.mgr.job(apply.job).status === 'done');
  assert.equal(entry.thumbnail, 'set'); assert.equal(thumbnails, 1); assert.equal(videoUploads, 1);
});

test('replacing a source cancels old analysis and clears stale transcripts while keeping derived files', async t => {
  const env = await setup(t); env.mgr.state.settings.watch.autoProfile = 'manual'; env.mgr.state.deps = DEPS;
  const m = await scanned(env, 'changed.mp4'); await env.mgr.run(env.mgr.state.jobs[0]);
  await fs.writeFile(path.join(env.mgr.mediaDataDir(m.id), 'transcript.json'), '{"segments":[{"text":"old words"}]}');
  m.cuts = [{ start: 1, end: 5, decision: 'approved' }]; m.suggestions = { titles: ['old content'] };
  const derived = path.join(await env.mgr.mediaOutDir(m), 'old-render.mp4'); await fs.writeFile(derived, 'kept output');
  await env.mgr.addArtifact(m, 'render', derived);
  const queued = env.mgr.queueJob(m, 'silence').job;
  await fs.writeFile(m.path, 'new source content'); await env.mgr.scan(); env.advance(60_000); await env.mgr.scan();
  assert.equal(queued.status, 'cancelled'); assert.equal(m.status, 'waiting'); assert.deepEqual(m.cuts, []); assert.equal(m.suggestions, null);
  await assert.rejects(fs.stat(path.join(env.mgr.mediaDataDir(m.id), 'transcript.json')), e => e.code === 'ENOENT');
  assert.equal(await fs.readFile(derived, 'utf8'), 'kept output');
});
