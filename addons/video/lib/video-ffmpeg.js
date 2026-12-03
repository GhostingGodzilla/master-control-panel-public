'use strict';
// FFmpeg, ffprobe and Python for the Video Manager: where to find them, the exact arguments each
// processing step uses, and parsers for what they print. Everything here builds argument arrays for
// spawn (no shell). Paths are never pasted into filter strings: files a filter must read (subtitles,
// overlay text, fonts) are copied into the job folder under fixed names and read relative to cwd.
const fs = require('node:fs/promises');
const path = require('node:path');

const fmtTime = s => Number(Math.max(0, s)).toFixed(3);
const exists = async file => { try { return (await fs.stat(file)).isFile(); } catch { return false; } };

// Candidate locations, most specific first. config.video.ffmpeg / ffprobe / python in projects.json
// always win. The Microsoft Store "python.exe" alias in WindowsApps is not a real Python.
async function candidates(kind, { config = {}, dataDir, env = process.env, where }) {
  const list = [];
  const add = p => { if (p && !list.some(x => x.toLowerCase() === p.toLowerCase())) list.push(p); };
  const local = env.LOCALAPPDATA || '';
  if (kind === 'python') {
    add(config.python);
    add(path.join(dataDir, 'video', 'venv', 'Scripts', 'python.exe'));
    for (const base of [path.join(local, 'Programs', 'Python'), 'C:\\Program Files', 'C:\\']) {
      try { for (const name of (await fs.readdir(base)).filter(n => /^Python3\d+$/i.test(n)).sort().reverse()) add(path.join(base, name, 'python.exe')); } catch { }
    }
  } else {
    add(config[kind]);
    if (config.ffmpeg && kind === 'ffprobe') add(path.join(path.dirname(config.ffmpeg), 'ffprobe.exe'));
    add(path.join(local, 'Microsoft', 'WinGet', 'Links', `${kind}.exe`));
    try {
      const packages = path.join(local, 'Microsoft', 'WinGet', 'Packages');
      for (const pkg of (await fs.readdir(packages)).filter(n => /ffmpeg/i.test(n))) {
        for (const inner of await fs.readdir(path.join(packages, pkg)).catch(() => [])) add(path.join(packages, pkg, inner, 'bin', `${kind}.exe`));
        add(path.join(packages, pkg, 'bin', `${kind}.exe`));
      }
    } catch { }
    for (const dir of ['C:\\ffmpeg\\bin', 'C:\\Program Files\\ffmpeg\\bin', 'C:\\ProgramData\\chocolatey\\bin', path.join(env.USERPROFILE || '', 'scoop', 'shims')]) add(path.join(dir, `${kind}.exe`));
  }
  if (where) for (const p of await where(kind === 'python' ? 'python' : kind)) if (!/\\WindowsApps\\/i.test(p)) add(p);
  const found = [];
  for (const p of list) if (await exists(p)) found.push(p);
  return found;
}

// ---------- ffprobe ----------
const probeArgs = file => ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file];
function ratio(value) { const [a, b] = String(value || '').split('/').map(Number); return a > 0 && b > 0 ? a / b : (a > 0 && !b ? a : 0); }
function parseProbe(text) {
  const data = JSON.parse(text);
  const video = (data.streams || []).find(s => s.codec_type === 'video' && s.disposition?.attached_pic !== 1);
  const audio = (data.streams || []).find(s => s.codec_type === 'audio');
  const duration = Number(data.format?.duration) || Number(video?.duration) || Number(audio?.duration) || 0;
  if (!duration || duration <= 0) throw new Error('The video has no readable duration yet (still being written, or damaged).');
  const rotation = Number(video?.tags?.rotate || video?.side_data_list?.find(s => s.rotation != null)?.rotation || 0);
  let width = Number(video?.width) || 0, height = Number(video?.height) || 0;
  if (Math.abs(rotation) === 90 || Math.abs(rotation) === 270) [width, height] = [height, width];
  return {
    duration, width, height, rotation,
    fps: Math.round((ratio(video?.avg_frame_rate) || ratio(video?.r_frame_rate) || 0) * 1000) / 1000,
    vcodec: video?.codec_name || null, acodec: audio?.codec_name || null, hasVideo: Boolean(video), hasAudio: Boolean(audio),
    container: data.format?.format_name || null, bitRate: Number(data.format?.bit_rate) || null, pixFmt: video?.pix_fmt || null,
    audioChannels: Number(audio?.channels) || 0, sampleRate: Number(audio?.sample_rate) || 0
  };
}
// Browsers play H.264/VP9/AV1 video with AAC/Opus/MP3 audio in MP4 or WebM. Anything else needs a preview copy.
function browserPlayable(probe, file) {
  const ext = path.extname(file).toLowerCase();
  return ['.mp4', '.m4v', '.webm', '.mov'].includes(ext) && ['h264', 'vp9', 'av1', 'vp8'].includes(probe.vcodec) && (!probe.acodec || ['aac', 'opus', 'mp3', 'vorbis'].includes(probe.acodec));
}

