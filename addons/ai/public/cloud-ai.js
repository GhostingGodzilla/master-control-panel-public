'use strict';
window.cloudAIView = function(view) {
  const el = (tag, text = '', props = {}) => Object.assign(document.createElement(tag), props, { textContent: text });
  const active = job => ['starting', 'running', 'stopping'].includes(job.status);
  let stopped = false, submitting = false, connected = false, state = {}, timer, jobsSignature = '';
  const requests = new Set();
  async function request(route, body) {
    const controller = new AbortController(); requests.add(controller);
    const timeout = setTimeout(() => controller.abort(), 15000);
    try {
      const response = await fetch('/api/ai/cloud/' + route, {
        signal: controller.signal,
        ...(body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'AI request failed.');
      return data;
    } finally { clearTimeout(timeout); requests.delete(controller); }
  }
  const header = el('div', '', { className: 'page-head' });
  const heading = el('div');
  heading.append(el('p', 'YOUR ACCOUNT · CLOUD MODELS', { className: 'eyebrow' }), el('h1', 'AI coding'),
    el('p', 'Ask Codex or Claude Code about one of your projects, using your existing subscription sign-in.', { className: 'sub' }));
  header.append(heading);
  const intro = el('p', 'Pick a project and ask a question. Claude Code opens and searches that project’s files to answer, explain code or suggest a fix. Codex answers from what you paste. Neither can change your files. Each job is a fresh session.', { className: 'sub' });
  const ACCESS = {
    'project-files': 'Reads and searches the project you pick. It can’t change files, run commands or open .env, keys or config.php.',
    'questions-only': 'Questions only: it can’t open your files, so paste the code you want it to look at. It gets the project’s AGENTS.md and CLAUDE.md instructions.'
  };
  const limits = el('p', 'One job at a time · 10 minute limit · no automatic retries · uses your plan’s included allowance. Sign-in detection does not check how much allowance is left.', { className: 'hint' });
  const providers = el('div', '', { className: 'cloud-ai-providers' });
  const form = el('form', '', { className: 'ai-form' });
  const fields = el('div', '', { className: 'cloud-ai-fields' });
  const provider = el('select', '', { id: 'cloud-ai-provider' });
  const project = el('select', '', { id: 'cloud-ai-project' });
  function field(title, input) {
    const label = el('label', title, { className: 'ai-prompt-label', htmlFor: input.id });
    const box = el('div'); box.append(label, input); return box;
  }
  fields.append(field('Provider', provider), field('Project', project));
  const PLACEHOLDER = {
    'project-files': 'For example: Where is the leaderboard query built, and why could it be slow?',
    'questions-only': 'Describe your question, and paste the relevant code…'
  };
  const prompt = el('textarea', '', { id: 'cloud-ai-prompt', rows: 8, maxLength: 16000,
    placeholder: PLACEHOLDER['project-files'], required: true });
  const scope = el('p', '', { className: 'hint', id: 'cloud-ai-scope' });
  const send = el('button', 'Submit question', { className: 'btn primary', type: 'submit', disabled: true });
  const refresh = el('button', 'Refresh status', { className: 'btn quiet', type: 'button' });
  const actions = el('div', '', { className: 'ai-form-actions' }); actions.append(send, refresh);
  const connection = el('p', 'Checking providers…', { role: 'status' });
  const problem = el('p', '', { role: 'alert' });
  form.append(fields, scope, field('Question or code', prompt), actions, limits);
  const jobHeading = el('h2', 'Recent jobs');
  const jobs = el('div', '', { className: 'cloud-ai-jobs' });
  const retention = el('p', 'The panel keeps the latest 10 results in memory until restart. Leaving this page keeps a job running; use Cancel to stop it. Provider account logs may have separate retention.', { className: 'hint' });
  const local = el('a', 'Open optional Local AI', { href: '/ai/local', className: 'btn quiet' });
  local.setAttribute('data-link', '');
  view.append(header, intro, providers, connection, problem, form, jobHeading, retention, jobs, local);

  function controls() {
    const selected = state.providers?.find(p => p.id === provider.value);
    const available = selected?.available;
    scope.textContent = selected ? selected.name + ': ' + (ACCESS[selected.access] || '') : '';
    prompt.placeholder = PLACEHOLDER[selected?.access] || PLACEHOLDER['project-files'];
    const projectAvailable = state.projects?.find(p => p.id === project.value)?.available;
    const disabled = submitting || Boolean(state.busy);
    send.disabled = !connected || disabled || !available || !projectAvailable || !prompt.value.trim();
    provider.disabled = disabled; project.disabled = disabled; prompt.readOnly = submitting;
  }
  provider.onchange = controls; project.onchange = controls; prompt.oninput = controls;
  function choices(select, items, label) {
    const previous = select.value;
    if (select.dataset.signature === JSON.stringify(items)) return;
    select.dataset.signature = JSON.stringify(items);
    select.replaceChildren(...items.map(item => el('option', label(item), { value: item.id, disabled: item.available === false && select === project })));
    if (items.some(item => item.id === previous)) select.value = previous;
    else select.value = items.find(item => item.available)?.id || items[0]?.id || '';
  }
  function draw() {
    choices(provider, state.providers || [], p => p.name + (p.available ? '' : ' · setup required'));
    choices(project, state.projects || [], p => p.name + (p.available ? '' : ' · unavailable'));
    providers.replaceChildren(...(state.providers || []).map(p => {
      const card = el('section', '', { className: 'ai-settings' });
      card.append(el('h2', p.name), el('p', p.available ? 'Ready to submit' : p.reason),
        el('p', ACCESS[p.access] || ''), el('p', p.account || '', { className: 'hint' }));
      return card;
    }));
    const signature = JSON.stringify(state.jobs || []);
    if (signature !== jobsSignature) {
      jobsSignature = signature;
      jobs.replaceChildren(...(state.jobs || []).map(job => {
        const article = el('article', '', { className: 'ai-message' });
        const name = state.providers.find(p => p.id === job.provider)?.name || job.provider;
        const when = new Date(job.startedAt).toLocaleString();
        const progress = job.steps ? ' · ' + job.steps + (job.steps === 1 ? ' step' : ' steps') : '';
        article.append(el('h3', name + ' · ' + job.project), el('p', job.status + ' · ' + when + progress),
          el('p', job.message));
        if (job.output) {
          const copy = el('button', 'Copy answer', { type: 'button', className: 'btn quiet' });
          copy.onclick = async () => {
            try { await navigator.clipboard.writeText(job.output); copy.textContent = 'Copied'; }
            catch { problem.textContent = 'Select the answer and press Ctrl+C to copy.'; }
          };
          article.append(el('pre', job.output), copy);
        }
        if (job.truncated) article.append(el('p', 'Output reached a size limit.', { className: 'hint' }));
        if (active(job)) {
          const cancel = el('button', job.status === 'stopping' ? 'Retry Cancel / check stop' : 'Cancel job', { type: 'button', className: 'btn quiet' });
          cancel.onclick = async () => {
            cancel.disabled = true; problem.textContent = '';
            try { await request('cancel', { id: job.id }); }
            catch (e) { if (!stopped) problem.textContent = e.message; }
            finally { if (!stopped) poll(); }
          };
          article.append(cancel);
        }
        return article;
      }));
      if (!state.jobs?.length) jobs.append(el('p', 'No jobs yet.', { className: 'sub' }));
    }
    connection.textContent = state.busy ? 'An AI job is active. New submissions are paused.' : 'Provider status updated.';
    controls();
  }
  async function poll() {
    clearTimeout(timer);
    try {
      const next = await request('status');
      if (stopped) return;
      state = next; connected = true; draw();
    } catch {
      if (stopped) return;
      connected = false; connection.textContent = 'Cannot reach AI status. Refresh to reconnect; submissions are paused.'; controls();
    } finally { if (!stopped) timer = setTimeout(poll, state.busy ? 1500 : 6000); }
  }
  refresh.onclick = poll;
  form.onsubmit = async event => {
    event.preventDefault();
    if (send.disabled) return;
    submitting = true; problem.textContent = ''; controls();
    try {
      await request('jobs', { provider: provider.value, projectId: project.value, prompt: prompt.value });
      if (!stopped) prompt.value = '';
    } catch (e) { if (!stopped) problem.textContent = e.message; }
    finally { submitting = false; if (!stopped) { controls(); poll(); } }
  };
  poll();
  return () => { stopped = true; clearTimeout(timer); for (const controller of requests) controller.abort(); };
};
