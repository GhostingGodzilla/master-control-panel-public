'use strict';
// AI Video Manager: watches the video folder, keeps a persistent job queue, runs the processing steps
// in lib/video-jobs.js under resource limits, and gates YouTube uploads behind a dry run, a signed
// approval and a separate "real uploads" switch.
//
// Safety rules this module enforces (the browser cannot bypass them):
//  - Nothing starts at construction: no scans, no programs, no network. start() is called by the real
//    panel only. Dependency checks run on request or before the first job that needs them.
//  - Paths come from projects.json ("video" block) and from scanning, never from the browser.
//  - Originals are read-only. Derived files go to the output folder, which may not overlap the watch folder.
//  - Processing pauses while Turbo is on or a known game runs (running steps stop and restart later;
//    uploads continue from the same byte).
//  - Uploads always send privacyStatus explicitly (unlisted by default). Real uploads stay off until you
//    turn them on with a typed phrase; each upload needs its own approval bound to a hash of every input,
//    signed with a key kept in the DPAPI vault, so editing the JSON or restoring a backup cannot approve.
//    Public needs its own typed confirmation. The visibility YouTube returns is checked and never changed.
const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawn, execFile } = require('node:child_process');
const { StringDecoder } = require('node:string_decoder');
const winproc = require('../../../lib/winproc');
const vm = require('./video-media');
const ff = require('./video-ffmpeg');
const ai = require('./video-ai');
const { RUNNERS, readJson, blocked, retryable } = require('./video-jobs');
const { YouTubeClient, SCOPE_CAPTIONS } = require('./video-youtube');
const { VideoVault } = require('./video-vault');
const { tail } = require('../../../lib/tail');
const { redact } = require('../../../lib/log-format');

const DEFAULT_WATCH = path.join(os.homedir(), 'Videos', 'To upload');
const DEFAULT_OUTPUT = path.join(os.homedir(), 'Videos', 'Video Manager output');
const VERSION = 1;
const PUBLIC_PHRASE = 'PUBLISH PUBLICLY';
const UPLOAD_PHRASE = 'ENABLE REAL UPLOADS';
const APPROVAL_MS = 7 * 24 * 3600 * 1000;
const ID = /^[a-f0-9]{12,32}$/;
const ACTIVE = ['queued', 'running', 'blocked'];
const KEEP_FINISHED = 300, KEEP_HISTORY = 500, MAX_LOG_BYTES = 5 * 1024 * 1024;
const httpError = (status, message) => Object.assign(new Error(message), { status });
const newId = () => crypto.randomBytes(8).toString('hex');
const sha = value => crypto.createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex');
const bytes = n => n >= 1024 ** 3 ? `${(n / 1024 ** 3).toFixed(2)} GB` : `${(n / 1024 ** 2).toFixed(1)} MB`;
const wait = s => s >= 3600 ? `${Math.round(s / 3600)} h` : s >= 60 ? `${Math.round(s / 60)} min` : `${s} s`;

// cls: concurrency class. gpu = CUDA/Ollama, encode = video encode (NVENC or x264), cpu = analysis.
const TYPES = Object.freeze({
  probe: { label: 'Read video details and fingerprint', needs: ['ffprobe'], cls: 'io' },
  transcribe: { label: 'Transcribe speech and make subtitles', needs: ['python', 'fasterWhisper'], cls: 'gpu' },
  metadata: { label: 'AI title, description and chapters', needs: ['ollama'], cls: 'gpu' },
  meeting: { label: 'Meeting summary and action items', needs: ['ollama'], cls: 'gpu' },
  silence: { label: 'Find long silences', needs: ['ffmpeg'], cls: 'cpu' },
  levels: { label: 'Measure loudness over time', needs: ['ffmpeg'], cls: 'cpu' },
  scenes: { label: 'Score scenes (unnecessary footage)', needs: ['ffmpeg', 'python', 'scenedetect', 'opencv'], cls: 'cpu' },
  highlights: { label: 'Find highlight candidates', needs: [], cls: 'light' },
  thumbnails: { label: 'Pick thumbnail frames', needs: ['ffmpeg'], cls: 'cpu' },
  thumbnail: { label: 'Render thumbnail', needs: ['ffmpeg'], cls: 'light' },
  render: { label: 'Render edited copy', needs: ['ffmpeg'], cls: 'encode' },
  proxy: { label: 'Make browser preview', needs: ['ffmpeg'], cls: 'encode' },
  reel: { label: 'Render highlight reel', needs: ['ffmpeg'], cls: 'encode' },
  short: { label: 'Render YouTube Short', needs: ['ffmpeg'], cls: 'encode' },
  upload: { label: 'Upload to YouTube', needs: [], cls: 'net' },
  'youtube-thumbnail': { label: 'Apply approved YouTube thumbnail', needs: [], cls: 'net' }
});
const CLASS_LIMIT = { gpu: 1, encode: 1, cpu: 1, io: 2, light: 2, net: 1 };
const STEP_TYPES = ['transcribe', 'silence', 'levels', 'scenes', 'highlights', 'thumbnails', 'metadata', 'meeting', 'render', 'proxy'];
const NOTIFY_DONE = new Set(['transcribe', 'metadata', 'meeting', 'render', 'reel', 'short', 'upload', 'youtube-thumbnail', 'highlights']);
const DEP_LABEL = { ffmpeg: 'FFmpeg', ffprobe: 'ffprobe', python: 'Python', fasterWhisper: 'Faster Whisper', scenedetect: 'PySceneDetect', opencv: 'OpenCV' };
const CATEGORIES = Object.freeze({ 1: 'Film & Animation', 2: 'Autos & Vehicles', 10: 'Music', 15: 'Pets & Animals', 17: 'Sports', 19: 'Travel & Events', 20: 'Gaming', 22: 'People & Blogs', 23: 'Comedy', 24: 'Entertainment', 25: 'News & Politics', 26: 'Howto & Style', 27: 'Education', 28: 'Science & Technology', 29: 'Nonprofits & Activism' });
const WHISPER_MODELS = ['tiny', 'base', 'small', 'medium', 'large-v3', 'large-v3-turbo', 'distil-large-v3'];
const PRIORITY = { normal: 0, 'below-normal': os.constants.priority.PRIORITY_BELOW_NORMAL, idle: os.constants.priority.PRIORITY_LOW };
const PRIVACY = ['unlisted', 'private', 'public'];

// ---------- settings and profiles ----------
const DEFAULTS = Object.freeze({
  watch: { enabled: true, scanSeconds: 60, stableSeconds: 45, autoProfile: 'youtube', recursive: false },
  limits: { pauseWhileGaming: true, maxJobs: 1, cpuThreads: 8, priority: 'below-normal', memoryGb: 12, minFreeGb: 10 },
  encoder: 'auto', retries: 2,
  notifications: { done: true, failed: true, approval: true },
  whisper: { model: 'large-v3-turbo', device: 'auto', computeType: 'auto', language: '', beam: 5, vad: true, allowDownload: false, cpuFallback: true },
  ollama: { enabled: false, model: 'qwen2.5:7b-instruct', numCtx: 8192 },
  upload: { chunkMb: 8, captions: false, defaultLanguage: '' }
});
const profile = (id, name, steps, extra = {}) => ({
  id, name, builtIn: true, steps,
  silence: { noiseDb: -35, minSeconds: 2.5, padding: 0.35, ...extra.silence },
  audio: { normalize: true, target: -14, truePeak: -1.5, range: 11, denoise: false, denoiseStrength: 'medium', ...extra.audio },
  scenes: { threshold: 27, frameSkip: 1, ...extra.scenes },
  highlights: { count: 8, clipSeconds: 20, ...extra.highlights },
  shorts: { maxSeconds: 60, subtitles: true, ...extra.shorts },
  upload: { categoryId: '22', privacy: 'unlisted', tags: [], ...extra.upload }
});
const DEFAULT_PROFILES = Object.freeze([
  profile('youtube', 'YouTube video', ['transcribe', 'silence', 'scenes', 'thumbnails', 'metadata']),
  profile('gaming', 'Gaming session', ['levels', 'scenes', 'highlights', 'thumbnails', 'transcribe'], { silence: { minSeconds: 4 }, highlights: { count: 10, clipSeconds: 25 }, upload: { categoryId: '20' } }),
  profile('meeting', 'Meeting recording', ['transcribe', 'meeting', 'silence', 'render'], { audio: { target: -16, denoise: true }, silence: { minSeconds: 3 }, shorts: { subtitles: false } }),
  profile('manual', 'Manual only (read details, nothing else)', [])
]);

function cleanSettings(input, base, errors = []) {
  const i = input && typeof input === 'object' ? input : {};
  const num = (v, min, max, fb, label) => { if (v === undefined) return fb; const n = Number(v); if (!Number.isFinite(n)) { errors.push(`${label} must be a number.`); return fb; } return Math.min(max, Math.max(min, n)); };
  const bool = (v, fb) => typeof v === 'boolean' ? v : fb;
  const pick = (v, list, fb, label) => { if (v === undefined) return fb; if (!list.includes(v)) { errors.push(`${label} must be one of: ${list.join(', ')}.`); return fb; } return v; };
  const text = (v, re, fb, label) => { if (v === undefined) return fb; if (typeof v !== 'string' || !re.test(v)) { errors.push(`${label} is not valid.`); return fb; } return v; };
  const b = base;
  return {
    watch: { enabled: bool(i.watch?.enabled, b.watch.enabled), scanSeconds: num(i.watch?.scanSeconds, 15, 3600, b.watch.scanSeconds, 'Scan interval'), stableSeconds: num(i.watch?.stableSeconds, 10, 3600, b.watch.stableSeconds, 'Finished-file wait'),
      autoProfile: text(i.watch?.autoProfile, /^[a-z0-9-]{1,32}$/, b.watch.autoProfile, 'Automatic profile'), recursive: bool(i.watch?.recursive, b.watch.recursive) },
    limits: { pauseWhileGaming: bool(i.limits?.pauseWhileGaming, b.limits.pauseWhileGaming), maxJobs: Math.round(num(i.limits?.maxJobs, 1, 3, b.limits.maxJobs, 'Jobs at once')),
      cpuThreads: Math.round(num(i.limits?.cpuThreads, 1, Math.max(2, os.cpus().length || 20), b.limits.cpuThreads, 'CPU threads')), priority: pick(i.limits?.priority, Object.keys(PRIORITY), b.limits.priority, 'Priority'),
      memoryGb: num(i.limits?.memoryGb, 0, 30, b.limits.memoryGb, 'Memory limit'), minFreeGb: num(i.limits?.minFreeGb, 0, 500, b.limits.minFreeGb, 'Free space to keep') },
    encoder: pick(i.encoder, ['auto', 'h264_nvenc', 'libx264'], b.encoder, 'Encoder'),
    retries: Math.round(num(i.retries, 0, 5, b.retries, 'Retries')),
    notifications: { done: bool(i.notifications?.done, b.notifications.done), failed: bool(i.notifications?.failed, b.notifications.failed), approval: bool(i.notifications?.approval, b.notifications.approval) },
    whisper: { model: pick(i.whisper?.model, WHISPER_MODELS, b.whisper.model, 'Whisper model'), device: pick(i.whisper?.device, ['auto', 'cuda', 'cpu'], b.whisper.device, 'Device'),
      computeType: pick(i.whisper?.computeType, ['auto', 'float16', 'int8_float16', 'int8', 'float32'], b.whisper.computeType, 'Compute type'),
      language: text(i.whisper?.language, /^([a-z]{2,3})?$/, b.whisper.language, 'Language'), beam: Math.round(num(i.whisper?.beam, 1, 10, b.whisper.beam, 'Beam size')),
      vad: bool(i.whisper?.vad, b.whisper.vad), allowDownload: bool(i.whisper?.allowDownload, b.whisper.allowDownload), cpuFallback: bool(i.whisper?.cpuFallback, b.whisper.cpuFallback) },
    ollama: { enabled: bool(i.ollama?.enabled, b.ollama.enabled), model: text(i.ollama?.model, /^[\w.\-/]{1,60}(:[\w.\-]{1,40})?$/, b.ollama.model, 'Ollama model'), numCtx: pick(i.ollama?.numCtx, [4096, 8192, 16384, 32768], b.ollama.numCtx, 'Context size') },
    upload: { chunkMb: Math.round(num(i.upload?.chunkMb, 1, 64, b.upload.chunkMb, 'Chunk size')), captions: bool(i.upload?.captions, b.upload.captions), defaultLanguage: text(i.upload?.defaultLanguage, /^([a-z]{2,3}(-[A-Z]{2})?)?$/, b.upload.defaultLanguage, 'Video language') }
  };
}
function cleanProfile(input, base, errors = []) {
  const i = input && typeof input === 'object' ? input : {};
  const num = (v, min, max, fb) => { const n = Number(v); return v === undefined || !Number.isFinite(n) ? fb : Math.min(max, Math.max(min, n)); };
  const bool = (v, fb) => typeof v === 'boolean' ? v : fb;
  const b = base || DEFAULT_PROFILES[0];
  const name = ai.cleanLine(i.name ?? b.name, 60);
  if (!name) errors.push('Give the profile a name.');
  const steps = Array.isArray(i.steps) ? [...new Set(i.steps.filter(s => STEP_TYPES.includes(s)))] : b.steps;
  if (i.upload?.privacy !== undefined && !['unlisted', 'private'].includes(i.upload.privacy)) errors.push('A profile can default to unlisted or private only. Public is chosen per video, with its own confirmation.');
  return {
    id: b.id, name: name || b.name, builtIn: Boolean(b.builtIn), steps,
    silence: { noiseDb: num(i.silence?.noiseDb, -70, -10, b.silence.noiseDb), minSeconds: num(i.silence?.minSeconds, 0.5, 60, b.silence.minSeconds), padding: num(i.silence?.padding, 0, 2, b.silence.padding) },
    audio: { normalize: bool(i.audio?.normalize, b.audio.normalize), target: num(i.audio?.target, -30, -5, b.audio.target), truePeak: num(i.audio?.truePeak, -9, 0, b.audio.truePeak), range: num(i.audio?.range, 1, 20, b.audio.range),
      denoise: bool(i.audio?.denoise, b.audio.denoise), denoiseStrength: ['light', 'medium', 'strong'].includes(i.audio?.denoiseStrength) ? i.audio.denoiseStrength : b.audio.denoiseStrength },
    scenes: { threshold: num(i.scenes?.threshold, 5, 80, b.scenes.threshold), frameSkip: Math.round(num(i.scenes?.frameSkip, 0, 4, b.scenes.frameSkip)) },
    highlights: { count: Math.round(num(i.highlights?.count, 1, 30, b.highlights.count)), clipSeconds: Math.round(num(i.highlights?.clipSeconds, 5, 120, b.highlights.clipSeconds)) },
    shorts: { maxSeconds: Math.round(num(i.shorts?.maxSeconds, 5, 180, b.shorts.maxSeconds)), subtitles: bool(i.shorts?.subtitles, b.shorts.subtitles) },
    upload: { categoryId: CATEGORIES[i.upload?.categoryId] ? String(i.upload.categoryId) : b.upload.categoryId, privacy: ['unlisted', 'private'].includes(i.upload?.privacy) ? i.upload.privacy : b.upload.privacy, tags: i.upload?.tags !== undefined ? ai.cleanTags(i.upload.tags) : b.upload.tags }
  };
}

