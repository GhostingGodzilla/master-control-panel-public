'use strict';
// Video Manager building blocks: path safety, Range streaming, finished-file tracking, fingerprints,
// FFmpeg argument builders and parsers, transcript formats and the AI answer checks. No real media,
// FFmpeg, Python or AI model is used: everything runs on small synthetic inputs.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const path = require('node:path');
const vm = require('../lib/video-media');
const ff = require('../lib/video-ffmpeg');
const ai = require('../lib/video-ai');
const { scoreHighlights } = require('../lib/video-jobs');

async function tempDir(t, name) {
  const base = path.join(__dirname, '..', '..', '..', '.test-tmp');
  await fs.mkdir(base, { recursive: true });
  const dir = await fs.mkdtemp(path.join(base, `${name}-`));
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return dir;
}

test('only plain drive paths are accepted: no UNC, device, stream or relative tricks', () => {
  assert.equal(vm.unsafePath('D:\\Videos to upload\\clip.mp4'), null);
  for (const bad of ['\\\\server\\share\\a.mp4', '\\\\?\\D:\\a.mp4', '\\\\.\\PhysicalDrive0', 'D:\\a.mp4:hidden', 'D:\\dir\\..\\b.mp4', 'D:\\name.\\a.mp4', 'D:\\name \\a.mp4',
    'D:\\NUL\\a.mp4', 'D:\\com1.txt', 'relative\\a.mp4', 'D:\\a<b>.mp4', '', null, 'D:\\a\u0000.mp4']) assert.ok(vm.unsafePath(bad), `${bad} must be refused`);
  assert.ok(vm.isVideoName('Game 2026-11-29.mp4'));
  assert.ok(!vm.isVideoName('Untitled.veg'));
  assert.ok(!vm.isVideoName('recording.mp4.part'));
  assert.ok(!vm.isVideoName('download.crdownload'));
});

test('containedFile resolves the real path and refuses anything outside the allowed folders', async t => {
  const dir = await tempDir(t, 'video-contain');
  const inside = path.join(dir, 'watch'), outside = path.join(dir, 'other');
  await fs.mkdir(inside); await fs.mkdir(outside);
  await fs.writeFile(path.join(inside, 'a.mp4'), 'x'); await fs.writeFile(path.join(outside, 'b.mp4'), 'y');
  assert.equal((await vm.containedFile(path.join(inside, 'a.mp4'), [inside])).stat.size, 1);
  await assert.rejects(vm.containedFile(path.join(outside, 'b.mp4'), [inside]), e => e.status === 403);
  await assert.rejects(vm.containedFile(`${inside}\\..\\other\\b.mp4`, [inside]), e => e.status === 403);
  await assert.rejects(vm.containedFile(path.join(inside, 'missing.mp4'), [inside]), e => e.status === 404);
  await assert.rejects(vm.containedFile(inside, [dir]), e => e.status === 404, 'folders are not files');
  assert.ok(vm.inside(inside, path.join(inside, 'x', 'y.mp4')));
  assert.ok(!vm.inside(inside, `${inside}-evil\\y.mp4`), 'a sibling with the same prefix is outside');
});

test('Range requests: one range, suffix ranges, 416 for impossible ranges, and 206 responses', async t => {
  assert.equal(vm.parseRange(undefined, 1000), null);
  assert.deepEqual(vm.parseRange('bytes=0-99', 1000), { start: 0, end: 99 });
  assert.deepEqual(vm.parseRange('bytes=900-', 1000), { start: 900, end: 999 });
  assert.deepEqual(vm.parseRange('bytes=-100', 1000), { start: 900, end: 999 });
  assert.deepEqual(vm.parseRange('bytes=990-5000', 1000), { start: 990, end: 999 });
  for (const bad of ['bytes=1000-', 'bytes=50-10', 'bytes=0-1,5-6', 'items=0-1', 'bytes=-0', 'bytes=-']) assert.equal(vm.parseRange(bad, 1000), 'invalid', bad);
  const dir = await tempDir(t, 'video-range');
  const file = path.join(dir, 'clip.mp4');
  await fs.writeFile(file, Buffer.from(Array.from({ length: 1000 }, (_, i) => i % 256)));
  const stat = await fs.stat(file);
  const server = http.createServer((req, res) => vm.streamFile(req, res, file, stat));
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise(r => server.close(r)));
  const url = `http://127.0.0.1:${server.address().port}/`;
  const part = await fetch(url, { headers: { Range: 'bytes=10-19' } });
  assert.equal(part.status, 206);
  assert.equal(part.headers.get('content-range'), 'bytes 10-19/1000');
  assert.equal(part.headers.get('content-type'), 'video/mp4');
  assert.equal(part.headers.get('cross-origin-resource-policy'), 'same-origin');
  assert.deepEqual([...new Uint8Array(await part.arrayBuffer())], [10, 11, 12, 13, 14, 15, 16, 17, 18, 19]);
  const whole = await fetch(url);
  assert.equal(whole.status, 200); assert.equal((await whole.arrayBuffer()).byteLength, 1000);
  const bad = await fetch(url, { headers: { Range: 'bytes=5000-' } });
  assert.equal(bad.status, 416); assert.equal(bad.headers.get('content-range'), 'bytes */1000');
});

