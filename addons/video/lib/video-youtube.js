'use strict';
// YouTube Data API v3 for the Video Manager: Google OAuth 2.0 for a Desktop app (loopback redirect,
// single-use state, PKCE S256) and resumable uploads.
//  - Scopes: youtube.upload covers videos.insert and thumbnails.set. youtube.force-ssl is requested
//    only when caption upload is turned on, because captions.insert does not accept youtube.upload.
//  - Every upload sends status.privacyStatus explicitly (unlisted unless you approved otherwise).
//    Leaving it out would make YouTube default to public. The answer is checked, never "fixed".
//  - The client secret, tokens and upload session URIs live only in the DPAPI vault.
const fsp = require('node:fs/promises');
const crypto = require('node:crypto');

const AUTH = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN = 'https://oauth2.googleapis.com/token';
const REVOKE = 'https://oauth2.googleapis.com/revoke';
const UPLOAD = 'https://www.googleapis.com/upload/youtube/v3/videos';
const THUMBNAIL = 'https://www.googleapis.com/upload/youtube/v3/thumbnails/set';
const CAPTIONS = 'https://www.googleapis.com/upload/youtube/v3/captions';
const SCOPE_UPLOAD = 'https://www.googleapis.com/auth/youtube.upload';
const SCOPE_CAPTIONS = 'https://www.googleapis.com/auth/youtube.force-ssl';
const CHUNK = 256 * 1024;   // chunks must be multiples of 256 KiB, except the last
const STATE_MS = 10 * 60 * 1000;
const fail = (status, message, extra = {}) => Object.assign(new Error(message), { status, ...extra });
function sessionUri(value) {
  let u; try { u = new URL(value); } catch { throw fail(502, 'Google returned an invalid upload session address.', { permanent: true }); }
  if (u.protocol !== 'https:' || u.hostname !== 'www.googleapis.com' || u.port || u.username || u.password || !u.pathname.startsWith('/upload/youtube/')) throw fail(502, 'Refusing an upload session outside the Google YouTube API.', { permanent: true });
  return u.toString();
}
function offsetOf(response, size) {
  const range = response.headers.get('range');
  if (!range) return 0;
  const m = /^bytes=0-(\d+)$/.exec(range);
  const offset = m ? Number(m[1]) + 1 : NaN;
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > size) throw fail(502, 'YouTube returned an invalid upload offset.', { permanent: true });
  return offset;
}
function delay(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const abort = () => { clearTimeout(timer); reject(signal.reason); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', abort); resolve(); }, ms);
    signal?.addEventListener('abort', abort, { once: true });
  });
}
// One upload chunk in memory (at most 64 MiB), so a retry can send exactly the same bytes again.
async function readChunk(file, start, length) {
  const handle = await fsp.open(file, 'r');
  try {
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, start);
    if (bytesRead !== length) throw fail(409, 'The video file changed size during the upload.', { permanent: true });
    return buffer;
  } finally { await handle.close(); }
}
const b64url = buffer => buffer.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

// Google's error reason, without echoing tokens or response bodies into the panel.
async function reasonOf(response) {
  try { const body = await response.json(); const e = body.error?.errors?.[0]; return { reason: e?.reason || body.error?.status || body.error || '', message: String(body.error?.message || body.error_description || '').slice(0, 300) }; }
  catch { return { reason: '', message: '' }; }
}
function explain403(reason, message) {
  if (/quotaExceeded|dailyLimitExceeded|rateLimitExceeded/i.test(reason)) return 'YouTube API quota is used up for today (videos.insert allows 100 uploads a day per Google Cloud project). It resets at midnight Pacific time.';
  if (/uploadLimitExceeded/i.test(reason)) return 'This YouTube channel has reached its upload limit for now. Try again later.';
  if (/forbidden|insufficientPermissions|ACCESS_TOKEN_SCOPE_INSUFFICIENT/i.test(reason)) return 'Google refused the request: the account did not grant the needed permission. Reconnect YouTube and allow the requested access.';
  return `Google refused the request (403${reason ? `, ${reason}` : ''}). ${message}`.trim();
}