function defaultTerminate(child) {
  return new Promise((resolve, reject) => {
    if (!Number.isSafeInteger(child?.pid) || child.pid <= 0) return reject(new Error('No process ID.'));
    if (process.platform !== 'win32') { try { child.kill('SIGKILL'); resolve(); } catch (e) { reject(e); } return; }
    execFile(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 10000 }, error => error ? reject(error) : resolve());
  });
}
// JSON with every non-ASCII character escaped, so the Python worker reads it the same in any code page.
const asciiJson = value => JSON.stringify(value).replace(/[\u007f-\uffff]/g, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);

class VideoManager {
  constructor({ dataDir, root = path.join(__dirname, '..'), config = {}, turbo = null, win = winproc, activity = null, notify = null, open = null,
    spawnProcess = spawn, terminate = defaultTerminate, fetch: fetcher = fetch, vault = null, youtube = null, videoAI = null, execImpl = null,
    now = Date.now, port = 38761, setPriority = os.setPriority } = {}) {
    this.dataDir = dataDir; this.root = root; this.dir = path.join(dataDir, 'video'); this.file = path.join(dataDir, 'video-manager.json');
    this.config = config || {};
    this.watchRoot = path.resolve(this.config.watchFolder || DEFAULT_WATCH);
    this.outputRoot = path.resolve(this.config.outputFolder || DEFAULT_OUTPUT);
    const bad = vm.unsafePath(this.watchRoot) ? `The watch folder in projects.json is not allowed (${vm.unsafePath(this.watchRoot)}).`
      : vm.unsafePath(this.outputRoot) ? `The output folder in projects.json is not allowed (${vm.unsafePath(this.outputRoot)}).`
        : vm.inside(this.watchRoot, this.outputRoot) || vm.inside(this.outputRoot, this.watchRoot) ? 'The output folder must not be inside the watch folder (or the other way round), or new outputs would be picked up as new videos.' : null;
    this.configError = bad;
    this.turbo = turbo; this.win = win; this.activity = activity; this.notify = notify; this.open = open;
    this.spawnProcess = spawnProcess; this.terminate = terminate; this.execImpl = execImpl; this.now = now; this.port = port; this.setPriority = setPriority;
    this.vault = vault || new VideoVault({ dataDir });
    this.youtube = youtube || new YouTubeClient({ vault: this.vault, fetch: fetcher, now });
    this.ai = videoAI || new ai.VideoAI({ fetch: fetcher });
    this.state = this.blank();
    this.running = new Map(); this.resetting = new Set(); this.pendingFiles = new Map(); this.logChains = new Map(); this.logSizes = new Map();
    this.timers = {}; this.saveTimer = null; this.saving = Promise.resolve(); this.started = false; this.stopped = false;
    this.gaming = { on: false, why: '', at: 0 }; this.notices = []; this.lastToast = 0; this.key = null; this.watchStatus = null;
    this.ready = this.load();
  }
  blank() {
    return { version: VERSION, settings: cleanSettings({}, DEFAULTS), profiles: DEFAULT_PROFILES.map(p => structuredClone(p)), media: {}, jobs: [], history: [],
      account: { clientConfigured: false, clientIdHint: null, connected: false, scopes: [], connectedAt: null, error: null }, realUploads: null, deps: null, paused: false };
  }