test('finished-file tracking needs an unchanged size and time across two scans and the wait time', () => {
  let t = vm.trackStability(null, { size: 10, mtimeMs: 1 }, 0, 45000);
  assert.equal(t.settled, false, 'a file seen once is never settled');
  t = vm.trackStability(t, { size: 20, mtimeMs: 2 }, 50000, 45000);
  assert.equal(t.settled, false, 'growing files restart the wait');
  t = vm.trackStability(t, { size: 20, mtimeMs: 2 }, 60000, 45000);
  assert.equal(t.settled, false, 'two checks but only 10 s unchanged');
  t = vm.trackStability(t, { size: 20, mtimeMs: 2 }, 96000, 45000);
  assert.equal(t.settled, true);
  assert.equal(vm.trackStability(null, { size: 0, mtimeMs: 1 }, 0, 0).settled, false);
});

test('quick fingerprints follow the content, not the name', async t => {
  const dir = await tempDir(t, 'video-fp');
  const big = Buffer.alloc(3 * 1024 * 1024 + 17, 7); big[2 * 1024 * 1024] = 1;
  await fs.writeFile(path.join(dir, 'a.mp4'), big); await fs.writeFile(path.join(dir, 'renamed.mp4'), big);
  const a = await vm.quickFingerprint(path.join(dir, 'a.mp4'), big.length), b = await vm.quickFingerprint(path.join(dir, 'renamed.mp4'), big.length);
  assert.equal(a, b);
  big[big.length - 1] = 9; await fs.writeFile(path.join(dir, 'a.mp4'), big);
  assert.notEqual(await vm.quickFingerprint(path.join(dir, 'a.mp4'), big.length), a);
  assert.match(await vm.fullHash(path.join(dir, 'a.mp4')), /^sha256:[0-9a-f]{64}$/);
  assert.equal(vm.safeName('My <Game>: run.mp4'), 'My Game run');
  assert.equal(vm.safeName('CON.mp4'), 'video');
});