class YouTubeClient {
  constructor({ vault, fetch: fetcher = fetch, now = Date.now, sleep = delay } = {}) {
    this.vault = vault; this.fetch = fetcher; this.now = now; this.sleep = sleep;
    this.pending = new Map();   // state -> { verifier, at, scopes, redirectUri } (memory only, single use)
  }

  // ---------- account ----------
  async saveClient({ clientId, clientSecret }) {
    const id = String(clientId || '').trim(), secret = String(clientSecret || '').trim();
    if (!/^[\w-]{6,120}\.apps\.googleusercontent\.com$/.test(id)) throw fail(400, 'Enter the OAuth client ID from Google Cloud (it ends with .apps.googleusercontent.com).');
    if (!/^[\w-]{10,120}$/.test(secret)) throw fail(400, 'Enter the client secret shown with that OAuth client.');
    await this.vault.update(v => ({ ...v, client: { id, secret }, tokens: v.client?.id === id ? v.tokens : null }));
    this.pending.clear();
    return { clientIdHint: `…${id.split('.')[0].slice(-6)}` };
  }
  async authUrl({ redirectUri, captions = false }) {
    const v = await this.vault.read();
    if (!v.client?.id) throw fail(400, 'Save your Google OAuth client ID and secret first.');
    for (const [key, p] of this.pending) if (this.now() - p.at > STATE_MS) this.pending.delete(key);
    const state = b64url(crypto.randomBytes(24)), verifier = b64url(crypto.randomBytes(48));
    const scopes = [SCOPE_UPLOAD, ...(captions ? [SCOPE_CAPTIONS] : [])];
    this.pending.set(state, { verifier, at: this.now(), scopes, redirectUri });
    const url = new URL(AUTH);
    for (const [k, val] of Object.entries({ client_id: v.client.id, redirect_uri: redirectUri, response_type: 'code', scope: scopes.join(' '), access_type: 'offline', prompt: 'consent', include_granted_scopes: 'false', state, code_challenge: b64url(crypto.createHash('sha256').update(verifier).digest()), code_challenge_method: 'S256' })) url.searchParams.set(k, val);
    return { url: url.toString(), scopes };
  }
  // Exchanges the code after checking the single-use state. Throws without details on any problem.
  async callback(params) {
    const state = String(params.state || '');
    let match = null;
    for (const [key, p] of this.pending) {
      const a = Buffer.from(key), b = Buffer.from(state);
      if (a.length === b.length && crypto.timingSafeEqual(a, b)) { match = [key, p]; break; }
    }
    if (!match) throw fail(400, 'The YouTube sign-in link expired or was already used. Start Connect again.');
    this.pending.delete(match[0]);
    const pending = match[1];
    if (this.now() - pending.at > STATE_MS) throw fail(400, 'The YouTube sign-in took longer than 10 minutes. Start Connect again.');
    if (params.error) throw fail(400, params.error === 'access_denied' ? 'YouTube access was not allowed.' : 'Google did not complete the sign-in.');
    const code = String(params.code || '');
    if (!code || code.length > 2048) throw fail(400, 'Google did not return a sign-in code.');
    const v = await this.vault.read();
    const response = await this.fetch(TOKEN, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ code, client_id: v.client?.id || '', client_secret: v.client?.secret || '', redirect_uri: pending.redirectUri, grant_type: 'authorization_code', code_verifier: pending.verifier }), signal: AbortSignal.timeout(20000) });
    const token = await response.json().catch(() => ({}));
    if (!response.ok || !token.access_token) throw fail(400, 'Google did not accept the sign-in code.');
    const scopes = String(token.scope || pending.scopes.join(' ')).split(/\s+/).filter(Boolean);
    if (!scopes.includes(SCOPE_UPLOAD) && !scopes.some(s => /auth\/youtube(\.force-ssl)?$/.test(s))) throw fail(400, 'The YouTube upload permission was not granted.');
    await this.vault.update(cur => ({ ...cur, tokens: { access: token.access_token, refresh: token.refresh_token || null, expiresAt: this.now() + (Number(token.expires_in) || 3600) * 1000 - 60000, scopes } }));
    return { scopes, connectedAt: this.now() };
  }
  async disconnect() {
    const v = await this.vault.read();
    const token = v.tokens?.refresh || v.tokens?.access;
    if (token) await this.fetch(REVOKE, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ token }), signal: AbortSignal.timeout(15000) }).catch(() => null);
    // Sessions may have completed just before disconnect. Retain them for an explicit status check
    // after reconnect, so changing accounts cannot silently lose duplicate-prevention evidence.
    await this.vault.update(cur => ({ ...cur, tokens: null }));
  }
  async accessToken(force = false) {
    const v = await this.vault.read();
    if (!v.tokens?.access) throw fail(401, 'YouTube is not connected. Connect it on Video Manager → Uploader.', { blocked: true });
    if (!force && v.tokens.expiresAt > this.now()) return v.tokens.access;
    if (!v.tokens.refresh) throw fail(401, 'The YouTube sign-in expired. Connect YouTube again.', { blocked: true, expired: true });
    const response = await this.fetch(TOKEN, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: v.client?.id || '', client_secret: v.client?.secret || '', refresh_token: v.tokens.refresh, grant_type: 'refresh_token' }), signal: AbortSignal.timeout(20000) });
    const token = await response.json().catch(() => ({}));
    if (!response.ok || !token.access_token) {
      // invalid_grant: revoked, or a Testing-mode consent screen whose refresh token expired after 7 days.
      throw fail(401, token.error === 'invalid_grant' ? 'Google no longer accepts the saved YouTube sign-in (revoked, or it expired: apps in Testing mode must reconnect every 7 days). Connect YouTube again.' : 'Could not refresh the YouTube sign-in. Try again later.', { blocked: true, expired: token.error === 'invalid_grant' });
    }
    await this.vault.update(cur => ({ ...cur, tokens: { ...cur.tokens, access: token.access_token, expiresAt: this.now() + (Number(token.expires_in) || 3600) * 1000 - 60000 } }));
    return token.access_token;
  }
  // A 401 refreshes the token once and repeats the request (with a fresh body when body is a function).
  async authed(url, options, { retryAuth = true } = {}) {
    const timer = AbortSignal.timeout(120000);
    const send = token => this.fetch(url, { ...options, redirect: 'manual', signal: options.signal ? AbortSignal.any([options.signal, timer]) : timer, body: typeof options.body === 'function' ? options.body() : options.body, headers: { ...options.headers, Authorization: `Bearer ${token}` } });
    let response = await send(await this.accessToken());
    if (response.status === 401 && retryAuth) response = await send(await this.accessToken(true));
    return response;
  }

  // ---------- resumable upload ----------
  // The request body YouTube receives. Built in one place so the dry run shows exactly this.
  static resource(draft) {
    if (!['unlisted', 'private', 'public'].includes(draft.privacy)) throw fail(400, 'An explicit YouTube visibility is required.', { permanent: true });
    return {
      snippet: { title: draft.title, description: draft.description, tags: draft.tags, categoryId: String(draft.categoryId), ...(draft.language ? { defaultLanguage: draft.language, defaultAudioLanguage: draft.language } : {}) },
      status: { privacyStatus: draft.privacy, selfDeclaredMadeForKids: draft.madeForKids === true, containsSyntheticMedia: draft.syntheticMedia === true, embeddable: true },
      paidProductPlacementDetails: { hasPaidProductPlacement: draft.paidPlacement === true }
    };
  }
  static sessionUrl(draft) { return `${UPLOAD}?uploadType=resumable&part=snippet,status,paidProductPlacementDetails&notifySubscribers=${draft.notifySubscribers === true ? 'true' : 'false'}`; }

  async startSession(draft, size, mime, signal) {
    const response = await this.authed(YouTubeClient.sessionUrl(draft), { method: 'POST', signal,
      headers: { 'Content-Type': 'application/json; charset=UTF-8', 'X-Upload-Content-Length': String(size), 'X-Upload-Content-Type': mime },
      body: JSON.stringify(YouTubeClient.resource(draft)) });
    if (response.ok && response.headers.get('location')) return sessionUri(response.headers.get('location'));
    const { reason, message } = await reasonOf(response);
    if (response.status === 403) throw fail(403, explain403(reason, message), { blocked: true, reason });
    if (response.status === 401) throw fail(401, 'Google rejected the refreshed sign-in. Reconnect YouTube.', { blocked: true, expired: true });
    if (response.status === 400) throw fail(400, `YouTube rejected the video details: ${message || reason || 'invalid request'}.`, { permanent: true });
    throw fail(response.status, `Could not start the upload (HTTP ${response.status}).`, { retryable: response.status >= 500 || response.status === 429 });
  }
  // How many bytes YouTube already has. Returns { done, video } when the upload already finished.
  async queryOffset(uri, size, signal) {
    uri = sessionUri(uri);
    const response = await this.authed(uri, { method: 'PUT', signal, headers: { 'Content-Length': '0', 'Content-Range': `bytes */${size}` } });
    if (response.status === 200 || response.status === 201) return { done: true, video: await response.json() };
    if (response.status === 308) return { offset: offsetOf(response, size) };
    if (response.status === 404 || response.status === 410) throw fail(410, 'The YouTube upload session expired (sessions last about a week).', { expired: true });
    if (response.status === 403) { const { reason, message } = await reasonOf(response); throw fail(403, explain403(reason, message), { blocked: true, reason }); }
    if (response.status === 401) throw fail(401, 'Google rejected the refreshed sign-in. Reconnect YouTube.', { blocked: true, expired: true });
    throw fail(response.status, `YouTube did not report the upload progress (HTTP ${response.status}).`, { retryable: true });
  }
  // Sends the file from `offset`, chunk by chunk. 5xx and network errors are retried with exponential
  // backoff up to `maxRetries` times per chunk, re-asking YouTube where to continue each time.
  async sendFile({ uri, file, size, mime, offset = 0, chunkMb = 8, signal, onProgress, maxRetries = 5 }) {
    uri = sessionUri(uri);
    if (!Number.isSafeInteger(size) || size <= 0 || !Number.isSafeInteger(offset) || offset < 0 || offset > size) throw fail(400, 'Invalid video size or upload offset.', { permanent: true });
    const chunkSize = Math.min(256, Math.max(1, Math.round(chunkMb * 4))) * CHUNK;   // 256 KiB .. 64 MiB
    let retries = 0;
    while (true) {
      if (signal?.aborted) throw signal.reason || fail(499, 'Stopped.');
      if (offset === size) {
        const at = await this.queryOffset(uri, size, signal);
        if (at.done) return at.video;
        if (at.offset === size) throw fail(503, 'YouTube has the bytes but has not confirmed the video yet. The session is retained for the next attempt.', { retryable: true });
        offset = at.offset;
      }
      const end = Math.min(size, offset + chunkSize) - 1;
      let response;
      try {
        const body = await readChunk(file, offset, end - offset + 1);
        response = await this.authed(uri, { method: 'PUT', signal, body,
          headers: { 'Content-Length': String(end - offset + 1), 'Content-Type': mime, 'Content-Range': `bytes ${offset}-${end}/${size}` } });
      } catch (error) {
        if (signal?.aborted || error.blocked || error.permanent || error.status === 401) throw error;
        response = { status: 0, error };
      }
      if (response.status === 200 || response.status === 201) { onProgress?.(size, size); return response.json(); }
      if (response.status === 308) {
        const next = offsetOf(response, size);
        if (next > offset) { offset = next; retries = 0; onProgress?.(offset, size); continue; }
        // A repeated 308 with no progress must consume the retry budget too.
        response = { status: 503 };
      }
      if (response.status === 404 || response.status === 410) throw fail(410, 'The YouTube upload session expired.', { expired: true });
      if (response.status === 403) { const { reason, message } = await reasonOf(response); throw fail(403, explain403(reason, message), { blocked: true, reason }); }
      if (response.status === 401) throw fail(401, 'Google rejected the refreshed sign-in. Reconnect YouTube.', { blocked: true, expired: true });
      if (response.status === 400) { const { message } = await reasonOf(response); throw fail(400, `YouTube rejected the upload: ${message || 'bad request'}.`, { permanent: true }); }
      // 0 (network), 408, 429 and 5xx: wait, then ask YouTube how much it has and continue from there.
      if (++retries > maxRetries) throw fail(503, `The upload kept failing (${response.status ? `HTTP ${response.status}` : response.error?.message || 'network error'}). It will continue from the same place on the next try.`, { retryable: true });
      await this.sleep(Math.min(64000, 1000 * 2 ** (retries - 1)) + Math.floor(Math.random() * 1000), signal);
      const at = await this.queryOffset(uri, size, signal).catch(e => { if (e.expired || e.blocked || e.permanent || signal?.aborted) throw e; return null; });
      if (at?.done) return at.video;
      if (at) { offset = at.offset; onProgress?.(offset, size); }
    }
  }

  async setThumbnail(videoId, file, mime, signal) {
    const stat = await fsp.stat(file);
    if (stat.size > 50 * 1024 * 1024) throw fail(400, 'The thumbnail is larger than YouTube’s 50 MB limit.');
    const response = await this.authed(`${THUMBNAIL}?videoId=${encodeURIComponent(videoId)}&uploadType=media`, { method: 'POST', signal, headers: { 'Content-Type': mime, 'Content-Length': String(stat.size) }, body: await fsp.readFile(file) });
    if (response.ok) return true;
    const { reason, message } = await reasonOf(response);
    if (response.status === 403) throw fail(403, `YouTube refused the custom thumbnail${reason ? ` (${reason})` : ''}. Custom thumbnails need a channel with intermediate features (phone verification in YouTube Studio). ${message}`.trim());
    throw fail(response.status, `The thumbnail was not set (HTTP ${response.status}). ${message}`.trim());
  }
  async insertCaption(videoId, file, { language = 'en', name = 'Subtitles' } = {}, signal) {
    const v = await this.vault.read();
    if (!(v.tokens?.scopes || []).some(s => s === SCOPE_CAPTIONS || /auth\/youtube$/.test(s))) throw fail(403, 'Caption upload needs the youtube.force-ssl permission. Turn on caption upload in Settings, then reconnect YouTube.');
    if ((await fsp.stat(file)).size > 100 * 1024 * 1024) throw fail(400, 'Captions exceed YouTube’s 100 MB limit.');
    const boundary = `mcp${crypto.randomBytes(12).toString('hex')}`;
    const meta = JSON.stringify({ snippet: { videoId, language, name, isDraft: false } });
    const body = Buffer.concat([Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n--${boundary}\r\nContent-Type: application/octet-stream\r\n\r\n`), await fsp.readFile(file), Buffer.from(`\r\n--${boundary}--\r\n`)]);
    const response = await this.authed(`${CAPTIONS}?uploadType=multipart&part=snippet`, { method: 'POST', signal, headers: { 'Content-Type': `multipart/related; boundary=${boundary}`, 'Content-Length': String(body.length) }, body });
    if (response.ok) return (await response.json()).id || true;
    const { reason, message } = await reasonOf(response);
    throw fail(response.status, `The captions were not added (HTTP ${response.status}${reason ? `, ${reason}` : ''}). ${message}`.trim());
  }
}

module.exports = { YouTubeClient, SCOPE_UPLOAD, SCOPE_CAPTIONS, CHUNK, explain403 };
