'use strict';
// Search every log: plain-text search across the logs the panel knows (projects.json logs plus the
// ones add-ons bring), newest lines first, with optional project and date filters. Only the newest
// 16 MB of each file is read, and every matching line is passed through redact() before it leaves.
const fs = require('node:fs/promises');
const { readRange } = require('./tail');
const { redact, classify } = require('./log-format');

const WINDOW = 16 * 1024 * 1024;
const MAX_RESULTS = 500;
const PER_LOG = 200;
const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
const fail = (status, message) => Object.assign(new Error(message), { status });

// The calendar day (YYYY-MM-DD) a log line was written, when the line says so. Understands ISO and
// MySQL dates, Apache error logs ([Tue Nov 03 12:00:00.1 2026]) and access logs (03/Nov/2026:12:00).
function lineDate(line) {
  let m = /\b(20\d\d)-(\d\d)-(\d\d)[T ]/.exec(line) || /^\[?(20\d\d)-(\d\d)-(\d\d)\b/.exec(line);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = /\[(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) (\w{3}) (\d\d?) [\d:.]+ (20\d\d)\]/.exec(line);
  if (m && MONTHS[m[1].toLowerCase()] !== undefined) return `${m[3]}-${String(MONTHS[m[1].toLowerCase()] + 1).padStart(2, '0')}-${m[2].padStart(2, '0')}`;
  m = /\[(\d\d)\/(\w{3})\/(20\d\d):/.exec(line);
  if (m && MONTHS[m[2].toLowerCase()] !== undefined) return `${m[3]}-${String(MONTHS[m[2].toLowerCase()] + 1).padStart(2, '0')}-${m[1]}`;
  m = /\b(\d\d?)\/(\d\d?)\/(20\d\d) \d\d?:\d\d/.exec(line);   // Rust: 11/03/2026 12:00:00
  if (m) return `${m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}`;
  return null;
}

class LogSearch {
  // logs(): [{ id, name, path, workspace, project }]
  constructor({ logs }) { this.logs = logs; }
  async list() {
    const list = await this.logs();
    return Promise.all(list.map(async l => { let size = null; try { size = (await fs.stat(l.path)).size; } catch { } return { id: l.id, name: l.name, workspace: l.workspace || '', project: l.project || '', exists: size !== null, size }; }));
  }
  async search({ q, logs: ids = [], workspace = '', from = '', to = '', level = '' } = {}) {
    const text = String(q ?? '').trim();
    if (text.length < 2 || text.length > 200) throw fail(400, 'Type 2 to 200 characters to search for.');
    for (const d of [from, to]) if (d && !/^\d{4}-\d{2}-\d{2}$/.test(d)) throw fail(400, 'Use dates like 2026-11-03.');
    const wanted = new Set((Array.isArray(ids) ? ids : []).map(String));
    const needle = text.toLowerCase();
    const all = await this.logs();
    const chosen = all.filter(l => (!wanted.size || wanted.has(l.id)) && (!workspace || l.workspace === workspace));
    const results = [], files = [];
    let truncated = false;
    for (const log of chosen) {
      const kindOf = log.classify || classify;
      let stat;
      try { stat = await fs.stat(log.path); } catch { files.push({ id: log.id, name: log.name, missing: true }); continue; }
      const start = Math.max(0, stat.size - WINDOW);
      const lines = (await readRange(log.path, start, stat.size - start)).toString('utf8').split(/\r?\n/);
      if (start > 0) lines.shift();   // the first line is probably cut in half
      let hits = 0;
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i];
        if (!line.toLowerCase().includes(needle)) continue;
        if (level && kindOf(line) !== level) continue;
        const date = lineDate(line);
        if ((from || to) && (!date || (from && date < from) || (to && date > to))) continue;
        hits++;
        // Up to 200 lines per log, so one busy log cannot crowd out the others.
        if (results.length < MAX_RESULTS && hits <= PER_LOG) results.push({ log: log.id, name: log.name, workspace: log.workspace || '', line: start === 0 ? i + 1 : null, date, kind: kindOf(line), text: redact(line).slice(0, 2000) });
        else truncated = true;
      }
      files.push({ id: log.id, name: log.name, hits, partial: start > 0 });
    }
    return { q: text, results, files, truncated, limit: MAX_RESULTS };
  }
}

module.exports = { LogSearch, lineDate };