test('FFmpeg arguments keep paths out of filter strings and parse what FFmpeg prints', () => {
  const input = 'D:\\Videos to upload\\my clip.mp4', output = 'D:\\Video Manager output\\x\\.tmp.partial.mp4';
  const segments = ff.keepSegments(100, [{ start: 10, end: 20 }, { start: 15, end: 30 }, { start: 90, end: 100 }]);
  assert.deepEqual(segments, [{ start: 0, end: 10 }, { start: 30, end: 90 }]);
  const args = ff.renderArgs({ input, output, segments, fps: 60, hasAudio: true, audio: ff.audioChain({ denoise: true }), loudnorm: 'loudnorm=I=-14', encoder: 'h264_nvenc', threads: 8 });
  assert.equal(args[args.indexOf('-i') + 1], input);
  assert.equal(args.at(-1), output);
  for (const a of args.filter(x => /select|loudnorm|afftdn/.test(x))) assert.ok(!a.includes('K:'), 'no path inside a filter');
  assert.ok(args.includes('h264_nvenc'));
  const copy = ff.renderArgs({ input, output, segments: null, fps: 30, hasAudio: true, audio: [], loudnorm: 'loudnorm=I=-14', encoder: 'libx264', threads: 4 });
  assert.deepEqual(copy.slice(copy.indexOf('-c:v'), copy.indexOf('-c:v') + 2), ['-c:v', 'copy'], 'audio-only clean-up copies the video stream');
  assert.throws(() => ff.selectExpr(Array.from({ length: ff.MAX_SEGMENTS + 1 }, (_, i) => ({ start: i, end: i + 0.5 }))), /limit/);
  const thumb = ff.thumbnailArgs({ output, overlay: { text: '100% WIN', position: 'top', size: 'large', color: 'yellow', box: true } });
  const draw = thumb.find(a => a.includes('drawtext'));
  assert.match(draw, /fontfile=font\.ttf:textfile=title\.txt/);
  assert.match(draw, /expansion=none/, 'a % in the title is not treated as a template');
  const short = ff.shortArgs({ input, output, start: 5, end: 35, probe: { width: 1920, height: 1080 }, centerX: 0.3, subtitles: true, hasAudio: true, encoder: 'libx264', threads: 4 });
  assert.match(short.find(a => a.startsWith('crop=')), /crop=w='min\(iw,ih\*9\/16\)'.*\*0\.3000.*scale=1080:1920.*subtitles=short\.srt/);
  const silences = ff.parseSilence('[silencedetect @ 0] silence_start: 12.5\n[silencedetect @ 0] silence_end: 18.0 | silence_duration: 5.5\n[silencedetect @ 0] silence_start: 95', 100);
  assert.deepEqual(silences, [{ start: 12.5, end: 18 }, { start: 95, end: 100 }]);
  const cuts = ff.silenceCuts(silences, { padding: 0.5, minCut: 1, duration: 100 });
  assert.equal(cuts[0].start, 13); assert.equal(cuts[0].end, 17.5);
  assert.equal(cuts[1].end, 100, 'trailing silence is cut to the end without padding');
  assert.ok(cuts.every(c => c.confidence > 0 && c.confidence < 1 && c.kind === 'silence'));
  assert.deepEqual(ff.parseLevels(['[Parsed_ebur128_0] t: 0.1 TARGET:-23 LUFS M: -30.0 S: -40', '[Parsed_ebur128_0] t: 0.4 TARGET:-23 LUFS M: -20.5 S: -40', '[Parsed_ebur128_0] t: 0.6 TARGET:-23 LUFS M: -inf S: -40']), [[0, -20.5], [0.5, -70]]);
  assert.equal(ff.progressValue('out_time_us=5000000', 10), 0.5);
  const measured = ff.parseLoudnorm('noise\n{\n "input_i" : "-27.1",\n "input_tp" : "-4.0",\n "input_lra" : "6.2",\n "input_thresh" : "-37.5",\n "target_offset" : "0.4"\n}');
  assert.match(ff.loudnormPass2('I=-14:TP=-1.5:LRA=11', measured), /measured_I=-27\.1:.*linear=true/);
  assert.throws(() => ff.parseLoudnorm('{ "input_i" : "-inf", "input_tp": "-inf", "input_lra": "0", "input_thresh": "-70", "target_offset": "0" }'), /silent/);
  const probe = ff.parseProbe(JSON.stringify({ format: { duration: '61.5', format_name: 'mov,mp4' }, streams: [{ codec_type: 'video', codec_name: 'h264', width: 1920, height: 1080, avg_frame_rate: '60000/1001' }, { codec_type: 'audio', codec_name: 'aac', channels: 2 }] }));
  assert.equal(probe.fps, 59.94); assert.equal(probe.hasAudio, true);
  assert.ok(ff.browserPlayable(probe, 'a.mp4')); assert.ok(!ff.browserPlayable({ ...probe, vcodec: 'hevc' }, 'a.mkv'));
  assert.throws(() => ff.parseProbe(JSON.stringify({ format: {}, streams: [] })), /duration/);
});

test('subtitles, chapters and YouTube field limits', () => {
  const segments = [
    { start: 0, end: 4, text: ' Hello and welcome to the stream.', words: [{ start: 0, end: 0.5, word: ' Hello' }, { start: 0.5, end: 1, word: ' and' }, { start: 1, end: 2, word: ' welcome' }, { start: 2, end: 4, word: ' to the stream.' }] },
    { start: 70, end: 75, text: 'Now we start the first match.' },
    { start: 150, end: 155, text: 'That was close, next round.' }
  ];
  const list = ai.cues(segments);
  assert.match(ai.toSrt(list), /^1\n00:00:00,000 --> 00:00:04,000\nHello and welcome to the stream\.\n/);
  assert.match(ai.toVtt(list), /^WEBVTT\n\n00:00:00\.000 --> 00:00:04\.000/);
  assert.deepEqual(ai.clipCues(list, 72, 80).map(c => [c.start, c.end]), [[0, 3]]);
  const chapters = ai.transcriptChapters(segments, 200);
  assert.equal(chapters[0].at, 0); assert.equal(chapters.length, 3);
  assert.equal(chapters[1].title, 'Now we start the first match.', 'chapter names are the words actually spoken');
  assert.equal(ai.chapterText(chapters).split('\n')[1], '1:10 Now we start the first match.');
  assert.deepEqual(ai.cleanChapters([{ at: 0, title: 'a' }, { at: 5, title: 'b' }], 100), [], 'fewer than 3 valid chapters are dropped');
  assert.equal(ai.cleanLine('<b>Title</b>', 100), 'bTitle/b');
  assert.ok(Buffer.byteLength(ai.cleanDescription('é'.repeat(4000)), 'utf8') <= 5000);
  assert.ok(ai.cleanTags(Array.from({ length: 80 }, (_, i) => `tag number ${i}`)).join('').length <= 500);
});

