'use strict';
// AI Video Manager pages: Dashboard, Editor, Uploader, Highlights, Shorts, Thumbnails, Meetings,
// Upload history, AI models and Settings. Every button calls /api/video/action, which queues real
// work (FFmpeg, Faster Whisper, PySceneDetect/OpenCV, Ollama, YouTube) or explains what is missing.
// The browser only sends IDs and choices; file paths and programs come from the server.
(() => {
  // ---------- helpers ----------
  function h(tag, props, ...children) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(props || {})) {
      if (value == null || value === false) continue;
      if (key === 'class') node.className = value;
      else if (key === 'text') node.textContent = value;
      else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
      else if (value === true) node.setAttribute(key, '');
      else node.setAttribute(key, value);
    }
    for (const child of children.flat(Infinity)) if (child != null && child !== false) node.append(child instanceof Node ? child : String(child));
    return node;
  }
  async function request(url, body) {
    const r = await fetch(url, body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data.error || `Request failed (${r.status}).`);
    return data;
  }
  const api = url => request(url);
  const act = body => request('/api/video/action', body);
  const size = n => { if (!Number.isFinite(Number(n))) return '—'; const u = ['B', 'KB', 'MB', 'GB', 'TB']; let v = Number(n), i = 0; while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; } return `${v.toFixed(v >= 100 || i === 0 ? 0 : 1)} ${u[i]}`; };
  const clock = s => { const t = Math.max(0, Number(s) || 0), hh = Math.floor(t / 3600), mm = Math.floor(t / 60) % 60, ss = Math.floor(t % 60); return hh ? `${hh}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}` : `${mm}:${String(ss).padStart(2, '0')}`; };
  const precise = s => { const t = Math.max(0, Number(s) || 0); return `${clock(t)}.${Math.floor((t % 1) * 10)}`; };
  const parseTime = text => { const v = String(text).trim(); if (/^\d+(\.\d+)?$/.test(v)) return Number(v); const parts = v.split(':').map(Number); if (!parts.length || parts.some(n => !Number.isFinite(n) || n < 0)) return NaN; return parts.reduce((a, n) => a * 60 + n, 0); };
  const when = ms => ms ? new Date(ms).toLocaleString() : '—';
  const store = { get(k, d) { try { return localStorage.getItem(k) ?? d; } catch { return d; } }, set(k, v) { try { localStorage.setItem(k, v); } catch { } } };
  const button = (label, onClick, cls = 'btn quiet small', extra = {}) => h('button', { type: 'button', class: cls, onclick: onClick, ...extra }, label);
  const card = (title, ...children) => h('section', { class: 'pc-card vm-card' }, title ? h('h2', {}, title) : null, ...children);
  const field = (label, input, hint) => h('label', { class: 'vm-field' }, h('span', {}, label), input, hint ? h('small', { class: 'hint' }, hint) : null);
  const check = (label, checked, onchange) => { const input = h('input', { type: 'checkbox', checked: checked || null }); if (onchange) input.addEventListener('change', () => onchange(input.checked)); return { input, el: h('label', { class: 'check' }, input, label) }; };
  const select = (options, value) => h('select', {}, options.map(([v, t]) => h('option', { value: v, selected: String(v) === String(value) ? true : null }, t)));
  const number = (value, min, max, step = 1) => h('input', { type: 'number', value: String(value), min: String(min), max: String(max), step: String(step) });
  function bar(fraction, cls = '') { const outer = h('div', { class: `pcx-bar ${cls}`, 'aria-hidden': 'true' }); const inner = h('div', { class: 'pcx-bar-fill' }); inner.style.width = `${Math.max(0, Math.min(100, (fraction || 0) * 100)).toFixed(1)}%`; outer.append(inner); return outer; }
  const BADGE = { queued: ['warn', 'Queued'], running: ['eg', 'Running'], blocked: ['needs', 'Waiting'], done: ['on', 'Done'], failed: ['off', 'Failed'], cancelled: ['none', 'Cancelled'],
    waiting: ['warn', 'Being written'], ready: ['on', 'Ready'], missing: ['off', 'Missing'], duplicate: ['none', 'Duplicate'], ignored: ['none', 'Set aside'],
    pending: ['warn', 'Undecided'], approved: ['on', 'Approved'], rejected: ['none', 'Rejected'] };
  const badge = status => { const [cls, label] = BADGE[status] || ['none', status]; return h('span', { class: `badge ${cls}` }, label); };
  const streamUrl = (kind, id, download) => `/api/video/stream?${kind}=${encodeURIComponent(id)}${download ? '&download=1' : ''}`;
  function ask(title, lines, { yes = 'OK', kind = 'primary', phrase = null } = {}) {
    return new Promise(resolve => {
      const dialog = document.getElementById('dialog');
      let done = false;
      const finish = value => { if (done) return; done = true; if (dialog.open) dialog.close(); resolve(value); };
      const input = phrase ? h('input', { type: 'text', autocomplete: 'off', spellcheck: 'false', 'aria-label': `Type ${phrase}` }) : null;
      const ok = h('button', { type: 'button', class: `btn ${kind}`, disabled: phrase ? true : null, onclick: () => finish(phrase ? input.value : true) }, yes);
      if (input) input.addEventListener('input', () => { ok.disabled = input.value !== phrase; });
      dialog.className = '';
      dialog.replaceChildren(h('h2', {}, title), ...[].concat(lines).filter(Boolean).map(l => h('p', {}, l)),
        input ? field(`Type ${phrase} to confirm`, input) : null,
        h('div', { class: 'dialog-actions' }, h('button', { type: 'button', class: 'btn quiet', onclick: () => finish(false) }, 'Cancel'), ok));
      dialog.onclose = () => finish(false);
      dialog.showModal();
      (input || ok).focus();
    });
  }
  async function copy(text) { try { await navigator.clipboard.writeText(text); return true; } catch { return false; } }

  // ---------- page frame ----------
  window.videoManagerView = function (view, { section = 'dashboard' } = {}) {
    let stopped = false;
    const timers = new Set(), cleanups = [];
    const status = h('p', { class: 'x-status', role: 'status' });
    const say = (text, error = false) => { if (stopped) return; status.textContent = text || ''; status.className = `x-status${error ? ' c-red' : ''}`; };
    const run = async (body, then) => { try { const r = await act(body); say(r.message || 'Done.'); await then?.(r); return r; } catch (e) { say(e.message, true); return null; } };
    const later = (fn, ms) => { const t = setTimeout(() => { timers.delete(t); if (!stopped) fn(); }, ms); timers.add(t); };
    const ctx = { view, status, say, run, later, stopped: () => stopped, onCleanup: fn => cleanups.push(fn) };
    (PAGES[section] || PAGES.dashboard)(ctx);
    return () => { stopped = true; for (const t of timers) clearTimeout(t); for (const fn of cleanups) try { fn(); } catch { } };
  };
  function head(eyebrow, title, sub, actions) {
    return h('div', { class: 'page-head' }, h('div', {}, h('p', { class: 'eyebrow' }, eyebrow), h('h1', {}, title), sub ? h('p', { class: 'sub' }, sub) : null), actions ? h('div', { class: 'row' }, actions) : null);
  }

  // A video picker shared by the per-video pages, plus a live strip of that video's jobs. onLoad(detail)
  // runs when a video is chosen and again when one of its jobs finishes (unless you have unsaved edits).
  function mediaPage(ctx, { title, sub, filter = () => true, onLoad, top = null, onData = null }) {
    const picker = h('select', { 'aria-label': 'Video' });
    const jobsStrip = h('div', { class: 'vm-jobs-strip' });
    const body = h('div', { class: 'vm-body' });
    const reloadNote = h('p', { class: 'hint', hidden: true }, 'New results are ready. ', button('Show them', () => load(true), 'btn link'));
    ctx.view.append(head('VIDEO MANAGER', title, sub), ctx.status, top, h('div', { class: 'row vm-picker' }, h('label', { class: 'vm-inline' }, 'Video ', picker), reloadNote), jobsStrip, body);
    let list = [], current = null, lastFinished = null;
    ctx.dirty = false;
    ctx.markDirty = () => { ctx.dirty = true; };
    async function load(force = false) {
      if (!current) return;
      try {
        const detail = await api(`/api/video/media?id=${encodeURIComponent(current)}`);
        if (ctx.stopped()) return;
        ctx.detail = detail;
        renderJobs(detail.jobs);
        lastFinished = detail.jobs.filter(j => !['queued', 'running', 'blocked'].includes(j.status)).map(j => j.id + j.status).join();
        if (force || !body.childElementCount) { reloadNote.hidden = true; ctx.dirty = false; body.replaceChildren(); await onLoad(detail, body); }
      } catch (e) { ctx.say(e.message, true); }
    }
    function renderJobs(jobs) {
      const active = jobs.filter(j => ['queued', 'running', 'blocked'].includes(j.status));
      jobsStrip.replaceChildren(...active.map(j => h('div', { class: 'vm-job-line' }, badge(j.status), h('strong', {}, j.label), bar(j.progress, j.status === 'blocked' ? 'pcx-warn' : ''), h('span', { class: 'hint' }, j.message || ''),
        button('Cancel', () => ctx.run({ action: 'cancel', jobId: j.id }, () => load())))));
    }
    async function poll() {
      try {
        const v = await api('/api/video');
        if (ctx.stopped()) return;
        ctx.all = v;
        onData?.(v);
        list = v.media.filter(filter);
        const saved = current || store.get('mcp.video.media', '');
        current = list.some(m => m.id === saved) ? saved : list[0]?.id || null;
        const options = list.map(m => h('option', { value: m.id, selected: m.id === current ? true : null }, `${m.name} · ${m.probe ? clock(m.probe.duration) : m.status}`));
        if (picker.childElementCount !== options.length || [...picker.options].some((o, i) => o.value !== list[i]?.id)) picker.replaceChildren(...options);
        picker.value = current || '';
        if (!current) { body.replaceChildren(h('p', { class: 'empty' }, v.media.length ? 'No video here fits this page yet.' : `No videos yet. Put a finished video in ${v.paths.watch} and it appears here within a minute or two (or click Scan now on the Dashboard).`)); jobsStrip.replaceChildren(); return 15000; }
        const detail = await api(`/api/video/media?id=${encodeURIComponent(current)}`);
        if (ctx.stopped()) return;
        renderJobs(detail.jobs);
        const finished = detail.jobs.filter(j => !['queued', 'running', 'blocked'].includes(j.status)).map(j => j.id + j.status).join();
        if (!body.childElementCount || ctx.detail?.id !== detail.id) { ctx.detail = detail; lastFinished = finished; body.replaceChildren(); ctx.dirty = false; await onLoad(detail, body); }
        else if (finished !== lastFinished) { lastFinished = finished; if (ctx.dirty) { reloadNote.hidden = false; ctx.detail = detail; } else { ctx.detail = detail; body.replaceChildren(); await onLoad(detail, body); } }
        return detail.jobs.some(j => j.status === 'running') ? 2500 : 6000;
      } catch (e) { ctx.say(e.message, true); return 8000; }
    }
    picker.addEventListener('change', async () => {
      if (ctx.dirty && !(await ask('Leave unsaved changes?', ['Changes on this page have not been saved yet.'], { yes: 'Switch video', kind: 'red' }))) { picker.value = current; return; }
      current = picker.value; store.set('mcp.video.media', current); body.replaceChildren(); ctx.detail = null; load(true);
    });
    const loop = async () => { const next = await poll(); if (!ctx.stopped()) ctx.later(loop, next || 6000); };
    loop();
    ctx.reload = () => load(true);
    return { body, reload: () => load(true) };
  }
  // A <video> element for a source or output file, with subtitles when there is a VTT file.
  function player(ctx, detail, { artifactId = null, vertical = false } = {}) {
    const art = artifactId ? detail.artifacts.find(a => a.id === artifactId) : null;
    const vtt = detail.artifacts.find(a => a.kind === 'subtitles-vtt' && (a.meta?.forArtifactId || null) === (art && art.kind !== 'proxy' ? art.id : null) && (art && art.kind !== 'proxy' || !a.meta?.sourceStale));
    const src = art ? streamUrl('artifact', art.id) : detail.playable ? streamUrl('media', detail.id) : detail.proxyId ? streamUrl('artifact', detail.proxyId) : null;
    if (!src) return { el: h('div', { class: 'empty' }, 'This video’s format cannot play in the browser. Make a browser preview (an H.264 copy at 720p) to watch it here; the original stays untouched. ', button('Make browser preview', () => ctx.run({ action: 'job', mediaId: detail.id, type: 'proxy' }), 'btn small')), video: null };
    const video = h('video', { controls: true, preload: 'metadata', class: vertical ? 'vm-video vm-vertical' : 'vm-video', src });
    if (vtt) video.append(h('track', { kind: 'subtitles', label: 'Subtitles', srclang: vtt.meta?.language || 'en', src: streamUrl('artifact', vtt.id) }));
    return { el: video, video };
  }
  // Plays one range and pauses at its end.
  function playRange(video, start, end) {
    if (!video) return;
    video.currentTime = Math.max(0, start);
    const stop = () => { if (video.currentTime >= end) { video.pause(); video.removeEventListener('timeupdate', stop); } };
    video.addEventListener('timeupdate', stop);
    video.play().catch(() => { });
  }
  function outputs(ctx, detail, kinds, { onPlay, onUse, vertical = false } = {}) {
    const list = detail.artifacts.filter(a => kinds.includes(a.kind)).sort((a, b) => b.at - a.at);
    if (!list.length) return h('p', { class: 'hint' }, 'Nothing rendered yet.');
    const preview = h('div', { class: 'vm-output-preview' });
    return h('div', { class: 'vm-outputs' }, list.map(a => h('div', { class: 'vm-output' },
      h('div', {}, h('strong', {}, a.name), h('span', { class: 'hint' }, ` · ${size(a.size)} · ${when(a.at)}${a.meta?.duration ? ` · ${clock(a.meta.duration)}` : ''}`)),
      h('div', { class: 'row' },
        onPlay ? button('Play', () => { const p = player(ctx, detail, { artifactId: a.id }); preview.replaceChildren(h('h3', {}, a.name), p.el); p.video?.play().catch(() => { }); }) : null,
        onUse ? button('Use for upload', () => onUse(a)) : null,
        h('a', { class: 'btn quiet small', href: streamUrl('artifact', a.id, true) }, 'Download'),
        button('Show in folder', () => ctx.run({ action: 'open', target: 'artifact', mediaId: detail.id, artifactId: a.id })),
        button('Delete', async () => { if (await ask('Delete this output file?', [`${a.name} will be deleted. The original video is not affected.`], { yes: 'Delete', kind: 'red' })) ctx.run({ action: 'artifact-delete', mediaId: detail.id, artifactId: a.id }, () => ctx.reload()); })),
      vertical && a.kind === 'short' ? h('video', { controls: true, preload: 'metadata', class: 'vm-video vm-vertical vm-small', src: streamUrl('artifact', a.id) }) : null)), preview);
  }

  // ---------- Dashboard ----------
  function dashboard(ctx) {
    const actions = h('div', { class: 'row' });
    const banner = h('div');
    const stats = h('div', { class: 'stats vm-stats' });
    const waiting = h('div'), mediaBox = h('div'), jobsBox = h('div'), logBox = h('div', { class: 'vm-log', hidden: true });
    ctx.view.append(head('VIDEO MANAGER', 'AI Video Manager', 'Finished videos in the watch folder are picked up automatically, processed on this PC, and uploaded to YouTube only after a dry run and your approval. Originals are never changed.', actions),
      ctx.status, banner, stats, card('Being written', waiting), card('Videos', mediaBox), card('Job queue', jobsBox, logBox));
    let data = null, logJob = null, logPos = -1;
    const stat = (title, value, detail, color = 'cyan') => h('div', { class: 'stat' }, h('span', { class: 'stat-title' }, title), h('span', { class: `stat-value c-${color}` }, value), h('span', { class: 'stat-detail' }, detail));
    function draw() {
      const v = data;
      actions.replaceChildren(
        button('Scan now', () => ctx.run({ action: 'scan' }, refresh), 'btn small'),
        button(v.queue.paused ? 'Resume queue' : 'Pause queue', () => ctx.run({ action: 'pause', paused: !v.queue.paused }, refresh), 'btn quiet small'),
        button('Open watch folder', () => ctx.run({ action: 'open', target: 'watch' })), button('Open output folder', () => ctx.run({ action: 'open', target: 'output' })));
      banner.replaceChildren(...[
        v.paths.configError ? h('div', { class: 'page-error', role: 'alert' }, h('p', {}, v.paths.configError)) : null,
        v.watch && !v.watch.ok ? h('div', { class: 'page-error', role: 'alert' }, h('p', {}, v.watch.error)) : null,
        !v.queue.started ? h('p', { class: 'hint' }, 'Background scanning and processing run in the main panel. This instance only shows the data.') : null
      ].filter(Boolean));
      const active = v.jobs.filter(j => ['queued', 'running', 'blocked'].includes(j.status));
      const d = v.deps;
      const depsText = !d ? 'Not checked yet' : [d.ffmpeg.ok ? 'FFmpeg ✓' : 'FFmpeg missing', d.python.ok ? 'Python ✓' : 'Python missing', d.packages?.fasterWhisper?.ok ? 'Whisper ✓' : 'Whisper missing'].join(' · ');
      stats.replaceChildren(
        stat('Queue', v.queue.paused ? 'Paused' : `${active.filter(j => j.status === 'running').length} running`, `${active.filter(j => j.status === 'queued').length} queued · ${active.filter(j => j.status === 'blocked').length} waiting`, v.queue.paused ? 'yellow' : 'cyan'),
        stat('Gaming', v.queue.gaming.on ? 'Paused for gaming' : 'Not gaming', v.queue.gaming.on ? v.queue.gaming.why : v.settings.limits.pauseWhileGaming ? 'Processing pauses while Turbo or a game runs' : 'Pause while gaming is off', v.queue.gaming.on ? 'yellow' : 'green'),
        stat('Tools', !d ? '—' : d.ffmpeg.ok && d.python.ok ? 'Ready' : 'Setup needed', depsText, !d ? 'dim' : d.ffmpeg.ok && d.python.ok ? 'green' : 'yellow'),
        stat('YouTube', v.account.connected ? 'Connected' : 'Not connected', v.realUploads.enabled ? 'Real uploads allowed (each needs approval)' : 'Dry runs only (real uploads off)', v.account.connected ? 'green' : 'dim'));
      waiting.replaceChildren(v.waiting.length ? h('ul', { class: 'vm-list' }, v.waiting.map(w => h('li', {}, h('strong', {}, w.name), ` · ${size(w.size)} · waiting because ${w.reason}. Checked ${w.checks} time${w.checks === 1 ? '' : 's'}; needs ${v.settings.watch.stableSeconds} s unchanged.`)))
        : h('p', { class: 'hint' }, `Nothing is being written. A file counts as finished once its size and time stay the same for ${v.settings.watch.stableSeconds} s across two scans and no program holds it open (Windows cannot guarantee a program is done, so ffprobe must also read it).`));
      const profiles = v.profiles.map(p => [p.id, p.name]);
      mediaBox.replaceChildren(v.media.length ? h('div', { class: 'table-wrap' }, h('table', { class: 'vm-table' },
        h('thead', {}, h('tr', {}, ['Video', 'Length', 'Picture', 'Status', 'Progress', 'Process', ''].map(t => h('th', {}, t)))),
        h('tbody', {}, v.media.map(m => {
          const prof = select(profiles, m.profile || v.settings.watch.autoProfile);
          return h('tr', {},
            h('td', {}, h('strong', {}, m.name), h('div', { class: 'hint' }, `${size(m.size)} · found ${when(m.firstSeen)}${m.counts.pendingCuts ? ` · ${m.counts.pendingCuts} cuts to review` : ''}${m.uploads ? ` · uploaded ${m.uploads}×` : ''}`)),
            h('td', {}, m.probe ? clock(m.probe.duration) : '—'),
            h('td', {}, m.probe ? `${m.probe.width}×${m.probe.height}${m.probe.fps ? ` ${Math.round(m.probe.fps)} fps` : ''}${m.playable ? '' : ' · needs preview'}` : '—'),
            h('td', {}, badge(m.status)),
            h('td', {}, m.active.length ? m.active.map(j => h('div', { class: 'vm-mini' }, h('span', { class: 'hint' }, j.label), bar(j.progress))) : h('span', { class: 'hint' }, 'Idle')),
            h('td', {}, h('div', { class: 'row' }, prof, button('Process', () => ctx.run({ action: 'process', mediaId: m.id, profile: prof.value }, refresh), 'btn small'))),
            h('td', {}, h('div', { class: 'row' },
              h('a', { class: 'btn quiet small', href: '/video/editor', 'data-link': true, onclick: () => store.set('mcp.video.media', m.id) }, 'Edit'),
              h('a', { class: 'btn quiet small', href: '/video/uploader', 'data-link': true, onclick: () => store.set('mcp.video.media', m.id) }, 'Upload'),
              button(m.status === 'ignored' ? 'Restore' : 'Set aside', () => ctx.run({ action: 'media-ignore', mediaId: m.id, ignored: m.status !== 'ignored' }, refresh)),
              button('Remove', async () => { if (await ask('Remove from the list?', ['The original video and output files are kept. If it is still in the watch folder it is found again on the next scan.'], { yes: 'Remove', kind: 'red' })) ctx.run({ action: 'media-forget', mediaId: m.id }, refresh); }))));
        }))))
        : h('p', { class: 'empty' }, `No videos yet. Save a finished video into ${v.paths.watch}.`));
      jobsBox.replaceChildren(h('div', { class: 'row between' }, h('p', { class: 'hint' }, `Up to ${v.settings.limits.maxJobs} job${v.settings.limits.maxJobs === 1 ? '' : 's'} at once, ${v.settings.limits.cpuThreads} CPU threads, ${v.settings.limits.priority} priority, encoder ${v.encoder}. Graphics jobs never overlap.`), button('Clear finished', () => ctx.run({ action: 'clear-jobs' }, refresh))),
        v.jobs.length ? h('div', { class: 'table-wrap' }, h('table', { class: 'vm-table' }, h('thead', {}, h('tr', {}, ['Step', 'Video', 'Status', 'Progress', 'Details', ''].map(t => h('th', {}, t)))),
          h('tbody', {}, v.jobs.slice(0, 60).map(j => h('tr', {},
            h('td', {}, j.label), h('td', {}, j.media || '—'), h('td', {}, badge(j.status)),
            h('td', {}, bar(j.progress, j.status === 'failed' ? 'pcx-bad' : j.status === 'blocked' ? 'pcx-warn' : ''), h('span', { class: 'hint' }, `${Math.round((j.progress || 0) * 100)}%`)),
            h('td', {}, h('span', { class: j.status === 'failed' ? 'c-red' : 'hint' }, j.message || ''), j.attempts > 1 ? h('div', { class: 'hint' }, `Attempt ${j.attempts} of ${j.maxAttempts}`) : null, j.waitingFor ? h('div', { class: 'hint' }, 'Waits for an earlier step') : null),
            h('td', {}, h('div', { class: 'row' },
              ['queued', 'running', 'blocked'].includes(j.status) ? button('Cancel', () => ctx.run({ action: 'cancel', jobId: j.id }, refresh)) : null,
              ['failed', 'cancelled', 'blocked'].includes(j.status) ? button('Retry', () => ctx.run({ action: 'retry', jobId: j.id }, refresh)) : null,
              button(logJob === j.id ? 'Hide log' : 'Log', () => { logJob = logJob === j.id ? null : j.id; logPos = -1; logBox.replaceChildren(); logBox.hidden = !logJob; draw(); if (logJob) readLog(); }))))))))
          : h('p', { class: 'hint' }, 'The queue is empty.'));
    }
    async function readLog() {
      if (!logJob || ctx.stopped()) return;
      try {
        const r = await api(`/api/video/log?id=${logJob}&pos=${logPos}`);
        if (r.missing && logPos < 0) logBox.replaceChildren(h('div', { class: 'ln' }, 'No log lines yet.'));
        for (const line of r.lines) logBox.append(h('div', { class: 'ln' }, line));
        logPos = r.pos; logBox.scrollTop = logBox.scrollHeight;
      } catch (e) { logBox.append(h('div', { class: 'ln c-red' }, e.message)); }
      ctx.later(readLog, 2000);
    }
    async function refresh() {
      try { data = await api('/api/video'); if (!ctx.stopped()) draw(); } catch (e) { ctx.say(e.message, true); }
    }
    const loop = async () => { await refresh(); ctx.later(loop, data?.jobs.some(j => j.status === 'running') ? 2500 : 5000); };
    loop();
  }

  // ---------- Editor: silences, unnecessary footage, audio clean-up ----------
  function editor(ctx) {
    mediaPage(ctx, { title: 'Video editor', sub: 'Review proposed cuts (long silences and scenes that look unnecessary), add your own, and render an edited copy with normalised loudness and less background noise. Nothing is removed until you approve it, and the original stays untouched.',
      filter: m => m.status !== 'duplicate', onLoad: async (d, body) => {
        let cuts = d.cuts.map(c => ({ ...c }));
        const p = player(ctx, d);
        const timeline = h('div', { class: 'vm-timeline', title: 'Click to jump' });
        const duration = d.probe?.duration || 0;
        const table = h('div');
        function drawTimeline() {
          timeline.replaceChildren(...cuts.map(c => { const seg = h('span', { class: `vm-seg ${c.decision} k-${c.kind}`, title: `${precise(c.start)}–${precise(c.end)} · ${c.reason}` }); seg.style.left = `${(c.start / duration) * 100}%`; seg.style.width = `${Math.max(0.3, ((c.end - c.start) / duration) * 100)}%`; return seg; }));
          if (p.video) { const head = h('span', { class: 'vm-playhead' }); timeline.append(head); const move = () => { head.style.left = `${(p.video.currentTime / duration) * 100}%`; }; p.video.addEventListener('timeupdate', move); move(); }
        }
        timeline.addEventListener('click', e => { if (!p.video || !duration) return; const r = timeline.getBoundingClientRect(); p.video.currentTime = ((e.clientX - r.left) / r.width) * duration; });
        function drawTable() {
          ctx.dirty = true;
          table.replaceChildren(cuts.length ? h('div', { class: 'table-wrap' }, h('table', { class: 'vm-table' },
            h('thead', {}, h('tr', {}, ['Kind', 'Start', 'End', 'Length', 'Confidence', 'Why', 'Decision', ''].map(t => h('th', {}, t)))),
            h('tbody', {}, cuts.map((c, i) => {
              const start = h('input', { type: 'text', value: precise(c.start), class: 'vm-time', 'aria-label': 'Start' }), end = h('input', { type: 'text', value: precise(c.end), class: 'vm-time', 'aria-label': 'End' });
              const update = () => { const s = parseTime(start.value), e = parseTime(end.value); if (Number.isFinite(s) && Number.isFinite(e) && e > s) { c.start = s; c.end = Math.min(e, duration); drawTimeline(); ctx.markDirty(); } else ctx.say('Use times like 1:23.4 (end after start).', true); };
              start.addEventListener('change', update); end.addEventListener('change', update);
              const decide = value => () => { c.decision = value; drawTable(); drawTimeline(); };
              return h('tr', { class: `vm-cut ${c.decision}` },
                h('td', {}, c.kind === 'silence' ? 'Silence' : c.kind === 'scene' ? 'Scene' : 'Yours'), h('td', {}, start), h('td', {}, end), h('td', {}, `${(c.end - c.start).toFixed(1)} s`),
                h('td', {}, c.kind === 'manual' ? '—' : `${Math.round((c.confidence || 0) * 100)}%`, c.kind !== 'manual' && c.confidence < 0.7 ? h('div', { class: 'hint' }, 'uncertain') : null),
                h('td', { class: 'hint' }, c.reason || ''),
                h('td', {}, badge(c.decision), h('div', { class: 'row' }, button('Approve', decide('approved'), c.decision === 'approved' ? 'btn small green' : 'btn quiet small'), button('Reject', decide('rejected')), button('Undecided', decide('pending')))),
                h('td', {}, h('div', { class: 'row' }, button('Preview', () => playRange(p.video, Math.max(0, c.start - 2), Math.min(duration, c.end + 1.5))), c.kind === 'manual' ? button('Remove', () => { cuts.splice(i, 1); drawTable(); drawTimeline(); }) : null)));
            })))) : h('p', { class: 'hint' }, 'No proposed cuts yet. Run "Find long silences" or "Score scenes", or add a cut at the current position.'));
        }
        const counts = () => `${cuts.filter(c => c.decision === 'approved').length} approved · ${cuts.filter(c => c.decision === 'pending').length} undecided · ${cuts.filter(c => c.decision === 'rejected').length} rejected`;
        const save = () => ctx.run({ action: 'cuts', mediaId: d.id, cuts: cuts.map(c => ({ id: c.id, start: c.start, end: c.end, decision: c.decision })) }, () => { ctx.dirty = false; ctx.reload(); });
        const prof = (ctx.all?.profiles || []).find(x => x.id === (d.profile || 'youtube'))?.audio || { normalize: true, target: -14, denoise: false, denoiseStrength: 'medium' };
        const normalize = check('Normalise loudness (EBU R128, two passes)', prof.normalize), target = number(prof.target, -30, -5, 0.5);
        const denoise = check('Reduce background noise (FFT noise filter)', prof.denoise), strength = select([['light', 'Light'], ['medium', 'Medium'], ['strong', 'Strong']], prof.denoiseStrength);
        const applyCuts = check('Remove the approved cuts', true);
        body.append(
          h('div', { class: 'vm-grid' },
            card('Preview', p.el, duration ? timeline : null, h('p', { class: 'hint' }, 'Green: approved cuts · amber: undecided · grey: rejected. Click the bar to jump.')),
            card('Find cuts',
              h('p', {}, d.summary.silence ? `Silences: ${d.summary.silence.count} found (${d.summary.silence.seconds} s), ${when(d.summary.silence.at)}.` : 'Long silences have not been measured yet.'),
              h('p', {}, d.summary.scenes ? `Scenes: ${d.summary.scenes.count} scored, ${d.summary.scenes.flagged} look unnecessary (static, blank or repeated).` : 'Scenes have not been scored yet (needs PySceneDetect and OpenCV).'),
              h('div', { class: 'row' }, button('Find long silences', () => ctx.run({ action: 'job', mediaId: d.id, type: 'silence' }), 'btn small'), button('Score scenes', () => ctx.run({ action: 'job', mediaId: d.id, type: 'scenes' }), 'btn small')),
              h('p', { class: 'hint' }, 'Scene scores are measurements (motion, brightness, similarity), not an understanding of the content: check each one with Preview.'))),
          card('Proposed cuts',
            h('div', { class: 'row between' }, h('span', { class: 'hint' }, counts()), h('div', { class: 'row' },
              button('Add cut at current position', () => { const t = p.video ? p.video.currentTime : 0; cuts.push({ id: null, kind: 'manual', start: t, end: Math.min(duration, t + 3), confidence: 1, reason: 'Added by you', decision: 'approved' }); cuts.sort((a, b) => a.start - b.start); drawTable(); drawTimeline(); }),
              button('Approve confident silences (≥ 80%)', () => { for (const c of cuts) if (c.kind === 'silence' && c.decision === 'pending' && c.confidence >= 0.8) c.decision = 'approved'; drawTable(); drawTimeline(); }),
              button('Reject all undecided', () => { for (const c of cuts) if (c.decision === 'pending') c.decision = 'rejected'; drawTable(); drawTimeline(); }),
              button('Save decisions', save, 'btn small primary'))),
            table),
          card('Render an edited copy',
            h('div', { class: 'vm-form' }, applyCuts.el, h('div', { class: 'row' }, normalize.el, field('Target loudness (LUFS)', target, 'YouTube plays at about −14 LUFS.')), h('div', { class: 'row' }, denoise.el, field('Strength', strength))),
            h('div', { class: 'row' }, button('Render edited copy', async () => {
              if (ctx.dirty && !(await ask('Save the cut decisions first?', ['Unsaved decisions are not used by the render.'], { yes: 'Save and render' }))) return;
              if (ctx.dirty) { try { await act({ action: 'cuts', mediaId: d.id, cuts: cuts.map(c => ({ id: c.id, start: c.start, end: c.end, decision: c.decision })) }); } catch (e) { ctx.say(e.message, true); return; } }
              ctx.dirty = false;
              ctx.run({ action: 'render', mediaId: d.id, applyCuts: applyCuts.input.checked, normalize: normalize.input.checked, target: Number(target.value), denoise: denoise.input.checked, denoiseStrength: strength.value });
            }, 'btn small primary')),
            h('p', { class: 'hint' }, 'Only approved cuts are removed; undecided ones are kept. Without cuts, the video is copied unchanged and only the audio is processed.'),
            h('h3', {}, 'Rendered copies'), outputs(ctx, d, ['render', 'proxy'], { onPlay: a => { if (p.video) { p.video.src = streamUrl('artifact', a.id); p.video.play().catch(() => { }); } } })),
          d.transcript ? card('Transcript', h('div', { class: 'vm-transcript' }, d.transcript.preview.map(s => h('button', { type: 'button', class: 'vm-seg-line', onclick: () => { if (p.video) { p.video.currentTime = s.start; p.video.play().catch(() => { }); } } }, h('span', { class: 'hint' }, clock(s.start)), ` ${s.text}`))),
            d.transcript.segments > d.transcript.preview.length ? h('p', { class: 'hint' }, `Showing the first ${d.transcript.preview.length} of ${d.transcript.segments} lines. The full transcript is on Meeting summaries.`) : null) : null);
        drawTable(); drawTimeline(); ctx.dirty = false;
      } });
  }

  // ---------- Uploader ----------
  function uploader(ctx) {
    const params = new URLSearchParams(location.search);
    if (params.get('youtube') === 'connected') ctx.say('YouTube connected.');
    if (params.get('youtube') === 'failed') ctx.say('Connecting YouTube did not finish. See the account box for details and try again.', true);
    const accountBox = card('YouTube account'), uploadsBox = card('Real uploads');
    let accountKey = null;
    mediaPage(ctx, {
      top: h('div', { class: 'vm-grid' }, accountBox, uploadsBox),
      onData: v => { const key = JSON.stringify([v.account, v.realUploads]); if (key !== accountKey) { accountKey = key; drawAccount(v); drawRealUploads(v); } }, title: 'YouTube uploader', sub: 'Prepare the title, description, visibility, thumbnail and captions, check them with a dry run, approve, then upload. Visibility is unlisted unless you choose otherwise; YouTube’s own default (public) is never used.',
      filter: m => !['duplicate', 'ignored'].includes(m.status), onLoad: async (d, body) => {
        const v = ctx.all;
        const draft = d.draft;
        const files = [['', `Original: ${d.name}`], ...d.artifacts.filter(a => ['render', 'reel', 'short', 'proxy'].includes(a.kind)).map(a => [a.id, `${a.kind === 'render' ? 'Edited' : a.kind === 'reel' ? 'Highlight reel' : a.kind === 'short' ? 'Short' : 'Preview (low quality)'}: ${a.name}`])];
        const fileSel = select(files, draft.fileArtifactId || '');
        const title = h('input', { type: 'text', value: draft.title, maxlength: '100' }), titleCount = h('small', { class: 'hint' });
        const description = h('textarea', { rows: '10' }); description.value = draft.description;
        const descCount = h('small', { class: 'hint' });
        const tags = h('input', { type: 'text', value: draft.tags.join(', ') });
        const category = select(Object.entries(v.categories), draft.categoryId);
        const language = h('input', { type: 'text', value: draft.language || '', placeholder: 'en', class: 'vm-short-input' });
        const privacy = select([['unlisted', 'Unlisted (default): only people with the link'], ['private', 'Private: only you'], ['public', 'Public: everyone (needs extra confirmation)']], draft.privacy);
        const kids = select([['false', 'No, it is not made for kids'], ['true', 'Yes, it is made for kids']], String(draft.madeForKids));
        const synthetic = check('Contains realistic altered or synthetic content', draft.syntheticMedia), paid = check('Includes paid promotion', draft.paidPlacement);
        const notifySubs = check('Notify subscribers', draft.notifySubscribers), again = check('Upload again anyway (this file was uploaded before)', draft.allowDuplicate);
        const thumbs = select([['', 'None (YouTube picks one)'], ...d.artifacts.filter(a => ['thumbnail', 'frame'].includes(a.kind)).map(a => [a.id, `${a.kind === 'thumbnail' ? 'Thumbnail' : 'Frame'}: ${a.name}`])], draft.thumbnailArtifactId || '');
        const captions = select([], '');
        const fillCaptions = (initial = false) => {
          const file = d.artifacts.find(a => a.id === fileSel.value), fileId = file?.kind === 'proxy' ? null : fileSel.value || null;
          const matching = d.artifacts.filter(a => ['subtitles-srt', 'subtitles-vtt'].includes(a.kind) && (a.meta?.forArtifactId || null) === fileId && (fileId || !a.meta?.sourceStale));
          const chosen = initial ? draft.captionsArtifactId || '' : matching.find(a => a.kind === 'subtitles-srt')?.id || '';
          captions.replaceChildren(...[['', 'None'], ...matching.map(a => [a.id, a.name])].map(([value, label]) => h('option', { value, selected: value === chosen ? true : null }, label)));
        };
        fillCaptions(true); fileSel.addEventListener('change', () => fillCaptions());
        const counters = () => { titleCount.textContent = `${title.value.length} / 100 characters`; const b = new TextEncoder().encode(description.value).length; descCount.textContent = `${b} / 5000 bytes`; descCount.className = b > 5000 ? 'c-red' : 'hint'; };
        for (const input of [fileSel, title, description, tags, category, language, privacy, kids, synthetic.input, paid.input, notifySubs.input, again.input, thumbs, captions]) { input.addEventListener('input', () => { ctx.markDirty(); counters(); }); input.addEventListener('change', ctx.markDirty); }
        counters();
        const values = () => ({ fileArtifactId: fileSel.value || null, title: title.value, description: description.value, tags: tags.value, categoryId: category.value, language: language.value.trim(), privacy: privacy.value,
          madeForKids: kids.value === 'true', syntheticMedia: synthetic.input.checked, paidPlacement: paid.input.checked, notifySubscribers: notifySubs.input.checked, allowDuplicate: again.input.checked,
          thumbnailArtifactId: thumbs.value || null, captionsArtifactId: captions.value || null });
        const saveDraft = () => act({ action: 'draft', mediaId: d.id, draft: values() }).then(r => { ctx.dirty = false; ctx.say(r.message); return r; });
        const s = d.suggestions;
        const suggestions = card('Suggestions from the transcript',
          s ? [h('p', { class: 'hint' }, `Written by ${s.model} (Ollama, on this PC) from the transcript on ${when(s.at)}. Check facts before using them.`),
            ...s.titles.map(t => h('div', { class: 'row' }, h('span', {}, t), button('Use title', () => { title.value = t; counters(); ctx.markDirty(); }))),
            s.description ? h('div', {}, h('p', { class: 'vm-pre' }, s.description), button('Use description', () => { description.value = s.description; counters(); ctx.markDirty(); })) : null,
            s.tags?.length ? h('div', { class: 'row' }, h('span', { class: 'hint' }, s.tags.join(', ')), button('Use tags', () => { tags.value = s.tags.join(', '); ctx.markDirty(); })) : null]
            : h('p', { class: 'hint' }, v.settings.ollama.enabled ? 'No AI suggestions yet. They need a transcript first.' : 'AI titles and descriptions are off. Turn on Ollama on AI models (it must already be running).'),
          h('div', { class: 'row' }, button('Write suggestions with local AI', () => ctx.run({ action: 'job', mediaId: d.id, type: 'metadata' }), 'btn small'), !d.transcript ? button('Transcribe first', () => ctx.run({ action: 'job', mediaId: d.id, type: 'transcribe' }), 'btn small') : null),
          h('h3', {}, 'Chapters'),
          d.chapters?.length ? h('pre', { class: 'vm-pre' }, d.chapters.map(c => `${clock(c.at)} ${c.title}`).join('\n')) : h('p', { class: 'hint' }, 'No chapters yet.'),
          h('p', { class: 'hint' }, d.chaptersSource === 'ai' ? 'From the AI suggestions.' : d.chaptersSource === 'transcript' ? 'From pauses in the speech, named with the first words spoken (quoted, not summarised).' : ''),
          h('div', { class: 'row' },
            button('Chapters from pauses', () => ctx.run({ action: 'chapters', mediaId: d.id }, () => ctx.reload())),
            d.aiChapters?.length ? button('Use AI chapters', () => ctx.run({ action: 'chapters', mediaId: d.id, source: 'ai' }, () => ctx.reload())) : null,
            d.chapters?.length ? button('Add chapters to description', () => { description.value = `${description.value.trim()}\n\n${d.chapters.map(c => `${clock(c.at)} ${c.title}`).join('\n')}`.trim(); counters(); ctx.markDirty(); }) : null));
        const result = h('div');
        const u = d.upload;
        const state = h('p', {}, u.error ? h('span', { class: 'c-red' }, u.error) : u.approved ? h('span', { class: 'c-green' }, `Approved as ${u.approvedPrivacy}. Any change clears the approval.`) : u.dryRunCurrent ? 'Dry run passed for these details. Approve to allow the upload.' : 'Run a dry run to check these details.');
        const ready = v.realUploads.enabled && u.approved && v.account.connected;
        body.append(h('div', { class: 'vm-grid' },
          card('Upload details',
            h('div', { class: 'vm-form' },
              field('File to upload', fileSel, 'The original, or an edited copy, reel or Short made here.'),
              field('Title', title, titleCount), field('Description', description, descCount), field('Tags (comma separated)', tags),
              h('div', { class: 'row' }, field('Category', category), field('Language', language)),
              field('Visibility', privacy, 'Sent to YouTube as privacyStatus every time.'), field('Audience', kids, 'YouTube requires this answer.'),
              synthetic.el, paid.el, notifySubs.el, field('Custom thumbnail', thumbs, 'Make one on Thumbnails. Needs a phone-verified channel.'),
              field('Captions', captions, v.settings.upload.captions ? 'Sent with captions.insert (400 quota units).' : 'Caption upload is off in Settings; you can still download the file.'), again.el),
            h('div', { class: 'row' },
              button('Save details', () => saveDraft().then(() => ctx.reload()).catch(e => ctx.say(e.message, true)), 'btn small'),
              button('Dry run', async () => { try { if (ctx.dirty) await saveDraft(); const r = await act({ action: 'dry-run', mediaId: d.id }); ctx.dirty = false; ctx.say(r.message, !r.dryRun.ok); await ctx.reload(); } catch (e) { ctx.say(e.message, true); } }, 'btn small primary'),
              button('Approve', async () => {
                if (ctx.dirty) { ctx.say('Save the details and run the dry run again first.', true); return; }
                const pub = privacy.value === 'public';
                const answer = await ask(pub ? 'Approve a PUBLIC upload?' : `Approve this ${privacy.value} upload?`, [pub ? 'Anyone will be able to find and watch this video.' : 'Only these exact details are approved. Changing anything clears the approval.', `Title: ${title.value}`], pub ? { yes: 'Approve public upload', kind: 'red', phrase: v.phrases.public } : { yes: 'Approve' });
                if (answer) ctx.run({ action: 'approve', mediaId: d.id, phrase: pub ? answer : undefined }, () => ctx.reload());
              }, 'btn small green', { disabled: !u.dryRunCurrent || ctx.dirty ? true : null }),
              u.approved ? button('Withdraw approval', () => ctx.run({ action: 'revoke', mediaId: d.id }, () => ctx.reload())) : null,
              button('Upload to YouTube', async () => { if (ctx.dirty) { ctx.say('Save your changes, run the dry run and approve those exact details first.', true); return; } if (await ask('Upload now?', [`"${title.value}" goes to YouTube as ${privacy.value}.`, 'It pauses while gaming and resumes from the same place.'], { yes: 'Upload' })) ctx.run({ action: 'upload', mediaId: d.id }, () => ctx.reload()); }, 'btn small primary', { disabled: ready ? null : true })),
            state,
            !ready ? h('p', { class: 'hint' }, [!v.realUploads.enabled ? 'Real uploads are off.' : null, !v.account.connected ? 'YouTube is not connected.' : null, !u.approved ? 'This upload is not approved.' : null].filter(Boolean).join(' ')) : null,
            result),
          suggestions));
        function drawDryRun(r) {
          if (!r) return result.replaceChildren();
          result.replaceChildren(h('h3', {}, `Dry run · ${when(r.at)}${r.stale ? ' (out of date: details changed)' : ''}`),
            r.blockers.length ? h('ul', { class: 'vm-list c-red' }, r.blockers.map(b => h('li', {}, b))) : h('p', { class: 'c-green' }, 'No problems found. Nothing was sent.'),
            r.warnings.length ? h('ul', { class: 'vm-list' }, r.warnings.map(w => h('li', {}, w))) : null,
            r.preview ? h('details', {}, h('summary', {}, 'What would be sent'), h('pre', { class: 'vm-pre' }, JSON.stringify(r.preview, null, 2))) : null);
        }
        drawDryRun(d.dryRun);
        if (d.history.length) body.append(card('This video’s upload history', historyTable(d.history, { onThumbnail: e => applyThumbnail(ctx, e, ctx.reload) })));
        ctx.dirty = false;
      } });
    function drawAccount(v) {
      const a = v.account;
      const id = h('input', { type: 'text', autocomplete: 'off', placeholder: '…apps.googleusercontent.com' }), secret = h('input', { type: 'password', autocomplete: 'off', placeholder: 'GOCSPX-…' });
      accountBox.replaceChildren(h('h2', {}, 'YouTube account'),
        h('p', {}, a.connected ? h('span', { class: 'c-green' }, `Connected ${when(a.connectedAt)} · permissions: ${a.scopes.map(s => s.split('/').pop()).join(', ')}`) : 'Not connected.'),
        a.error ? h('p', { class: 'c-red' }, a.error) : null,
        h('details', { open: !a.clientConfigured ? true : null }, h('summary', {}, a.clientConfigured ? `Google OAuth client saved (${a.clientIdHint})` : 'Set up the Google OAuth client'),
          h('p', { class: 'hint' }, v.setup.find(x => x.id === 'google')?.note || ''),
          h('div', { class: 'vm-form' }, field('Client ID', id), field('Client secret', secret, 'Stored encrypted with Windows DPAPI; never shown again, logged or backed up.')),
          button('Save client', () => ctx.run({ action: 'youtube-client', clientId: id.value, clientSecret: secret.value }, () => { id.value = ''; secret.value = ''; accountKey = null; }), 'btn small')),
        h('div', { class: 'row' },
          button(a.connected ? 'Reconnect YouTube' : 'Connect YouTube', async () => { const r = await ctx.run({ action: 'youtube-connect' }); if (r?.url) window.open(r.url, '_blank', 'noopener'); }, 'btn small primary', { disabled: a.clientConfigured ? null : true }),
          a.connected ? button('Disconnect', async () => { if (await ask('Disconnect YouTube?', ['The saved sign-in is revoked. Queued uploads wait until you connect again.'], { yes: 'Disconnect', kind: 'red' })) ctx.run({ action: 'youtube-disconnect' }, () => { accountKey = null; }); }) : null),
        h('details', {}, h('summary', {}, 'YouTube API limits and account rules'), h('ul', { class: 'vm-list' },
          h('li', {}, 'Permission asked: youtube.upload (videos and thumbnails). youtube.force-ssl is added only when caption upload is on, because captions need it.'),
          h('li', {}, 'videos.insert allows 100 uploads a day per Google Cloud project (its own quota bucket). More needs Google’s quota extension form.'),
          h('li', {}, 'thumbnails.set costs 50 and captions.insert 400 of the 10,000 daily units.'),
          h('li', {}, 'If privacyStatus is left out, YouTube makes the video public; the panel always sends it. Uploads from unverified API projects are no longer locked to private (Google, Nov 2026), so unlisted works without an audit.'),
          h('li', {}, 'While the OAuth consent screen is in Testing mode, only listed test users can sign in and the sign-in expires after 7 days.'),
          h('li', {}, 'Custom thumbnails need a phone-verified channel (intermediate features), up to 50 MB.'),
          h('li', {}, 'There is no Shorts switch: vertical or square videos up to 3 minutes become Shorts automatically.'))));
    }
    function drawRealUploads(v) {
      uploadsBox.replaceChildren(h('h2', {}, 'Real uploads'),
        h('p', {}, v.realUploads.enabled ? h('span', { class: 'c-yellow' }, 'Allowed. Each video still needs a dry run and its own approval.') : 'Off: only dry runs are possible. Nothing can be sent to YouTube.'),
        v.realUploads.enabled ? button('Turn real uploads off', () => ctx.run({ action: 'real-uploads', enabled: false }, () => { accountKey = null; ctx.reload(); }), 'btn small')
          : button('Allow real uploads…', async () => { const phrase = await ask('Allow real YouTube uploads?', ['Videos you approve can then be uploaded to your channel.', 'Public uploads always need their own confirmation as well.'], { yes: 'Allow', kind: 'red', phrase: v.phrases.uploads }); if (phrase) ctx.run({ action: 'real-uploads', enabled: true, phrase }, () => { accountKey = null; ctx.reload(); }); }, 'btn small'));
    }
  }
  async function applyThumbnail(ctx, entry, refresh) {
    const pending = entry.thumbnail === 'pending-processing';
    const answer = await ask('Apply the approved thumbnail?', [pending ? 'Check that this Short has finished processing in YouTube Studio first.' : 'Only the exact thumbnail approved for this upload will be sent.', 'The video is not uploaded again.'], { yes: 'Apply thumbnail', phrase: pending ? 'PROCESSING COMPLETE' : null });
    if (answer) await ctx.run({ action: 'youtube-thumbnail', historyId: entry.id, phrase: pending ? answer : undefined }, refresh);
  }
  function historyTable(list, { onThumbnail } = {}) {
    return h('div', { class: 'table-wrap' }, h('table', { class: 'vm-table' }, h('thead', {}, h('tr', {}, ['When', 'Video', 'What', 'Visibility', 'Result'].map(t => h('th', {}, t)))),
      h('tbody', {}, list.map(e => h('tr', {},
        h('td', {}, when(e.at)), h('td', {}, h('strong', {}, e.title || e.name || '—'), h('div', { class: 'hint' }, e.name || '')),
        h('td', {}, e.kind === 'upload' ? 'Upload' : e.kind === 'dry-run' ? 'Dry run' : e.kind === 'approved' ? 'Approved' : e.kind),
        h('td', {}, e.kind === 'upload' ? `${e.privacyRequested} → ${e.privacyReturned || '?'}` : e.privacy || '—'),
        h('td', {}, e.kind === 'upload' ? [badge(e.status === 'uploaded' ? 'done' : 'failed'), e.url ? h('a', { href: e.url, target: '_blank', rel: 'noopener noreferrer' }, ` ${e.url}`) : null, ...(e.notes || []).map(n => h('div', { class: 'hint' }, n)), e.thumbnail ? h('div', { class: 'hint' }, `Thumbnail: ${e.thumbnail}`) : null, e.thumbnailRetry && onThumbnail ? button('Apply approved thumbnail', () => onThumbnail(e)) : null, e.captions ? h('div', { class: 'hint' }, `Captions: ${e.captions}`) : null]
          : e.kind === 'dry-run' ? [badge(e.ok ? 'done' : 'failed'), ...(e.blockers || []).map(b => h('div', { class: 'hint' }, b))] : ''))))));
  }

  // ---------- Highlights ----------
  function highlights(ctx) {
    mediaPage(ctx, { title: 'Gaming highlights', sub: 'Candidates come from loud moments, on-screen movement and fast scene changes. These are signals, not recognition: the panel cannot tell a kill, death or objective from other action, so review each one.',
      filter: m => m.probe, onLoad: async (d, body) => {
        let list = d.highlights.map(x => ({ ...x }));
        const p = player(ctx, d);
        const chart = h('canvas', { class: 'vm-chart', width: '1200', height: '160', 'aria-label': 'Loudness and motion over time' });
        const table = h('div'), duration = d.probe.duration;
        function drawChart() {
          const c = chart.getContext('2d'), W = chart.width, H = chart.height;
          c.clearRect(0, 0, W, H);
          c.fillStyle = 'rgba(115,214,161,0.18)';
          for (const x of list) c.fillRect((x.start / duration) * W, 0, ((x.end - x.start) / duration) * W, H);
          const line = (series, color, min, max) => { if (!series?.length) return; c.strokeStyle = color; c.lineWidth = 1.5; c.beginPath(); series.forEach(([t, v], i) => { const x = (t / duration) * W, y = H - ((Math.max(min, Math.min(max, v)) - min) / (max - min)) * (H - 8) - 4; i ? c.lineTo(x, y) : c.moveTo(x, y); }); c.stroke(); };
          line(d.levels, '#9ac2ff', -60, 0);
          const top = Math.max(1, ...d.motion.map(m => m[1]));
          line(d.motion, '#eaca85', 0, top);
        }
        chart.addEventListener('click', e => { if (!p.video) return; const r = chart.getBoundingClientRect(); p.video.currentTime = ((e.clientX - r.left) / r.width) * duration; });
        function drawTable() {
          table.replaceChildren(list.length ? h('div', { class: 'table-wrap' }, h('table', { class: 'vm-table' }, h('thead', {}, h('tr', {}, ['Keep', 'Start', 'End', 'Signal', 'Why', ''].map(t => h('th', {}, t)))),
            h('tbody', {}, list.map((x, i) => {
              const keep = h('input', { type: 'checkbox', checked: x.selected || null, 'aria-label': 'Keep this highlight' });
              keep.addEventListener('change', () => { x.selected = keep.checked; ctx.markDirty(); });
              const start = h('input', { type: 'text', value: precise(x.start), class: 'vm-time' }), end = h('input', { type: 'text', value: precise(x.end), class: 'vm-time' });
              const upd = () => { const s = parseTime(start.value), e = parseTime(end.value); if (e > s) { x.start = s; x.end = e; ctx.markDirty(); drawChart(); } };
              start.addEventListener('change', upd); end.addEventListener('change', upd);
              return h('tr', {}, h('td', {}, keep), h('td', {}, start), h('td', {}, end),
                h('td', {}, x.score != null ? `${Math.round(x.score * 100)}% · ${x.confidence}` : x.confidence),
                h('td', { class: 'hint' }, (x.reasons || []).join('; ')),
                h('td', {}, h('div', { class: 'row' }, button('Preview', () => playRange(p.video, x.start, x.end)),
                  h('a', { class: 'btn quiet small', href: '/video/shorts', 'data-link': true, onclick: () => store.set('mcp.video.short', JSON.stringify({ id: d.id, start: x.start, end: Math.min(x.end, x.start + 60) })) }, 'Make Short'),
                  x.manual ? button('Remove', () => { list.splice(i, 1); drawTable(); drawChart(); ctx.markDirty(); }) : null)));
            })))) : h('p', { class: 'hint' }, 'No candidates yet. Click Find highlights.'));
        }
        const normalize = check('Normalise loudness in the reel', true);
        const save = () => ctx.run({ action: 'highlights', mediaId: d.id, highlights: list.map(x => ({ id: x.id, start: x.start, end: x.end, selected: x.selected === true })) }, () => { ctx.dirty = false; ctx.reload(); });
        body.append(
          h('div', { class: 'vm-grid' }, card('Preview', p.el, chart, h('p', { class: 'hint' }, 'Blue: loudness · yellow: movement · green: candidates. Click to jump.')),
            card('Find highlights',
              h('p', {}, d.summary.highlights ? `${d.summary.highlights.count} candidates from ${d.summary.highlights.signals.join(', ')} (${when(d.summary.highlights.at)}).` : 'Not analysed yet.'),
              h('div', { class: 'row' }, button('Find highlights', async () => { for (const type of ['levels', 'scenes', 'highlights']) { const r = await ctx.run({ action: 'job', mediaId: d.id, type }); if (!r) break; } }, 'btn small primary')),
              h('p', { class: 'hint' }, 'Measures loudness (FFmpeg), then motion and scene changes (PySceneDetect + OpenCV), then scores each second. If PySceneDetect or OpenCV is not installed, the scores use the audio alone.'))),
          card('Candidates', h('div', { class: 'row between' }, h('span', { class: 'hint' }, 'Tick the ones to keep, adjust start and end, then save.'), h('div', { class: 'row' },
            button('Add at current position', () => { const t = p.video?.currentTime || 0; list.push({ id: null, start: Math.max(0, t - 10), end: Math.min(duration, t + 10), selected: true, manual: true, confidence: 'added by you', reasons: ['added by you'] }); list.sort((a, b) => a.start - b.start); drawTable(); drawChart(); ctx.markDirty(); }),
            button('Save', save, 'btn small primary'))), table),
          card('Highlight reel', h('div', { class: 'row' }, normalize.el, button('Render highlight reel', async () => { if (ctx.dirty) { try { await act({ action: 'highlights', mediaId: d.id, highlights: list.map(x => ({ id: x.id, start: x.start, end: x.end, selected: x.selected === true })) }); } catch (e) { ctx.say(e.message, true); return; } } ctx.dirty = false; ctx.run({ action: 'reel', mediaId: d.id, normalize: normalize.input.checked }); }, 'btn small primary')),
            h('p', { class: 'hint' }, 'Kept clips play in order; overlapping clips are merged.'), outputs(ctx, d, ['reel'], { onPlay: a => { if (p.video) { p.video.src = streamUrl('artifact', a.id); p.video.play().catch(() => { }); } }, onUse: a => ctx.run({ action: 'draft', mediaId: d.id, draft: { fileArtifactId: a.id } }) })));
        drawTable(); drawChart(); ctx.dirty = false;
      } });
  }

  // ---------- Shorts ----------
  function shorts(ctx) {
    mediaPage(ctx, { title: 'YouTube Shorts', sub: 'Cut a vertical 1080×1920 clip of up to 3 minutes. The crop follows faces found by OpenCV when it can, or stays centred. YouTube decides Shorts by shape and length; uploads stay unlisted unless you choose otherwise.',
      filter: m => m.probe, onLoad: async (d, body) => {
        const p = player(ctx, d), duration = d.probe.duration;
        let preset = null; try { preset = JSON.parse(store.get('mcp.video.short', 'null')); } catch { }
        const usePreset = preset && preset.id === d.id;
        const start = h('input', { type: 'text', value: precise(usePreset ? preset.start : 0), class: 'vm-time' }), end = h('input', { type: 'text', value: precise(usePreset ? preset.end : Math.min(duration, 30)), class: 'vm-time' });
        const crop = select([['auto', 'Auto: follow faces (OpenCV)'], ['center', 'Centre'], ['manual', 'Manual position']], 'auto');
        const pos = h('input', { type: 'range', min: '0', max: '100', value: '50', 'aria-label': 'Crop position' }); pos.hidden = true;
        crop.addEventListener('change', () => { pos.hidden = crop.value !== 'manual'; });
        const subs = check('Burn in subtitles from the transcript', Boolean(d.transcript));
        const length = h('span', { class: 'hint' });
        const upd = () => { const s = parseTime(start.value), e = parseTime(end.value); length.textContent = Number.isFinite(s) && Number.isFinite(e) ? `${(e - s).toFixed(1)} s${e - s > 180 ? ' — too long: Shorts are at most 180 s' : ''}` : 'Use times like 1:23.4'; length.className = e - s > 180 || !(e > s) ? 'c-red' : 'hint'; };
        start.addEventListener('input', upd); end.addEventListener('input', upd); upd();
        const nowBtn = input => button('Set to current time', () => { if (p.video) { input.value = precise(p.video.currentTime); upd(); } });
        const picks = d.highlights.filter(x => x.selected).concat(d.highlights.filter(x => !x.selected)).slice(0, 8);
        body.append(h('div', { class: 'vm-grid' },
          card('Preview', p.el),
          card('Make a Short',
            h('div', { class: 'vm-form' }, h('div', { class: 'row' }, field('Start', start), nowBtn(start)), h('div', { class: 'row' }, field('End', end), nowBtn(end)), length,
              field('Crop', crop), pos, subs.el),
            !d.transcript ? h('p', { class: 'hint' }, 'No transcript yet, so no subtitles. Transcribe on the Editor or Meetings page.') : null,
            h('div', { class: 'row' }, button('Preview this part', () => playRange(p.video, parseTime(start.value), parseTime(end.value))),
              button('Render Short', () => ctx.run({ action: 'short', mediaId: d.id, start: parseTime(start.value), end: parseTime(end.value), crop: crop.value === 'manual' ? Number(pos.value) / 100 : crop.value, subtitles: subs.input.checked }), 'btn small primary')),
            picks.length ? h('div', {}, h('h3', {}, 'From your highlights'), picks.map(x => h('div', { class: 'row' }, h('span', { class: 'hint' }, `${clock(x.start)}–${clock(x.end)} · ${x.confidence}`), button('Use', () => { start.value = precise(x.start); end.value = precise(Math.min(x.end, x.start + 180)); upd(); })))) : null)),
          card('Rendered Shorts', outputs(ctx, d, ['short'], { vertical: true, onUse: a => ctx.run({ action: 'draft', mediaId: d.id, draft: { fileArtifactId: a.id } }) })));
        if (usePreset) store.set('mcp.video.short', 'null');
      } });
  }

  // ---------- Thumbnails ----------
  function thumbnails(ctx) {
    mediaPage(ctx, { title: 'Thumbnails', sub: 'Frames are scored by sharpness, colour, exposure and faces (OpenCV); without OpenCV they are evenly spaced. Add text and render a 1280×720 JPEG.',
      filter: m => m.probe, onLoad: async (d, body) => {
        const frames = d.artifacts.filter(a => a.kind === 'frame').sort((a, b) => (a.meta?.t || 0) - (b.meta?.t || 0));
        let chosen = frames[0]?.id || null;
        const text = h('textarea', { rows: '2', maxlength: '120', placeholder: 'Overlay text (up to 3 lines)' });
        const position = select([['top', 'Top'], ['middle', 'Middle'], ['bottom', 'Bottom']], 'bottom'), sizeSel = select([['small', 'Small'], ['medium', 'Medium'], ['large', 'Large']], 'medium');
        const color = select([['white', 'White'], ['yellow', 'Yellow'], ['cyan', 'Cyan'], ['red', 'Red']], 'white');
        const outline = check('Outline', true), box = check('Dark box behind text', false);
        const img = h('img', { alt: 'Selected frame', class: 'vm-thumb-img' });
        const overlay = h('div', { class: 'vm-thumb-text' });
        const preview = h('div', { class: 'vm-thumb-preview' }, img, overlay);
        const grid = h('div', { class: 'vm-frames' });
        function drawPreview() {
          const a = d.artifacts.find(x => x.id === chosen);
          img.src = a ? streamUrl('artifact', a.id) : '';
          overlay.textContent = text.value;
          overlay.className = `vm-thumb-text pos-${position.value} size-${sizeSel.value} color-${color.value}${outline.input.checked ? ' outline' : ''}${box.input.checked ? ' box' : ''}`;
          for (const b of grid.children) b.setAttribute('aria-pressed', String(b.dataset.id === chosen));
        }
        for (const f of frames) grid.append(h('button', { type: 'button', class: 'vm-frame', 'data-id': f.id, onclick: () => { chosen = f.id; drawPreview(); } }, h('img', { src: streamUrl('artifact', f.id), alt: `Frame at ${clock(f.meta?.t)}` }), h('span', { class: 'hint' }, `${clock(f.meta?.t)}${f.meta?.score != null ? ` · score ${Math.round(f.meta.score * 100)}` : ''}${f.meta?.faces ? ' · face' : ''}`)));
        for (const input of [text, position, sizeSel, color, outline.input, box.input]) input.addEventListener('input', drawPreview);
        body.append(
          card('Frames', h('div', { class: 'row' }, button(frames.length ? 'Find new frames' : 'Find frames', () => ctx.run({ action: 'job', mediaId: d.id, type: 'thumbnails' }), 'btn small primary')),
            frames.length ? grid : h('p', { class: 'hint' }, 'No frames yet.')),
          frames.length ? h('div', { class: 'vm-grid' },
            card('Overlay', h('div', { class: 'vm-form' }, field('Text', text), h('div', { class: 'row' }, field('Position', position), field('Size', sizeSel), field('Colour', color)), h('div', { class: 'row' }, outline.el, box.el)),
              button('Render thumbnail', () => ctx.run({ action: 'thumbnail', mediaId: d.id, frameId: chosen, overlay: { text: text.value, position: position.value, size: sizeSel.value, color: color.value, outline: outline.input.checked, box: box.input.checked } }), 'btn small primary'),
              h('p', { class: 'hint' }, 'The preview is close to the final image; the render uses FFmpeg with Arial Bold.')),
            card('Preview', preview)) : null,
          card('Rendered thumbnails', h('div', { class: 'vm-frames' }, d.artifacts.filter(a => a.kind === 'thumbnail').sort((a, b) => b.at - a.at).map(a => h('div', { class: 'vm-frame' }, h('img', { src: streamUrl('artifact', a.id), alt: a.name }),
            h('div', { class: 'row' }, button('Use for upload', () => ctx.run({ action: 'draft', mediaId: d.id, draft: { thumbnailArtifactId: a.id } })), h('a', { class: 'btn quiet small', href: streamUrl('artifact', a.id, true) }, 'Download'),
              button('Delete', () => ctx.run({ action: 'artifact-delete', mediaId: d.id, artifactId: a.id }, () => ctx.reload()))))))));
        drawPreview();
      } });
  }

  // ---------- Meetings ----------
  function meetings(ctx) {
    mediaPage(ctx, { title: 'Meeting summaries', sub: 'A summary, decisions and action items from the transcript, written by local AI (Ollama). Every item quotes the transcript; owners and dates appear only when someone said them.',
      filter: m => m.probe, onLoad: async (d, body) => {
        const v = ctx.all, mt = d.meeting;
        const transcriptBox = h('div', { class: 'vm-transcript tall' }), search = h('input', { type: 'search', placeholder: 'Search the transcript' });
        let full = null;
        const drawTranscript = () => { const q = search.value.trim().toLowerCase(); transcriptBox.replaceChildren(...(full?.segments || []).filter(s => !q || s.text.toLowerCase().includes(q)).slice(0, 3000).map(s => h('p', {}, h('span', { class: 'hint' }, `${clock(s.start)} `), s.text))); };
        search.addEventListener('input', drawTranscript);
        const notes = d.artifacts.find(a => a.kind === 'meeting-notes');
        body.append(
          card('Summary',
            h('div', { class: 'row' },
              !d.transcript ? button('Transcribe (Faster Whisper)', () => ctx.run({ action: 'job', mediaId: d.id, type: 'transcribe' }), 'btn small primary') : null,
              button(mt ? 'Summarise again' : 'Summarise meeting', () => ctx.run({ action: 'job', mediaId: d.id, type: 'meeting' }), 'btn small primary'),
              notes ? h('a', { class: 'btn quiet small', href: streamUrl('artifact', notes.id, true) }, 'Download notes (.md)') : null,
              notes ? button('Show in folder', () => ctx.run({ action: 'open', target: 'artifact', mediaId: d.id, artifactId: notes.id })) : null),
            !v.settings.ollama.enabled ? h('p', { class: 'c-yellow' }, 'Local AI is off, so summaries cannot be written. Turn on Ollama on AI models (Ollama must already be running with the model installed).') : null,
            mt ? [h('p', { class: 'hint' }, `By ${mt.model} on ${when(mt.at)}.`), h('p', { class: 'vm-pre' }, mt.summary || 'No summary.')] : h('p', { class: 'hint' }, d.transcript ? 'Not summarised yet.' : 'Transcribe first.')),
          mt ? card('Decisions', mt.decisions.length ? h('ul', { class: 'vm-list' }, mt.decisions.map(x => h('li', {}, h('strong', {}, x.text), h('div', { class: 'hint' }, `${clock(x.at)} · “${x.evidence}”`)))) : h('p', { class: 'hint' }, 'None found.')) : null,
          mt ? card('Action items', mt.actionItems.length ? h('div', { class: 'table-wrap' }, h('table', { class: 'vm-table' }, h('thead', {}, h('tr', {}, ['Task', 'Owner', 'Due', 'Said at'].map(t => h('th', {}, t)))),
            h('tbody', {}, mt.actionItems.map(x => h('tr', {}, h('td', {}, x.text, h('div', { class: 'hint' }, `“${x.evidence}”`)), h('td', {}, x.owner || h('span', { class: 'hint' }, 'Not stated')), h('td', {}, x.due || h('span', { class: 'hint' }, 'Not stated')), h('td', {}, clock(x.at)))))))
            : h('p', { class: 'hint' }, 'None found.'),
          mt.dropped?.length ? h('details', {}, h('summary', {}, `${mt.dropped.length} AI item${mt.dropped.length === 1 ? ' was' : 's were'} removed (no matching quote in the transcript)`), h('ul', { class: 'vm-list' }, mt.dropped.map(x => h('li', {}, `${x.kind}: ${x.text} — ${x.why}`)))) : null) : null,
          card('Transcript', d.transcript ? [h('p', { class: 'hint' }, `${d.transcript.segments} lines · ${d.transcript.language} · ${d.transcript.model} on ${String(d.transcript.device || '').toUpperCase()}`), search, transcriptBox,
            h('div', { class: 'row' }, ...d.artifacts.filter(a => a.kind.startsWith('subtitles')).map(a => h('a', { class: 'btn quiet small', href: streamUrl('artifact', a.id, true) }, `Download ${a.name}`)))] : h('p', { class: 'hint' }, 'No transcript yet.')));
        if (d.transcript) { try { full = await api(`/api/video/transcript?id=${d.id}`); drawTranscript(); } catch (e) { transcriptBox.textContent = e.message; } }
      } });
  }

  // ---------- Upload history ----------
  function history(ctx) {
    const box = h('div'), jobs = h('div');
    ctx.view.append(head('VIDEO MANAGER', 'Upload history', 'Every real upload, dry run and approval, with the visibility you asked for and the one YouTube reports.'), ctx.status, card('Uploads and dry runs', box), card('Finished jobs', jobs));
    const reload = () => api('/api/video').then(v => {
      box.replaceChildren(v.history.length ? historyTable(v.history, { onThumbnail: e => applyThumbnail(ctx, e, reload) }) : h('p', { class: 'empty' }, 'Nothing uploaded or checked yet.'));
      const done = v.jobs.filter(j => ['done', 'failed', 'cancelled', 'blocked'].includes(j.status));
      jobs.replaceChildren(done.length ? h('div', { class: 'table-wrap' }, h('table', { class: 'vm-table' }, h('thead', {}, h('tr', {}, ['Finished', 'Step', 'Video', 'Result'].map(t => h('th', {}, t)))),
        h('tbody', {}, done.map(j => h('tr', {}, h('td', {}, when(j.finishedAt)), h('td', {}, j.label), h('td', {}, j.media || '—'), h('td', {}, badge(j.status), h('div', { class: 'hint' }, j.message),
          j.type === 'upload' ? button('Check upload session', async () => {
            const r = await ctx.run({ action: 'upload-status', jobId: j.id });
            if (r?.incomplete && await ask('Close incomplete upload?', [r.message, 'YouTube reports an incomplete upload. Closing the session requires a new dry run and approval before sending another copy.'], { yes: 'Close session' })) await ctx.run({ action: 'upload-status', jobId: j.id, abandon: true });
            else if (r?.expired) { const phrase = await ask('Check YouTube Studio first', [r.message, 'Only close this session after checking whether the video already exists on your channel.'], { yes: 'Close expired session', phrase: 'CHECKED YOUTUBE STUDIO' }); if (phrase) await ctx.run({ action: 'upload-status', jobId: j.id, phrase }); }
            reload();
          }) : null)))))) : h('p', { class: 'hint' }, 'No finished jobs.'));
    }, e => ctx.say(e.message, true));
    reload();
  }

  // ---------- AI models ----------
  function models(ctx) {
    const body = h('div');
    ctx.view.append(head('VIDEO MANAGER', 'AI models', 'Speech recognition (Faster Whisper) and the optional local writer (Ollama) run on this PC. Nothing is downloaded, started or loaded unless you turn it on here.'), ctx.status, body);
    api('/api/video').then(v => {
      const s = v.settings, d = v.deps, pk = d?.packages || {};
      const model = select(v.whisperModels.map(m => [m, m]), s.whisper.model), device = select([['auto', 'Auto (graphics card when CUDA works)'], ['cuda', 'Graphics card (CUDA)'], ['cpu', 'CPU']], s.whisper.device);
      const compute = select([['auto', 'Auto (float16 on GPU, int8 on CPU)'], ['float16', 'float16'], ['int8_float16', 'int8_float16 (less video memory)'], ['int8', 'int8'], ['float32', 'float32']], s.whisper.computeType);
      const language = h('input', { type: 'text', value: s.whisper.language, placeholder: 'auto', class: 'vm-short-input' }), beam = number(s.whisper.beam, 1, 10);
      const vad = check('Skip silence while transcribing (VAD)', s.whisper.vad), download = check('Allow model download (first use only; from Hugging Face)', s.whisper.allowDownload), fallback = check('Fall back to the CPU if CUDA fails', s.whisper.cpuFallback);
      const aiOn = check('Use Ollama for titles, descriptions, chapters and meeting summaries', s.ollama.enabled);
      const aiModel = h('input', { type: 'text', value: s.ollama.model }), ctxSize = select([[4096, '4,096'], [8192, '8,192'], [16384, '16,384'], [32768, '32,768']], s.ollama.numCtx);
      const ollamaList = h('div');
      const save = () => ctx.run({ action: 'settings', settings: { whisper: { model: model.value, device: device.value, computeType: compute.value, language: language.value.trim(), beam: Number(beam.value), vad: vad.input.checked, allowDownload: download.input.checked, cpuFallback: fallback.input.checked }, ollama: { enabled: aiOn.input.checked, model: aiModel.value.trim(), numCtx: Number(ctxSize.value) } } });
      body.append(h('div', { class: 'vm-grid' },
        card('Faster Whisper (speech to text)',
          h('p', {}, !d ? 'Dependencies not checked yet (Settings → Dependencies).' : pk.fasterWhisper?.ok ? h('span', { class: 'c-green' }, `Installed: faster-whisper ${pk.fasterWhisper.version}, CTranslate2 ${pk.ctranslate2?.version || '?'} · CUDA devices: ${pk.ctranslate2?.cudaDevices ?? 0}${pk.cudaLibraries?.ok ? ' · CUDA libraries found' : ' · CUDA libraries not found (CPU only)'}`) : h('span', { class: 'c-yellow' }, 'Not installed. See Settings → Dependencies for the commands.')),
          h('div', { class: 'vm-form' }, field('Model', model, 'large-v3-turbo: close to large-v3 accuracy, much faster; fits easily in 10 GB of video memory.'), field('Run on', device), field('Precision', compute), h('div', { class: 'row' }, field('Language', language, 'Empty = detect'), field('Beam size', beam)), vad.el, download.el, fallback.el),
          h('p', { class: 'hint' }, 'Models are stored in .mcp-data\\video\\models. Transcription never runs next to Ollama or an NVENC encode, and pauses while gaming.')),
        card('Ollama (optional local writer)',
          h('p', {}, d?.ollama?.installed ? 'Ollama is installed on this PC.' : 'Ollama was not found in its usual folder.'),
          h('div', { class: 'vm-form' }, aiOn.el, field('Model', aiModel, 'Must already be installed in Ollama (ollama pull <name>). A 7–8B instruct model fits in 10 GB of video memory.'), field('Context size (tokens)', ctxSize, 'Long transcripts are read in parts.')),
          h('div', { class: 'row' }, button('Check Ollama (does not start it)', () => ctx.run({ action: 'ollama-status' }, r => { ollamaList.replaceChildren(r.ollama.running ? h('ul', { class: 'vm-list' }, r.ollama.models.map(m => h('li', {}, button(m.name, () => { aiModel.value = m.name; }, 'btn link'), h('span', { class: 'hint' }, ` ${m.parameters} ${m.quantization} · ${size(m.size)}`)))) : h('p', { class: 'c-yellow' }, r.ollama.error)); }))),
          ollamaList,
          h('p', { class: 'hint' }, 'The panel never starts Ollama, downloads or loads a model by itself. Turbo unloads Ollama models while gaming. AI answers are checked against the transcript; anything without a matching quote is dropped.'))),
        h('div', { class: 'row' }, button('Save AI settings', save, 'btn primary')));
    }, e => ctx.say(e.message, true));
  }

  // ---------- Settings ----------
  function settings(ctx) {
    const body = h('div');
    ctx.view.append(head('VIDEO MANAGER', 'Video settings', 'Folders, automatic processing, resource limits, notifications, profiles and dependencies.'), ctx.status, body);
    const draw = v => {
      const s = v.settings;
      const watchOn = check('Watch the folder for new videos', s.watch.enabled), scanSec = number(s.watch.scanSeconds, 15, 3600), stable = number(s.watch.stableSeconds, 10, 3600), recursive = check('Include subfolders (one level)', s.watch.recursive);
      const auto = select([['manual', 'Nothing (just read details)'], ...v.profiles.filter(p => p.id !== 'manual').map(p => [p.id, p.name])], s.watch.autoProfile);
      const gaming = check('Pause processing while Turbo is on or a game is running', s.limits.pauseWhileGaming), jobs = number(s.limits.maxJobs, 1, 3), threads = number(s.limits.cpuThreads, 1, 32);
      const prio = select([['below-normal', 'Below normal (recommended)'], ['idle', 'Low (only when the PC is idle)'], ['normal', 'Normal']], s.limits.priority), mem = number(s.limits.memoryGb, 0, 30, 1), free = number(s.limits.minFreeGb, 0, 500);
      const encoder = select([['auto', `Auto (now: ${v.encoder})`], ['h264_nvenc', 'NVIDIA NVENC (H.264)'], ['libx264', 'CPU x264']], s.encoder), retries = number(s.retries, 0, 5);
      const nDone = check('When a step finishes', s.notifications.done), nFail = check('When a step fails or waits', s.notifications.failed), nApp = check('When cuts wait for review', s.notifications.approval);
      const chunk = number(s.upload.chunkMb, 1, 64), caps = check('Upload captions with the video (asks for the youtube.force-ssl permission)', s.upload.captions), lang = h('input', { type: 'text', value: s.upload.defaultLanguage, placeholder: 'en', class: 'vm-short-input' });
      const save = () => ctx.run({ action: 'settings', settings: {
        watch: { enabled: watchOn.input.checked, scanSeconds: Number(scanSec.value), stableSeconds: Number(stable.value), autoProfile: auto.value, recursive: recursive.input.checked },
        limits: { pauseWhileGaming: gaming.input.checked, maxJobs: Number(jobs.value), cpuThreads: Number(threads.value), priority: prio.value, memoryGb: Number(mem.value), minFreeGb: Number(free.value) },
        encoder: encoder.value, retries: Number(retries.value), notifications: { done: nDone.input.checked, failed: nFail.input.checked, approval: nApp.input.checked },
        upload: { chunkMb: Number(chunk.value), captions: caps.input.checked, defaultLanguage: lang.value.trim() } } }, () => refresh());
      body.replaceChildren(
        h('div', { class: 'vm-grid' },
          card('Folders',
            h('p', {}, 'Watch folder: ', h('code', {}, v.paths.watch), ' ', button('Open', () => ctx.run({ action: 'open', target: 'watch' }))),
            h('p', {}, 'Output folder: ', h('code', {}, v.paths.output), ' ', button('Open', () => ctx.run({ action: 'open', target: 'output' }))),
            v.paths.configError ? h('p', { class: 'c-red' }, v.paths.configError) : null,
            h('p', { class: 'hint' }, 'Change these in the "video" block of projects.json, then restart the panel. The page never sends folder paths.')),
          card('Watching', h('div', { class: 'vm-form' }, watchOn.el, h('div', { class: 'row' }, field('Scan every (seconds)', scanSec), field('Finished after unchanged for (seconds)', stable)), recursive.el, field('Process new videos with', auto, 'Uploads are never started automatically.'))),
          card('Resources', h('div', { class: 'vm-form' }, gaming.el, h('div', { class: 'row' }, field('Jobs at once', jobs), field('CPU threads for FFmpeg and Whisper', threads, 'Fewer threads leave more room for other programs.')), field('Priority', prio),
            h('div', { class: 'row' }, field('Stop a program using more than (GB, 0 = no limit)', mem), field('Keep free on the output drive (GB)', free)), h('div', { class: 'row' }, field('Video encoder', encoder), field('Retries after a failure', retries)))),
          card('Notifications and uploads', h('div', { class: 'vm-form' }, h('p', { class: 'hint' }, 'Windows notifications (grouped, and held while gaming):'), nDone.el, nFail.el, nApp.el, h('div', { class: 'row' }, field('Upload chunk size (MiB)', chunk), field('Default video language', lang)), caps.el))),
        h('div', { class: 'row' }, button('Save settings', save, 'btn primary')),
        profilesCard(ctx, v, refresh), depsCard(ctx, v, refresh));
    };
    async function refresh() { try { draw(await api('/api/video')); } catch (e) { ctx.say(e.message, true); } }
    refresh();
  }
  const STEP_LABELS = { transcribe: 'Transcribe and subtitles', silence: 'Find long silences', levels: 'Measure loudness', scenes: 'Score scenes', highlights: 'Highlight candidates', thumbnails: 'Thumbnail frames', metadata: 'AI title and description', meeting: 'Meeting summary', render: 'Render audio clean-up', proxy: 'Browser preview' };
  function profilesCard(ctx, v, refresh) {
    const box = card('Profiles');
    let id = store.get('mcp.video.profile', v.profiles[0].id);
    if (!v.profiles.some(p => p.id === id)) id = v.profiles[0].id;
    const draw = () => {
      const p = v.profiles.find(x => x.id === id);
      const pick = select(v.profiles.map(x => [x.id, x.name]), p.id);
      pick.addEventListener('change', () => { id = pick.value; store.set('mcp.video.profile', id); draw(); });
      const name = h('input', { type: 'text', value: p.name });
      const steps = v.stepTypes.map(t => ({ t, c: check(STEP_LABELS[t] || t, p.steps.includes(t)) }));
      const n = (val, min, max, step) => number(val, min, max, step);
      const f = { noiseDb: n(p.silence.noiseDb, -70, -10), minSeconds: n(p.silence.minSeconds, 0.5, 60, 0.5), padding: n(p.silence.padding, 0, 2, 0.05), target: n(p.audio.target, -30, -5, 0.5), truePeak: n(p.audio.truePeak, -9, 0, 0.5), range: n(p.audio.range, 1, 20),
        threshold: n(p.scenes.threshold, 5, 80), frameSkip: n(p.scenes.frameSkip, 0, 4), count: n(p.highlights.count, 1, 30), clip: n(p.highlights.clipSeconds, 5, 120), maxShort: n(p.shorts.maxSeconds, 5, 180) };
      const normalize = check('Normalise loudness', p.audio.normalize), denoise = check('Reduce noise', p.audio.denoise), strength = select([['light', 'Light'], ['medium', 'Medium'], ['strong', 'Strong']], p.audio.denoiseStrength), subs = check('Subtitles on Shorts', p.shorts.subtitles);
      const category = select(Object.entries(v.categories), p.upload.categoryId), privacy = select([['unlisted', 'Unlisted'], ['private', 'Private']], p.upload.privacy), tags = h('input', { type: 'text', value: p.upload.tags.join(', ') });
      const value = () => ({ id: p.id, name: name.value, steps: steps.filter(x => x.c.input.checked).map(x => x.t), silence: { noiseDb: Number(f.noiseDb.value), minSeconds: Number(f.minSeconds.value), padding: Number(f.padding.value) },
        audio: { normalize: normalize.input.checked, target: Number(f.target.value), truePeak: Number(f.truePeak.value), range: Number(f.range.value), denoise: denoise.input.checked, denoiseStrength: strength.value },
        scenes: { threshold: Number(f.threshold.value), frameSkip: Number(f.frameSkip.value) }, highlights: { count: Number(f.count.value), clipSeconds: Number(f.clip.value) }, shorts: { maxSeconds: Number(f.maxShort.value), subtitles: subs.input.checked },
        upload: { categoryId: category.value, privacy: privacy.value, tags: tags.value } });
      box.replaceChildren(h('h2', {}, 'Profiles'), h('div', { class: 'row' }, pick, button('New profile', async () => { const r = await ctx.run({ action: 'profile-save', profile: { name: `Profile ${v.profiles.length + 1}`, steps: ['transcribe'] } }); if (r) { id = r.profile.id; store.set('mcp.video.profile', id); refresh(); } }),
        !p.builtIn ? button('Delete', async () => { if (await ask('Delete this profile?', [p.name], { yes: 'Delete', kind: 'red' })) ctx.run({ action: 'profile-delete', id: p.id }, () => { store.set('mcp.video.profile', ''); refresh(); }); }) : null),
        h('div', { class: 'vm-form' }, field('Name', name), h('p', { class: 'hint' }, 'Steps when a video is processed with this profile:'), h('div', { class: 'vm-checks' }, steps.map(x => x.c.el)),
          h('h3', {}, 'Silence'), h('div', { class: 'row' }, field('Below (dB)', f.noiseDb), field('At least (s)', f.minSeconds), field('Keep at each end (s)', f.padding)),
          h('h3', {}, 'Audio'), h('div', { class: 'row' }, normalize.el, field('Target (LUFS)', f.target), field('True peak (dBTP)', f.truePeak), field('Range (LU)', f.range)), h('div', { class: 'row' }, denoise.el, field('Strength', strength)),
          h('h3', {}, 'Scenes, highlights and Shorts'), h('div', { class: 'row' }, field('Scene threshold', f.threshold), field('Skip frames', f.frameSkip), field('Highlights', f.count), field('Clip length (s)', f.clip), field('Short length (s)', f.maxShort)), subs.el,
          h('h3', {}, 'Upload defaults'), h('div', { class: 'row' }, field('Category', category), field('Visibility', privacy, 'Public is never a default.')), field('Tags', tags)),
        button('Save profile', () => ctx.run({ action: 'profile-save', profile: value() }, () => refresh()), 'btn small primary'));
    };
    draw();
    return box;
  }
  function depsCard(ctx, v, refresh) {
    const d = v.deps;
    const row = (name, ok, detail, path) => h('tr', {}, h('td', {}, name), h('td', {}, ok == null ? badge('pending') : ok ? badge('done') : badge('failed')), h('td', {}, detail || ''), h('td', {}, path ? h('code', {}, path) : ''));
    const pk = d?.packages || {};
    return card('Dependencies',
      h('div', { class: 'row' }, button('Check again', () => ctx.run({ action: 'deps' }, () => refresh()), 'btn small primary'), button('Test NVENC (encodes 1 s of a test pattern)', () => ctx.run({ action: 'deps', nvencTest: true }, () => refresh()), 'btn small', { disabled: d?.ffmpeg?.encoders?.h264_nvenc ? null : true }),
        h('span', { class: 'hint' }, d ? `Checked ${when(d.checkedAt)}` : 'Not checked yet. Checks only read versions: nothing is installed or started.')),
      d ? h('div', { class: 'table-wrap' }, h('table', { class: 'vm-table' }, h('thead', {}, h('tr', {}, ['Component', 'Status', 'Details', 'Location'].map(t => h('th', {}, t)))), h('tbody', {},
        row('FFmpeg', d.ffmpeg.ok, d.ffmpeg.ok ? `${d.ffmpeg.version} · NVENC ${d.ffmpeg.encoders.h264_nvenc ? 'listed' : 'not listed'} · x264 ${d.ffmpeg.encoders.libx264 ? 'yes' : 'no'} · filters: ${Object.entries(d.ffmpeg.filters).filter(([, x]) => !x).map(([k]) => k).join(', ') ? `missing ${Object.entries(d.ffmpeg.filters).filter(([, x]) => !x).map(([k]) => k).join(', ')}` : 'all present'}` : 'Not found', d.ffmpeg.path),
        row('ffprobe', d.ffprobe.ok, d.ffprobe.version || 'Not found', d.ffprobe.path),
        row('NVENC test', d.nvenc ? d.nvenc.ok : null, d.nvenc ? (d.nvenc.ok ? `Passed ${when(d.nvenc.at)}` : d.nvenc.error) : 'Not tested'),
        row('Graphics card', d.gpu ? true : false, d.gpu ? `${d.gpu.name} · driver ${d.gpu.driver} · ${Math.round((d.gpu.memoryMb || 0) / 1024)} GB` : 'nvidia-smi did not answer'),
        row('Python', d.python.ok, d.python.ok ? `${d.python.version}${d.python.venv ? ' (own environment)' : ''}` : d.python.error || 'Not found (the Microsoft Store shortcut does not count)', d.python.path),
        row('Faster Whisper', pk.fasterWhisper?.ok ?? false, pk.fasterWhisper?.version || pk.fasterWhisper?.error || 'Needs Python first'),
        row('CUDA for Whisper', pk.ctranslate2?.ok ? (pk.ctranslate2.cudaDevices > 0 && pk.cudaLibraries?.ok) : false, pk.ctranslate2?.ok ? `${pk.ctranslate2.cudaDevices} CUDA device(s) · cuBLAS/cuDNN ${pk.cudaLibraries?.ok ? 'found' : 'not found'}` : 'Needs CTranslate2'),
        row('PySceneDetect', pk.scenedetect?.ok ?? false, pk.scenedetect?.version || pk.scenedetect?.error || 'Needs Python first'),
        row('OpenCV', pk.opencv?.ok ?? false, pk.opencv?.version || pk.opencv?.error || 'Needs Python first'),
        row('Ollama', d.ollama.installed, d.ollama.installed ? `Installed · ${v.settings.ollama.enabled ? 'turned on' : 'turned off'} for videos` : 'Not found'),
        row('Watch folder', d.folders.watch.exists, d.folders.watch.exists ? 'Found' : 'Missing', d.folders.watch.path),
        row('Output folder', !d.folders.output.error, d.folders.output.error || `${d.folders.output.exists ? 'Exists' : 'Created on first output'}${d.folders.output.freeBytes ? ` · ${size(d.folders.output.freeBytes)} free` : ''}`, d.folders.output.path)))) : null,
      h('h3', {}, 'Setup commands'), h('p', { class: 'hint' }, 'Run these yourself in PowerShell when you are ready. The panel never installs anything.'),
      ...v.setup.map(s => h('div', { class: 'vm-setup' }, h('strong', {}, s.title), s.commands.map(c => h('div', { class: 'row' }, h('code', { class: 'vm-cmd' }, c), button('Copy', async () => ctx.say(await copy(c) ? 'Copied.' : 'Copy failed: select the text instead.')))), s.note ? h('p', { class: 'hint' }, s.note) : null)));
  }

  const PAGES = { dashboard, editor, uploader, highlights, shorts, thumbnails, meetings, history, models, settings };
})();
