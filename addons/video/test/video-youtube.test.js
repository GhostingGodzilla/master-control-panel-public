'use strict';
// YouTube OAuth and resumable uploads against a fake fetch: no network, no Google account.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { YouTubeClient, SCOPE_UPLOAD, SCOPE_CAPTIONS, CHUNK } = require('../lib/video-youtube');
const { MemoryVault } = require('../lib/video-vault');

const json = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
const resume = last => new Response(null, { status: 308, headers: last == null ? {} : { Range: `bytes=0-${last}` } });
const connected = () => new MemoryVault({ client: { id: 'abc123.apps.googleusercontent.com', secret: 'GOCSPX-secretvalue' }, tokens: { access: 'ya29.old', refresh: '1//refresh-token-value-123456', expiresAt: Date.now() + 3600e3, scopes: [SCOPE_UPLOAD] } });
async function videoFile(t, bytes) {
  const dir = await fs.mkdtemp(path.join(__dirname, '..', '..', '..', '.test-tmp', 'yt-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const file = path.join(dir, 'clip.mp4');
  await fs.writeFile(file, Buffer.alloc(bytes, 1));
  return file;
}
const draft = { title: 'Test', description: 'd', tags: ['a'], categoryId: '20', privacy: 'unlisted', madeForKids: false, syntheticMedia: false, paidPlacement: false, notifySubscribers: false, language: 'en' };

test('sign-in uses PKCE, a single-use state and only the upload scope unless captions are on', async () => {
  await fs.mkdir(path.join(__dirname, '..', '..', '..', '.test-tmp'), { recursive: true });
  const vault = new MemoryVault();
  const calls = [];
  const yt = new YouTubeClient({ vault, fetch: async (url, opts) => { calls.push([url, String(opts.body)]); return json(200, { access_token: 'ya29.new', refresh_token: '1//new-refresh-token-abcdef', expires_in: 3599, scope: SCOPE_UPLOAD }); } });
  await assert.rejects(yt.authUrl({ redirectUri: 'http://127.0.0.1:38761/api/video/youtube/callback' }), /client ID/);
  await assert.rejects(yt.saveClient({ clientId: 'nope', clientSecret: 'x' }), e => e.status === 400);
  assert.deepEqual(await yt.saveClient({ clientId: 'abc123.apps.googleusercontent.com', clientSecret: 'GOCSPX-secretvalue' }), { clientIdHint: '…abc123' });
  const { url } = await yt.authUrl({ redirectUri: 'http://127.0.0.1:38761/api/video/youtube/callback' });
  const u = new URL(url);
  assert.equal(u.searchParams.get('scope'), SCOPE_UPLOAD);
  assert.equal(u.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(u.searchParams.get('redirect_uri'), 'http://127.0.0.1:38761/api/video/youtube/callback');
  assert.ok(u.searchParams.get('state').length >= 32);
  assert.ok(!url.includes('GOCSPX'), 'the client secret never goes into the browser URL');
  await assert.rejects(yt.callback({ state: 'forged', code: 'x' }), /expired or was already used/);
  const r = await yt.callback({ state: u.searchParams.get('state'), code: '4/0abc' });
  assert.deepEqual(r.scopes, [SCOPE_UPLOAD]);
  assert.match(calls[0][1], /code_verifier=/);
  await assert.rejects(yt.callback({ state: u.searchParams.get('state'), code: '4/0abc' }), /already used/, 'the state works once');
  assert.equal((await vault.read()).tokens.access, 'ya29.new');
  const withCaptions = new URL((await yt.authUrl({ redirectUri: 'http://127.0.0.1:1/cb', captions: true })).url);
  assert.equal(withCaptions.searchParams.get('scope'), `${SCOPE_UPLOAD} ${SCOPE_CAPTIONS}`);
});

test('the upload session always sends the chosen privacy explicitly; quota errors stop instead of retrying', async () => {
  const bodies = [];
  const yt = new YouTubeClient({ vault: connected(), fetch: async (url, opts) => { bodies.push({ url, body: JSON.parse(opts.body), headers: opts.headers }); return new Response(null, { status: 200, headers: { Location: 'https://www.googleapis.com/upload/youtube/v3/videos?upload_id=session-1' } }); } });
  assert.equal(await yt.startSession(draft, 1234, 'video/mp4'), 'https://www.googleapis.com/upload/youtube/v3/videos?upload_id=session-1');
  assert.equal(bodies[0].body.status.privacyStatus, 'unlisted');
  assert.equal(bodies[0].body.paidProductPlacementDetails.hasPaidProductPlacement, false, 'paid placement is declared, not left to a default');
  assert.equal(bodies[0].headers['X-Upload-Content-Length'], '1234');
  assert.match(bodies[0].url, /uploadType=resumable&part=snippet,status,paidProductPlacementDetails&notifySubscribers=false/);
  assert.equal(bodies[0].headers.Authorization, 'Bearer ya29.old');
  const quota = new YouTubeClient({ vault: connected(), fetch: async () => json(403, { error: { errors: [{ reason: 'quotaExceeded' }], message: 'quota' } }) });
  await assert.rejects(quota.startSession(draft, 1, 'video/mp4'), e => e.blocked && /100 uploads a day/.test(e.message));
});

test('resumable upload continues after a 503, refreshes an expired token, and reports a lost session', async t => {
  const size = 3 * CHUNK + 100, file = await videoFile(t, size);
  let received = 0, failedOnce = false, unauthorizedOnce = false, refreshes = 0;
  const fetcher = async (url, opts) => {
    if (url.includes('oauth2.googleapis.com/token')) { refreshes++; return json(200, { access_token: 'ya29.fresh', expires_in: 3600 }); }
    const range = opts.headers['Content-Range'];
    if (range.startsWith('bytes */')) return received ? resume(received - 1) : resume(null);
    if (!failedOnce && received >= CHUNK) { failedOnce = true; return new Response('busy', { status: 503 }); }
    if (!unauthorizedOnce && received >= 2 * CHUNK) { unauthorizedOnce = true; return new Response('', { status: 401 }); }
    const [, start, end] = /bytes (\d+)-(\d+)\//.exec(range).map(Number);
    assert.equal(start, received, 'each chunk starts where YouTube said it stopped');
    assert.equal(opts.body.length, end - start + 1);
    received = end + 1;
    return received === size ? json(200, { id: 'vid123', status: { privacyStatus: 'unlisted', uploadStatus: 'uploaded' } }) : resume(received - 1);
  };
  const yt = new YouTubeClient({ vault: connected(), fetch: fetcher, sleep: async () => { } });
  const progress = [];
  const video = await yt.sendFile({ uri: 'https://www.googleapis.com/upload/youtube/v3/videos?upload_id=s', file, size, mime: 'video/mp4', chunkMb: 0.25, onProgress: done => progress.push(done) });
  assert.equal(video.id, 'vid123');
  assert.ok(failedOnce && unauthorizedOnce);
  assert.equal(refreshes, 1, 'a 401 refreshes the token once and repeats the chunk');
  assert.equal(progress.at(-1), size);
  const gone = new YouTubeClient({ vault: connected(), fetch: async () => new Response('', { status: 404 }), sleep: async () => { } });
  await assert.rejects(gone.sendFile({ uri: 'https://www.googleapis.com/upload/youtube/v3/videos?upload_id=u', file, size, mime: 'video/mp4', chunkMb: 0.25 }), e => e.expired);
  const flaky = new YouTubeClient({ vault: connected(), fetch: async (u, o) => o.headers['Content-Range'].startsWith('bytes */') ? resume(null) : new Response('', { status: 500 }), sleep: async () => { } });
  await assert.rejects(flaky.sendFile({ uri: 'https://www.googleapis.com/upload/youtube/v3/videos?upload_id=u', file, size, mime: 'video/mp4', chunkMb: 0.25, maxRetries: 2 }), e => e.retryable && /continue from the same place/.test(e.message));
  const done = await new YouTubeClient({ vault: connected(), fetch: async () => json(201, { id: 'already' }) }).queryOffset('https://www.googleapis.com/upload/youtube/v3/videos?upload_id=u', size);
  assert.deepEqual(done, { done: true, video: { id: 'already' } });
  const revoked = new YouTubeClient({ vault: new MemoryVault({ client: { id: 'a.apps.googleusercontent.com', secret: 'GOCSPX-s' }, tokens: { access: 'ya29.x', refresh: '1//r', expiresAt: 0, scopes: [] } }), fetch: async () => json(400, { error: 'invalid_grant' }) });
  await assert.rejects(revoked.accessToken(), e => e.blocked && e.expired && /7 days/.test(e.message));
});

test('captions need the force-ssl permission; thumbnails explain channel verification', async t => {
  const file = await videoFile(t, 100);
  const yt = new YouTubeClient({ vault: connected(), fetch: async () => json(403, { error: { errors: [{ reason: 'forbidden' }] } }) });
  await assert.rejects(yt.insertCaption('vid', file), /force-ssl/);
  await assert.rejects(yt.setThumbnail('vid', file, 'image/jpeg'), /phone verification/);
});

test('untrusted session locations and missing privacy are rejected before credentials or media are sent', async t => {
  const file = await videoFile(t, 100); let calls = 0;
  const yt = new YouTubeClient({ vault: connected(), fetch: async () => { calls++; return new Response(null, { status: 200, headers: { Location: 'https://example.org/steal' } }); } });
  assert.throws(() => YouTubeClient.resource({ ...draft, privacy: undefined }), /explicit.*visibility/);
  await assert.rejects(yt.startSession(draft, 100, 'video/mp4'), /outside.*Google/);
  const before = calls;
  for (const uri of ['https://www.googleapis.com.evil.test/upload/youtube/v3/videos', 'http://www.googleapis.com/upload/youtube/v3/videos', 'https://example.org/upload/youtube/v3/videos']) {
    await assert.rejects(yt.sendFile({ uri, file, size: 100, mime: 'video/mp4' }), /outside.*Google/);
  }
  assert.equal(calls, before, 'no bearer token or video bytes go to an arbitrary server');
});

test('no-progress 308 replies consume the retry budget and invalid offsets stop safely', async t => {
  const size = CHUNK + 10, file = await videoFile(t, size); let calls = 0;
  const uri = 'https://www.googleapis.com/upload/youtube/v3/videos?upload_id=test';
  const yt = new YouTubeClient({ vault: connected(), fetch: async () => { calls++; return resume(null); }, sleep: async () => { } });
  await assert.rejects(yt.sendFile({ uri, file, size, mime: 'video/mp4', maxRetries: 2 }), e => e.retryable && /kept failing/.test(e.message));
  assert.ok(calls <= 6, 'repeated 308 responses cannot loop forever');
  const invalid = new YouTubeClient({ vault: connected(), fetch: async () => resume(size + 99) });
  await assert.rejects(invalid.queryOffset(uri, size), e => e.permanent && /invalid upload offset/.test(e.message));
  let bodySent = false;
  const done = new YouTubeClient({ vault: connected(), fetch: async (url, options) => { bodySent ||= options.body != null; return json(200, { id: 'complete' }); } });
  assert.equal((await done.sendFile({ uri, file, size, offset: size, mime: 'video/mp4' })).id, 'complete');
  assert.equal(bodySent, false, 'a full offset is queried, never sent as an invalid empty chunk');
});