test('AI answers keep only items quoted from the transcript, and never invent owners or dates', () => {
  const segments = [{ start: 0, end: 5, text: 'Okay everyone, thanks for joining.' }, { start: 6, end: 12, text: 'We decided to move the launch to Friday.' }, { start: 13, end: 20, text: 'Sam will update the website by Thursday.' }, { start: 21, end: 25, text: 'Someone should check the server logs.' }];
  const result = ai.validateMeeting({
    summary: 'Launch moved.',
    decisions: [{ text: 'Launch on Friday', evidence: 'we decided to move the launch to Friday' }, { text: 'Budget doubled', evidence: 'the budget is doubled now' }],
    actionItems: [
      { task: 'Update the website', owner: 'Sam', due: 'Thursday', evidence: 'Sam will update the website by Thursday.' },
      { task: 'Check server logs', owner: 'Alex', due: 'Monday', evidence: 'Someone should check the server logs.' },
      { task: 'Order pizza', owner: 'Kim', evidence: '' }
    ]
  }, segments);
  assert.deepEqual(result.decisions.map(d => [d.text, d.at]), [['Launch on Friday', 6]]);
  assert.deepEqual(result.actionItems.map(a => [a.text, a.owner, a.due]), [['Update the website', 'Sam', 'Thursday'], ['Check server logs', null, null]]);
  assert.equal(result.dropped.length, 2);
  assert.match(ai.meetingMarkdown('call.mp4', result), /owner: not stated; due: not stated/);
  const meta = ai.validateMetadata({ titles: ['x'.repeat(150), 'Good <title>'], description: 'Hi', tags: ['a', 'A', 'b'], chapters: [{ time: '0:00', title: 'Intro' }, { time: '1:12', title: 'Match' }, { time: '2:31', title: 'End' }] }, segments.concat([{ start: 70, end: 80, text: 'x' }, { start: 150, end: 160, text: 'y' }]), 200);
  assert.equal(meta.titles[0].length, 100); assert.equal(meta.titles[1], 'Good title');
  assert.deepEqual(meta.tags, ['a', 'b']);
  assert.deepEqual(meta.chapters.map(c => c.at), [0, 70, 150], 'AI chapter times snap to where speech starts');
});

test('highlight scores explain themselves and do not overlap', () => {
  const levels = Array.from({ length: 240 }, (_, i) => [i / 2, i >= 100 && i <= 106 ? -8 : -30]);
  const motion = Array.from({ length: 240 }, (_, i) => [i / 2, i >= 98 && i <= 110 ? 20 : 2]);
  const picks = scoreHighlights({ duration: 120, levels, motion, sceneStarts: [50, 51, 52, 53], count: 3, clipSeconds: 10 });
  assert.ok(picks.length >= 1);
  assert.ok(picks[0].start <= 50 && picks[0].end >= 50, 'the loud, busy moment is a candidate');
  assert.ok(picks.every(p => p.reasons.length && p.selected === false && ['strong signal', 'possible', 'weak signal'].includes(p.confidence)));
  for (let i = 1; i < picks.length; i++) assert.ok(picks[i].start >= picks[i - 1].end, 'no overlapping clips');
});

test('captions for cuts and reels keep only retained words and use the new timeline', () => {
  const segments = [{ start: 0, end: 12, text: 'intro removed final words', words: [
    { start: 0, end: 1, word: ' intro' }, { start: 4, end: 5, word: ' removed' },
    { start: 9, end: 10, word: ' final' }, { start: 10, end: 12, word: ' words' }
  ] }];
  const retimed = ai.retimeSegments(segments, [{ start: 0, end: 2 }, { start: 8, end: 12 }]);
  assert.deepEqual(retimed.flatMap(s => s.words).map(w => [w.start, w.end, w.word]), [[0, 1, ' intro'], [3, 4, ' final'], [4, 6, ' words']]);
  const srt = ai.toSrt(ai.cues(retimed));
  assert.ok(!srt.includes('removed')); assert.match(srt, /00:00:03,000 --> 00:00:06,000/);
});

test('audio scoring emits frame logs at the chosen log level, and edge crops are preserved', () => {
  assert.ok(ff.levelsArgs('clip.mp4').includes('ebur128=framelog=info'));
  const args = ff.shortArgs({ input: 'clip.mp4', output: 'out.mp4', start: 0, end: 10, probe: { width: 1920, height: 1080 }, centerX: 0, hasAudio: false, encoder: 'libx264', threads: 4 });
  assert.match(args[args.indexOf('-vf') + 1], /\(iw-ow\)\*0\.0000/);
});

test('an already aborted fingerprint does not read the source', async () => {
  const controller = new AbortController(); controller.abort(new Error('game started'));
  await assert.rejects(vm.fullHash('missing.mp4', { signal: controller.signal }), /game started/);
});
