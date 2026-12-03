'use strict';
// Mysterium node log ("2026-01-07T11:00:05.889 DBG /source/... > message"). Debug lines and the
// netstack lines (a VPN user's destination refused or timed out) are traffic, not node health.
const MYST_IGNORED = /netstack-provider\/netstack\.go:\d+\s+> (Failed to create TCP endpoint|Failed to connect to local server|Access to private IPv4 subnet)/i;
function classifyMyst(line) {
  if (!line || !line.trim()) return 'blank';
  const level = / (DBG|INF|WRN|ERR|FTL|PNC) /.exec(line.slice(0, 40))?.[1];
  if (MYST_IGNORED.test(line)) return 'noise';
  if (/Application stop requested/i.test(line)) return 'warning';
  if (level === 'ERR' || level === 'FTL' || level === 'PNC') return 'error';
  if (level === 'WRN') return 'warning';
  if (/Starting Mysterium Node|Mysterium node started!|API started on|UI starting on/i.test(line)) return 'load';
  return level === 'DBG' ? 'noise' : 'normal';
}

module.exports = { classifyMyst };