// ---------- analysis passes (no output file) ----------
const base = ['-hide_banner', '-nostdin', '-nostats'];
function silenceArgs(file, { noiseDb = -35, minSeconds = 2 } = {}) {
  return [...base, '-loglevel', 'info', '-i', file, '-vn', '-sn', '-dn', '-af', `silencedetect=noise=${Number(noiseDb)}dB:d=${Number(minSeconds)}`, '-progress', 'pipe:1', '-f', 'null', '-'];
}
function parseSilence(text, duration) {
  const out = []; let start = null;
  for (const line of String(text).split(/\r?\n/)) {
    let m = /silence_start:\s*(-?[\d.]+)/.exec(line);
    if (m) { start = Math.max(0, Number(m[1])); continue; }
    m = /silence_end:\s*([\d.]+)/.exec(line);
    if (m && start != null) { out.push({ start, end: Number(m[1]) }); start = null; }
  }
  if (start != null && duration > start) out.push({ start, end: duration });
  return out.filter(s => s.end > s.start);
}
// Long silences become proposed cuts. A short pad of silence is kept at both ends so speech is not
// clipped. Confidence is a plain heuristic from length; every cut waits for your decision.
function silenceCuts(silences, { padding = 0.35, minCut = 1, duration = Infinity } = {}) {
  return silences.map(s => ({ start: s.start <= 0.05 ? 0 : s.start + padding, end: s.end >= duration - 0.05 ? duration : s.end - padding, length: s.end - s.start }))
    .filter(c => c.end - c.start >= minCut)
    .map(c => ({ kind: 'silence', start: round(c.start), end: round(c.end), confidence: round(Math.min(0.95, 0.55 + (c.length - 2) * 0.08), 2), reason: `${(c.length).toFixed(1)} s with no sound above the silence threshold` }));
}
function levelsArgs(file) { return [...base, '-loglevel', 'info', '-i', file, '-vn', '-sn', '-dn', '-af', 'ebur128=framelog=info', '-progress', 'pipe:1', '-f', 'null', '-']; }
// ebur128 prints the momentary loudness (400 ms window) every 100 ms. Keep one value per half second.
function parseLevels(lines, step = 0.5) {
  const series = []; let bucket = -1, peak = -Infinity;
  for (const line of lines) {
    const m = /\bt:\s*([\d.]+)\s+TARGET:.*?\bM:\s*(-?[\d.]+|-inf)/.exec(line);
    if (!m) continue;
    const t = Number(m[1]), value = m[2] === '-inf' ? -70 : Math.max(-70, Number(m[2]));
    const b = Math.floor(t / step);
    if (b !== bucket) { if (bucket >= 0) series.push([round(bucket * step, 2), round(peak, 1)]); bucket = b; peak = value; }
    else peak = Math.max(peak, value);
  }
  if (bucket >= 0) series.push([round(bucket * step, 2), round(peak, 1)]);
  return series;
}
// -progress pipe:1 prints key=value lines; out_time_us is how far the output has got.
function progressValue(line, duration) {
  const m = /^out_time_(?:us|ms)=(\d+)/.exec(line);
  return m && duration > 0 ? Math.min(0.999, Number(m[1]) / 1e6 / duration) : null;
}

// ---------- loudness (EBU R128, two passes) ----------
function audioChain({ denoise = false, denoiseStrength = 'medium' } = {}) {
  if (!denoise) return [];
  const nr = { light: 6, medium: 12, strong: 20 }[denoiseStrength] || 12;
  // Remove rumble below 80 Hz, then FFT noise reduction tracking the noise floor.
  return ['highpass=f=80', `afftdn=nr=${nr}:nf=-40:tn=1`];
}
const loudnormTarget = ({ target = -14, truePeak = -1.5, range = 11 } = {}) => `I=${Number(target)}:TP=${Number(truePeak)}:LRA=${Number(range)}`;
function parseLoudnorm(text) {
  const m = /\{\s*"input_i"[\s\S]*?\}/.exec(String(text));
  if (!m) throw new Error('FFmpeg did not report loudness measurements.');
  const j = JSON.parse(m[0]);
  for (const key of ['input_i', 'input_tp', 'input_lra', 'input_thresh', 'target_offset']) if (!Number.isFinite(Number(j[key]))) throw new Error('The audio is silent or too short to measure loudness.');
  return j;
}