  // ---------- persistence ----------
  async load() {
    let saved = null;
    try { saved = JSON.parse(await fs.readFile(this.file, 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') await fs.copyFile(this.file, `${this.file}.unreadable-${Date.now()}`).catch(() => { }); }
    if (saved && typeof saved === 'object') this.state = this.sanitize(saved);
    // Jobs that were running when the panel stopped go back into the queue (uploads keep their progress).
    for (const job of this.state.jobs) if (job.status === 'running') Object.assign(job, { status: 'queued', recovered: (job.recovered || 0) + 1, message: 'The panel stopped while this was running; it continues now.', progress: job.type === 'upload' ? job.progress : 0 });
  }
  // Everything loaded from disk (including a restored backup) is checked again: unknown shapes are
  // dropped, settings are re-validated, and paths must still sit inside the configured folders.
  sanitize(saved) {
    const out = this.blank();
    out.settings = cleanSettings(saved.settings || {}, DEFAULTS);
    const profiles = Array.isArray(saved.profiles) ? saved.profiles : [];
    out.profiles = DEFAULT_PROFILES.map(p => cleanProfile(profiles.find(x => x?.id === p.id) || {}, p));
    for (const p of profiles) if (p && /^[a-z0-9-]{1,32}$/.test(p.id) && !out.profiles.some(x => x.id === p.id)) out.profiles.push(cleanProfile(p, { ...DEFAULT_PROFILES[0], id: p.id, builtIn: false, name: String(p.name || p.id) }));
    for (const [id, m] of Object.entries(saved.media || {})) {
      if (!ID.test(id) || !m || typeof m.path !== 'string' || vm.unsafePath(m.path) || !vm.inside(this.watchRoot, m.path)) continue;
      const artifacts = (Array.isArray(m.artifacts) ? m.artifacts : []).filter(a => a && ID.test(a.id) && typeof a.path === 'string' && !vm.unsafePath(a.path) && (vm.inside(this.outputRoot, a.path) || vm.inside(this.dir, a.path)));
      out.media[id] = { ...this.newMedia(m.path, { size: Number(m.size) || 0, mtimeMs: Number(m.mtimeMs) || 0 }, String(m.fingerprint || '')), ...m, id, artifacts,
        cuts: Array.isArray(m.cuts) ? m.cuts.filter(c => c && Number.isFinite(c.start) && Number.isFinite(c.end)) : [], highlights: Array.isArray(m.highlights) ? m.highlights : [], summary: m.summary && typeof m.summary === 'object' ? m.summary : {}, uploads: Array.isArray(m.uploads) ? m.uploads : [] };
    }
    out.jobs = (Array.isArray(saved.jobs) ? saved.jobs : []).filter(j => j && ID.test(j.id) && Object.hasOwn(TYPES, j.type) && out.media[j.mediaId] && ['queued', 'running', 'blocked', 'done', 'failed', 'cancelled'].includes(j.status)).map(j => {
      const params = j.params && typeof j.params === 'object' && !Array.isArray(j.params) ? j.params : {};
      return { ...j, params, key: `${j.type}:${j.mediaId}:${j.type === 'upload' ? '' : sha(params).slice(0, 16)}`,
        dependsOn: Array.isArray(j.dependsOn) ? j.dependsOn.filter(id => ID.test(String(id))) : [], optional: Array.isArray(j.optional) ? j.optional.filter(id => ID.test(String(id))) : [],
        attempts: Math.max(0, Math.min(10, Number(j.attempts) || 0)), maxAttempts: Math.max(1, Math.min(6, Number(j.maxAttempts) || out.settings.retries + 1)),
        progress: Math.max(0, Math.min(1, Number(j.progress) || 0)), createdAt: Number(j.createdAt) || this.now(), updatedAt: Number(j.updatedAt) || this.now() };
    });
    out.history = (Array.isArray(saved.history) ? saved.history : []).filter(h => h && typeof h.kind === 'string').slice(0, KEEP_HISTORY);
    const a = saved.account || {};
    out.account = { clientConfigured: a.clientConfigured === true, clientIdHint: typeof a.clientIdHint === 'string' ? a.clientIdHint.slice(0, 12) : null, connected: a.connected === true, scopes: Array.isArray(a.scopes) ? a.scopes.filter(s => typeof s === 'string').slice(0, 5) : [], connectedAt: Number(a.connectedAt) || null, connectionId: ID.test(String(a.connectionId)) ? a.connectionId : null, error: typeof a.error === 'string' ? a.error.slice(0, 300) : null };
    out.realUploads = saved.realUploads && typeof saved.realUploads.sig === 'string' ? { enabled: true, at: Number(saved.realUploads.at) || 0, sig: saved.realUploads.sig } : null;
    out.deps = saved.deps && typeof saved.deps === 'object' ? saved.deps : null;
    out.paused = saved.paused === true;
    return out;
  }
  persisted() {
    const finished = this.state.jobs.filter(j => !ACTIVE.includes(j.status)).sort((a, b) => (b.finishedAt || 0) - (a.finishedAt || 0)).slice(0, KEEP_FINISHED);
    const keep = new Set([...this.state.jobs.filter(j => ACTIVE.includes(j.status) || j.unresolvedSession), ...finished].map(j => j.id));
    this.state.jobs = this.state.jobs.filter(j => keep.has(j.id));
    this.state.history = this.state.history.slice(0, KEEP_HISTORY);
    return this.state;
  }
  // Saves at most every half second while progress streams in.
  save() {
    if (this.stopped || this.saveTimer) return;
    this.saveTimer = setTimeout(() => { this.saveTimer = null; this.flush().catch(() => { }); }, 500);
    this.saveTimer.unref?.();
  }
  flush() {
    clearTimeout(this.saveTimer); this.saveTimer = null;
    if (this.stopped) return this.saving;
    const snapshot = JSON.stringify(this.persisted());
    this.saving = this.saving.catch(() => { }).then(async () => {
      await fs.mkdir(this.dataDir, { recursive: true });
      const tmp = `${this.file}.${crypto.randomBytes(4).toString('hex')}.tmp`;
      try { await fs.writeFile(tmp, snapshot); await fs.rename(tmp, this.file); }
      finally { await fs.rm(tmp, { force: true }).catch(() => { }); }
    });
    return this.saving;
  }

  // ---------- lifecycle ----------
  start() {
    if (this.started) return;
    this.started = true; this.stopped = false;
    this.ready.then(() => {
      if (!this.started) return;
      this.timers.tick = setInterval(() => this.tick().catch(() => { }), 2000); this.timers.tick.unref?.();
      const loop = () => { if (!this.started) return; this.timers.scan = setTimeout(async () => { if (this.state.settings.watch.enabled) await this.scan().catch(() => { }); loop(); }, this.state.settings.watch.scanSeconds * 1000); this.timers.scan.unref?.(); };
      if (this.state.settings.watch.enabled) this.scan().catch(() => { });
      loop();
    }).catch(() => { });
  }
  // Stops timers, stops running steps (they go back into the queue) and saves.
  async stop() {
    const needsFlush = Boolean(this.started || this.running.size || this.saveTimer || this.scanning || this.ticking);
    this.started = false;
    clearInterval(this.timers.tick); clearTimeout(this.timers.scan); clearTimeout(this.timers.notice);
    for (const run of this.running.values()) run.interrupt('shutdown');
    for (let i = 0; i < 50 && this.running.size; i++) await new Promise(r => setTimeout(r, 100));
    await this.ready.catch(() => { });
    // Read-only test/preview servers never start this module. Closing one must not create a data
    // directory or a state file after its owner has begun cleanup.
    if (needsFlush) await this.flush().catch(() => { });
    else await this.saving.catch(() => { });
    await Promise.all([...this.logChains.values()]).catch(() => { });
    this.stopped = true;
  }
  get busy() { return this.running.size > 0; }
  busyLabel() { const run = [...this.running.values()][0]; return run ? `${TYPES[run.job.type].label} (${this.state.media[run.job.mediaId]?.name || 'a video'})` : null; }

  // ---------- helpers ----------
  record(text, level = 'info', link = '/video') { this.activity?.record?.({ source: 'video', level, text: redact(text), link }); }
  profile(id) { return this.state.profiles.find(p => p.id === id) || null; }
  profileFor(m) { return this.profile(m.profile) || this.profile('youtube'); }
  job(id) { return this.state.jobs.find(j => j.id === id) || null; }
  media(id) { const m = ID.test(String(id)) ? this.state.media[id] : null; if (!m) throw httpError(404, 'That video is not in the Video Manager.'); return m; }
  mediaDataDir(id) { return path.join(this.dir, 'media', id); }
  jobDir(id) { return path.join(this.dir, 'jobs', id); }
  logFile(id) { return path.join(this.dir, 'logs', `${id}.log`); }
  artifactRoots() { return [this.outputRoot, this.dir]; }
  newMedia(file, stat, fingerprint) {
    return { id: newId(), name: path.basename(file), path: file, size: stat.size, mtimeMs: stat.mtimeMs, fingerprint, sha256: null, status: 'waiting', firstSeen: this.now(), readyAt: null,
      probe: null, profile: null, playable: false, cuts: [], highlights: [], chapters: [], chaptersSource: null, aiChapters: [], suggestions: null, summary: {}, artifacts: [],
      draft: null, approval: null, dryRun: null, uploads: [], ignored: false, proxyId: null, duplicateOf: null };
  }
  async sourceFile(m) { return vm.containedFile(m.path, [this.watchRoot]); }
  async checkRoots() {
    if (this.configError) throw blocked(this.configError);
    const [watch, output, data] = await Promise.all([vm.realDirectory(this.watchRoot), vm.realDirectory(this.outputRoot), vm.realDirectory(this.dir)]);
    if (vm.inside(watch, output) || vm.inside(output, watch)) throw blocked('The watch and output folders resolve to overlapping locations (check junctions and symbolic links in projects.json).');
    if (vm.inside(watch, data) || vm.inside(data, watch)) throw blocked('The watch folder must not overlap the Video Manager data folder.');
    return { watch, output };
  }
  async mediaOutDir(m) {
    const roots = await this.checkRoots();
    const dir = path.join(this.outputRoot, `${vm.safeName(m.name)} (${m.id.slice(0, 6)})`);
    if (!vm.inside(roots.output, await vm.realDirectory(dir))) throw blocked('The output subfolder points outside the configured output folder.');
    await fs.mkdir(dir, { recursive: true });
    return dir;
  }
  encoder() {
    const e = this.state.deps?.ffmpeg?.encoders || {};
    const nvenc = e.h264_nvenc && this.state.deps?.nvenc?.ok !== false;
    if (this.state.settings.encoder === 'libx264') return 'libx264';
    if (this.state.settings.encoder === 'h264_nvenc') return e.h264_nvenc ? 'h264_nvenc' : 'libx264';
    return nvenc ? 'h264_nvenc' : 'libx264';
  }
  async addArtifact(m, kind, file, meta = {}, { replaceKind = false, jobId = null } = {}) {
    const stat = await fs.stat(file);
    if (replaceKind) await this.removeArtifacts(m, kind, { except: file });
    const artifact = { id: newId(), kind, name: path.basename(file), path: file, size: stat.size, at: this.now(), jobId, meta };
    m.artifacts.push(artifact);
    this.save();
    return artifact;
  }
  // Deletes derived files only: each path is checked to be inside the output or data folder first.
  async removeArtifacts(m, kind, { except = null, id = null } = {}) {
    await this.checkRoots();
    const remove = m.artifacts.filter(a => (id ? a.id === id : a.kind === kind));
    for (const a of remove) {
      if (!except || !vm.sameFile(a.path, except)) {
        try { const { file } = await vm.containedFile(a.path, this.artifactRoots()); await fs.rm(file, { force: true }); } catch { }
      }
      if (m.proxyId === a.id) m.proxyId = null;
      for (const key of ['fileArtifactId', 'thumbnailArtifactId', 'captionsArtifactId']) if (m.draft?.[key] === a.id) m.draft[key] = null;
    }
    m.artifacts = m.artifacts.filter(a => !remove.includes(a));
  }
  log(job, text) {
    const file = this.logFile(job.id);
    const size = this.logSizes.get(job.id) || 0;
    if (size > MAX_LOG_BYTES) return Promise.resolve();
    const line = `[${new Date(this.now()).toISOString().slice(11, 19)}] ${redact(String(text)).replace(/[\r\n]+/g, ' ').slice(0, 2000)}\n`;
    this.logSizes.set(job.id, size + line.length);
    const chain = (this.logChains.get(job.id) || Promise.resolve()).then(async () => { await fs.mkdir(path.dirname(file), { recursive: true }); await fs.appendFile(file, size + line.length > MAX_LOG_BYTES ? '[log limit reached: later lines are not kept]\n' : line); }).catch(() => { });
    this.logChains.set(job.id, chain);
    return chain;
  }

  // ---------- gaming and notifications ----------
  async gamingNow() {
    const now = this.now();
    if (this.turbo?.active) return this.setGaming(true, 'Turbo is on');
    if (this.gaming.why !== 'Turbo is on' && now - this.gaming.at < 15000) return this.gaming;
    let why = '';
    try {
      if (this.turbo?.gameExes) {
        const [games, procs] = await Promise.all([this.turbo.gameExes(), this.win.processList()]);
        for (const image of procs.keys()) { const g = games.get(image); if (g) { why = `${g.name || image} is running`; break; } }
      }
    } catch { }
    return this.setGaming(Boolean(why), why);
  }
  setGaming(on, why) {
    const work = this.state.jobs.some(j => ['queued', 'running'].includes(j.status));
    if (on !== this.gaming.on && work && this.state.settings.limits.pauseWhileGaming) this.record(on ? `Video processing paused: ${why}.` : 'Video processing continues: no game is running.', 'info');
    this.gaming = { on, why: on ? why : '', at: this.now() };
    return this.gaming;
  }
  // Windows notifications: grouped, at most one every 20 s, and held while gaming.
  notifyUser(kind, title, text) {
    if (!this.notify || !this.state.settings.notifications[kind]) return;
    this.notices.push({ title, text });
    if (this.notices.length > 20) this.notices.shift();
    this.flushNotices();
  }
  flushNotices() {
    if (!this.notices.length || this.gaming.on) return;
    const delay = 20000 - (this.now() - this.lastToast);
    if (delay > 0) { if (!this.timers.notice) { this.timers.notice = setTimeout(() => { this.timers.notice = null; this.flushNotices(); }, delay); this.timers.notice.unref?.(); } return; }
    const list = this.notices.splice(0);
    this.lastToast = this.now();
    const [first] = list;
    Promise.resolve(list.length === 1 ? this.notify(first.title, first.text) : this.notify('Video Manager', `${list.length} updates. ${first.title}: ${first.text}`)).catch(() => { });
  }

  // ---------- dependencies ----------
  async where(name) {
    const r = await this.win.run('where.exe', [name], { timeout: 5000 }).catch(() => ({ code: 1, stdout: '' }));
    return r.code === 0 ? r.stdout.split(/\r?\n/).map(s => s.trim()).filter(Boolean) : [];
  }
  // Version checks only (and the Python packages' import check). Nothing is installed, downloaded,
  // or started; Ollama is not contacted here. nvencTest encodes 1 s of a test pattern, on request only.
  async checkDeps({ nvencTest = false } = {}) {
    await this.ready;
    if (this.depsPending) return this.depsPending;
    this.depsPending = (async () => {
      const opts = { config: this.config, dataDir: this.dataDir, where: n => this.where(n) };
      const out = { checkedAt: this.now(), ffmpeg: { ok: false }, ffprobe: { ok: false }, python: { ok: false }, packages: {}, gpu: null, nvenc: this.state.deps?.nvenc || null, ollama: {}, folders: {} };
      for (const p of await ff.candidates('ffmpeg', opts)) {
        const r = await this.win.run(p, ['-hide_banner', '-version'], { timeout: 10000 });
        if (r.code !== 0) continue;
        const [enc, filt] = await Promise.all([this.win.run(p, ['-hide_banner', '-encoders'], { timeout: 10000 }), this.win.run(p, ['-hide_banner', '-filters'], { timeout: 10000 })]);
        const listed = (text, name) => new RegExp(`\\s${name}\\s`).test(text);
        out.ffmpeg = { ok: true, path: p, version: /ffmpeg version (\S+)/.exec(r.stdout)?.[1] || 'unknown',
          encoders: Object.fromEntries(['h264_nvenc', 'hevc_nvenc', 'libx264'].map(n => [n, listed(enc.stdout, n)])),
          filters: Object.fromEntries(['silencedetect', 'loudnorm', 'afftdn', 'ebur128', 'drawtext', 'subtitles'].map(n => [n, listed(filt.stdout, n)])) };
        break;
      }
      for (const p of await ff.candidates('ffprobe', opts)) { const r = await this.win.run(p, ['-hide_banner', '-version'], { timeout: 10000 }); if (r.code === 0) { out.ffprobe = { ok: true, path: p, version: /ffprobe version (\S+)/.exec(r.stdout)?.[1] || 'unknown' }; break; } }
      const script = path.join(this.root, 'scripts', 'video_worker.py');
      for (const p of await ff.candidates('python', opts)) {
        const r = await this.win.run(p, ['-I', '-X', 'utf8', script], { input: '{"command":"check"}', timeout: 90000 });
        const line = r.stdout.split(/\r?\n/).reverse().find(l => l.startsWith('{"'));
        let result = null; try { result = JSON.parse(line); } catch { }
        if (result?.type !== 'result') continue;
        const [major, minor] = String(result.python).split('.').map(Number);
        out.python = { ok: major === 3 && minor >= 9, path: p, version: result.python, venv: result.venv === true, ...(major === 3 && minor >= 9 ? {} : { error: 'Python 3.9 or newer is needed.' }) };
        for (const key of ['fasterWhisper', 'ctranslate2', 'scenedetect', 'opencv', 'numpy']) out.packages[key] = { ok: result[key]?.ok === true, version: result[key]?.version || null, ...(result[key]?.cudaDevices != null ? { cudaDevices: result[key].cudaDevices } : {}), ...(result[key]?.ok ? {} : { error: String(result[key]?.error || 'not installed').slice(0, 160) }) };
        out.packages.cudaLibraries = { ok: result.cudaDllDirs > 0, folders: result.cudaDllDirs };
        if (out.python.ok) break;
      }
      const smi = await this.win.run('nvidia-smi', ['--query-gpu=name,driver_version,memory.total', '--format=csv,noheader,nounits'], { timeout: 5000 }).catch(() => ({ code: 1 }));
      if (smi.code === 0 && smi.stdout.trim()) { const [name, driver, memory] = smi.stdout.trim().split(/\r?\n/)[0].split(',').map(s => s.trim()); out.gpu = { name, driver, memoryMb: Number(memory) || null }; }
      if (nvencTest && out.ffmpeg.ok && out.ffmpeg.encoders.h264_nvenc) {
        const r = await this.win.run(out.ffmpeg.path, ff.nvencTestArgs(), { timeout: 30000 });
        out.nvenc = { ok: r.code === 0, at: this.now(), error: r.code === 0 ? null : redact(r.stderr).trim().split(/\r?\n/).slice(-1)[0]?.slice(0, 200) || 'NVENC test failed' };
      }
      const ollamaExe = path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Ollama', 'ollama.exe');
      out.ollama = { installed: fsSync.existsSync(ollamaExe), enabled: this.state.settings.ollama.enabled, note: 'Not contacted by this check. Use Check Ollama on AI models (it never starts Ollama).' };
      out.folders.watch = { path: this.watchRoot, exists: fsSync.existsSync(this.watchRoot) };
      out.folders.output = { path: this.outputRoot, exists: fsSync.existsSync(this.outputRoot), error: this.configError };
      try { const s = await fs.statfs(fsSync.existsSync(this.outputRoot) ? this.outputRoot : path.parse(this.outputRoot).root); out.folders.output.freeBytes = s.bavail * s.bsize; } catch { }
      this.state.deps = out;
      // Jobs that waited for a dependency try again now.
      for (const job of this.state.jobs) if (job.status === 'blocked' && job.blockedBy === 'deps' && !this.missingDeps(job)) Object.assign(job, { status: 'queued', message: 'Dependency found; waiting in the queue.', blockedBy: null });
      this.save();
      return out;
    })().finally(() => { this.depsPending = null; });
    return this.depsPending;
  }
  missingDeps(job) {
    const d = this.state.deps;
    for (const need of TYPES[job.type].needs) {
      if (need === 'ollama') { if (!this.state.settings.ollama.enabled) return 'Local AI is off. Turn on Ollama on AI models to run this step.'; continue; }
      const ok = need === 'ffmpeg' || need === 'ffprobe' || need === 'python' ? d?.[need]?.ok : d?.packages?.[need]?.ok;
      if (!ok) return `Needs ${DEP_LABEL[need]}, which was not found. Install it (Settings → Dependencies shows the command), then click Check again.`;
    }
    return null;
  }

  // ---------- queue ----------
  // optional: dependencies that may fail or wait for setup without stopping this job (highlights can
  // score from the audio alone when scene scoring is not possible).
  queueJob(m, type, params = {}, { dependsOn = [], optional = [], priority = 0, maxAttempts } = {}) {
    if (!TYPES[type]) throw httpError(400, 'Unknown job type.');
    const key = `${type}:${m.id}:${type === 'upload' ? '' : sha(params).slice(0, 16)}`;
    const existing = this.state.jobs.find(j => j.key === key && ACTIVE.includes(j.status));
    if (existing) return { job: existing, duplicate: true };
    const job = { id: newId(), key, type, mediaId: m.id, status: 'queued', progress: 0, message: 'Waiting in the queue.', attempts: 0,
      maxAttempts: maxAttempts ?? (type === 'upload' ? 5 : this.state.settings.retries + 1), createdAt: this.now(), updatedAt: this.now(), startedAt: null, finishedAt: null, params, dependsOn, optional, priority, error: null };
    this.state.jobs.push(job);
    this.save();
    return { job, duplicate: false };
  }
  queueProfile(m, profileId) {
    const p = this.profile(profileId);
    if (!p) throw httpError(400, 'Unknown profile.');
    if (m.profile !== p.id) this.invalidateUploads(null, m.id);
    m.profile = p.id;
    const steps = new Set(p.steps);
    if (steps.has('highlights')) { steps.add('levels'); steps.add('scenes'); }
    if (steps.has('metadata') || steps.has('meeting')) steps.add('transcribe');
    const ids = {}, skipped = [];
    const base = m.probe ? [] : [this.queueJob(m, 'probe', {}).job.id];
    let count = 0;
    for (const type of STEP_TYPES) {
      if (!steps.has(type)) continue;
      if ((type === 'metadata' || type === 'meeting') && !this.state.settings.ollama.enabled) { skipped.push(TYPES[type].label.toLowerCase()); continue; }
      if (type === 'proxy' && m.playable) continue;
      const after = type === 'highlights' ? [ids.levels, ids.scenes] : type === 'metadata' || type === 'meeting' ? [ids.transcribe] : [];
      const { job, duplicate } = this.queueJob(m, type, {}, { dependsOn: [...base, ...after.filter(Boolean)], optional: type === 'highlights' && ids.scenes ? [ids.scenes] : [] });
      ids[type] = job.id; if (!duplicate) count++;
    }
    this.save();
    return `Queued ${count} step${count === 1 ? '' : 's'} with the ${p.name} profile.${skipped.length ? ` Skipped ${skipped.join(' and ')}: local AI is off.` : ''}`;
  }
  async tick() {
    await this.ready;
    if (this.ticking || this.stopped) return;
    this.ticking = true;
    try {
      const gaming = await this.gamingNow();
      this.flushNotices();
      if (gaming.on && this.state.settings.limits.pauseWhileGaming) { for (const run of this.running.values()) run.interrupt('gaming'); return; }
      if (this.state.paused) return;
      const now = this.now();
      for (const job of this.state.jobs.filter(j => j.status === 'queued' && j.dependsOn?.length)) {
        const failed = job.dependsOn.filter(id => !(job.optional || []).includes(id)).map(id => this.job(id)).find(d => d && ['failed', 'cancelled'].includes(d.status));
        if (failed) this.finish(job, 'failed', `Not started: an earlier step (${TYPES[failed.type].label.toLowerCase()}) did not finish.`);
      }
      const ready = this.state.jobs.filter(j => j.status === 'queued' && !this.running.has(j.id) && !this.resetting.has(j.mediaId) && (!j.notBefore || j.notBefore <= now) && !this.state.media[j.mediaId]?.ignored
        && (j.dependsOn || []).every(id => { const d = this.job(id); return !d || d.status === 'done' || ((j.optional || []).includes(id) && ['failed', 'cancelled', 'blocked'].includes(d.status)); })).sort((a, b) => (b.priority || 0) - (a.priority || 0) || a.createdAt - b.createdAt);
      if (!ready.length) return;
      if (!this.state.deps && ready.some(j => TYPES[j.type].needs.some(n => n !== 'ollama'))) await this.checkDeps().catch(() => { });
      const nvenc = this.encoder() === 'h264_nvenc';
      for (const job of ready) {
        if (this.running.size >= this.state.settings.limits.maxJobs) break;
        const cls = TYPES[job.type].cls, busy = c => [...this.running.values()].filter(r => r.cls === c).length;
        if ([...this.running.values()].some(r => r.job.mediaId === job.mediaId && (r.cls === 'net' || cls === 'net'))) continue;
        if (busy(cls) >= CLASS_LIMIT[cls]) continue;
        // CUDA (Whisper, Ollama) and NVENC share the card's memory: never run them side by side.
        if (nvenc && ((cls === 'gpu' && busy('encode')) || (cls === 'encode' && busy('gpu')))) continue;
        const missing = this.missingDeps(job);
        if (missing) { Object.assign(job, { status: 'blocked', blockedBy: 'deps', message: missing, updatedAt: now }); this.save(); continue; }
        this.run(job);
      }
    } finally { this.ticking = false; }
  }
  finish(job, status, message, result = null) {
    Object.assign(job, { status, message, finishedAt: this.now(), updatedAt: this.now(), progress: status === 'done' ? 1 : job.progress, error: status === 'failed' ? message : null, result: result?.message ? { message: result.message } : null });
    const m = this.state.media[job.mediaId];
    const text = `${TYPES[job.type].label} · ${m?.name || 'video'}: ${message}`;
    if (status === 'done') {
      this.record(text, 'ok');
      if (NOTIFY_DONE.has(job.type)) this.notifyUser('done', TYPES[job.type].label, `${m?.name || ''}: ${message}`.slice(0, 280));
      const pending = (m?.cuts || []).filter(c => c.decision === 'pending').length;
      if (['silence', 'scenes'].includes(job.type) && pending) this.notifyUser('approval', 'Cuts wait for your review', `${pending} proposed cut${pending === 1 ? '' : 's'} in ${m.name}. Nothing is removed until you approve.`);
    } else if (status === 'failed') { this.record(text, 'error'); this.notifyUser('failed', `${TYPES[job.type].label} failed`, `${m?.name || ''}: ${message}`.slice(0, 280)); }
    this.save();
  }
  async run(job) {
    const m = this.state.media[job.mediaId];
    const ac = new AbortController();
    const entry = { job, cls: TYPES[job.type].cls, ac, children: new Set(), logged: 0,
      interrupt: why => { if (!ac.signal.aborted) ac.abort(Object.assign(new Error(why === 'cancel' ? 'Cancelled.' : 'Paused.'), { name: 'AbortError', why })); } };
    entry.settled = new Promise(resolve => { entry.resolve = resolve; });
    ac.signal.addEventListener('abort', () => { for (const child of entry.children) this.terminate(child).catch(() => { try { child.kill(); } catch { } }); });
    this.running.set(job.id, entry);
    Object.assign(job, { status: 'running', startedAt: this.now(), updatedAt: this.now(), attempts: job.attempts + 1, progress: job.type === 'upload' ? job.progress || 0 : 0, message: 'Starting…', error: null, notBefore: null });
    this.save();
    this.log(job, `--- ${TYPES[job.type].label} · ${m?.name} · attempt ${job.attempts} of ${job.maxAttempts} ---`);
    try {
      if (!m) throw Object.assign(new Error('The video is no longer in the Video Manager.'), { permanent: true });
      await fs.mkdir(this.mediaDataDir(m.id), { recursive: true });
      const ctx = this.context(job, m, entry);
      const result = job.type === 'upload' ? await this.runUpload(ctx) : job.type === 'youtube-thumbnail' ? await this.runThumbnailUpload(ctx) : await RUNNERS[job.type](ctx);
      if (ac.signal.aborted) throw ac.signal.reason;
      this.log(job, result?.message || 'Done.');
      this.finish(job, 'done', result?.message || 'Done.', result);
    } catch (error) {
      if (ac.signal.aborted) {
        const why = ac.signal.reason?.why;
        if (why === 'cancel') { this.log(job, 'Cancelled.'); this.finish(job, 'cancelled', 'Cancelled.'); }
        else {
          job.status = 'queued'; job.attempts = Math.max(0, job.attempts - 1);
          job.message = why === 'gaming' ? `Paused while gaming (${this.gaming.why || 'a game is running'}); continues when it closes${job.type === 'upload' ? ', from the same place' : ', from the start of this step'}.`
            : why === 'paused' ? 'Queue paused; continues when you resume it.' : 'Stopped when the panel closed; continues on the next start.';
          this.log(job, job.message);
        }
      } else {
        const message = redact(String(error?.message || error)).slice(0, 600);
        this.log(job, `Error: ${message}`);
        if (error?.blocked) {
          Object.assign(job, { status: 'blocked', blockedBy: error.deps ? 'deps' : 'other', message, updatedAt: this.now() });
          this.record(`${TYPES[job.type].label} · ${m?.name}: waiting: ${message}`, 'warn');
          this.notifyUser('failed', `${TYPES[job.type].label} is waiting`, message.slice(0, 280));
        } else if (!error?.permanent && job.attempts < job.maxAttempts) {
          const delay = Math.min(3600, 30 * 2 ** (job.attempts - 1));
          Object.assign(job, { status: 'queued', notBefore: this.now() + delay * 1000, message: `${message} Trying again in ${wait(delay)} (attempt ${job.attempts} of ${job.maxAttempts}).` });
        } else this.finish(job, 'failed', message);
      }
    } finally {
      this.running.delete(job.id);
      await fs.rm(this.jobDir(job.id), { recursive: true, force: true }).catch(() => { });
      job.updatedAt = this.now();
      this.save();
      entry.resolve();
    }
  }
  context(job, m, entry) {
    const p = this.profileFor(m);
    const ctx = {
      job, media: m, signal: entry.ac.signal, deps: this.state.deps || {}, settings: this.state.settings, profile: p,
      audio: { ...p.audio, ...(job.params?.audio || {}) }, threads: this.state.settings.limits.cpuThreads, modelDir: path.join(this.dir, 'models'), ai: this.ai,
      log: text => this.log(job, text),
      progress: (value, message) => { if (Number.isFinite(value)) job.progress = Math.max(0, Math.min(1, value)); if (message) job.message = String(message).slice(0, 300); job.updatedAt = this.now(); this.save(); },
      exec: (file, args, opts) => this.exec(entry, file, args, opts),
      worker: request => this.worker(entry, request, (v, msg) => ctx.progress(v, msg)),
      dir: async () => { const d = this.jobDir(job.id); await fs.mkdir(d, { recursive: true }); return d; },
      dataFile: name => path.join(this.mediaDataDir(m.id), name),
      outDir: () => this.mediaOutDir(m),
      source: () => this.sourceFile(m),
      encoder: () => this.encoder(),
      addArtifact: (kind, file, meta, opts) => this.addArtifact(m, kind, file, meta, { ...opts, jobId: job.id }),
      removeArtifacts: kind => this.removeArtifacts(m, kind),
      artifact: id => m.artifacts.find(a => a.id === id) || null,
      artifactFile: async a => (await vm.containedFile(a.path, this.artifactRoots())).file,
      findMedia: fn => Object.values(this.state.media).find(fn) || null,
      queueProfile: (media, id) => this.queueProfile(media, id)
    };
    return ctx;
  }
  // Runs one program for a job: no shell, hidden window, lowered priority, CPU thread caps passed through
  // the environment, a memory watchdog, and the whole process tree is killed on cancel or gaming pause.
  exec(entry, file, args, { cwd, input, onStdout, onStderr, keepStdout = false } = {}) {
    const job = entry.job;
    const stderrLine = line => { const used = onStderr?.(line); if (!used && entry.logged++ < 1500) this.log(job, line); };
    // Stopped (cancel, gaming, pause) before this program started: do not start it at all.
    if (entry.ac.signal.aborted) return Promise.reject(entry.ac.signal.reason);
    const limits = this.state.settings.limits;
    if (file === this.state.deps?.ffmpeg?.path) args = ['-threads', String(limits.cpuThreads), '-filter_threads', String(limits.cpuThreads), '-filter_complex_threads', String(limits.cpuThreads), ...args];
    if (this.execImpl) return this.execImpl(file, args, { cwd, input, onStdout, onStderr: stderrLine, keepStdout, signal: entry.ac.signal, job });
    return new Promise((resolve, reject) => {
      let child, settled = false;
      const done = (fn, value) => { if (settled) return; settled = true; clearInterval(watchdog); entry.children.delete(child); fn(value); };
      try {
        child = this.spawnProcess(file, args, { cwd: cwd || this.dataDir, shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
          env: winproc.childEnv({ OMP_NUM_THREADS: String(limits.cpuThreads), MKL_NUM_THREADS: String(limits.cpuThreads), CT2_INTER_THREADS: '1' }) });
      } catch (error) { return reject(error); }
      entry.children.add(child);
      child.once('spawn', () => { try { this.setPriority(child.pid, PRIORITY[limits.priority] ?? 0); } catch { } });
      let stdout = '', kept = 0, memoryError = null;
      const tailLines = [];
      const splitter = handler => { const decoder = new StringDecoder('utf8'); let rest = ''; return { push(chunk) { const parts = (rest + decoder.write(chunk)).split(/\r\n|\n|\r/); rest = parts.pop(); for (const p of parts) if (p) handler(p); }, end() { const last = rest + decoder.end(); rest = ''; if (last) handler(last); } }; };
      const out = splitter(line => onStdout?.(line)), err = splitter(line => { tailLines.push(redact(line)); if (tailLines.length > 40) tailLines.shift(); stderrLine(line); });
      child.stdout.on('data', chunk => { if (keepStdout && kept < 64 * 1024 * 1024) { stdout += chunk.toString('utf8'); kept += chunk.length; } if (onStdout) out.push(chunk); });
      child.stderr.on('data', chunk => err.push(chunk));
      const watchdog = limits.memoryGb > 0 ? setInterval(async () => {
        const used = await this.memoryOf(child.pid);
        if (used > limits.memoryGb * 1024 ** 3) { memoryError = Object.assign(new Error(`${path.basename(file)} used more than the ${limits.memoryGb} GB memory limit and was stopped. Raise the limit in Settings or use a smaller model.`), { permanent: true }); this.terminate(child).catch(() => child.kill()); }
      }, 15000) : null;
      watchdog?.unref?.();
      child.once('error', error => done(reject, error.code === 'ENOENT' ? Object.assign(new Error(`${path.basename(file)} was not found. Check Settings → Dependencies.`), { blocked: true, deps: true }) : error));
      child.once('close', code => {
        out.end(); err.end();
        if (memoryError) return done(reject, memoryError);
        if (entry.ac.signal.aborted) return done(reject, entry.ac.signal.reason);
        done(resolve, { code: code ?? 1, stdout, stderrTail: tailLines });
      });
      child.stdin.on('error', () => { });
      child.stdin.end(input ?? undefined);
    });
  }
  async memoryOf(pid) {
    if (!Number.isSafeInteger(pid) || pid <= 0) return 0;
    const r = await this.win.powershell('@(Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,WorkingSetSize) | ConvertTo-Json -Compress', { timeout: 10000 }).catch(() => null);
    let rows; try { rows = JSON.parse(r?.stdout || '[]'); } catch { return 0; }
    rows = Array.isArray(rows) ? rows : [rows];
    const owned = new Set([pid]);
    for (let changed = true; changed;) {
      changed = false;
      for (const p of rows) if (owned.has(Number(p.ParentProcessId)) && !owned.has(Number(p.ProcessId))) { owned.add(Number(p.ProcessId)); changed = true; }
    }
    let total = 0;
    for (const p of rows) if (owned.has(Number(p.ProcessId))) {
      total += Math.max(0, Number(p.WorkingSetSize) || 0);
      try { this.setPriority(Number(p.ProcessId), PRIORITY[this.state.settings.limits.priority] ?? 0); } catch { }
    }
    return total;
  }
  async worker(entry, request, progress) {
    const python = this.state.deps?.python?.ok && this.state.deps.python.path;
    if (!python) throw Object.assign(new Error('Python for the Video Manager was not found. See Settings → Dependencies.'), { blocked: true, deps: true });
    const cwd = this.jobDir(entry.job.id);
    await fs.mkdir(cwd, { recursive: true });
    let result = null, error = null;
    const r = await this.exec(entry, python, ['-I', '-X', 'utf8', path.join(this.root, 'scripts', 'video_worker.py')], { cwd, input: asciiJson({ threads: this.state.settings.limits.cpuThreads, priority: this.state.settings.limits.priority, ...request }),
      onStdout: line => {
        let msg; try { msg = JSON.parse(line); } catch { this.log(entry.job, line); return; }
        if (msg.type === 'progress') progress(msg.value, msg.message);
        else if (msg.type === 'log') this.log(entry.job, msg.message);
        else if (msg.type === 'result') result = msg;
        else if (msg.type === 'error') error = msg.message;
      } });
    if (error) throw Object.assign(new Error(error), { retryable: true });
    if (r.code !== 0 || !result) throw Object.assign(new Error(`The Python worker stopped (exit ${r.code}). ${r.stderrTail.slice(-2).join(' ').slice(0, 300)}`), { retryable: true });
    return result;
  }

  // ---------- watch folder ----------
  async resetSource(m) {
    this.resetting.add(m.id);
    try {
      const runs = [...this.running.values()].filter(r => r.job.mediaId === m.id);
      for (const run of runs) run.interrupt('cancel');
      await Promise.all(runs.map(r => r.settled));
      for (const job of this.state.jobs.filter(j => j.mediaId === m.id && ACTIVE.includes(j.status))) this.finish(job, 'cancelled', 'Source changed; this step must be run on the new version.');
      Object.assign(m, { sha256: null, probe: null, playable: false, proxyId: null, summary: {}, cuts: [], highlights: [], chapters: [], chaptersSource: null, aiChapters: [], suggestions: null, uploadHashes: {}, approval: null, dryRun: null, duplicateOf: null });
      for (const a of m.artifacts) a.meta = { ...a.meta, sourceStale: true };
      if (m.draft && !m.draft.fileArtifactId) m.draft.captionsArtifactId = null;
      const dir = path.resolve(this.mediaDataDir(m.id));
      if (!vm.inside(this.dir, dir) || vm.sameFile(this.dir, dir)) throw httpError(403, 'Refusing to reset a folder outside the video data directory.');
      await fs.rm(dir, { recursive: true, force: true });
    } finally { this.resetting.delete(m.id); }
  }
  async listVideos(root, recursive) {
    const out = [];
    const walk = async (dir, depth) => {
      for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isSymbolicLink() || entry.name.startsWith('.') || entry.name.startsWith('~$')) continue;
        if (entry.isDirectory() && recursive && depth < 1) await walk(full, depth + 1).catch(() => { });
        else if (entry.isFile() && vm.isVideoName(entry.name)) out.push(full);
      }
    };
    await walk(root, 0);
    return out;
  }
  // One pass over the watch folder. New videos are tracked until they look finished, then fingerprinted
  // and queued (with the automatic profile). Renamed or moved videos keep their record; copies of a
  // known video are listed but not processed again.
  async scan() {
    await this.ready;
    if (this.scanning) return this.scanning;
    this.scanning = (async () => {
      const now = this.now(), root = this.watchRoot, stableMs = this.state.settings.watch.stableSeconds * 1000;
      if (this.configError) return (this.watchStatus = { ok: false, at: now, error: this.configError });
      try { await this.checkRoots(); } catch (error) { return (this.watchStatus = { ok: false, at: now, error: error.message }); }
      let files;
      try { files = await this.listVideos(root, this.state.settings.watch.recursive); }
      catch (error) { return (this.watchStatus = { ok: false, at: now, error: error.code === 'ENOENT' ? `The watch folder ${root} does not exist.` : `The watch folder could not be read (${error.code || error.message}).` }); }
      const all = () => Object.values(this.state.media);
      const byPath = new Map(all().map(m => [m.path.toLowerCase(), m]));
      const seen = new Set();
      let added = 0;
      for (const file of files) {
        const key = file.toLowerCase(); seen.add(key);
        if (vm.unsafePath(file)) continue;
        let stat; try { stat = await fs.stat(file); } catch { continue; }
        const known = byPath.get(key);
        if (known && known.size === stat.size && known.mtimeMs === stat.mtimeMs) { if (known.status === 'missing') known.status = known.probe ? 'ready' : 'waiting'; this.pendingFiles.delete(key); continue; }
        const track = vm.trackStability(this.pendingFiles.get(key), stat, now, stableMs);
        if (!track.settled) { this.pendingFiles.set(key, { ...track, name: path.basename(file), reason: 'its size or modified time is still changing (or it was just found)' }); continue; }
        if (await vm.writerHolds(file, stat)) { this.pendingFiles.set(key, { ...track, settled: false, name: path.basename(file), reason: 'another program still has it open' }); continue; }
        this.pendingFiles.delete(key);
        let fingerprint; try { fingerprint = await vm.quickFingerprint(file, stat.size); } catch { continue; }
        const auto = this.state.settings.watch.autoProfile, params = auto && auto !== 'manual' && this.profile(auto) ? { profile: auto } : {};
        if (known) {
          await this.resetSource(known);
          Object.assign(known, { size: stat.size, mtimeMs: stat.mtimeMs, fingerprint, sha256: null, probe: null, status: 'waiting', approval: null, dryRun: null, changedAt: now });
          this.queueJob(known, 'probe', params);
          this.record(`${known.name} changed on disk; it will be read again. Earlier outputs are kept.`, 'warn');
          continue;
        }
        const twin = all().find(m => m.fingerprint === fingerprint);
        if (twin && (twin.status === 'missing' || !fsSync.existsSync(twin.path))) {
          this.record(`${twin.name} was renamed or moved to ${path.basename(file)}; its record and outputs were kept.`);
          await this.resetSource(twin);
          Object.assign(twin, { path: file, name: path.basename(file), size: stat.size, mtimeMs: stat.mtimeMs, status: 'waiting' });
          this.queueJob(twin, 'probe', params);
          continue;
        }
        const m = this.newMedia(file, stat, fingerprint);
        this.state.media[m.id] = m; byPath.set(key, m); added++;
        // Sampling is a candidate match, not proof: two edits can differ between the samples.
        // The queued probe confirms with a full streaming hash before skipping any processing.
        if (twin) m.duplicateCandidateOf = twin.id;
        this.queueJob(m, 'probe', params);
        this.record(`New video found: ${m.name}${params.profile ? ` (profile: ${this.profile(params.profile).name})` : ''}.`);
      }
      for (const m of all()) if (!seen.has(m.path.toLowerCase()) && m.status !== 'missing' && vm.inside(root, m.path)) { m.status = 'missing'; }
      for (const key of [...this.pendingFiles.keys()]) if (!seen.has(key)) this.pendingFiles.delete(key);
      this.save();
      return (this.watchStatus = { ok: true, at: now, files: files.length, added, waiting: this.pendingFiles.size });
    })().finally(() => { this.scanning = null; });
    return this.scanning;
  }

  // ---------- uploads: draft, dry run, approval ----------
  defaultDraft(m) {
    const p = this.profileFor(m).upload;
    return { title: ai.cleanLine(m.name.replace(/\.[^.]+$/, ''), 100), description: '', tags: p.tags || [], categoryId: p.categoryId, privacy: p.privacy || 'unlisted',
      madeForKids: false, syntheticMedia: false, paidPlacement: false, notifySubscribers: false, language: this.state.settings.upload.defaultLanguage || m.summary?.transcript?.language || '',
      fileArtifactId: null, thumbnailArtifactId: null, captionsArtifactId: null, allowDuplicate: false };
  }
  cleanDraft(input, m) {
    const d = { ...this.defaultDraft(m), ...(m.draft || {}) };
    const i = input && typeof input === 'object' ? input : {};
    if (i.privacy !== undefined && !PRIVACY.includes(i.privacy)) throw httpError(400, 'Visibility must be unlisted, private or public.');
    if (i.categoryId !== undefined && !CATEGORIES[i.categoryId]) throw httpError(400, 'Choose a YouTube category from the list.');
    for (const key of ['madeForKids', 'syntheticMedia', 'paidPlacement', 'notifySubscribers', 'allowDuplicate']) if (i[key] !== undefined && typeof i[key] !== 'boolean') throw httpError(400, `${key} must be yes or no.`);
    if (i.language !== undefined && !/^([a-z]{2,3}(-[A-Z]{2})?)?$/.test(i.language)) throw httpError(400, 'The language must be a code such as en or en-US.');
    const ref = (key, kinds) => {
      if (i[key] === undefined) return d[key];
      if (i[key] === null || i[key] === '') return null;
      const a = m.artifacts.find(x => x.id === i[key]);
      if (!a || !kinds.includes(a.kind)) throw httpError(400, 'That output file is not available for this video.');
      return a.id;
    };
    const titleIn = i.title !== undefined ? String(i.title) : d.title;
    if (/[<>]/.test(titleIn) || (i.description !== undefined && /[<>]/.test(String(i.description)))) throw httpError(400, 'YouTube does not allow < or > in titles or descriptions.');
    const description = i.description !== undefined ? String(i.description).replace(/\r\n/g, '\n') : d.description;
    if (Buffer.byteLength(description, 'utf8') > ai.DESCRIPTION_MAX_BYTES) throw httpError(400, `The description is ${Buffer.byteLength(description, 'utf8')} bytes; YouTube allows ${ai.DESCRIPTION_MAX_BYTES}.`);
    if (titleIn.trim().length > ai.TITLE_MAX) throw httpError(400, `The title is ${titleIn.trim().length} characters; YouTube allows ${ai.TITLE_MAX}.`);
    const fileArtifactId = ref('fileArtifactId', ['render', 'reel', 'short', 'proxy']);
    const captionsArtifactId = i.fileArtifactId !== undefined && i.captionsArtifactId === undefined
      ? m.artifacts.find(a => a.kind === 'subtitles-srt' && (a.meta?.forArtifactId || null) === fileArtifactId)?.id || null
      : ref('captionsArtifactId', ['subtitles-srt', 'subtitles-vtt']);
    const caption = m.artifacts.find(a => a.id === captionsArtifactId);
    const selectedFile = m.artifacts.find(a => a.id === fileArtifactId);
    if (caption && (caption.meta?.forArtifactId || null) !== (selectedFile?.kind === 'proxy' ? null : fileArtifactId)) throw httpError(400, 'Select captions made for this file. Source captions do not match the timing of an edited copy, reel or Short.');
    if (caption?.meta?.sourceStale && !fileArtifactId) throw httpError(400, 'These source captions are obsolete. Transcribe the replacement video first.');
    return {
      title: ai.cleanLine(titleIn, ai.TITLE_MAX), description: description.trim(), tags: i.tags !== undefined ? ai.cleanTags(i.tags) : d.tags,
      categoryId: i.categoryId !== undefined ? String(i.categoryId) : d.categoryId, privacy: i.privacy ?? d.privacy ?? 'unlisted',
      madeForKids: i.madeForKids ?? d.madeForKids, syntheticMedia: i.syntheticMedia ?? d.syntheticMedia, paidPlacement: i.paidPlacement ?? d.paidPlacement, notifySubscribers: i.notifySubscribers ?? d.notifySubscribers,
      language: i.language ?? d.language, allowDuplicate: i.allowDuplicate ?? d.allowDuplicate,
      fileArtifactId, thumbnailArtifactId: ref('thumbnailArtifactId', ['thumbnail', 'frame']), captionsArtifactId
    };
  }
  // Everything that decides what YouTube receives. The approval is bound to a hash of all of it.
  async uploadInputs(m, { verifyContent = false, signal } = {}) {
    const draft = this.cleanDraft({}, m);
    const art = id => m.artifacts.find(a => a.id === id) || null;
    const fileArt = draft.fileArtifactId ? art(draft.fileArtifactId) : null;
    const source = fileArt ? await vm.containedFile(fileArt.path, this.artifactRoots()) : await this.sourceFile(m);
    const thumbArt = draft.thumbnailArtifactId ? art(draft.thumbnailArtifactId) : null, capArt = draft.captionsArtifactId ? art(draft.captionsArtifactId) : null;
    const thumb = thumbArt ? await vm.containedFile(thumbArt.path, this.artifactRoots()) : null, cap = capArt ? await vm.containedFile(capArt.path, this.artifactRoots()) : null;
    const digest = async (id, checked, fallback = null) => {
      if (!checked) return null;
      const prior = m.uploadHashes?.[id];
      if (!verifyContent) return prior?.size === checked.stat.size && prior?.mtimeMs === checked.stat.mtimeMs ? prior.sha256 : fallback;
      const sha256 = await vm.fullHash(checked.file, { signal });
      const after = await fs.stat(checked.file);
      if (after.size !== checked.stat.size || after.mtimeMs !== checked.stat.mtimeMs) throw httpError(409, 'An upload file changed while being checked. Wait until it finishes writing and run the dry run again.');
      m.uploadHashes ||= {};
      m.uploadHashes[id] = { sha256, size: after.size, mtimeMs: after.mtimeMs };
      return sha256;
    };
    const fileHash = await digest(fileArt?.id || m.id, source, fileArt ? null : m.sha256);
    const thumbHash = await digest(thumbArt?.id, thumb);
    const capHash = this.state.settings.upload.captions ? await digest(capArt?.id, cap) : null;
    const mime = vm.mimeFor(source.file);
    const inputs = { mediaId: m.id, account: this.state.account.connectionId || null, file: { kind: fileArt?.kind || 'source', id: fileArt?.id || m.id, name: path.basename(source.file), size: source.stat.size, mtimeMs: source.stat.mtimeMs, sha256: fileHash },
      resource: YouTubeClient.resource(draft), notifySubscribers: draft.notifySubscribers === true, allowDuplicate: draft.allowDuplicate === true,
      thumbnail: thumb ? { id: thumbArt.id, size: thumb.stat.size, mtimeMs: thumb.stat.mtimeMs, sha256: thumbHash } : null,
      captions: cap && this.state.settings.upload.captions ? { id: capArt.id, size: cap.stat.size, mtimeMs: cap.stat.mtimeMs, sha256: capHash, language: draft.language || m.summary?.transcript?.language || 'en' } : null };
    return { draft, inputs, hash: sha(inputs), file: source.file, size: source.stat.size, mime, fileArt, thumb: thumb ? { file: thumb.file, mime: vm.mimeFor(thumb.file), art: thumbArt } : null, cap: cap ? { file: cap.file, art: capArt } : null };
  }
  async signingKey() {
    if (this.key) return this.key;
    const v = await this.vault.update(cur => cur.signingKey ? cur : { ...cur, signingKey: crypto.randomBytes(32).toString('base64') });
    this.key = Buffer.from(v.signingKey, 'base64');
    return this.key;
  }
  sign(key, parts) { return crypto.createHmac('sha256', key).update(JSON.stringify(parts)).digest('hex'); }
  verifySig(key, parts, sig) { const a = Buffer.from(this.sign(key, parts), 'hex'), b = Buffer.from(String(sig || ''), 'hex'); return a.length === b.length && crypto.timingSafeEqual(a, b); }
  async realUploadsOn() { const r = this.state.realUploads; if (!r?.sig) return false; try { return this.verifySig(await this.signingKey(), ['real-uploads', r.at], r.sig); } catch { return false; } }
  async approvalValid(m, hash) {
    const a = m.approval;
    if (!a || a.hash !== hash || this.now() - a.at > APPROVAL_MS) return false;
    try { return this.verifySig(await this.signingKey(), ['approval', m.id, a.hash, a.privacy, a.at], a.sig); } catch { return false; }
  }
  previousUpload(prepared) {
    const f = prepared.inputs.file;
    return [...this.state.history, ...Object.values(this.state.media).flatMap(m => m.uploads || [])].find(h => h.kind === 'upload' && ['uploaded', 'privacy-mismatch'].includes(h.status) && (f.sha256 ? h.sha256 === f.sha256 : h.fileId === f.id && h.size === f.size)) || null;
  }
  async dryRun(m) {
    const blockers = [], warnings = [];
    let p = null;
    try { p = await this.uploadInputs(m, { verifyContent: true }); } catch (error) { blockers.push(error.message); }
    if (p) {
      const d = p.draft, r = p.inputs.resource;
      if (!d.title) blockers.push('The title is empty.');
      if (!/^video\//.test(p.mime)) blockers.push('That file type is not a video YouTube accepts.');
      if (p.size > 256 * 1024 ** 3) blockers.push('YouTube accepts files up to 256 GB.');
      if (!m.probe) blockers.push('The video details have not been read yet. Wait for "Read video details" to finish.');
      if (!p.size) blockers.push('The video file is empty.');
      const duration = p.fileArt?.meta?.duration || m.probe?.duration;
      if (duration > 12 * 3600) blockers.push('YouTube accepts videos up to 12 hours.');
      const prev = this.previousUpload(p);
      if (prev && !d.allowDuplicate) blockers.push(`This file was already uploaded on ${new Date(prev.at).toLocaleString()} (${prev.url || prev.videoId}). Tick "Upload again anyway" to allow a second copy.`);
      else if (prev) warnings.push('This file was uploaded before; a second copy will be created.');
      if (d.privacy === 'public') warnings.push(`Public: anyone can find and watch this video. Approving needs you to type ${PUBLIC_PHRASE}.`);
      else if (d.privacy === 'private') warnings.push('Private: only you and people you invite can watch it.');
      else warnings.push('Unlisted: only people with the link can watch it. The request sets privacyStatus to "unlisted" explicitly.');
      if (d.madeForKids) warnings.push('Made for kids: comments and some features are turned off on YouTube.');
      if (p.thumb) warnings.push('Custom thumbnails need a channel with intermediate features (phone verification). If YouTube refuses, the video still uploads.');
      if (d.captionsArtifactId && !this.state.settings.upload.captions) warnings.push('Captions are selected but caption upload is off in Settings, so they will not be sent.');
      if (p.inputs.captions && !this.state.account.scopes.includes(SCOPE_CAPTIONS)) warnings.push('Caption upload needs the youtube.force-ssl permission: reconnect YouTube after turning caption upload on.');
      const art = p.fileArt;
      if (art?.kind === 'short' || (!art && m.probe && m.probe.height >= m.probe.width && m.probe.duration <= 180)) warnings.push('YouTube decides Shorts itself: vertical or square videos up to 3 minutes become Shorts. There is no API switch.');
      if (art?.kind === 'proxy') warnings.push('This is the low-quality browser preview, not a full-quality render.');
      if (!this.state.account.connected) warnings.push('YouTube is not connected yet; that is needed before a real upload.');
      if (!(await this.realUploadsOn())) warnings.push('Real uploads are off: this was a dry run and nothing was sent.');
      p.preview = {
        request: { method: 'POST', url: YouTubeClient.sessionUrl(d), headers: { 'Content-Type': 'application/json; charset=UTF-8', 'X-Upload-Content-Length': String(p.size), 'X-Upload-Content-Type': p.mime }, body: r },
        then: `PUT the file to the returned session URI in ${Math.max(1, Math.ceil(p.size / (this.state.settings.upload.chunkMb * 1024 * 1024)))} chunk(s) of ${this.state.settings.upload.chunkMb} MiB, resuming after errors.`,
        file: { name: p.inputs.file.name, kind: p.inputs.file.kind, size: p.size, mime: p.mime },
        thumbnail: p.thumb ? { name: p.thumb.art.name, size: p.inputs.thumbnail.size } : null,
        captions: p.inputs.captions ? { name: p.cap.art.name, language: p.inputs.captions.language } : null,
        quota: { uploads: '1 of 100 videos.insert calls per day (own quota bucket)', units: (p.thumb ? 50 : 0) + (p.inputs.captions ? 400 : 0), unitsNote: 'thumbnails.set 50 units and captions.insert 400 units from the 10,000 daily units' }
      };
    }
    m.dryRun = { hash: p?.hash || null, at: this.now(), ok: !blockers.length, warnings, blockers, preview: p?.preview || null };
    this.state.history.unshift({ id: newId(), kind: 'dry-run', at: this.now(), mediaId: m.id, name: m.name, title: p?.draft.title || '', privacy: p?.draft.privacy || null, ok: !blockers.length, file: p?.inputs.file.name || null, size: p?.size || null, blockers });
    this.save();
    return { message: blockers.length ? `Dry run found ${blockers.length} problem${blockers.length === 1 ? '' : 's'}: ${blockers[0]}` : 'Dry run passed. Nothing was sent to YouTube. Review the request below, then approve it.', dryRun: m.dryRun };
  }
  async approve(m, phrase) {
    const p = await this.uploadInputs(m);
    if (!m.dryRun?.ok || m.dryRun.hash !== p.hash) throw httpError(409, 'Run the dry run again first: the upload details changed since the last one.');
    if (p.draft.privacy === 'public' && phrase !== PUBLIC_PHRASE) throw httpError(400, `To approve a public upload, type ${PUBLIC_PHRASE} exactly.`);
    const at = this.now();
    m.approval = { hash: p.hash, privacy: p.draft.privacy, at, sig: this.sign(await this.signingKey(), ['approval', m.id, p.hash, p.draft.privacy, at]) };
    this.state.history.unshift({ id: newId(), kind: 'approved', at, mediaId: m.id, name: m.name, title: p.draft.title, privacy: p.draft.privacy });
    this.record(`Approved the YouTube upload of ${m.name} as ${p.draft.privacy}.`, p.draft.privacy === 'public' ? 'warn' : 'info', '/video/uploader');
    this.save();
    return { message: `Approved as ${p.draft.privacy}. The approval is for these exact details and expires in 7 days; any change clears it.` };
  }
  async queueUpload(m) {
    const p = await this.uploadInputs(m);
    if (!(await this.realUploadsOn())) throw httpError(403, `Real uploads are off. Until you turn them on (type ${UPLOAD_PHRASE}), only dry runs are possible.`);
    if (!(await this.approvalValid(m, p.hash))) throw httpError(403, 'Approve this exact upload first (dry run, then Approve). Any change to the file, title, description, visibility or other details clears the approval.');
    if (!this.state.account.connected) throw httpError(409, 'Connect YouTube first.');
    if (this.previousUpload(p) && !p.draft.allowDuplicate) throw httpError(409, 'This file was already uploaded. Tick "Upload again anyway", run the dry run and approve again to upload a second copy.');
    const sessions = (await this.vault.read()).sessions || {};
    for (const prior of this.state.jobs.filter(j => j.mediaId === m.id && j.type === 'upload' && sessions[j.id])) {
      if (sessions[prior.id].hash !== p.hash) throw httpError(409, 'A previous upload has an unresolved session. Check its status in Upload history before changing its details or starting another upload.');
      if (['failed', 'cancelled', 'blocked'].includes(prior.status)) {
        Object.assign(prior, { status: 'queued', attempts: 0, notBefore: null, error: null, finishedAt: null, message: 'Resuming the previous upload session.' });
        this.save();
        return { message: 'Previous upload queued again; it resumes the same session.', job: prior.id };
      }
    }
    const { job, duplicate } = this.queueJob(m, 'upload', { hash: p.hash }, { priority: 1 });
    return { message: duplicate ? 'This upload is already in the queue.' : `Upload queued as ${p.draft.privacy}. It pauses while gaming and resumes from the same place.`, job: job.id };
  }
  async forgetSession(jobId) {
    await this.vault.update(v => { const sessions = { ...(v.sessions || {}) }; delete sessions[jobId]; return { ...v, sessions }; });
    const job = this.job(jobId); if (job) job.unresolvedSession = false;
    this.save();
  }
  invalidateUploads(message, mediaId = null) {
    for (const m of Object.values(this.state.media)) if (!mediaId || m.id === mediaId) { m.approval = null; if (m.dryRun) m.dryRun = { ...m.dryRun, ok: false, stale: true }; }
    for (const run of this.running.values()) if (run.cls === 'net' && (!mediaId || run.job.mediaId === mediaId)) run.interrupt('paused');
    if (message) this.record(message, 'warn', '/video/uploader');
    this.save();
  }
  async checkUploadSession(job, body = {}) {
    if (!job || job.type !== 'upload') throw httpError(404, 'Choose an upload job.');
    if (this.running.has(job.id)) throw httpError(409, 'Pause or cancel this upload before checking its session.');
    const session = (await this.vault.read()).sessions?.[job.id];
    if (!session) return { message: 'This job has no unresolved upload session.' };
    let at;
    try { at = await this.youtube.queryOffset(session.uri, session.size); }
    catch (error) {
      if (!error.expired) throw error;
      if (body.phrase !== 'CHECKED YOUTUBE STUDIO') return { message: 'The session expired. Completion cannot be determined. Check YouTube Studio for this video before closing the session.', expired: true };
      await this.forgetSession(job.id);
      this.invalidateUploads(null, job.mediaId);
      return { message: 'Expired session closed after your YouTube Studio check. A new upload requires a fresh dry run and approval.' };
    }
    if (!at.done) {
      if (body.abandon === true && at.offset < session.size) {
        await this.forgetSession(job.id); this.invalidateUploads(null, job.mediaId);
        job.status = 'cancelled'; job.message = 'Incomplete session closed after checking with YouTube.'; this.save();
        return { message: 'Incomplete session closed. A fresh dry run and approval are required for another upload.' };
      }
      return { message: `YouTube has ${bytes(at.offset)} of ${bytes(session.size)}. Retry resumes this same session.`, incomplete: at.offset < session.size };
    }
    const m = this.media(job.mediaId), video = at.video;
    if (!video?.id) throw httpError(502, 'YouTube did not return a video ID; the session is retained.');
    if (!this.state.history.some(h => h.jobId === job.id && h.kind === 'upload')) {
      const returned = video.status?.privacyStatus || null;
      const entry = { id: newId(), jobId: job.id, kind: 'upload', status: returned === session.privacy ? 'uploaded' : 'privacy-mismatch', at: this.now(), mediaId: m.id, name: m.name, title: session.title,
        privacyRequested: session.privacy, privacyReturned: returned, videoId: video.id, url: `https://youtu.be/${video.id}`, sha256: session.file?.sha256, fileKind: session.file?.kind, fileId: session.file?.id, size: session.size,
        notes: ['Completion recovered from the previous session. Optional thumbnail and caption results have not been verified.'] };
      this.state.history.unshift(entry); m.uploads.push({ ...entry });
    }
    this.invalidateUploads(null, m.id);
    this.finish(job, 'done', `Recovered completed upload: https://youtu.be/${video.id}. No second copy was sent.`);
    await this.flush(); await this.forgetSession(job.id);
    return { message: job.message };
  }
  async runThumbnailUpload(ctx) {
    const permit = (await this.vault.read()).thumbnails?.[ctx.job.params.permitId];
    if (!permit || permit.mediaId !== ctx.media.id || this.now() - permit.at > APPROVAL_MS) throw blocked('The original thumbnail approval is missing or expired. Apply the thumbnail in YouTube Studio.');
    if (!(await this.realUploadsOn()) || !this.state.account.connected || permit.account !== (this.state.account.connectionId || null)) throw blocked('Enable real uploads and reconnect the original YouTube account before applying this approved thumbnail.');
    const { file } = await vm.containedFile(permit.file, this.artifactRoots());
    if (await vm.fullHash(file, { signal: ctx.signal }) !== permit.sha256) throw blocked('The thumbnail changed since upload approval. It was not sent.');
    await this.youtube.setThumbnail(permit.videoId, file, permit.mime, ctx.signal);
    const entry = this.state.history.find(h => h.id === ctx.job.params.permitId);
    if (entry) { entry.thumbnail = 'set'; entry.thumbnailRetry = false; }
    await this.flush();
    await this.vault.update(v => { const thumbnails = { ...v.thumbnails }; delete thumbnails[ctx.job.params.permitId]; return { ...v, thumbnails }; });
    return { message: 'The previously approved thumbnail was applied. The video was not uploaded again.' };
  }
  async runUpload(ctx) {
    const m = ctx.media, job = ctx.job;
    const completed = this.state.history.find(h => h.kind === 'upload' && h.jobId === job.id);
    if (completed) return { message: `Upload already completed: ${completed.url}. No second copy was sent. Check history for attachment results.` };
    const p = await this.uploadInputs(m, { verifyContent: true, signal: ctx.signal });
    if (p.hash !== job.params.hash) { m.approval = null; throw blocked('The upload details changed after approval. Run the dry run and approve again.'); }
    if (!(await this.realUploadsOn())) throw blocked('Real uploads were turned off; the upload waits.');
    if (!(await this.approvalValid(m, p.hash))) throw blocked('The approval is no longer valid (it expires after 7 days or when anything changes). Approve again.');
    if (m.approval.privacy !== p.draft.privacy) throw blocked('The approved visibility does not match. Approve again.');
    if (this.previousUpload(p) && !p.draft.allowDuplicate) throw blocked('This file was already uploaded.');
    const privacy = p.draft.privacy;
    let session = (await this.vault.read()).sessions?.[job.id] || null, video = null, offset = 0;
    job.unresolvedSession = Boolean(session);
    if (session && session.hash !== p.hash) { await this.forgetSession(job.id); session = null; }
    try {
      if (session) {
        try {
          const at = await this.youtube.queryOffset(session.uri, p.size, ctx.signal);
          if (at.done) video = at.video; else { offset = at.offset; ctx.log(`Resuming the upload at ${bytes(offset)} of ${bytes(p.size)}.`); }
        } catch (error) { if (!error.expired) throw error; throw blocked('The previous upload session expired. Check its status in Upload history and verify YouTube Studio before authorizing another upload; its completion is uncertain.'); }
      }
      if (!video && !session) {
        ctx.progress(0, 'Starting the YouTube upload session');
        await this.flush(); // The job and approval must survive before creating a remote session.
        const uri = await this.youtube.startSession(p.draft, p.size, p.mime, ctx.signal);
        session = { uri, hash: p.hash, size: p.size, at: this.now(), mediaId: m.id, title: p.draft.title, privacy, file: p.inputs.file };
        await this.vault.update(v => ({ ...v, sessions: { ...(v.sessions || {}), [job.id]: session } }));
        job.unresolvedSession = true;
        await this.flush();
        ctx.log(`Upload session started; privacyStatus "${privacy}" was sent explicitly.`);
      }
      if (!video) video = await this.youtube.sendFile({ uri: session.uri, file: p.file, size: p.size, mime: p.mime, offset, chunkMb: this.state.settings.upload.chunkMb, signal: ctx.signal,
        onProgress: (done, total) => { job.bytes = done; ctx.progress(done / total * 0.95, `Uploaded ${bytes(done)} of ${bytes(total)}`); } });
    } catch (error) {
      if (error.expired && error.status === 410) throw blocked('The upload session expired. Check its status in Upload history and verify YouTube Studio before authorizing another upload; its completion is uncertain.');
      if (error.status === 401) { Object.assign(this.state.account, { connected: !error.expired && this.state.account.connected, error: error.message }); }
      throw error;
    }
    const returned = video?.status?.privacyStatus || null;
    if (!video?.id) throw blocked('YouTube did not return a video ID. The session is retained for recovery; check YouTube Studio before trying again.');
    const entry = { id: newId(), jobId: job.id, kind: 'upload', status: returned === privacy ? 'uploaded' : 'privacy-mismatch', at: this.now(), mediaId: m.id, name: m.name, title: p.draft.title,
      privacyRequested: privacy, privacyReturned: returned, videoId: video?.id || null, url: video?.id ? `https://youtu.be/${video.id}` : null, uploadStatus: video?.status?.uploadStatus || null,
      sha256: p.inputs.file.sha256, fileKind: p.inputs.file.kind, fileId: p.inputs.file.id, size: p.size, notes: [] };
    if (returned !== privacy) { entry.notes.push(`YouTube reports "${returned || 'unknown'}" instead of the requested "${privacy}". The panel did not change it; check the video in YouTube Studio.`); this.record(`YouTube set ${m.name} to ${returned || 'unknown'} instead of ${privacy}. Check it in YouTube Studio.`, 'error', '/video/history'); }
    m.uploads.push({ ...entry });
    m.approval = null;   // one approval, one upload
    // Record completion durably BEFORE forgetting the session or uploading optional attachments.
    // If the panel dies during the final PUT, the retained session can still report the video ID.
    this.state.history.unshift(entry);
    await this.flush();
    await this.forgetSession(job.id);
    if (p.thumb && video?.id) {
      try {
        await this.vault.update(v => ({ ...v, thumbnails: { ...Object.fromEntries(Object.entries(v.thumbnails || {}).filter(([, permit]) => this.now() - permit.at < APPROVAL_MS).slice(-40)), [entry.id]: {
          mediaId: m.id, account: this.state.account.connectionId || null, videoId: video.id, file: p.thumb.file, mime: p.thumb.mime, sha256: p.inputs.thumbnail.sha256, at: this.now()
        } } }));
        entry.thumbnailRetry = true;
      } catch { entry.notes.push('Could not retain thumbnail approval for later retries; use YouTube Studio if it fails.'); }
      const isShort = p.fileArt?.kind === 'short' || (!p.fileArt && m.probe.height >= m.probe.width && m.probe.duration <= 180);
      ctx.progress(0.97, 'Setting the custom thumbnail');
      if (isShort) { entry.thumbnail = 'pending-processing'; entry.notes.push('YouTube requires Shorts processing to finish before applying a custom thumbnail. After checking YouTube Studio, use Apply approved thumbnail in history.'); }
      else try { await this.youtube.setThumbnail(video.id, p.thumb.file, p.thumb.mime, ctx.signal); entry.thumbnail = 'set'; entry.thumbnailRetry = false; } catch (error) { entry.thumbnail = 'failed'; entry.notes.push(redact(error.message)); }
    }
    if (p.cap && p.inputs.captions && video?.id) {
      ctx.progress(0.98, 'Adding the captions');
      try { await this.youtube.insertCaption(video.id, p.cap.file, { language: p.inputs.captions.language, name: 'Subtitles' }, ctx.signal); entry.captions = 'added'; } catch (error) { entry.captions = 'failed'; entry.notes.push(redact(error.message)); }
    }
    await this.flush();
    return { message: `Uploaded "${p.draft.title}" as ${returned || 'unknown visibility'}${entry.url ? `: ${entry.url}` : ''}.${entry.notes.length ? ` ${entry.notes.join(' ')}` : ''}` };
  }

  // ---------- OAuth ----------
  redirectUri() { return `http://127.0.0.1:${this.port}/api/video/youtube/callback`; }
  async callback(params) {
    try {
      const r = await this.youtube.callback(params);
      this.invalidateUploads('The YouTube connection changed. Run a new dry run and approve again.');
      Object.assign(this.state.account, { connected: true, scopes: r.scopes, connectedAt: r.connectedAt, connectionId: newId(), error: null });
      this.record('YouTube connected for uploads.', 'ok', '/video/uploader');
      this.save();
      return true;
    } catch (error) {
      this.state.account.error = error.status === 400 ? error.message : 'Connecting YouTube failed. Try again.';
      this.save();
      return false;
    }
  }

  // ---------- views ----------
  jobView(j) {
    return { id: j.id, type: j.type, label: TYPES[j.type].label, mediaId: j.mediaId, media: this.state.media[j.mediaId]?.name || null, status: j.status, progress: j.progress, message: j.message, attempts: j.attempts, maxAttempts: j.maxAttempts,
      createdAt: j.createdAt, startedAt: j.startedAt, finishedAt: j.finishedAt, notBefore: j.notBefore || null, recovered: j.recovered || 0, waitingFor: (j.dependsOn || []).filter(id => this.job(id) && this.job(id).status !== 'done' && !((j.optional || []).includes(id) && ['failed', 'cancelled', 'blocked'].includes(this.job(id).status))).length, bytes: j.bytes || null };
  }
  mediaSummary(m) {
    const active = this.state.jobs.filter(j => j.mediaId === m.id && ACTIVE.includes(j.status));
    return { id: m.id, name: m.name, path: m.path, size: m.size, status: m.ignored ? 'ignored' : m.status, duplicateOf: m.duplicateOf, firstSeen: m.firstSeen, probe: m.probe, playable: m.playable, profile: m.profile, summary: m.summary,
      counts: { pendingCuts: m.cuts.filter(c => c.decision === 'pending').length, approvedCuts: m.cuts.filter(c => c.decision === 'approved').length, highlights: m.highlights.length, selectedHighlights: m.highlights.filter(h => h.selected).length, artifacts: m.artifacts.length },
      approved: Boolean(m.approval), uploads: m.uploads.length, active: active.map(j => ({ id: j.id, label: TYPES[j.type].label, status: j.status, progress: j.progress })) };
  }
  async view() {
    await this.ready;
    const media = Object.values(this.state.media).sort((a, b) => b.firstSeen - a.firstSeen).map(m => this.mediaSummary(m));
    const jobs = [...this.state.jobs].sort((a, b) => (ACTIVE.includes(b.status) - ACTIVE.includes(a.status)) || (b.updatedAt || 0) - (a.updatedAt || 0)).slice(0, 150).map(j => this.jobView(j));
    return {
      paths: { watch: this.watchRoot, output: this.outputRoot, configError: this.configError }, watch: this.watchStatus, settings: this.state.settings, profiles: this.state.profiles,
      deps: this.state.deps, encoder: this.encoder(), queue: { paused: this.state.paused, gaming: this.gaming, running: [...this.running.keys()], started: this.started },
      waiting: [...this.pendingFiles.values()].map(p => ({ name: p.name, size: p.size, since: p.since, checks: p.checks, reason: p.reason })),
      media, jobs, account: this.state.account, realUploads: { enabled: await this.realUploadsOn(), checkedWhenUploading: true },
      history: this.state.history.slice(0, 150), types: Object.fromEntries(Object.entries(TYPES).map(([k, v]) => [k, v.label])), categories: CATEGORIES, whisperModels: WHISPER_MODELS, stepTypes: STEP_TYPES,
      phrases: { public: PUBLIC_PHRASE, uploads: UPLOAD_PHRASE }, setup: this.setup(), redirectUri: this.redirectUri()
    };
  }
  async mediaView(id) {
    await this.ready;
    const m = this.media(id);
    const data = name => readJson(path.join(this.mediaDataDir(m.id), name));
    const [transcript, levels, scenes, meeting, metadata] = await Promise.all(['transcript.json', 'levels.json', 'scenes.json', 'meeting.json', 'metadata.json'].map(data));
    const thin = (series, max = 1500) => { if (!Array.isArray(series) || series.length <= max) return series || []; const step = series.length / max; return Array.from({ length: max }, (_, i) => series[Math.floor(i * step)]); };
    let upload = { hash: null, error: null, approved: false, dryRunCurrent: false };
    try { const p = await this.uploadInputs(m); upload = { hash: p.hash, approved: await this.approvalValid(m, p.hash), approvedPrivacy: m.approval?.privacy || null, dryRunCurrent: Boolean(m.dryRun?.ok && m.dryRun.hash === p.hash), error: null }; }
    catch (error) { upload.error = error.message; }
    return {
      ...this.mediaSummary(m), cuts: m.cuts, highlights: m.highlights, chapters: m.chapters, chaptersSource: m.chaptersSource, aiChapters: m.aiChapters, suggestions: m.suggestions,
      artifacts: m.artifacts.map(a => ({ id: a.id, kind: a.kind, name: a.name, size: a.size, at: a.at, meta: a.meta })), proxyId: m.proxyId,
      transcript: transcript ? { language: transcript.language, duration: transcript.duration, model: transcript.model, device: transcript.device, segments: transcript.segments.length, preview: transcript.segments.slice(0, 400).map(s => ({ start: s.start, end: s.end, text: s.text })) } : null,
      levels: thin(levels?.series), motion: thin(scenes?.motion), scenes: scenes?.scenes?.map(s => ({ index: s.index, start: s.start, end: s.end, motion: s.motion, flags: s.flags })) || [],
      meeting, metadata, draft: this.cleanDraft({}, m), dryRun: m.dryRun, upload, history: this.state.history.filter(h => h.mediaId === m.id).slice(0, 30),
      jobs: this.state.jobs.filter(j => j.mediaId === m.id).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)).slice(0, 40).map(j => this.jobView(j))
    };
  }
  async transcript(id) {
    const m = this.media(id);
    const t = await readJson(path.join(this.mediaDataDir(m.id), 'transcript.json'));
    if (!t) throw httpError(404, 'There is no transcript for this video yet.');
    return { language: t.language, duration: t.duration, segments: t.segments.map(s => ({ start: s.start, end: s.end, text: s.text })) };
  }
  async logTail(jobId, pos) {
    if (!ID.test(String(jobId)) || !this.job(jobId)) throw httpError(404, 'Unknown job.');
    const r = await tail(this.logFile(jobId), Number.isFinite(pos) ? pos : -1);
    return { ...r, lines: r.lines.map(t => redact(t)) };
  }
  async stream(req, res, url) {
    await this.ready;
    if (req.headers['sec-fetch-site'] === 'cross-site') throw httpError(403, 'Local panel requests only.');
    const mediaId = url.searchParams.get('media'), artifactId = url.searchParams.get('artifact');
    let target, roots, name;
    if (mediaId) { const m = this.media(mediaId); target = m.path; roots = [this.watchRoot]; name = m.name; }
    else if (ID.test(String(artifactId))) {
      const a = Object.values(this.state.media).flatMap(m => m.artifacts).find(x => x.id === artifactId);
      if (!a) throw httpError(404, 'That output file is not in the Video Manager.');
      target = a.path; roots = this.artifactRoots(); name = a.name;
    } else throw httpError(400, 'Choose a video or output file.');
    const { file, stat } = await vm.containedFile(target, roots);
    return vm.streamFile(req, res, file, stat, { download: url.searchParams.get('download') === '1' ? name : null });
  }
  async alerts() {
    await this.ready;
    const out = [], now = this.now();
    for (const j of this.state.jobs) {
      const m = this.state.media[j.mediaId];
      if (j.status === 'failed' && now - (j.finishedAt || 0) < 3 * 86400000 && !this.state.jobs.some(x => x.key === j.key && x.status === 'done' && (x.finishedAt || 0) > (j.finishedAt || 0)))
        out.push({ id: `video:failed:${j.id}`, level: 'error', title: `Video job failed: ${TYPES[j.type].label}`, detail: `${m?.name || ''}: ${j.message}`.slice(0, 300), at: j.finishedAt, link: '/video' });
    }
    const blockedJobs = this.state.jobs.filter(j => j.status === 'blocked');
    if (blockedJobs.length) out.push({ id: `video:blocked:${blockedJobs.length}:${blockedJobs[0].message.slice(0, 40)}`, level: 'warn', title: `${blockedJobs.length} video job${blockedJobs.length === 1 ? ' is' : 's are'} waiting`, detail: blockedJobs[0].message, at: blockedJobs[0].updatedAt, link: '/video/settings' });
    const pending = Object.values(this.state.media).reduce((n, m) => n + m.cuts.filter(c => c.decision === 'pending').length, 0);
    if (pending) out.push({ id: `video:cuts:${pending}`, level: 'info', title: `${pending} proposed video cut${pending === 1 ? '' : 's'} wait for review`, detail: 'Nothing is removed until you approve it in Video Manager → Editor.', at: null, link: '/video/editor' });
    if (this.state.account.error) out.push({ id: `video:account:${sha(this.state.account.error).slice(0, 8)}`, level: 'warn', title: 'YouTube connection needs attention', detail: this.state.account.error, at: null, link: '/video/uploader' });
    for (const h of this.state.history.filter(x => x.kind === 'upload' && x.status === 'privacy-mismatch').slice(0, 5)) out.push({ id: `video:privacy:${h.id}`, level: 'error', title: `YouTube visibility differs from the request: ${h.title}`, detail: h.notes?.[0] || '', at: h.at, link: '/video/history' });
    return out;
  }
  setup() {
    const venv = path.join(this.dataDir, 'video', 'venv'), py = path.join(venv, 'Scripts', 'python.exe');
    return [
      { id: 'ffmpeg', title: 'FFmpeg with NVENC (needed for every edit, Short and thumbnail)', commands: ['winget install --id Gyan.FFmpeg -e'], note: 'The panel finds the WinGet copy without a restart: click Check again afterwards.' },
      { id: 'python', title: 'Python 3.12', commands: ['winget install --id Python.Python.3.12 -e'], note: 'The Microsoft Store "python" shortcut is not a real Python and is ignored.' },
      { id: 'packages', title: 'Video Manager Python packages, in their own folder (no system-wide changes)', commands: [`py -3.12 -m venv "${venv}"`, `"${py}" -m pip install --upgrade pip`, `"${py}" -m pip install faster-whisper scenedetect opencv-python-headless`, `"${py}" -m pip install nvidia-cublas-cu12 "nvidia-cudnn-cu12==9.*"`], note: 'The last line adds the CUDA 12 and cuDNN 9 libraries Faster Whisper needs to use an NVIDIA card. Without it, transcription runs on the CPU (slower).' },
      { id: 'whisper', title: 'Faster Whisper model', commands: [], note: 'The first transcription downloads the chosen model (large-v3-turbo is about 1.6 GB) only after you turn on "Allow model download" on AI models. Models are kept in .mcp-data\\video\\models.' },
      { id: 'ollama', title: 'Ollama model (optional: titles, descriptions, chapters, meeting summaries)', commands: [`ollama pull ${this.state.settings.ollama.model}`], note: 'Open Ollama yourself and pull the model. The panel never starts Ollama, downloads models or loads them by itself.' },
      { id: 'google', title: 'YouTube uploads (Google OAuth)', commands: [], note: `In Google Cloud Console: create a project, enable "YouTube Data API v3", configure the OAuth consent screen (add yourself as a test user), and create an OAuth client of type "Desktop app". Paste its client ID and secret on Uploader. The redirect used is ${this.redirectUri()}.` }
    ];
  }

