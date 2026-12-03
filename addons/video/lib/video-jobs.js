'use strict';
// What each Video Manager job does. Every runner gets a context from the queue (lib/video-manager.js):
// ctx.exec runs FFmpeg/ffprobe/Python under the queue's limits (priority, threads, memory watchdog,
// cancel and gaming pause), ctx.progress/ctx.log report back, ctx.addArtifact records outputs.
// Originals are only ever read. Outputs go to the output folder under new names, written to a
// temporary file first and renamed when complete, so a cancelled job never leaves half a file.
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const ff = require('./video-ffmpeg');
const ai = require('./video-ai');
const vm = require('./video-media');

const fail = (message, extra = {}) => Object.assign(new Error(message), extra);
const retryable = message => fail(message, { retryable: true });
const permanent = message => fail(message, { permanent: true });
const blocked = (message, extra = {}) => fail(message, { blocked: true, ...extra });

async function writeAtomic(file, data) {
  const tmp = `${file}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  await fs.mkdir(path.dirname(file), { recursive: true });
  try { await fs.writeFile(tmp, data); await fs.rename(tmp, file); }
  finally { await fs.rm(tmp, { force: true }).catch(() => { }); }
}
const writeJson = (file, value) => writeAtomic(file, JSON.stringify(value));
async function readJson(file, fallback = null) { try { return JSON.parse(await fs.readFile(file, 'utf8')); } catch { return fallback; } }
async function moveFile(from, to) {
  try { await fs.rename(from, to); }
  catch (error) { if (error.code !== 'EXDEV') throw error; await fs.copyFile(from, to); await fs.rm(from, { force: true }); }
}
// Runs fn(tempPath) and renames the result to a free name in dir. The temp file is removed on failure.
async function produce(dir, base, ext, fn) {
  await fs.mkdir(dir, { recursive: true });
  const tmp = path.join(dir, `.${base.slice(0, 40)}.${crypto.randomBytes(4).toString('hex')}.partial${ext}`);
  try {
    await fn(tmp);
    const stat = await fs.stat(tmp).catch(() => null);
    if (!stat?.size) throw fail('The output file was not written.');
    const final = await vm.uniquePath(dir, base, ext);
    await moveFile(tmp, final);
    return final;
  } finally { await fs.rm(tmp, { force: true }).catch(() => { }); }
}
function need(ctx, dep) {
  const d = ctx.deps || {};
  const path = dep === 'ffmpeg' ? d.ffmpeg?.ok && d.ffmpeg.path : dep === 'ffprobe' ? d.ffprobe?.ok && d.ffprobe.path : dep === 'python' ? d.python?.ok && d.python.path : null;
  if (!path) throw blocked(`${dep === 'python' ? 'Python' : dep === 'ffprobe' ? 'ffprobe' : 'FFmpeg'} was not found. See Video Manager → Settings → Dependencies for the setup command, then click Check again.`, { deps: true });
  return path;
}
const has = (ctx, pkg) => Boolean(ctx.deps?.packages?.[pkg]?.ok);
// FFmpeg pass with progress from -progress pipe:1 scaled into [from, to].
async function ffmpegPass(ctx, args, { duration, from = 0, to = 1, label, cwd, collect = null } = {}) {
  const errors = [];
  const r = await ctx.exec(need(ctx, 'ffmpeg'), args, { cwd,
    onStdout: line => { const v = ff.progressValue(line, duration); if (v != null) ctx.progress(from + (to - from) * v, label); },
    onStderr: line => { if (collect && collect(line)) return; errors.push(line); if (errors.length > 80) errors.shift(); } });
  if (r.code !== 0) throw fail(`FFmpeg stopped with exit code ${r.code}: ${errors.slice(-3).join(' | ').slice(0, 400) || 'no details'}`, { retryable: true });
  return errors;
}
function sourceDuration(m) { const d = m.probe?.duration; if (!d) throw retryable('The video details are not read yet.'); return d; }

// ---------- probe: details, full fingerprint, duplicate check ----------
async function probe(ctx) {
  const m = ctx.media;
  const { file, stat } = await ctx.source();
  ctx.progress(0.01, 'Reading video details');
  const r = await ctx.exec(need(ctx, 'ffprobe'), ff.probeArgs(file), { keepStdout: true });
  let details;
  try { if (r.code !== 0) throw new Error(r.stderrTail.join(' ').slice(0, 200)); details = ff.parseProbe(r.stdout); }
  catch (error) { throw retryable(`ffprobe could not read the video yet (${error.message || 'unknown error'}). It may still be recording or exporting.`); }
  if (!details.hasVideo) throw permanent('This file has no video stream.');
  const sha256 = await vm.fullHash(file, { signal: ctx.signal, onProgress: v => ctx.progress(0.05 + v * 0.9, `Fingerprinting the whole file: ${Math.round(v * 100)}%`) });
  const after = await fs.stat(file);
  if (after.size !== stat.size || after.mtimeMs !== stat.mtimeMs) throw retryable('The file changed while it was read. It will be checked again.');
  Object.assign(m, { probe: details, sha256, size: after.size, mtimeMs: after.mtimeMs, playable: ff.browserPlayable(details, file), readyAt: Date.now(), status: 'ready' });
  const twin = ctx.findMedia(x => x.id !== m.id && x.sha256 === sha256 && x.status !== 'missing');
  if (twin) { m.status = 'duplicate'; m.duplicateOf = twin.id; return { message: `${m.name} is the same video as ${twin.name}; it was not processed again.` }; }
  const queued = ctx.job.params?.profile ? ctx.queueProfile(m, ctx.job.params.profile) : null;
  return { message: `Read ${m.name}: ${Math.round(details.duration / 60)} min, ${details.width}x${details.height}${details.hasAudio ? '' : ', no audio'}.${queued ? ` ${queued}` : ''}` };
}

// ---------- transcribe: Faster Whisper, then SRT/VTT subtitles and transcript chapters ----------
async function transcribe(ctx) {
  const m = ctx.media;
  if (!m.probe?.hasAudio) throw permanent('This video has no audio track to transcribe.');
  need(ctx, 'python');
  if (!has(ctx, 'fasterWhisper')) throw blocked('Faster Whisper is not installed in the Video Manager Python. See Settings → Dependencies.', { deps: true });
  const { file } = await ctx.source();
  const w = ctx.settings.whisper;
  const output = ctx.dataFile('transcript.json');
  ctx.progress(0, `Loading Faster Whisper ${w.model}`);
  const result = await ctx.worker({ command: 'transcribe', input: file, output, model: w.model, device: w.device, computeType: w.computeType, language: w.language || null,
    beam: w.beam, vad: w.vad, threads: ctx.threads, modelDir: ctx.modelDir, allowDownload: w.allowDownload, cpuFallback: w.cpuFallback });
  const transcript = await readJson(output);
  if (!transcript?.segments) throw fail('The transcript file was not written.');
  const list = ai.cues(transcript.segments);
  const out = await ctx.outDir(), base = vm.safeName(m.name);
  const srt = path.join(out, `${base}.srt`), vtt = path.join(out, `${base}.vtt`);
  await writeAtomic(srt, ai.toSrt(list)); await writeAtomic(vtt, ai.toVtt(list));
  await ctx.addArtifact('subtitles-srt', srt, { language: transcript.language, cues: list.length }, { replaceKind: true });
  await ctx.addArtifact('subtitles-vtt', vtt, { language: transcript.language, cues: list.length }, { replaceKind: true });
  m.summary.transcript = { at: Date.now(), segments: transcript.segments.length, words: ai.plainText(transcript.segments).split(' ').filter(Boolean).length, language: transcript.language, model: transcript.model, device: result.device, computeType: result.computeType };
  if (!m.chapters?.length || m.chaptersSource === 'transcript') { m.chapters = ai.transcriptChapters(transcript.segments, m.probe.duration); m.chaptersSource = 'transcript'; }
  return { message: `Transcribed ${m.name} on the ${String(result.device).toUpperCase()} (${transcript.segments.length} segments, language ${transcript.language}). Subtitles saved.` };
}
async function loadTranscript(ctx) {
  const t = await readJson(ctx.dataFile('transcript.json'));
  if (!t?.segments?.length) throw permanent('Transcribe this video first: there is no transcript yet, or nothing was said.');
  return t;
}

// ---------- AI: titles/description/chapters and meeting minutes (Ollama, opt-in) ----------
function aiReady(ctx) {
  const o = ctx.settings.ollama;
  if (!o.enabled) throw blocked('Local AI is off. Turn on Ollama on Video Manager → AI models (Ollama must already be running).');
  return o;
}
async function metadata(ctx) {
  const o = aiReady(ctx), m = ctx.media, t = await loadTranscript(ctx);
  const result = await ctx.ai.metadata({ model: o.model, numCtx: o.numCtx, threads: ctx.threads, segments: t.segments, duration: m.probe.duration, name: m.name, kind: ctx.profile?.id === 'gaming' ? 'gaming video' : 'video', signal: ctx.signal, onProgress: (v, msg) => ctx.progress(v, msg) });
  await writeJson(ctx.dataFile('metadata.json'), { ...result, model: o.model, at: Date.now() });
  m.suggestions = { ...result, model: o.model, at: Date.now() };
  if (result.chapters.length) { m.aiChapters = result.chapters; }
  return { message: `AI suggestions ready for ${m.name}: ${result.titles.length} title${result.titles.length === 1 ? '' : 's'}${result.chapters.length ? `, ${result.chapters.length} chapters` : ''}. Review them in Uploader.` };
}
async function meeting(ctx) {
  const o = aiReady(ctx), m = ctx.media, t = await loadTranscript(ctx);
  const result = await ctx.ai.meeting({ model: o.model, numCtx: o.numCtx, threads: ctx.threads, segments: t.segments, signal: ctx.signal, onProgress: (v, msg) => ctx.progress(v, msg) });
  await writeJson(ctx.dataFile('meeting.json'), { ...result, model: o.model, at: Date.now() });
  const notes = path.join(await ctx.outDir(), `${vm.safeName(m.name)} - meeting notes.md`);
  await writeAtomic(notes, ai.meetingMarkdown(m.name, result));
  await ctx.addArtifact('meeting-notes', notes, { decisions: result.decisions.length, actions: result.actionItems.length }, { replaceKind: true });
  m.summary.meeting = { at: Date.now(), decisions: result.decisions.length, actions: result.actionItems.length, dropped: result.dropped.length, model: o.model };
  return { message: `Meeting summary ready: ${result.decisions.length} decisions, ${result.actionItems.length} action items${result.dropped.length ? ` (${result.dropped.length} AI items dropped: no matching quote in the transcript)` : ''}.` };
}

// ---------- analysis passes ----------
function mergeCuts(m, kind, proposed) {
  const decided = (m.cuts || []).filter(c => c.decision !== 'pending' || c.kind !== kind);
  const overlaps = c => decided.some(d => d.kind === kind && c.start < d.end && d.start < c.end);
  m.cuts = [...decided, ...proposed.filter(c => !overlaps(c)).map(c => ({ id: crypto.randomBytes(6).toString('hex'), decision: 'pending', ...c }))].sort((a, b) => a.start - b.start);
}
async function silence(ctx) {
  const m = ctx.media, duration = sourceDuration(ctx.media);
  if (!m.probe.hasAudio) throw permanent('This video has no audio, so silences cannot be measured.');
  const { file } = await ctx.source();
  const s = ctx.profile.silence;
  const lines = [];
  await ffmpegPass(ctx, ff.silenceArgs(file, s), { duration, label: 'Listening for long silences', collect: line => { if (/silence_(start|end)/.test(line)) { lines.push(line); return true; } return false; } });
  const found = ff.parseSilence(lines.join('\n'), duration);
  const cuts = ff.silenceCuts(found, { padding: s.padding, minCut: Math.max(0.5, s.minSeconds - 2 * s.padding), duration });
  await writeJson(ctx.dataFile('silence.json'), { at: Date.now(), settings: s, silences: found });
  mergeCuts(m, 'silence', cuts);
  m.summary.silence = { at: Date.now(), count: cuts.length, seconds: Math.round(cuts.reduce((n, c) => n + c.end - c.start, 0)) };
  return { message: `Found ${cuts.length} long silence${cuts.length === 1 ? '' : 's'} (${m.summary.silence.seconds} s) in ${m.name}. They wait for your approval in Editor.` };
}
async function levels(ctx) {
  const m = ctx.media, duration = sourceDuration(m);
  if (!m.probe.hasAudio) { await writeJson(ctx.dataFile('levels.json'), { at: Date.now(), series: [] }); return { message: 'No audio: loudness was not measured.' }; }
  const { file } = await ctx.source();
  const lines = [];
  await ffmpegPass(ctx, ff.levelsArgs(file), { duration, label: 'Measuring loudness over time', collect: line => { if (line.includes('TARGET:')) { lines.push(line); return true; } return false; } });
  const series = ff.parseLevels(lines);
  await writeJson(ctx.dataFile('levels.json'), { at: Date.now(), series });
  m.summary.levels = { at: Date.now(), points: series.length };
  return { message: `Measured loudness across ${m.name}.` };
}
async function scenes(ctx) {
  const m = ctx.media, duration = sourceDuration(m);
  need(ctx, 'python');
  if (!has(ctx, 'scenedetect') || !has(ctx, 'opencv')) throw blocked('PySceneDetect and OpenCV are not installed in the Video Manager Python. See Settings → Dependencies.', { deps: true });
  const { file } = await ctx.source();
  const output = ctx.dataFile('scenes.json');
  await ctx.worker({ command: 'scenes', input: file, output, duration, ffmpeg: need(ctx, 'ffmpeg'), threshold: ctx.profile.scenes.threshold, frameSkip: ctx.profile.scenes.frameSkip });
  const data = await readJson(output);
  if (!data?.scenes) throw fail('The scene file was not written.');
  const cuts = data.scenes.filter(s => s.flags.length && s.end - s.start >= 2).map(s => {
    const top = s.flags.reduce((a, b) => (b.confidence > a.confidence ? b : a));
    return { kind: 'scene', start: s.start, end: s.end, confidence: top.confidence, reason: `Scene ${s.index + 1}: ${s.flags.map(f => f.reason).join('; ')}` };
  });
  mergeCuts(m, 'scene', cuts);
  m.summary.scenes = { at: Date.now(), count: data.scenes.length, flagged: cuts.length };
  return { message: `Scored ${data.scenes.length} scenes in ${m.name}; ${cuts.length} look unnecessary and wait for your review.` };
}

// ---------- highlights (heuristic) ----------
// Scores each second from loudness jumps, on-screen motion and how often the scene changes. These
// are signals, not recognition: the panel cannot tell a kill from a menu, so every candidate says
// why it scored and waits for you to pick it.
function scoreHighlights({ duration, levels = [], motion = [], sceneStarts = [], count = 8, clipSeconds = 20 }) {
  const seconds = Math.floor(duration);
  if (seconds < 5) return [];
  const loud = new Float32Array(seconds).fill(-70), move = new Float32Array(seconds);
  for (const [t, v] of levels) { const i = Math.floor(t); if (i < seconds) loud[i] = Math.max(loud[i], v); }
  for (const [t, v] of motion) { const i = Math.floor(t); if (i < seconds) move[i] = Math.max(move[i], v); }
  const sortedLoud = [...loud].filter(v => v > -70).sort((a, b) => a - b), median = sortedLoud[Math.floor(sortedLoud.length / 2)] ?? -70;
  // Motion counts only above the video's own typical level, so steady gameplay movement is not a highlight.
  const sortedMove = [...move].sort((a, b) => a - b), moveMedian = sortedMove[Math.floor(sortedMove.length / 2)] || 0;
  const moveSpread = Math.max(1e-6, (sortedMove[Math.floor(sortedMove.length * 0.95)] || 0) - moveMedian);
  const cutsNear = i => sceneStarts.filter(t => Math.abs(t - i) <= 5).length;
  const scored = [];
  for (let i = 0; i < seconds; i++) {
    const l = levels.length ? Math.max(0, Math.min(1, (loud[i] - median) / 15)) : 0;
    const mo = motion.length ? Math.max(0, Math.min(1, (move[i] - moveMedian) / (2 * moveSpread))) : 0;
    const c = Math.min(1, cutsNear(i) / 4);
    const weights = levels.length && motion.length ? [0.5, 0.3, 0.2] : levels.length ? [0.75, 0, 0.25] : [0, 0.6, 0.4];
    scored.push({ i, score: weights[0] * l + weights[1] * mo + weights[2] * c, l, mo, c, db: loud[i] - median });
  }
  const picks = [];
  for (const s of [...scored].sort((a, b) => b.score - a.score)) {
    if (picks.length >= count || s.score < 0.2) break;
    const start = Math.max(0, Math.round(s.i - clipSeconds * 0.6)), end = Math.min(duration, start + clipSeconds);
    if (picks.some(p => start < p.end && p.start < end)) continue;
    const reasons = [];
    if (s.l >= 0.3) reasons.push(`audio ${Math.round(s.db)} dB louder than usual`);
    if (s.mo >= 0.5) reasons.push('lots of on-screen movement');
    if (s.c >= 0.5) reasons.push(`${cutsNear(s.i)} scene changes within 5 s`);
    picks.push({ id: crypto.randomBytes(6).toString('hex'), start, end: ff.round(end, 2), peak: s.i, score: ff.round(s.score, 2), confidence: s.score >= 0.7 ? 'strong signal' : s.score >= 0.45 ? 'possible' : 'weak signal', reasons: reasons.length ? reasons : ['above-average activity'], selected: false });
  }
  return picks.sort((a, b) => a.start - b.start);
}
async function highlights(ctx) {
  const m = ctx.media, duration = sourceDuration(m);
  const lv = await readJson(ctx.dataFile('levels.json')), sc = await readJson(ctx.dataFile('scenes.json'));
  if (!lv && !sc) throw permanent('Measure loudness and score scenes first (the Gaming profile does both).');
  const h = ctx.profile.highlights;
  const list = scoreHighlights({ duration, levels: lv?.series || [], motion: sc?.motion || [], sceneStarts: (sc?.scenes || []).map(s => s.start).filter(t => t > 0), count: h.count, clipSeconds: h.clipSeconds });
  const kept = (m.highlights || []).filter(x => x.selected || x.manual);
  m.highlights = [...kept, ...list.filter(c => !kept.some(k => c.start < k.end && k.start < c.end))].sort((a, b) => a.start - b.start);
  m.summary.highlights = { at: Date.now(), count: list.length, signals: [lv?.series?.length ? 'audio' : null, sc?.motion?.length ? 'motion' : null, sc?.scenes?.length ? 'scene changes' : null].filter(Boolean) };
  return { message: `Found ${list.length} highlight candidate${list.length === 1 ? '' : 's'} in ${m.name} from ${m.summary.highlights.signals.join(', ') || 'no signals'}. Pick the ones to keep in Highlights.` };
}

// ---------- renders ----------
async function derivedSubtitles(ctx, artifact, ranges) {
  const transcript = await readJson(ctx.dataFile('transcript.json'));
  if (!transcript?.segments?.length) return;
  const list = ai.cues(ai.retimeSegments(transcript.segments, ranges));
  if (!list.length) return;
  const dir = path.dirname(artifact.path), base = path.basename(artifact.path, '.mp4');
  for (const [ext, content] of [['.srt', ai.toSrt(list)], ['.vtt', ai.toVtt(list)]]) {
    const file = await produce(dir, base, ext, tmp => fs.writeFile(tmp, content));
    await ctx.addArtifact(ext === '.srt' ? 'subtitles-srt' : 'subtitles-vtt', file, { forArtifactId: artifact.id, language: transcript.language, cues: list.length });
  }
}
async function loudnessFor(ctx, input, segments, audio, from, to, duration) {
  const a = ctx.audio;
  if (!a.normalize) return null;
  const target = ff.loudnormTarget(a);
  const lines = [];
  await ffmpegPass(ctx, ff.measureArgs({ input, segments, audio, target }), { duration, from, to, label: 'Measuring loudness (pass 1 of 2)', collect: line => { lines.push(line); return true; } });
  return ff.loudnormPass2(target, ff.parseLoudnorm(lines.join('\n')));
}
async function checkSpace(ctx, bytes) {
  const out = await ctx.outDir();
  try {
    const s = await fs.statfs(out);
    const free = s.bavail * s.bsize, need = bytes * 1.1 + ctx.settings.limits.minFreeGb * 1024 ** 3;
    if (free < need) throw blocked(`Not enough free space on the output drive: ${(free / 1024 ** 3).toFixed(1)} GB free, about ${(need / 1024 ** 3).toFixed(1)} GB needed (including the ${ctx.settings.limits.minFreeGb} GB you keep free).`);
  } catch (error) { if (error.blocked) throw error; }
  return out;
}
async function render(ctx) {
  const m = ctx.media, duration = sourceDuration(m), p = ctx.job.params || {};
  const { file, stat } = await ctx.source();
  // The cuts approved when the render was queued (so later edits in Editor need a new render).
  const approved = p.applyCuts === false ? [] : Array.isArray(p.cuts) ? p.cuts.map(([start, end]) => ({ start, end })) : (m.cuts || []).filter(c => c.decision === 'approved');
  const segments = approved.length ? ff.keepSegments(duration, approved) : null;
  const audio = m.probe.hasAudio ? ff.audioChain(ctx.audio) : [];
  if (!segments && !audio.length && !(ctx.audio.normalize && m.probe.hasAudio)) throw permanent('Nothing to change: approve some cuts in Editor, or turn on loudness normalisation or noise reduction.');
  if (segments && !segments.length) throw permanent('The approved cuts remove the whole video.');
  const out = await checkSpace(ctx, stat.size);
  const loud = m.probe.hasAudio ? await loudnessFor(ctx, file, segments, audio, 0, segments ? 0.2 : 0.4, duration) : null;
  const encoder = ctx.encoder();
  const kept = segments ? segments.reduce((n, s) => n + s.end - s.start, 0) : duration;
  const final = await produce(out, `${vm.safeName(m.name)} (edited)`, '.mp4', tmp => ffmpegPass(ctx,
    ff.renderArgs({ input: file, output: tmp, segments, fps: m.probe.fps, hasAudio: m.probe.hasAudio, audio, loudnorm: loud, encoder, threads: ctx.threads }),
    { duration: kept, from: loud ? (segments ? 0.2 : 0.4) : 0, to: 1, label: segments ? `Rendering with ${approved.length} cut${approved.length === 1 ? '' : 's'} (${encoder})` : 'Cleaning up the audio (video copied unchanged)' }));
  if (vm.sameFile(final, file)) throw permanent('Refusing to write over the original video.');
  const removed = Math.round(duration - kept);
  const artifact = await ctx.addArtifact('render', final, { cuts: approved.length, removedSeconds: removed, normalize: ctx.audio.normalize, target: ctx.audio.target, denoise: ctx.audio.denoise, encoder: segments ? encoder : 'copy', duration: kept });
  await derivedSubtitles(ctx, artifact, segments || [{ start: 0, end: duration }]);
  return { message: `Rendered ${path.basename(final)}${approved.length ? `: ${approved.length} cuts removed ${removed} s` : ''}${ctx.audio.normalize ? `, loudness ${ctx.audio.target} LUFS` : ''}${ctx.audio.denoise ? ', noise reduced' : ''}. The original is unchanged.` };
}
async function proxy(ctx) {
  const m = ctx.media, duration = sourceDuration(m);
  const { file } = await ctx.source();
  const out = path.join(await ctx.outDir(), 'previews');
  const final = await produce(out, `${vm.safeName(m.name)} (preview)`, '.mp4', tmp => ffmpegPass(ctx, ff.proxyArgs({ input: file, output: tmp, encoder: ctx.encoder(), threads: ctx.threads }), { duration, label: 'Making a browser preview' }));
  const artifact = await ctx.addArtifact('proxy', final, { duration }, { replaceKind: true });
  m.proxyId = artifact.id;
  return { message: `A browser preview of ${m.name} is ready.` };
}
async function reel(ctx) {
  const m = ctx.media, duration = sourceDuration(m);
  const clips = (ctx.job.params?.clips || []).filter(c => c.end > c.start && c.start >= 0 && c.end <= duration + 0.01);
  if (!clips.length) throw permanent('Select at least one highlight first.');
  const { file, stat } = await ctx.source();
  // Chronological, with overlapping clips merged so no moment plays twice.
  const segments = clips.map(c => ({ start: Math.max(0, c.start), end: Math.min(duration, c.end) })).sort((a, b) => a.start - b.start)
    .reduce((list, s) => { const last = list.at(-1); if (last && s.start <= last.end) last.end = Math.max(last.end, s.end); else list.push({ ...s }); return list; }, []);
  const total = segments.reduce((n, s) => n + s.end - s.start, 0);
  const out = await checkSpace(ctx, Math.min(stat.size, stat.size * total / duration * 2));
  const audio = m.probe.hasAudio ? ff.audioChain(ctx.audio) : [];
  const loud = m.probe.hasAudio ? await loudnessFor(ctx, file, segments, audio, 0, 0.2, duration) : null;
  const final = await produce(out, `${vm.safeName(m.name)} (highlights)`, '.mp4', tmp => ffmpegPass(ctx,
    ff.renderArgs({ input: file, output: tmp, segments, fps: m.probe.fps, hasAudio: m.probe.hasAudio, audio, loudnorm: loud, encoder: ctx.encoder(), threads: ctx.threads }),
    { duration: total, from: loud ? 0.2 : 0, label: `Rendering a ${Math.round(total)} s highlight reel from ${segments.length} clips` }));
  const artifact = await ctx.addArtifact('reel', final, { clips: segments.length, duration: total });
  await derivedSubtitles(ctx, artifact, segments);
  return { message: `Highlight reel ready: ${segments.length} clips, ${Math.round(total)} s.` };
}
async function short(ctx) {
  const m = ctx.media, duration = sourceDuration(m), p = ctx.job.params || {};
  const start = Math.max(0, Number(p.start)), end = Math.min(duration, Number(p.end));
  if (!(end - start >= 1)) throw permanent('A Short needs at least 1 second.');
  if (end - start > 180) throw permanent('YouTube Shorts can be at most 3 minutes (180 s).');
  const { file } = await ctx.source();
  let centerX = typeof p.crop === 'number' ? p.crop : 0.5, method = typeof p.crop === 'number' ? 'manual' : 'centre';
  const vertical = m.probe.height >= m.probe.width;
  if (p.crop === 'auto' && !vertical) {
    if (ctx.deps?.python?.ok && has(ctx, 'opencv')) {
      ctx.progress(0.02, 'Finding where people are in the frame (OpenCV)');
      try { const c = await ctx.worker({ command: 'crop', input: file, start, end }); centerX = c.centerX; method = c.method; }
      catch (error) { if (ctx.signal.aborted) throw error; ctx.log(`Face finding failed, using the centre: ${error.message}`); }
    } else ctx.log('OpenCV is not installed, so the crop stays centred.');
  }
  let subtitles = false;
  const dir = await ctx.dir();
  if (p.subtitles) {
    const t = await readJson(ctx.dataFile('transcript.json'));
    const list = t?.segments ? ai.cues(ai.retimeSegments(t.segments, [{ start, end }]), { maxChars: 32, maxSeconds: 3 }) : [];
    if (list.length) { await writeAtomic(path.join(dir, 'short.srt'), ai.toSrt(list)); subtitles = true; }
    else ctx.log('No transcript for this part, so the Short has no subtitles.');
  }
  const out = path.join(await ctx.outDir(), 'shorts');
  const final = await produce(out, `${vm.safeName(m.name)} short ${ai.clock(start).replace(/:/g, '-')}`, '.mp4', tmp => ffmpegPass(ctx,
    ff.shortArgs({ input: file, output: tmp, start, end, probe: m.probe, centerX, subtitles, hasAudio: m.probe.hasAudio, audio: m.probe.hasAudio && ctx.audio.normalize ? ['loudnorm=' + ff.loudnormTarget(ctx.audio)] : [], encoder: ctx.encoder(), threads: ctx.threads }),
    { duration: end - start, from: 0.05, cwd: dir, label: 'Rendering a vertical 1080x1920 Short' }));
  const artifact = await ctx.addArtifact('short', final, { start, end, duration: end - start, centerX, method, subtitles, vertical: true });
  await derivedSubtitles(ctx, artifact, [{ start, end }]);
  return { message: `Short ready (${Math.round(end - start)} s, fixed crop: ${method === 'faces' ? 'centred on detected faces' : method === 'detail' ? 'centred on the busiest area' : method === 'manual' ? 'your position' : 'centre'}).` };
}

// ---------- thumbnails ----------
async function thumbnails(ctx) {
  const m = ctx.media, duration = sourceDuration(m);
  const { file } = await ctx.source();
  const dir = await ctx.dir(), out = path.join(await ctx.outDir(), 'frames');
  await ctx.removeArtifacts('frame');
  let frames = [], method = 'evenly spaced (OpenCV not installed, frames not scored)';
  if (ctx.deps?.python?.ok && has(ctx, 'opencv')) {
    try { const r = await ctx.worker({ command: 'frames', input: file, duration, outputDir: dir, candidates: 36, keep: 6 }); frames = r.frames.map(f => ({ ...f, file: path.join(dir, f.file) })); method = 'scored by sharpness, colour, exposure and faces (OpenCV)'; }
    catch (error) { if (ctx.signal.aborted) throw error; ctx.log(`OpenCV frame scoring failed, using evenly spaced frames: ${error.message}`); }
  }
  if (!frames.length) {
    for (let i = 0; i < 6; i++) {
      const at = duration * (0.08 + 0.84 * i / 5), target = path.join(dir, `frame-${i + 1}.jpg`);
      const r = await ctx.exec(need(ctx, 'ffmpeg'), ff.frameArgs({ input: file, output: target, at }));
      if (r.code === 0) frames.push({ file: target, t: ff.round(at, 2), score: null });
      ctx.progress((i + 1) / 6, `Extracting frame ${i + 1} of 6`);
    }
  }
  if (!frames.length) throw fail('No frames could be extracted.', { retryable: true });
  await fs.mkdir(out, { recursive: true });
  for (const f of frames) {
    const final = await vm.uniquePath(out, `${vm.safeName(m.name)} ${ai.clock(f.t).replace(/:/g, '-')}`, '.jpg');
    await moveFile(f.file, final);
    await ctx.addArtifact('frame', final, { t: f.t, score: f.score, faces: f.faces ?? null });
  }
  return { message: `${frames.length} thumbnail frames from ${m.name}, ${method}.` };
}
const FONTS = ['C:\\Windows\\Fonts\\arialbd.ttf', 'C:\\Windows\\Fonts\\segoeuib.ttf', 'C:\\Windows\\Fonts\\arial.ttf'];
async function thumbnail(ctx) {
  const m = ctx.media, p = ctx.job.params || {};
  const frame = ctx.artifact(p.frameId);
  if (!frame || !['frame', 'thumbnail'].includes(frame.kind)) throw permanent('Choose a frame first.');
  const source = await ctx.artifactFile(frame);
  const dir = await ctx.dir();
  await fs.copyFile(source, path.join(dir, 'frame.jpg'));
  const overlay = p.overlay || {};
  if (overlay.text) {
    await fs.writeFile(path.join(dir, 'title.txt'), overlay.text, 'utf8');
    let font = null;
    for (const f of FONTS) { try { await fs.copyFile(f, path.join(dir, 'font.ttf')); font = f; break; } catch { } }
    if (!font) throw permanent('No usable font was found in C:\\Windows\\Fonts for the overlay text.');
  }
  const out = path.join(await ctx.outDir(), 'thumbnails');
  const final = await produce(out, `${vm.safeName(m.name)} thumbnail`, '.jpg', async tmp => {
    const r = await ctx.exec(need(ctx, 'ffmpeg'), ff.thumbnailArgs({ output: tmp, overlay }), { cwd: dir });
    if (r.code !== 0) throw fail(`FFmpeg could not render the thumbnail: ${r.stderrTail.slice(-2).join(' ').slice(0, 300)}`);
  });
  const size = (await fs.stat(final)).size;
  await ctx.addArtifact('thumbnail', final, { from: frame.id, t: frame.meta?.t ?? null, overlay, bytes: size });
  return { message: `Thumbnail ready (1280x720, ${Math.round(size / 1024)} KB).` };
}

module.exports = { RUNNERS: { probe, transcribe, metadata, meeting, silence, levels, scenes, highlights, render, proxy, reel, short, thumbnails, thumbnail }, scoreHighlights, mergeCuts, writeAtomic, writeJson, readJson, produce, fail, retryable, permanent, blocked };
