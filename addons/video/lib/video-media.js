'use strict';
// Video Manager file helpers: which files count as videos, safe paths, finished-file checks,
// fingerprints for duplicate detection, and Range streaming for in-browser previews.
// The browser only ever sends a media or artifact ID; these helpers check every resolved path.
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { pipeline } = require('node:stream/promises');

const VIDEO_EXTENSIONS = new Set(['.mp4', '.mkv', '.mov', '.avi', '.webm', '.m4v', '.flv', '.ts', '.mts', '.m2ts', '.wmv']);
const PARTIAL = /\.(part|partial|crdownload|download|tmp|temp|!ut|opdownload)$/i;
const MIME = Object.freeze({
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm', '.mkv': 'video/x-matroska',
  '.avi': 'video/x-msvideo', '.flv': 'video/x-flv', '.ts': 'video/mp2t', '.mts': 'video/mp2t', '.m2ts': 'video/mp2t', '.wmv': 'video/x-ms-wmv',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png',
  '.srt': 'text/plain; charset=utf-8', '.vtt': 'text/vtt; charset=utf-8', '.md': 'text/markdown; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.m4a': 'audio/mp4', '.wav': 'audio/wav'
});
const DEVICE = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$)(\..*)?$/i;
const fail = (status, message) => Object.assign(new Error(message), { status });

function isVideoName(name) { return VIDEO_EXTENSIONS.has(path.extname(String(name)).toLowerCase()) && !PARTIAL.test(String(name)); }
function mimeFor(file) { return MIME[path.extname(String(file)).toLowerCase()] || 'application/octet-stream'; }

// Why a Windows path is not acceptable, or null. Only plain drive paths are allowed: no UNC or device
// namespaces (\\server, \\?\, \\.\), no alternate data streams, device names, or trailing dots/spaces.
function unsafePath(value) {
  if (typeof value !== 'string' || !value || value.length > 1024) return 'not a path';
  if (/[\u0000-\u001f<>"|?*]/.test(value)) return 'contains characters Windows paths cannot use';
  if (/^[\\/]{2}/.test(value)) return 'network and device paths are not allowed';
  if (!/^[A-Za-z]:[\\/]/.test(value)) return 'must be a full drive path such as D:\\Videos';
  if (value.slice(2).includes(':')) return 'alternate data streams are not allowed';
  for (const part of value.slice(3).split(/[\\/]+/).filter(Boolean)) {
    if (part === '.' || part === '..') return 'relative segments are not allowed';
    if (/[. ]$/.test(part)) return 'folder and file names cannot end with a dot or space';
    if (DEVICE.test(part)) return 'device names are not allowed';
  }
  return null;
}

const norm = p => process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p);
// True when target is root itself or somewhere below it.
function inside(root, target) {
  const rel = path.relative(norm(root), norm(target));
  return rel === '' || (!!rel && !rel.startsWith('..') && !path.isAbsolute(rel));
}
function sameFile(a, b) { return norm(a) === norm(b); }

// Resolve symlinks and junctions, then require the real file to sit inside one of the real roots.
async function containedFile(target, roots) {
  const reason = unsafePath(target);
  if (reason) throw fail(403, `That file path is not allowed (${reason}).`);
  let real;
  try { real = await fsp.realpath(target); } catch { throw fail(404, 'That file is no longer on this computer.'); }
  if (unsafePath(real)) throw fail(403, 'That file path is not allowed.');
  for (const root of roots.filter(Boolean)) {
    let realRoot;
    try { realRoot = await fsp.realpath(root); } catch { continue; }
    if (inside(realRoot, real)) {
      const stat = await fsp.stat(real);
      if (!stat.isFile()) throw fail(404, 'That is not a file.');
      return { file: real, stat };
    }
  }
  throw fail(403, 'That file is outside the Video Manager folders.');
}

// Single byte range per RFC 9110. Returns null (no Range header: send everything), { start, end },
// or 'invalid' (answer 416). Multiple ranges are refused rather than served as multipart.
function parseRange(header, size) {
  if (header == null || header === '') return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(header).trim());
  if (!m || (m[1] === '' && m[2] === '') || size <= 0) return 'invalid';
  let start, end;
  if (m[1] === '') {   // suffix: the last N bytes
    const n = Number(m[2]);
    if (!Number.isSafeInteger(n) || n <= 0) return 'invalid';
    start = Math.max(0, size - n); end = size - 1;
  } else {
    start = Number(m[1]); end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start >= size || end < start) return 'invalid';
  }
  return { start, end };
}