// ---------- edits ----------
// The parts to keep: everything except the approved cuts, merged and sorted.
function keepSegments(duration, cuts, minKeep = 0.08) {
  const sorted = cuts.map(c => [Math.max(0, c.start), Math.min(duration, c.end)]).filter(([a, b]) => b > a).sort((a, b) => a[0] - b[0]);
  const merged = [];
  for (const [a, b] of sorted) { const last = merged.at(-1); if (last && a <= last[1]) last[1] = Math.max(last[1], b); else merged.push([a, b]); }
  const keep = []; let at = 0;
  for (const [a, b] of merged) { if (a - at >= minKeep) keep.push([at, a]); at = Math.max(at, b); }
  if (duration - at >= minKeep) keep.push([at, duration]);
  return keep.map(([a, b]) => ({ start: round(a), end: round(b) }));
}
const MAX_SEGMENTS = 400;
function selectExpr(segments) {
  if (segments.length > MAX_SEGMENTS) throw new Error(`That edit has ${segments.length} separate parts; the limit is ${MAX_SEGMENTS}. Reject some short cuts or raise the minimum silence length.`);
  return segments.map(s => `between(t,${fmtTime(s.start)},${fmtTime(s.end)})`).join('+');
}

function encoderArgs(encoder, { threads = 8, quality = 'high' } = {}) {
  if (encoder === 'h264_nvenc') return ['-c:v', 'h264_nvenc', '-preset', 'p5', '-tune', 'hq', '-rc', 'vbr', '-cq', quality === 'preview' ? '30' : '21', '-b:v', '0', '-pix_fmt', 'yuv420p'];
  return ['-c:v', 'libx264', '-preset', quality === 'preview' ? 'veryfast' : 'medium', '-crf', quality === 'preview' ? '28' : '20', '-pix_fmt', 'yuv420p', '-threads', String(threads)];
}
const audioOut = ['-c:a', 'aac', '-b:a', '192k', '-ar', '48000'];

// Rendered copy: approved cuts removed, optional noise reduction and loudness normalisation.
// segments: null keeps the whole video (the video stream is then copied without re-encoding).
function renderArgs({ input, output, segments, fps, hasAudio, audio = [], loudnorm = null, encoder, threads }) {
  const args = [...base, '-loglevel', 'warning', '-y', '-i', input];
  const afilters = [];
  const cutting = Array.isArray(segments);
  if (cutting) afilters.push(`aselect='${selectExpr(segments)}'`, 'asetpts=N/SR/TB');
  afilters.push(...audio);
  if (loudnorm) afilters.push(loudnorm);
  if (cutting) {
    args.push('-vf', `fps=${fps > 0 ? fps : 30},select='${selectExpr(segments)}',setpts=N/FRAME_RATE/TB`);
    args.push(...encoderArgs(encoder, { threads }));
  } else args.push('-c:v', 'copy');
  if (hasAudio) { if (afilters.length) args.push('-af', afilters.join(',')); args.push(...audioOut); } else args.push('-an');
  args.push('-map_metadata', '0', '-movflags', '+faststart', '-progress', 'pipe:1', output);
  return args;
}
// Pass 1 of loudness normalisation over exactly the audio the render will keep.
function measureArgs({ input, segments, audio = [], target }) {
  const filters = [];
  if (Array.isArray(segments)) filters.push(`aselect='${selectExpr(segments)}'`, 'asetpts=N/SR/TB');
  filters.push(...audio, `loudnorm=${target}:print_format=json`);
  return [...base, '-loglevel', 'info', '-i', input, '-vn', '-sn', '-dn', '-af', filters.join(','), '-progress', 'pipe:1', '-f', 'null', '-'];
}
function loudnormPass2(target, m) {
  return `loudnorm=${target}:measured_I=${m.input_i}:measured_TP=${m.input_tp}:measured_LRA=${m.input_lra}:measured_thresh=${m.input_thresh}:offset=${m.target_offset}:linear=true`;
}
function proxyArgs({ input, output, encoder, threads }) {
  return [...base, '-loglevel', 'warning', '-y', '-i', input, '-vf', "scale=-2:'min(720,ih)'", ...encoderArgs(encoder, { threads, quality: 'preview' }), '-c:a', 'aac', '-b:a', '128k', '-ac', '2', '-movflags', '+faststart', '-progress', 'pipe:1', output];
}

