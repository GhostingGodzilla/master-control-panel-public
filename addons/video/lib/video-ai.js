'use strict';
// Transcript tools and the optional local AI (Ollama) for the Video Manager.
//  - Subtitles (SRT/VTT) and transcript-only chapters need no AI.
//  - Titles, descriptions, AI chapters and meeting summaries use Ollama only when you turn it on.
//    The panel never starts Ollama, downloads a model or loads one by itself: Ollama must already be
//    running with the chosen model installed. Every AI answer is checked against the transcript:
//    decisions and action items need a quote that really appears in it, and an owner or due date is
//    kept only when the quote names it. Nothing is invented to fill a gap.
const OLLAMA = 'http://127.0.0.1:11434';
const TITLE_MAX = 100, DESCRIPTION_MAX_BYTES = 5000;

// ---------- time formats ----------
function stamp(seconds, sep = ',') {
  const ms = Math.max(0, Math.round(Number(seconds) * 1000));
  const h = Math.floor(ms / 3600000), m = Math.floor(ms / 60000) % 60, s = Math.floor(ms / 1000) % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}${sep}${String(ms % 1000).padStart(3, '0')}`;
}
function clock(seconds) {   // YouTube chapter style: 0:00, 4:05, 1:02:03
  const t = Math.max(0, Math.floor(Number(seconds))), h = Math.floor(t / 3600), m = Math.floor(t / 60) % 60, s = t % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
}
function parseClock(text) {
  const parts = String(text).trim().split(':').map(Number);
  if (!parts.length || parts.length > 3 || parts.some(n => !Number.isFinite(n) || n < 0)) return null;
  return parts.reduce((total, n) => total * 60 + n, 0);
}

// ---------- subtitles ----------
// Splits long segments into readable cues (at most ~42 characters per line, two lines, 6 seconds)
// using Faster Whisper's word timestamps when present.
function cues(segments, { maxChars = 84, maxSeconds = 6 } = {}) {
  const out = [];
  for (const seg of segments || []) {
    const words = Array.isArray(seg.words) && seg.words.length ? seg.words : null;
    if (!words) { if (String(seg.text || '').trim()) out.push({ start: seg.start, end: seg.end, text: String(seg.text).trim() }); continue; }
    let cue = null;
    for (const w of words) {
      const word = String(w.word || '');
      if (cue && ((cue.text + word).trim().length > maxChars || w.end - cue.start > maxSeconds)) { out.push(cue); cue = null; }
      if (!cue) cue = { start: w.start, end: w.end, text: word.trim() };
      else { cue.text = (cue.text + word).replace(/\s+/g, ' ').trim(); cue.end = w.end; }
    }
    if (cue && cue.text) out.push(cue);
  }
  return out.filter(c => c.end > c.start).map(c => ({ ...c, text: wrap(c.text) }));
}
function wrap(text, width = 42) {
  if (text.length <= width) return text;
  const mid = text.lastIndexOf(' ', Math.min(text.length - 1, Math.ceil(text.length / 2) + 6));
  return mid > 0 ? `${text.slice(0, mid)}\n${text.slice(mid + 1)}` : text;
}
function toSrt(list) { return list.map((c, i) => `${i + 1}\n${stamp(c.start)} --> ${stamp(c.end)}\n${c.text}\n`).join('\n'); }
function toVtt(list) { return `WEBVTT\n\n${list.map(c => `${stamp(c.start, '.')} --> ${stamp(c.end, '.')}\n${c.text}\n`).join('\n')}`; }
// Cues for a clip that starts at `from`, shifted to start at zero (for Shorts with burned subtitles).
function clipCues(list, from, to) {
  return list.filter(c => c.end > from && c.start < to).map(c => ({ ...c, start: Math.max(0, c.start - from), end: Math.min(to, c.end) - from }));
}
// Rebuild subtitles from kept speech, so cuts and reels cannot keep source-time captions.
function retimeSegments(segments, ranges) {
  const out = []; let offset = 0;
  for (const range of ranges) {
    for (const seg of segments || []) {
      if (seg.end <= range.start || seg.start >= range.end) continue;
      const words = Array.isArray(seg.words) ? seg.words.filter(w => (w.start + w.end) / 2 >= range.start && (w.start + w.end) / 2 < range.end)
        .map(w => ({ ...w, start: offset + Math.max(0, w.start - range.start), end: offset + Math.min(range.end, w.end) - range.start })) : null;
      if (words && !words.length) continue;
      out.push({ start: offset + Math.max(0, seg.start - range.start), end: offset + Math.min(range.end, seg.end) - range.start,
        text: words ? words.map(w => w.word).join('').trim() : seg.text, ...(words ? { words } : {}) });
    }
    offset += range.end - range.start;
  }
  return out;
}
function plainText(segments) { return (segments || []).map(s => String(s.text || '').trim()).filter(Boolean).join(' ').replace(/\s+/g, ' '); }

// ---------- chapters ----------
// YouTube needs the first chapter at 0:00, at least three chapters, each at least 10 seconds long.
function cleanChapters(list, duration) {
  const sorted = (list || []).map(c => ({ at: Math.max(0, Math.floor(Number(c.at))), title: cleanLine(c.title, 80) }))
    .filter(c => Number.isFinite(c.at) && c.title && c.at < duration).sort((a, b) => a.at - b.at);
  const out = [];
  for (const c of sorted) { if (!out.length) { out.push({ ...c, at: 0 }); continue; } if (c.at - out.at(-1).at >= 10 && duration - c.at >= 10) out.push(c); }
  return out.length >= 3 ? out : [];
}
// Chapters without AI: start a chapter after each long pause, named with the first words actually
// spoken there (quoted from the transcript, not summarised).
function transcriptChapters(segments, duration, { minGap = 3, minLength = 60, maxChapters = 20 } = {}) {
  if (!segments?.length || duration < 60) return [];
  const starts = [{ at: 0, seg: segments[0] }];
  for (let i = 1; i < segments.length; i++) {
    const gap = segments[i].start - segments[i - 1].end;
    if (gap >= minGap && segments[i].start - starts.at(-1).at >= minLength) starts.push({ at: segments[i].start, seg: segments[i] });
  }
  let chosen = starts;
  if (chosen.length > maxChapters) { const step = chosen.length / maxChapters; chosen = Array.from({ length: maxChapters }, (_, i) => chosen[Math.floor(i * step)]); }
  return cleanChapters(chosen.map(s => ({ at: s.at, title: firstWords(s.seg.text) })), duration);
}
function firstWords(text, count = 7) { const words = String(text || '').replace(/[“”"<>]/g, '').trim().split(/\s+/).filter(Boolean); return words.length ? `${words.slice(0, count).join(' ')}${words.length > count ? '…' : ''}` : ''; }
const chapterText = list => list.map(c => `${clock(c.at)} ${c.title}`).join('\n');

// ---------- YouTube metadata rules ----------
function cleanLine(value, max) { return String(value ?? '').replace(/[<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, max); }
function cleanDescription(value) {
  let text = String(value ?? '').replace(/[<>]/g, '').replace(/\r\n/g, '\n').trim();
  while (Buffer.byteLength(text, 'utf8') > DESCRIPTION_MAX_BYTES) text = text.slice(0, -Math.max(1, Math.ceil((Buffer.byteLength(text, 'utf8') - DESCRIPTION_MAX_BYTES) / 3)));
  return text;
}
function cleanTags(list) {
  const out = []; let total = 0;
  for (const tag of Array.isArray(list) ? list : String(list || '').split(',')) {
    const t = cleanLine(tag, 100).replace(/,/g, ' ');
    if (!t || out.some(x => x.toLowerCase() === t.toLowerCase())) continue;
    if (total + t.length + (t.includes(' ') ? 2 : 0) + 1 > 500) break;   // YouTube caps all tags at 500 characters
    out.push(t); total += t.length + (t.includes(' ') ? 2 : 0) + 1;
  }
  return out.slice(0, 30);
}

// ---------- evidence checks ----------
const flat = text => String(text || '').toLowerCase().normalize('NFKC').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
// Where in the transcript a quote appears (seconds), or null when it does not appear.
function findQuote(segments, quote) {
  const q = flat(quote);
  if (q.length < 8) return null;
  let joined = '', map = [];
  for (const s of segments) { const t = flat(s.text); if (!t) continue; map.push([joined.length, s.start]); joined += `${t} `; }
  const at = joined.indexOf(q);
  if (at < 0) return null;
  let time = 0; for (const [offset, start] of map) { if (offset <= at) time = start; else break; }
  return time;
}
const mentions = (text, value) => { const v = flat(value); return v.length >= 2 && ` ${flat(text)} `.includes(` ${v} `); };

// Keeps only decisions and action items whose evidence quote is really in the transcript. Owners
// and due dates survive only when that quote names them; otherwise they are "not stated".
function validateMeeting(raw, segments) {
  const dropped = [];
  const keep = (list, kind) => (Array.isArray(list) ? list : []).slice(0, 40).map(item => {
    const text = cleanLine(item?.text ?? item?.task, 300), evidence = cleanLine(item?.evidence, 400);
    const at = text && evidence ? findQuote(segments, evidence) : null;
    if (at == null) { dropped.push({ kind, text: text || '(empty)', why: evidence ? 'its quote is not in the transcript' : 'it had no quote from the transcript' }); return null; }
    const out = { text, evidence, at };
    if (kind === 'action') {
      const owner = cleanLine(item?.owner, 80), due = cleanLine(item?.due, 80);
      out.owner = owner && mentions(evidence, owner) ? owner : null;
      out.due = due && mentions(evidence, due) ? due : null;
    }
    return out;
  }).filter(Boolean);
  return {
    summary: cleanLine(raw?.summary, 3000) || null,
    decisions: keep(raw?.decisions, 'decision'),
    actionItems: keep(raw?.actionItems ?? raw?.action_items, 'action'),
    dropped
  };
}
function validateMetadata(raw, segments, duration) {
  const titles = [...new Set((Array.isArray(raw?.titles) ? raw.titles : [raw?.title]).map(t => cleanLine(t, TITLE_MAX)).filter(Boolean))].slice(0, 5);
  const chapters = cleanChapters((Array.isArray(raw?.chapters) ? raw.chapters : []).map(c => ({ at: typeof c?.at === 'number' ? c.at : parseClock(c?.time ?? c?.at), title: c?.title })), duration)
    .map(c => ({ ...c, at: snap(segments, c.at) }));
  return { titles, description: cleanDescription(raw?.description), tags: cleanTags(raw?.tags), chapters: cleanChapters(chapters, duration) };
}
// Moves an AI chapter time to the start of the spoken segment it falls in, so it lands on real speech.
function snap(segments, at) { let best = at; for (const s of segments) { if (s.start <= at) best = s.start; else break; } return Math.floor(best); }

// ---------- transcript chunks for the model ----------
function chunks(segments, maxChars = 12000) {
  const out = []; let cur = '';
  for (const s of segments) {
    const line = `[${clock(s.start)}] ${String(s.text || '').trim()}\n`;
    if (cur.length + line.length > maxChars && cur) { out.push(cur); cur = ''; }
    cur += line;
  }
  if (cur) out.push(cur);
  return out;
}

class VideoAI {
  // fetch is injectable for tests. Nothing here runs until a job asks for it.
  constructor({ fetch: fetcher = fetch } = {}) { this.fetch = fetcher; }

  async call(route, body, { timeout = 5000, signal } = {}) {
    const timer = AbortSignal.timeout(timeout);
    const response = await this.fetch(`${OLLAMA}/api/${route}`, {
      method: body === undefined ? 'GET' : 'POST', headers: { 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: signal ? AbortSignal.any([signal, timer]) : timer
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok || result.error) throw new Error(result.error || `Ollama answered ${response.status}.`);
    return result;
  }
  // Lists installed models when Ollama is already running. Never starts Ollama.
  async status() {
    try {
      const tags = await this.call('tags', undefined, { timeout: 2500 });
      return { running: true, models: (tags.models || []).map(m => ({ name: m.name, size: m.size || 0, family: m.details?.family || '', parameters: m.details?.parameter_size || '', quantization: m.details?.quantization_level || '' })) };
    } catch (e) { return { running: false, models: [], error: `Ollama is not running at 127.0.0.1:11434 (${e.message.slice(0, 120)}). Open Ollama yourself; the panel never starts it.` }; }
  }
  async ensure(model) {
    const s = await this.status();
    if (!s.running) throw Object.assign(new Error(s.error), { blocked: true });
    if (!s.models.some(m => m.name === model || m.name === `${model}:latest`)) throw Object.assign(new Error(`The model ${model} is not installed in Ollama. Install it yourself (ollama pull ${model}) or choose an installed model on AI models.`), { blocked: true });
  }
  async json(model, system, user, { numCtx = 8192, threads = 8, signal, timeout = 600000 } = {}) {
    const result = await this.call('chat', { model, stream: false, format: 'json', keep_alive: '2m', options: { temperature: 0.2, num_ctx: numCtx, num_thread: threads },
      messages: [{ role: 'system', content: system }, { role: 'user', content: user }] }, { timeout, signal });
    try { return JSON.parse(result.message?.content || '{}'); } catch { throw new Error('The model did not answer with valid JSON.'); }
  }

  async metadata({ model, segments, duration, name, kind = 'video', numCtx, threads, signal, onProgress }) {
    await this.ensure(model);
    const parts = chunks(segments, Math.max(4000, Math.floor((numCtx || 8192) * 1.6)));
    const notes = [];
    for (let i = 0; i < parts.length; i++) {
      onProgress?.(i / (parts.length + 1), `Reading part ${i + 1} of ${parts.length} of the transcript`);
      const r = await this.json(model, 'You summarise video transcripts. Use only what is said. Answer JSON: {"points":[{"time":"m:ss","text":"..."}]} with up to 8 key points.', parts[i], { numCtx, threads, signal });
      for (const p of Array.isArray(r.points) ? r.points.slice(0, 8) : []) notes.push(`[${cleanLine(p.time, 10)}] ${cleanLine(p.text, 240)}`);
    }
    onProgress?.(parts.length / (parts.length + 1), 'Writing titles, description and chapters');
    const raw = await this.json(model,
      `You write YouTube metadata for a ${kind} using only facts from the notes. Never invent names, results or claims. Titles at most 100 characters, no < or >. Description at most 900 characters, plain text. Chapters use times from the notes. Answer JSON: {"titles":["..."],"description":"...","tags":["..."],"chapters":[{"time":"m:ss","title":"..."}]}`,
      `Video file: ${cleanLine(name, 120)}\nLength: ${clock(duration)}\nNotes from the transcript:\n${notes.join('\n')}`, { numCtx, threads, signal });
    return validateMetadata(raw, segments, duration);
  }

  async meeting({ model, segments, numCtx, threads, signal, onProgress }) {
    await this.ensure(model);
    const parts = chunks(segments, Math.max(4000, Math.floor((numCtx || 8192) * 1.6)));
    const merged = { summaries: [], decisions: [], actionItems: [] };
    for (let i = 0; i < parts.length; i++) {
      onProgress?.(i / parts.length, `Reading part ${i + 1} of ${parts.length} of the meeting`);
      const r = await this.json(model,
        'You take meeting minutes from a transcript. Use only what is said. For every decision and action item copy an exact quote of 6 to 30 words from the transcript as "evidence". Give an owner or due date only if the speaker states it in that quote; otherwise use null. Do not guess. Answer JSON: {"summary":"...","decisions":[{"text":"...","evidence":"..."}],"actionItems":[{"task":"...","owner":null,"due":null,"evidence":"..."}]}',
        parts[i], { numCtx, threads, signal });
      if (r.summary) merged.summaries.push(cleanLine(r.summary, 1500));
      merged.decisions.push(...(Array.isArray(r.decisions) ? r.decisions : []));
      merged.actionItems.push(...(Array.isArray(r.actionItems) ? r.actionItems : Array.isArray(r.action_items) ? r.action_items : []));
    }
    let summary = merged.summaries.join(' ');
    if (merged.summaries.length > 1) {
      onProgress?.(0.95, 'Combining the summary');
      const r = await this.json(model, 'Combine these partial meeting summaries into one summary of at most 8 sentences. Use only the given text. Answer JSON: {"summary":"..."}', merged.summaries.join('\n\n'), { numCtx, threads, signal });
      summary = r.summary || summary;
    }
    return validateMeeting({ summary, decisions: merged.decisions, actionItems: merged.actionItems }, segments);
  }
}

function meetingMarkdown(name, meeting) {
  const lines = [`# Meeting notes: ${name}`, '', '_Generated on this PC from the transcript. Owners and dates appear only where someone said them._', '', '## Summary', '', meeting.summary || '(No summary.)', '', '## Decisions', ''];
  lines.push(...(meeting.decisions.length ? meeting.decisions.map(d => `- ${d.text} _(at ${clock(d.at)}: “${d.evidence}”)_`) : ['- None found.']), '', '## Action items', '');
  lines.push(...(meeting.actionItems.length ? meeting.actionItems.map(a => `- [ ] ${a.text} — owner: ${a.owner || 'not stated'}; due: ${a.due || 'not stated'} _(at ${clock(a.at)}: “${a.evidence}”)_`) : ['- None found.']));
  return `${lines.join('\n')}\n`;
}

module.exports = { VideoAI, OLLAMA, TITLE_MAX, DESCRIPTION_MAX_BYTES, stamp, clock, parseClock, cues, toSrt, toVtt, clipCues, retimeSegments, plainText, cleanChapters, transcriptChapters, chapterText, cleanLine, cleanDescription, cleanTags, findQuote, validateMeeting, validateMetadata, chunks, meetingMarkdown };