// Streams a checked file with Range support. The read stream is destroyed when the browser goes away.
async function streamFile(req, res, file, stat, { mime = mimeFor(file), download = null } = {}) {
  const range = parseRange(req.headers.range, stat.size);
  const headers = { 'Content-Type': mime, 'Accept-Ranges': 'bytes', 'Cross-Origin-Resource-Policy': 'same-origin', 'Cache-Control': 'no-store' };
  if (download) headers['Content-Disposition'] = `attachment; filename="${String(download).replace(/[^\w .-]/g, '_')}"`;
  if (range === 'invalid') { res.writeHead(416, { ...headers, 'Content-Range': `bytes */${stat.size}` }); return res.end(); }
  const start = range ? range.start : 0, end = range ? range.end : stat.size - 1;
  res.writeHead(range ? 206 : 200, { ...headers, 'Content-Length': String(stat.size ? end - start + 1 : 0), ...(range ? { 'Content-Range': `bytes ${start}-${end}/${stat.size}` } : {}) });
  if (req.method === 'HEAD' || !stat.size) return res.end();
  const stream = fs.createReadStream(file, { start, end, highWaterMark: 256 * 1024 });
  res.on('close', () => stream.destroy());
  try { await pipeline(stream, res); } catch { stream.destroy(); }
}

// Quick fingerprint: size plus SHA-256 of three 1 MiB samples (start, middle, end). Cheap even for
// 50 GB recordings and stable across renames and moves, so the same video is not queued twice.
async function quickFingerprint(file, size) {
  const hash = crypto.createHash('sha256').update(`size:${size}\n`);
  const handle = await fsp.open(file, 'r');
  try {
    const sample = 1024 * 1024;
    for (const at of [...new Set([0, Math.max(0, Math.floor(size / 2) - sample / 2), Math.max(0, size - sample)])]) {
      const buffer = Buffer.alloc(Math.min(sample, size));
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, at);
      hash.update(buffer.subarray(0, bytesRead));
    }
  } finally { await handle.close(); }
  return `q1:${hash.digest('hex')}`;
}

// Full streaming SHA-256 (read-only), for upload duplicate checks. Reports progress and can be aborted.
async function fullHash(file, { signal, onProgress } = {}) {
  if (signal?.aborted) throw signal.reason || Object.assign(new Error('Stopped.'), { name: 'AbortError' });
  const stat = await fsp.stat(file);
  const hash = crypto.createHash('sha256');
  let done = 0, last = 0;
  const stream = fs.createReadStream(file, { highWaterMark: 4 * 1024 * 1024 });
  const abort = () => stream.destroy(Object.assign(new Error('Stopped.'), { name: 'AbortError' }));
  signal?.addEventListener('abort', abort, { once: true });
  try {
    for await (const chunk of stream) {
      hash.update(chunk); done += chunk.length;
      if (onProgress && Date.now() - last > 500) { last = Date.now(); onProgress(stat.size ? done / stat.size : 1); }
    }
  } finally { signal?.removeEventListener('abort', abort); }
  return `sha256:${hash.digest('hex')}`;
}

// Resolve existing junctions even when the final directory has not been created yet.
async function realDirectory(dir) {
  let at = path.resolve(dir);
  const parts = [];
  while (true) {
    try { return path.join(await fsp.realpath(at), ...parts); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      const parent = path.dirname(at);
      if (parent === at) throw error;
      parts.unshift(path.basename(at)); at = parent;
    }
  }
}

// Is another program still writing the file? Opening for write fails with EBUSY on Windows while a
// recorder or exporter holds it without write sharing. This opens and closes the handle without
// writing anything. Read-only files cannot be tested this way and rely on the size and time checks.
async function writerHolds(file, stat) {
  if (!(stat.mode & 0o200)) return false;
  let handle;
  try { handle = await fsp.open(file, 'r+'); return false; }
  catch (error) { return ['EBUSY', 'EPERM', 'EACCES'].includes(error.code); }
  finally { await handle?.close().catch(() => { }); }
}

// Updates the finished-file tracker for one file. A file is "settled" only after its size and
// modified time stayed the same for `stableMs` across at least two scans and no writer holds it.
// Windows gives no guarantee that a program has finished, so this is a careful heuristic; the video
// must also open cleanly in ffprobe before any processing starts.
function trackStability(previous, stat, now, stableMs) {
  const same = previous && previous.size === stat.size && previous.mtimeMs === stat.mtimeMs;
  const since = same ? previous.since : now;
  const checks = same ? (previous.checks || 1) + 1 : 1;
  return { size: stat.size, mtimeMs: stat.mtimeMs, since, checks, settled: checks >= 2 && now - since >= stableMs && stat.size > 0 };
}

// Safe file and folder names for derived artifacts.
function safeName(value, fallback = 'video') {
  const cleaned = String(value || '').normalize('NFKC').replace(/\.[^.]{1,5}$/, '').replace(/[^\p{L}\p{N} _()-]+/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 60).replace(/[. ]+$/, '');
  return cleaned && !DEVICE.test(cleaned) ? cleaned : fallback;
}

// A file name in dir that does not exist yet: "name.mp4", then "name (2).mp4", ...
async function uniquePath(dir, base, ext) {
  for (let i = 1; i < 1000; i++) {
    const candidate = path.join(dir, `${base}${i === 1 ? '' : ` (${i})`}${ext}`);
    try { await fsp.access(candidate); } catch { return candidate; }
  }
  throw fail(500, 'Could not find a free output file name.');
}

module.exports = { VIDEO_EXTENSIONS, isVideoName, mimeFor, unsafePath, inside, sameFile, containedFile, parseRange, streamFile, quickFingerprint, fullHash, realDirectory, writerHolds, trackStability, safeName, uniquePath };