// A vertical 9:16 clip for YouTube Shorts. centerX (0..1) is where the crop window sits; burned-in
// subtitles come from "short.srt" in cwd. Vertical sources are scaled and padded instead of cropped.
function shortArgs({ input, output, start, end, probe, centerX = 0.5, subtitles = false, hasAudio, audio = [], encoder, threads }) {
  const vertical = probe.height >= probe.width;
  const cx = Math.max(0, Math.min(1, Number.isFinite(Number(centerX)) ? Number(centerX) : 0.5)).toFixed(4);
  const filters = vertical ? ['scale=1080:1920:force_original_aspect_ratio=decrease', 'pad=1080:1920:(ow-iw)/2:(oh-ih)/2:color=black']
    : [`crop=w='min(iw,ih*9/16)':h=ih:x='(iw-ow)*${cx}':y=0`, 'scale=1080:1920'];
  if (subtitles) filters.push("subtitles=short.srt:force_style='FontName=Arial,FontSize=13,PrimaryColour=&H00FFFFFF,OutlineColour=&H00000000,BorderStyle=1,Outline=2,Alignment=2,MarginV=70'");
  filters.push('setsar=1');
  const args = [...base, '-loglevel', 'warning', '-y', '-ss', fmtTime(start), '-t', fmtTime(end - start), '-i', input, '-vf', filters.join(','), ...encoderArgs(encoder, { threads })];
  if (hasAudio) { args.push(...audio.length ? ['-af', audio.join(',')] : [], ...audioOut); } else args.push('-an');
  args.push('-movflags', '+faststart', '-progress', 'pipe:1', output);
  return args;
}

// One frame as a 1280x720 JPEG (letterboxed when the source is not 16:9).
function frameArgs({ input, output, at, width = 1280, height = 720 }) {
  return [...base, '-loglevel', 'error', '-y', '-ss', fmtTime(at), '-i', input, '-frames:v', '1', '-vf', `scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:color=black`, '-q:v', '2', output];
}
// Thumbnail with a text overlay. Reads "frame.jpg", "title.txt" and "font.ttf" from cwd.
const OVERLAY = Object.freeze({
  position: { top: 'y=h*0.08', middle: 'y=(h-text_h)/2', bottom: 'y=h-text_h-h*0.08' },
  size: { small: 54, medium: 76, large: 100 },
  color: { white: 'white', yellow: '#FFE14D', cyan: '#7FE7FF', red: '#FF5A5A' }
});
function thumbnailArgs({ output, overlay }) {
  const o = overlay || {};
  const position = OVERLAY.position[o.position] || OVERLAY.position.bottom;
  const size = OVERLAY.size[o.size] || OVERLAY.size.medium;
  const color = OVERLAY.color[o.color] || OVERLAY.color.white;
  const filters = ['scale=1280:720:force_original_aspect_ratio=decrease', 'pad=1280:720:(ow-iw)/2:(oh-ih)/2:color=black'];
  if (o.text) filters.push(`drawtext=fontfile=font.ttf:textfile=title.txt:fontsize=${size}:fontcolor=${color}:x=(w-text_w)/2:${position}:borderw=${o.outline === false ? 0 : 5}:bordercolor=black${o.box ? ':box=1:boxcolor=black@0.55:boxborderw=18' : ''}:line_spacing=8:expansion=none`);
  return [...base, '-loglevel', 'error', '-y', '-i', 'frame.jpg', '-frames:v', '1', '-vf', filters.join(','), '-q:v', '3', output];
}

// Quick NVENC check: encodes 1 second of a generated test pattern to nowhere. Runs only on request.
const nvencTestArgs = () => [...base, '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30', '-t', '1', '-c:v', 'h264_nvenc', '-f', 'null', '-'];

function round(n, digits = 3) { const f = 10 ** digits; return Math.round(Number(n) * f) / f; }

module.exports = {
  candidates, probeArgs, parseProbe, browserPlayable, silenceArgs, parseSilence, silenceCuts, levelsArgs, parseLevels, progressValue,
  audioChain, loudnormTarget, parseLoudnorm, keepSegments, selectExpr, encoderArgs, renderArgs, measureArgs, loudnormPass2, proxyArgs,
  shortArgs, frameArgs, thumbnailArgs, OVERLAY, nvencTestArgs, round, MAX_SEGMENTS
};
