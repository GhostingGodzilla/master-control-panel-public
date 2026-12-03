'use strict';
window.localAIView = function(view) {
  const el = (tag, text, props = {}) => Object.assign(document.createElement(tag), props, { textContent: text });
  async function request(route, body) {
    const r = await fetch(`/api/ai/${route}`, body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const data = await r.json(); if (!r.ok) throw new Error(data.error); return data;
  }
  let voiceBusy = false;
  let stopped = false, busy = false, state = {}, messages = [], timer;
  const title = el('h1', 'Local AI coding');
  const head = el('div', '', { className: 'page-head' });
  const heading = el('div'); heading.append(el('p', 'ON YOUR COMPUTER', { className: 'eyebrow' }), title);
  head.append(heading);
  const intro = el('p', 'Use your GPU for coding questions and code review, powered by Ollama on this PC.', { className: 'sub' });
  const toggle = el('input', '', { type: 'checkbox', disabled: true }); toggle.setAttribute('role', 'switch');
  const label = el('label', '', { className: 'ai-switch' }); label.append(toggle, 'Enable Local AI');
  const status = el('p', 'Checking local AI...'); status.setAttribute('role', 'status');
  const gpu = el('p', '', { className: 'sub' });
  const progress = el('p', ''); progress.setAttribute('role', 'status');
  const download = el('button', 'Download coding model · about 4.7 GB', { type: 'button', className: 'btn quiet' });
  const info = el('p', 'Qwen2.5 Coder 7B · 4,096 token context. Turning off unloads this model to free memory. After 10 idle minutes it unloads automatically and reloads on your next question.', { className: 'hint' });
  const settings = el('section', '', { className: 'ai-settings' });
  const details = el('details', '', { className: 'ai-model-details' }); details.append(el('summary', 'Model & GPU details'), gpu, info);
  settings.append(label, status, download, progress, details);
  const description = el('p', 'Paste code or dictate a question. This local chat cannot read or change project files; copy suggested code into your editor.', { className: 'sub' });
  const transcript = el('div', '', { className: 'ai-transcript' });
  const error = el('p', ''); error.setAttribute('role', 'alert');
  const input = el('textarea', '', { rows: 7, maxLength: 16000, placeholder: 'Describe what you want to build, or paste code to review...' }); input.setAttribute('aria-label', 'Coding question');
  const send = el('button', 'Ask local AI', { type: 'submit', className: 'btn primary', disabled: true });
  const clear = el('button', 'New chat', { type: 'button', className: 'btn quiet' });
  const voice = window.PanelVoice.attach(input, value => { voiceBusy = value; controls(); });
  const promptLabel = el('label', 'Your message', { className: 'ai-prompt-label', htmlFor: 'ai-prompt' }); input.id = 'ai-prompt';
  const form = el('form', '', { className: 'ai-form' });
  const formActions = el('div', '', { className: 'ai-form-actions' }); formActions.append(send, clear);
  form.append(promptLabel, input, voice.element, formActions, el('p', 'Chat history clears when you leave this page.', { className: 'hint' }));
  heading.append(intro);
  view.append(head, settings, description, transcript, error, form);
  function controls() {
    input.readOnly = busy || voiceBusy;
    toggle.disabled = voiceBusy || busy || state.busy || !state.installed;
    voice.setChatBusy(busy);
    send.disabled = voiceBusy || busy || state.busy || !state.enabled || !state.online;
    download.disabled = busy || state.job?.running;
    clear.disabled = busy || voiceBusy;
  }
  async function refresh() {
    clearTimeout(timer);
    try {
      const data = await request('status'); if (stopped) return; state = data;
      if (!busy) {
        toggle.checked = data.enabled;
        status.textContent = !data.online ? data.error : !data.enabled ? 'Disabled' : !data.loaded ? 'Enabled · idle; model loads on your next question' : data.vram ? `Enabled · GPU active · ${(data.vram / 1024 ** 3).toFixed(1)} GB model VRAM` : 'Enabled · running on CPU; no GPU allocation reported';
      }
      if (data.gpu) { const parts = data.gpu.split(',').map(v => v.trim()); gpu.textContent = `${parts[0]} - ${(Number(parts[2]) / 1024).toFixed(1)} / ${(Number(parts[1]) / 1024).toFixed(1)} GB VRAM in use - ${parts[3]}% GPU load`; } else gpu.textContent = 'NVIDIA GPU status unavailable';
      info.textContent = `Qwen2.5 Coder 7B - ${(data.contextLength || 4096).toLocaleString()} token context. Models unload after ten idle minutes. Turn off to unload this model immediately.`;
      download.hidden = Boolean(data.installed);
      progress.textContent = data.job?.error || (data.job ? `${data.job.message}${data.job.percent != null ? ` · ${data.job.percent}%` : ''}` : '');
      controls();
    } catch (e) { if (!stopped) { error.textContent = e.message; send.disabled = true; toggle.disabled = true; } }
    finally { if (!stopped) timer = setTimeout(refresh, 3000); }
  }
  async function action(body) {
    busy = true; controls(); error.textContent = '';
    status.textContent = body.action === 'download' ? 'Starting download...' : body.enabled ? 'Loading coding model...' : 'Unloading coding model...';
    try { await request('action', body); } catch (e) { error.textContent = e.message; }
    finally { busy = false; if (!stopped) refresh(); }
  }
  toggle.onchange = () => action({ action: 'toggle', enabled: toggle.checked });
  download.onclick = () => action({ action: 'download' });
  clear.onclick = () => { messages = []; transcript.replaceChildren(); error.textContent = ''; };
  form.onsubmit = async event => {
    event.preventDefault(); if (busy || voiceBusy || !state.enabled || !state.online || state.busy || !input.value.trim()) return;
    const content = input.value.trim(); const next = [...messages, { role: 'user', content }];
    busy = true; controls(); error.textContent = '';
    const pending = el('p', 'Thinking on this PC...'); pending.setAttribute('role', 'status'); transcript.append(pending);
    try {
      const result = await request('chat', { messages: next });
      messages = [...next, { role: 'assistant', content: result.message }];
      const article = el('article', '', { className: 'ai-message' });
      const copy = el('button', 'Copy answer', { type: 'button', className: 'btn quiet' });
      copy.onclick = async () => { try { await navigator.clipboard.writeText(result.message); copy.textContent = 'Copied'; } catch { error.textContent = 'Select the answer text and press Ctrl+C to copy.'; } };
      article.append(el('h3', 'You'), el('pre', content), el('h3', 'Local AI'), el('pre', result.message), copy);
      if (stopped) return;
      pending.replaceWith(article); input.value = '';
    } catch (e) { pending.remove(); error.textContent = e.message; }
    finally { busy = false; if (!stopped) refresh(); }
  };
  refresh();
  return () => { stopped = true; voice.dispose(); clearTimeout(timer); };
};