  // ---------- actions ----------
  async act(body) {
    await this.ready;
    const a = String(body?.action || '');
    const media = () => this.media(body.mediaId);
    if (['draft', 'artifact-delete', 'media-forget', 'process'].includes(a) && [...this.running.values()].some(r => r.cls === 'net' && r.job.mediaId === body.mediaId)) throw httpError(409, 'Pause or cancel the running upload before changing its files or details.');
    if (['youtube-client', 'youtube-connect'].includes(a) && [...this.running.values()].some(r => r.cls === 'net')) throw httpError(409, 'Pause or cancel running uploads before changing the YouTube connection.');
    switch (a) {
      case 'settings': {
        const errors = [];
        const next = cleanSettings(body.settings, this.state.settings, errors);
        if (errors.length) throw httpError(400, errors.join(' '));
        if (next.watch.autoProfile !== 'manual' && !this.profile(next.watch.autoProfile)) throw httpError(400, 'Choose an existing profile for new videos.');
        const aiTurnedOn = next.ollama.enabled && !this.state.settings.ollama.enabled;
        if (next.upload.captions !== this.state.settings.upload.captions || next.upload.defaultLanguage !== this.state.settings.upload.defaultLanguage) this.invalidateUploads('Upload settings changed; upload approvals were cleared.');
        if (!next.ollama.enabled && this.state.settings.ollama.enabled) for (const run of this.running.values()) if (['metadata', 'meeting'].includes(run.job.type)) run.interrupt('paused');
        this.state.settings = next;
        if (aiTurnedOn) this.record('Local AI (Ollama) turned on for the Video Manager. It is used only when Ollama is already running.', 'info', '/video/models');
        this.save();
        return { message: 'Video Manager settings saved.', settings: next };
      }
      case 'profile-save': {
        const input = body.profile || {};
        const existing = this.profile(input.id);
        const errors = [];
        let id = existing?.id;
        if (!existing) {
          id = String(input.id || ai.cleanLine(input.name, 32).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || `profile-${newId().slice(0, 4)}`).slice(0, 32);
          if (!/^[a-z0-9-]{1,32}$/.test(id) || this.profile(id)) throw httpError(400, 'Choose a different profile name.');
          if (this.state.profiles.length >= 20) throw httpError(400, 'Up to 20 profiles.');
        }
        const next = cleanProfile(input, existing || { ...structuredClone(DEFAULT_PROFILES[0]), id, builtIn: false, name: input.name }, errors);
        if (errors.length) throw httpError(400, errors.join(' '));
        if (existing) this.state.profiles[this.state.profiles.indexOf(existing)] = next; else this.state.profiles.push(next);
        for (const m of Object.values(this.state.media)) if ((m.profile || 'youtube') === next.id) this.invalidateUploads(null, m.id);
        this.save();
        return { message: `Profile "${next.name}" saved.`, profile: next };
      }
      case 'profile-delete': {
        const p = this.profile(body.id);
        if (!p) throw httpError(404, 'Unknown profile.');
        if (p.builtIn) throw httpError(400, 'Built-in profiles can be edited but not deleted.');
        this.state.profiles = this.state.profiles.filter(x => x !== p);
        for (const m of Object.values(this.state.media)) if (m.profile === p.id) { m.profile = 'youtube'; this.invalidateUploads(null, m.id); }
        if (this.state.settings.watch.autoProfile === p.id) this.state.settings.watch.autoProfile = 'youtube';
        this.save();
        return { message: `Profile "${p.name}" deleted.` };
      }
      case 'scan': { const r = await this.scan(); return { message: r.ok ? `Checked the watch folder: ${r.files} video file${r.files === 1 ? '' : 's'}, ${r.added} new, ${r.waiting} still being written.` : r.error, watch: r }; }
      case 'deps': { const d = await this.checkDeps({ nvencTest: body.nvencTest === true }); return { message: `Dependencies checked: FFmpeg ${d.ffmpeg.ok ? 'found' : 'missing'}, Python ${d.python.ok ? 'found' : 'missing'}, Faster Whisper ${d.packages.fasterWhisper?.ok ? 'found' : 'missing'}.${d.nvenc && body.nvencTest ? ` NVENC test ${d.nvenc.ok ? 'passed' : 'failed'}.` : ''}`, deps: d }; }
      case 'ollama-status': { const s = await this.ai.status(); return { message: s.running ? `Ollama is running with ${s.models.length} model${s.models.length === 1 ? '' : 's'}.` : s.error, ollama: s }; }
      case 'pause': {
        this.state.paused = body.paused === true;
        if (this.state.paused) for (const run of this.running.values()) run.interrupt('paused');
        this.save();
        return { message: this.state.paused ? 'Video queue paused. Running steps stopped and will restart from the beginning of the step (uploads resume where they were).' : 'Video queue resumed.' };
      }
      case 'process': { const m = media(); if (m.status === 'duplicate' && body.force !== true) throw httpError(409, 'This file is a copy of another video already in the list.'); return { message: this.queueProfile(m, String(body.profile || m.profile || 'youtube')) }; }
      case 'job': {
        const m = media(), type = String(body.type);
        if (!['probe', 'transcribe', 'metadata', 'meeting', 'silence', 'levels', 'scenes', 'highlights', 'thumbnails', 'proxy'].includes(type)) throw httpError(400, 'Unknown step.');
        if (type !== 'probe' && !m.probe) throw httpError(409, 'Wait for "Read video details" to finish first.');
        const dependsOn = [], optional = [];
        if (type === 'highlights') for (const t of ['levels', 'scenes']) { const j = this.state.jobs.find(x => x.mediaId === m.id && x.type === t && ACTIVE.includes(x.status)); if (j) { dependsOn.push(j.id); if (t === 'scenes') optional.push(j.id); } }
        if (['metadata', 'meeting'].includes(type)) { const j = this.state.jobs.find(x => x.mediaId === m.id && x.type === 'transcribe' && ACTIVE.includes(x.status)); if (j) dependsOn.push(j.id); }
        const { job, duplicate } = this.queueJob(m, type, {}, { dependsOn, optional });
        return { message: duplicate ? `${TYPES[type].label} is already queued for ${m.name}.` : `Queued: ${TYPES[type].label} for ${m.name}.`, job: job.id };
      }
      case 'render': {
        const m = media();
        if (!m.probe) throw httpError(409, 'Wait for "Read video details" to finish first.');
        const audio = {};
        for (const k of ['normalize', 'denoise']) if (typeof body[k] === 'boolean') audio[k] = body[k];
        if (['light', 'medium', 'strong'].includes(body.denoiseStrength)) audio.denoiseStrength = body.denoiseStrength;
        if (Number.isFinite(Number(body.target)) && body.target !== undefined) audio.target = Math.min(-5, Math.max(-30, Number(body.target)));
        const pendingCount = m.cuts.filter(c => c.decision === 'pending').length;
        const { job, duplicate } = this.queueJob(m, 'render', { audio, applyCuts: body.applyCuts !== false, cuts: m.cuts.filter(c => c.decision === 'approved').map(c => [c.start, c.end]) });
        return { message: duplicate ? 'That render is already queued.' : `Render queued with ${m.cuts.filter(c => c.decision === 'approved').length} approved cuts.${pendingCount ? ` ${pendingCount} undecided cuts are kept (not removed).` : ''}`, job: job.id };
      }
      case 'reel': {
        const m = media();
        const clips = m.highlights.filter(h => h.selected).map(h => ({ start: h.start, end: h.end }));
        if (!clips.length) throw httpError(400, 'Select at least one highlight first.');
        const audio = typeof body.normalize === 'boolean' ? { normalize: body.normalize } : {};
        const { job, duplicate } = this.queueJob(m, 'reel', { clips, audio });
        return { message: duplicate ? 'That reel is already queued.' : `Highlight reel queued (${clips.length} clips).`, job: job.id };
      }
      case 'short': {
        const m = media();
        if (!m.probe) throw httpError(409, 'Wait for "Read video details" to finish first.');
        const start = Number(body.start), end = Number(body.end);
        if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end > m.probe.duration + 0.01 || end - start < 1) throw httpError(400, 'Choose a start and end inside the video, at least 1 second apart.');
        if (end - start > 180) throw httpError(400, 'YouTube Shorts can be at most 3 minutes (180 seconds).');
        const crop = body.crop === 'auto' || body.crop === 'center' ? body.crop : Number.isFinite(Number(body.crop)) ? Math.max(0, Math.min(1, Number(body.crop))) : 'auto';
        const { job, duplicate } = this.queueJob(m, 'short', { start, end, crop: crop === 'center' ? 0.5 : crop, subtitles: body.subtitles === true });
        return { message: duplicate ? 'That Short is already queued.' : 'Short queued.', job: job.id };
      }
      case 'thumbnail': {
        const m = media();
        const frame = m.artifacts.find(x => x.id === body.frameId && ['frame', 'thumbnail'].includes(x.kind));
        if (!frame) throw httpError(400, 'Choose a frame first.');
        const o = body.overlay || {};
        const overlay = { text: String(o.text || '').replace(/\r\n/g, '\n').slice(0, 120), position: ['top', 'middle', 'bottom'].includes(o.position) ? o.position : 'bottom', size: ['small', 'medium', 'large'].includes(o.size) ? o.size : 'medium',
          color: Object.keys(ff.OVERLAY.color).includes(o.color) ? o.color : 'white', outline: o.outline !== false, box: o.box === true };
        if (overlay.text.split('\n').length > 3) throw httpError(400, 'Use at most 3 lines of overlay text.');
        const { job, duplicate } = this.queueJob(m, 'thumbnail', { frameId: frame.id, overlay });
        return { message: duplicate ? 'That thumbnail is already being rendered.' : 'Thumbnail queued.', job: job.id };
      }
      case 'cancel': {
        const job = this.job(body.jobId);
        if (!job || !ACTIVE.includes(job.status)) throw httpError(404, 'That job is not waiting or running.');
        const run = this.running.get(job.id);
        if (run) run.interrupt('cancel'); else this.finish(job, 'cancelled', 'Cancelled.');
        // Keep upload sessions: cancellation can race the final PUT response. A retry/status check
        // must be able to discover completion rather than publish a second copy.
        return { message: 'Cancelled. Files already written by other steps are kept; nothing was deleted from your originals.' };
      }
      case 'retry': {
        const job = this.job(body.jobId);
        if (!job || !['failed', 'cancelled', 'blocked'].includes(job.status)) throw httpError(404, 'Only failed, cancelled or waiting jobs can be retried.');
        if (this.state.jobs.some(j => j.key === job.key && j.id !== job.id && ACTIVE.includes(j.status))) throw httpError(409, 'The same step is already queued.');
        Object.assign(job, { status: 'queued', attempts: 0, notBefore: null, error: null, blockedBy: null, message: 'Queued again.', finishedAt: null, updatedAt: this.now() });
        this.save();
        return { message: `${TYPES[job.type].label} queued again.` };
      }
      case 'clear-jobs': {
        const sessions = (await this.vault.read()).sessions || {};
        const removed = this.state.jobs.filter(j => !ACTIVE.includes(j.status) && !sessions[j.id]);
        this.state.jobs = this.state.jobs.filter(j => !removed.includes(j));
        for (const j of removed) { await fs.rm(this.logFile(j.id), { force: true }).catch(() => { }); this.logSizes.delete(j.id); }
        this.save();
        return { message: `Cleared ${removed.length} finished job${removed.length === 1 ? '' : 's'}.` };
      }
      case 'cuts': {
        const m = media(), duration = m.probe?.duration;
        if (!duration) throw httpError(409, 'Wait for "Read video details" to finish first.');
        if (!Array.isArray(body.cuts) || body.cuts.length > 2000) throw httpError(400, 'Send the list of cuts (at most 2000).');
        const old = new Map(m.cuts.map(c => [c.id, c]));
        const next = body.cuts.map(c => {
          const start = Number(c.start), end = Number(c.end);
          if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end > duration + 0.01 || end - start < 0.1) throw httpError(400, 'Every cut needs a start and end inside the video, at least 0.1 s long.');
          if (!['pending', 'approved', 'rejected'].includes(c.decision)) throw httpError(400, 'Each cut must be pending, approved or rejected.');
          const prev = old.get(c.id);
          return { id: prev ? prev.id : newId().slice(0, 12), kind: prev?.kind || 'manual', start: ff.round(start), end: ff.round(Math.min(end, duration)), confidence: prev?.confidence ?? 1, reason: prev?.reason || 'Added by you', decision: c.decision, edited: prev ? (prev.start !== start || prev.end !== end || prev.edited === true) : true };
        }).sort((x, y) => x.start - y.start);
        m.cuts = next;
        this.save();
        return { message: `Saved ${next.length} cuts: ${next.filter(c => c.decision === 'approved').length} approved, ${next.filter(c => c.decision === 'pending').length} undecided, ${next.filter(c => c.decision === 'rejected').length} rejected.` };
      }
      case 'highlights': {
        const m = media(), duration = m.probe?.duration;
        if (!duration) throw httpError(409, 'Wait for "Read video details" to finish first.');
        if (!Array.isArray(body.highlights) || body.highlights.length > 200) throw httpError(400, 'Send the list of highlights.');
        const old = new Map(m.highlights.map(h => [h.id, h]));
        m.highlights = body.highlights.map(h => {
          const start = Number(h.start), end = Number(h.end), prev = old.get(h.id);
          if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end > duration + 0.01 || end - start < 1 || end - start > 600) throw httpError(400, 'Each highlight needs a start and end inside the video (1 s to 10 min).');
          return { ...(prev || { id: newId().slice(0, 12), score: null, confidence: 'added by you', reasons: ['added by you'], manual: true }), start: ff.round(start, 2), end: ff.round(end, 2), selected: h.selected === true };
        }).sort((x, y) => x.start - y.start);
        this.save();
        return { message: `Saved ${m.highlights.length} highlights (${m.highlights.filter(h => h.selected).length} selected).` };
      }
      case 'chapters': {
        const m = media();
        const t = await readJson(path.join(this.mediaDataDir(m.id), 'transcript.json'));
        if (body.source === 'ai') { if (!m.aiChapters?.length) throw httpError(409, 'There are no AI chapters for this video yet.'); m.chapters = m.aiChapters; m.chaptersSource = 'ai'; }
        else if (Array.isArray(body.chapters)) { m.chapters = ai.cleanChapters(body.chapters.map(c => ({ at: Number(c.at), title: c.title })), m.probe?.duration || 0); m.chaptersSource = 'manual'; if (!m.chapters.length) throw httpError(400, 'YouTube needs at least 3 chapters, the first at 0:00, each at least 10 seconds long.'); }
        else { if (!t?.segments?.length) throw httpError(409, 'Transcribe the video first.'); m.chapters = ai.transcriptChapters(t.segments, m.probe?.duration || 0); m.chaptersSource = 'transcript'; }
        this.save();
        return { message: m.chapters.length ? `${m.chapters.length} chapters ready. Use "Add chapters to description" in Uploader to include them.` : 'Not enough pauses in the speech to make at least 3 chapters (YouTube’s minimum).', chapters: m.chapters, text: ai.chapterText(m.chapters) };
      }
      case 'draft': {
        const m = media();
        const before = m.approval ? (await this.uploadInputs(m).catch(() => null))?.hash : null;
        m.draft = this.cleanDraft(body.draft, m);
        let note = '';
        if (m.approval || m.dryRun) {
          const after = (await this.uploadInputs(m).catch(() => null))?.hash;
          if (m.approval && after !== before) { m.approval = null; note = ' The upload approval was cleared because the details changed.'; }
          if (m.dryRun && m.dryRun.hash !== after) m.dryRun = { ...m.dryRun, ok: false, stale: true };
        }
        this.save();
        return { message: `Upload details saved.${note}`, draft: m.draft };
      }
      case 'dry-run': return this.dryRun(media());
      case 'approve': return this.approve(media(), body.phrase);
      case 'revoke': { const m = media(); this.invalidateUploads(null, m.id); return { message: 'Approval withdrawn; any running upload was stopped. Check its status if it had already sent the final chunk.' }; }
      case 'upload': return this.queueUpload(media());
      case 'upload-status': return this.checkUploadSession(this.job(body.jobId), body);
      case 'youtube-thumbnail': {
        const entry = this.state.history.find(h => h.id === body.historyId && h.kind === 'upload');
        if (!entry?.thumbnailRetry) throw httpError(409, 'There is no pending approved thumbnail for this upload.');
        if (!(await this.realUploadsOn())) throw httpError(403, 'Real uploads are off.');
        if (entry.thumbnail === 'pending-processing' && body.phrase !== 'PROCESSING COMPLETE') throw httpError(400, 'Check that processing finished in YouTube Studio, then type PROCESSING COMPLETE.');
        const { job } = this.queueJob(this.media(entry.mediaId), 'youtube-thumbnail', { permitId: entry.id });
        return { message: 'The previously approved thumbnail is queued. It waits while gaming; no second copy of the video is uploaded.', job: job.id };
      }
      case 'real-uploads': {
        if (body.enabled === true) {
          if (body.phrase !== UPLOAD_PHRASE) throw httpError(400, `To allow real uploads, type ${UPLOAD_PHRASE} exactly.`);
          const at = this.now();
          this.state.realUploads = { enabled: true, at, sig: this.sign(await this.signingKey(), ['real-uploads', at]) };
          this.record('Real YouTube uploads were allowed. Each upload still needs its own approval.', 'warn', '/video/uploader');
        } else { this.state.realUploads = null; for (const run of this.running.values()) if (run.cls === 'net') run.interrupt('paused'); this.record('Real YouTube uploads turned off: only dry runs are possible.', 'info', '/video/uploader'); }
        this.save();
        return { message: this.state.realUploads ? 'Real uploads are allowed. Each video still needs a dry run and its own approval.' : 'Real uploads are off. Only dry runs are possible.' };
      }
      case 'youtube-client': {
        const r = await this.youtube.saveClient({ clientId: body.clientId, clientSecret: body.clientSecret });
        this.invalidateUploads(null);
        Object.assign(this.state.account, { clientConfigured: true, clientIdHint: r.clientIdHint, connected: false, connectionId: newId(), scopes: [], error: null });
        this.save();
        return { message: 'Google OAuth client saved (encrypted with Windows DPAPI). Now click Connect YouTube.' };
      }
      case 'youtube-connect': {
        if (!this.state.account.clientConfigured) throw httpError(400, 'Save your Google OAuth client ID and secret first.');
        const r = await this.youtube.authUrl({ redirectUri: this.redirectUri(), captions: this.state.settings.upload.captions });
        return { message: 'Opening Google sign-in. Finish it within 10 minutes.', url: r.url, scopes: r.scopes };
      }
      case 'youtube-disconnect': {
        this.invalidateUploads('YouTube disconnected; upload approvals were cleared.');
        await this.youtube.disconnect();
        Object.assign(this.state.account, { connected: false, scopes: [], connectedAt: null, error: null });
        this.record('YouTube disconnected.', 'info', '/video/uploader');
        this.save();
        return { message: 'YouTube disconnected and the saved sign-in was revoked.' };
      }
      case 'media-ignore': {
        const m = media();
        m.ignored = body.ignored === true;
        if (m.ignored) for (const j of this.state.jobs.filter(x => x.mediaId === m.id && ACTIVE.includes(x.status))) { const run = this.running.get(j.id); if (run) run.interrupt('cancel'); else this.finish(j, 'cancelled', 'The video was set aside.'); }
        this.save();
        return { message: m.ignored ? `${m.name} is set aside: no processing.` : `${m.name} is active again.` };
      }
      case 'media-forget': {
        const m = media();
        if (this.state.jobs.some(j => j.mediaId === m.id && j.status === 'running')) throw httpError(409, 'Cancel the running job for this video first.');
        const sessions = (await this.vault.read()).sessions || {};
        if (this.state.jobs.some(j => j.mediaId === m.id && sessions[j.id])) throw httpError(409, 'Check unresolved upload sessions in Upload history before removing this video.');
        this.state.jobs = this.state.jobs.filter(j => j.mediaId !== m.id);
        delete this.state.media[m.id];
        await fs.rm(this.mediaDataDir(m.id), { recursive: true, force: true }).catch(() => { });
        this.save();
        return { message: `${m.name} was removed from the list. The original video and its output files were not deleted; it is found again on the next scan if it is still in the watch folder.` };
      }
      case 'artifact-delete': {
        const m = media();
        const art = m.artifacts.find(x => x.id === body.artifactId);
        if (!art) throw httpError(404, 'That output file is not in the Video Manager.');
        if (this.state.jobs.some(j => j.status === 'running' && j.mediaId === m.id)) throw httpError(409, 'Wait for the running job of this video to finish first.');
        await this.removeArtifacts(m, null, { id: art.id });
        this.save();
        return { message: `Deleted the output file ${art.name}. The original video is unchanged.` };
      }
      case 'open': {
        if (!this.open) throw httpError(501, 'Opening folders is not available.');
        let target;
        if (body.target === 'watch') target = this.watchRoot;
        else if (body.target === 'output') { await fs.mkdir(this.outputRoot, { recursive: true }); target = this.outputRoot; }
        else if (body.target === 'media') target = await this.mediaOutDir(media());
        else if (body.target === 'artifact') { const m = media(); const art = m.artifacts.find(x => x.id === body.artifactId); if (!art) throw httpError(404, 'Unknown output file.'); target = (await vm.containedFile(art.path, this.artifactRoots())).file; }
        else throw httpError(400, 'Unknown folder.');
        await this.open(target, 'folder');
        return { message: 'Opening…' };
      }
      default: throw httpError(400, 'Unknown Video Manager action.');
    }
  }
}

module.exports = { VideoManager, TYPES, DEFAULTS, DEFAULT_PROFILES, cleanSettings, cleanProfile, PUBLIC_PHRASE, UPLOAD_PHRASE, CATEGORIES, DEFAULT_WATCH, DEFAULT_OUTPUT };
