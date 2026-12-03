'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const { execFile, spawn } = require('node:child_process');
const { promisify } = require('node:util');
const exec = promisify(execFile);
const MODEL = 'qwen2.5-coder:7b';
const fail = (status, message) => Object.assign(new Error(message), { status });
class LocalAI {
  constructor({ dataDir, fetch: fetcher = fetch } = {}) {
    this.file = path.join(dataDir, 'local-ai.json'); this.fetch = fetcher;
    this.contextLength = 4096; this.enabled = false; this.busy = false; this.job = null;
    this.ready = fs.readFile(this.file, 'utf8').then(s => { const data = JSON.parse(s); this.enabled = data.enabled === true; this.contextLength = [4096,8192,16384].includes(data.contextLength) ? data.contextLength : 4096; }).catch(e => { if (e.code !== 'ENOENT') throw e; });
  }
  async call(route, body, timeout = 5000, signal) {
    try {
      const response = await this.fetch(`http://127.0.0.1:11434/api/${route}`, {
        method: body === undefined ? 'GET' : 'POST', headers: { 'Content-Type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: signal || AbortSignal.timeout(timeout)
      });
      const result = await response.json();
      if (!response.ok || result.error) throw new Error(result.error || `Ollama returned ${response.status}`);
      return result;
    } catch (e) { throw fail(503, `Local AI unavailable: ${e.message}. Open Ollama and try again.`); }
  }
  async start() {
    try { await this.call('tags'); return; } catch {}
    const exe = process.platform === 'win32' ? path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Ollama', 'ollama.exe') : 'ollama';
    const child = spawn(exe, ['serve'], { windowsHide: true, detached: true, stdio: 'ignore', env: { ...process.env, OLLAMA_HOST: '127.0.0.1:11434', ...(process.platform === 'win32' ? { OLLAMA_VULKAN: 'false' } : {}) } });
    child.on('error', () => {}); child.unref();
    for (let i = 0; i < 20; i++) {
      await new Promise(r => setTimeout(r, 500));
      try { await this.call('tags', undefined, 1000); return; } catch {}
    }
    throw fail(503, 'Ollama could not start. Install or open Ollama, then try again.');
  }
  async saveState(enabled, contextLength = this.contextLength) {
    await fs.mkdir(path.dirname(this.file), { recursive: true });
    const temporary = this.file + '.tmp';
    await fs.writeFile(temporary, JSON.stringify({ enabled, ...(contextLength !== 4096 ? { contextLength } : {}) }));
    await fs.rename(temporary, this.file);
  }
  async status() {
    await this.ready;
    let gpu = null;
    try { gpu = (await exec('nvidia-smi', ['--query-gpu=name,memory.total,memory.used,utilization.gpu', '--format=csv,noheader,nounits'], { windowsHide: true, timeout: 3000 })).stdout.trim(); } catch {}
    try {
      const [tags, ps] = await Promise.all([this.call('tags'), this.call('ps')]);
      const loaded = ps.models?.find(m => m.name === MODEL || m.model === MODEL);
      return { contextLength: this.contextLength, models: ps.models || [], enabled: this.enabled, online: true, installed: tags.models?.some(m => m.name === MODEL || m.model === MODEL) || false, model: MODEL, gpu, loaded: Boolean(loaded), vram: loaded?.size_vram || 0, busy: this.busy, job: this.job };
    } catch (e) { return { contextLength: this.contextLength, models: [], enabled: this.enabled, online: false, model: MODEL, gpu, error: e.message, busy: this.busy, job: this.job }; }
  }
  async act(body) {
    await this.ready;
    if (this.busy) throw fail(409, 'Wait for the current AI operation to finish.');
    if (body.action === 'context') {
      if (![4096,8192,16384].includes(body.contextLength)) throw fail(400, 'Choose a supported context length.');
      this.busy = true;
      try {
        await this.saveState(this.enabled, body.contextLength);
        this.contextLength = body.contextLength;
        return { message: 'Context saved. Applies when the model next loads for a request.' };
      } finally { this.busy = false; }
    }
    if (body.action === 'unload-all') {
      this.busy = true;
      try {
        const ps = await this.call('ps');
        for (const model of ps.models || []) await this.call('generate', { model: model.name, keep_alive: 0, stream: false }, 180000);
        await this.saveState(false);
        this.enabled = false;
        return { message: 'Loaded Ollama models unloaded. Pause Continue suggestions to keep them from reloading.' };
      } finally { this.busy = false; }
    }
    if (body.action === 'download') {
      if (this.job?.running) throw fail(409, 'The model is already downloading.');
      this.busy = true;
      try { await this.start(); } finally { this.busy = false; }
      this.job = { running: true, message: 'Downloading coding model (about 4.7 GB)...' };
      this.download().catch(e => { this.job = { running: false, error: e.message }; });
      return { message: 'Model download started.' };
    }
    if (body.action !== 'toggle' || typeof body.enabled !== 'boolean') throw fail(400, 'Invalid AI action.');
    this.busy = true;
    try {
      if (body.enabled) {
        await this.start();
        const tags = await this.call('tags');
        if (!tags.models?.some(m => m.name === MODEL || m.model === MODEL)) throw fail(409, 'Download the coding model first.');
        await this.call('generate', { model: MODEL, prompt: '', stream: false, keep_alive: '10m', options: { num_ctx: this.contextLength } }, 180000);
      } else {
        // Unload only this panel's model. Do not terminate unrelated Ollama workloads.
        await this.call('generate', { model: MODEL, keep_alive: 0, stream: false }, 180000);
      }
      await this.saveState(body.enabled);
      this.enabled = body.enabled;
      return { message: this.enabled ? 'Local AI enabled.' : 'Local AI disabled; coding model unloaded.' };
    } finally { this.busy = false; }
  }
  async download() {
    const response = await this.fetch('http://127.0.0.1:11434/api/pull', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model: MODEL, stream: true }), signal: AbortSignal.timeout(3600000) });
    if (!response.ok) throw new Error('Model download failed. Try again.');
    let pending = '';
    const decoder = new TextDecoder();
    const update = line => {
      if (!line.trim()) return;
      const item = JSON.parse(line); if (item.error) throw new Error(item.error);
      this.job.message = item.status;
      this.job.percent = item.total ? Math.round((item.completed || 0) / item.total * 100) : null;
    };
    for await (const chunk of response.body) {
      pending += decoder.decode(chunk, { stream: true });
      let n; while ((n = pending.indexOf('\n')) >= 0) { update(pending.slice(0, n)); pending = pending.slice(n + 1); }
    }
    pending += decoder.decode(); update(pending);
    this.job = { running: false, message: 'Coding model ready. Enable Local AI to begin.' };
  }
  async chat(body) {
    await this.ready;
    if (!this.enabled) throw fail(409, 'Enable Local AI first.');
    if (!Array.isArray(body.messages) || !body.messages.length || body.messages.length > 20 || body.messages.some(m => !m || !['user', 'assistant'].includes(m.role) || typeof m.content !== 'string' || !m.content.trim()) || JSON.stringify(body.messages).length > 24000) throw fail(400, 'Send up to 20 messages and 24,000 characters. Start a new chat for more space.');
    if (this.busy) throw fail(409, 'Wait for the current AI operation to finish.');
    this.busy = true;
    try {
      const result = await this.call('chat', { model: MODEL, stream: false, keep_alive: '10m', messages: [{ role: 'system', content: 'You are a careful local coding assistant. Explain code and suggest fixes. You cannot read files, execute commands, or modify projects. Ask the user to paste relevant code. Never claim you performed an action.' }, ...body.messages], options: { num_ctx: this.contextLength, num_predict: 2048, temperature: 0.2 } }, 180000);
      return { message: result.message?.content || '', tokens: result.eval_count };
    } finally { this.busy = false; }
  }
}
module.exports = { LocalAI, MODEL };
