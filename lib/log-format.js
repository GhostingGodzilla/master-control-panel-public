'use strict';
// Colours for log lines (errors, warnings, startup), and redact(), which removes secrets from a log
// excerpt before it leaves the panel. Add-ons with their own log format classify their lines themselves.
const ERROR = /(exception|fatal|assert|stack trace|missingfieldexception|nullreference|failed to|failed compiling|\[CS\d{4}\]|error)/i;

// For searching any log: returns blank, error, warning or normal.
function classify(line) {
  if (!line || !line.trim()) return 'blank';
  if (ERROR.test(line)) return 'error';
  return /(warning|warn)/i.test(line) ? 'warning' : 'normal';
}

// For the live log viewer (Apache, MySQL, Node): stricter, so a request for error.php is not an error.
function classifyGeneric(line) {
  if (!line || !line.trim()) return 'blank';
  if (/\b(error|fatal|exception|crit|emerg|alert)\b|\[(error|crit)\]|\bERR!/i.test(line)) return 'error';
  if (/\b(warn|warning|notice)\b|\[warn\]/i.test(line)) return 'warning';
  if (/\b(listening|started|ready for connections|resuming normal operations)\b/i.test(line)) return 'load';
  return 'normal';
}

// Strips secrets before a log excerpt leaves the panel (same rules as the desktop error report).
function redact(line) {
  return String(line)
    .replace(/(rcon\.password\s+)(?:"[^"]*"|\S+)/gi, '$1[REDACTED]')
    .replace(/(BF_RCON_PASSWORD(?:_[A-Z0-9_]+)?\s*[:=]\s*)\S+/gi, '$1[REDACTED]')
    .replace(/(\b(?:password|secret|token|api[_-]?key)\b\s*[:=]\s*)\S+/gi, '$1[REDACTED]')
    .replace(/\bglpat-[A-Za-z0-9_-]+\b/g, '[REDACTED]')
    // Google OAuth (Video Manager): access and refresh tokens, client secrets, codes and upload sessions.
    .replace(/\bya29\.[A-Za-z0-9._-]+/g, '[REDACTED]')
    .replace(/\b1\/\/[A-Za-z0-9._-]{20,}/g, '[REDACTED]')
    .replace(/\bGOCSPX-[A-Za-z0-9_-]+/g, '[REDACTED]')
    .replace(/("?(?:access_token|refresh_token|id_token|client_secret|code_verifier)"?\s*[:=]\s*)("[^"]*"|[^\s&,}]+)/gi, '$1[REDACTED]')
    .replace(/([?&](?:code|upload_id|access_token|refresh_token|client_secret)=)[^&\s"']+/gi, '$1[REDACTED]');
}

module.exports = { classify, classifyGeneric, redact };
