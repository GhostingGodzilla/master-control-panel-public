'use strict';
// Reads a growing log file by byte position. The browser keeps the position, so the server holds
// no per-viewer state. Only complete lines are returned; a half-written line waits for the next poll.
const fs = require('node:fs/promises');
const INITIAL_BYTES = 512 * 1024;
const MAX_BYTES = 1024 * 1024;

async function readRange(file, start, length) {
  const handle = await fs.open(file, 'r');
  try {
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, start);
    return buffer.subarray(0, bytesRead);
  } finally { await handle.close(); }
}

function completeLines(buffer) {
  const end = buffer.lastIndexOf(0x0a);
  if (end < 0) return { lines: [], used: 0 };
  return { lines: buffer.subarray(0, end).toString('utf8').split(/\r*\n/).map(line => line.replace(/\r+$/, '')), used: end + 1 };   // Rust writes \r\r\n
}

// pos < 0 (or missing) means "start": the last initialLines lines and the current end position.
async function tail(file, pos, initialLines = 300) {
  let stat;
  try { stat = await fs.stat(file); } catch { return { missing: true, pos: 0, lines: [], size: 0 }; }
  const size = stat.size;
  if (!Number.isFinite(pos) || pos < 0) {
    const start = Math.max(0, size - INITIAL_BYTES);
    const chunk = await readRange(file, start, size - start);
    let { lines, used } = completeLines(chunk);
    if (start > 0) lines = lines.slice(1);
    return { pos: start + used, lines: lines.slice(-initialLines), size, start: true };
  }
  let reset = false;
  if (size < pos) { pos = 0; reset = true; }   // rotated or rewritten (Rust rewrites its log on every start)
  if (size === pos) return { pos, lines: [], size, reset };
  const chunk = await readRange(file, pos, Math.min(MAX_BYTES, size - pos));
  const { lines, used } = completeLines(chunk);
  if (!used && chunk.length >= MAX_BYTES) return { pos: pos + chunk.length, lines: [chunk.toString('utf8')], size, reset, more: true };   // one giant line
  return { pos: pos + used, lines, size, reset, more: pos + used < size };
}
module.exports = { tail, readRange };
