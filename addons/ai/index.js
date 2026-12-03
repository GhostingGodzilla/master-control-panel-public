'use strict';
// AI coding: Codex and Claude Code through the sign-in already on this PC, plus voice input.
// The Ollama connection itself belongs to the panel (lib/local-ai.js), because My PC and Turbo use it.
const fs = require('node:fs');
const path = require('node:path');
const { CloudAI, MAX_PROMPT } = require('./lib/cloud-ai');
const { SpeechInput, MAX_AUDIO_BYTES } = require('./lib/speech-input');

// Without an "ai" list in projects.json: the git checkouts directly in the projects folder.
function gitFolders(base) {
  let names = [];
  try { names = fs.readdirSync(base, { withFileTypes: true }).filter(e => e.isDirectory() && fs.existsSync(path.join(base, e.name, '.git'))).map(e => e.name); } catch { }
  return names.slice(0, 40).map(name => ({ id: name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60), name, path: path.join(base, name) })).filter(p => p.id);
}

exports.create = ({ config, settings, options, root, registry, dataDir, activity }) => {
  // { "project": "<id>" } entries reuse a registry project's resolved path and name.
  const ai = { ...(config.ai || {}) };
  if (Array.isArray(ai.projects)) ai.projects = ai.projects.map(p => {
    if (!p?.project) return p;
    const source = registry.projects.find(r => r.id === p.project);
    return source ? { id: source.id, name: p.name || source.name, path: source.path } : null;
  }).filter(Boolean);
  else ai.projects = gitFolders(registry.base);
  const confirmed = settings.included.toLowerCase().split(/[^a-z]+/);
  ai.providers = Object.fromEntries(['codex', 'claude'].map(id => [id, { ...ai.providers?.[id], ...(confirmed.includes(id) ? { includedAllowanceOnlyConfirmed: true } : {}) }]));
  const cloud = options.cloudAI || new CloudAI({ root, dataDir, config: ai, onEvent: e => activity.record(e) });
  const speech = options.speech || new SpeechInput({ dataDir });
  return {
    expose: { cloudAI: cloud },
    stop: () => cloud.stop?.(),
    pause() { },
    busy: () => cloud.busy ? 'Cancel the active cloud AI job and wait for it to stop before stopping the panel.' : speech.busy ? 'Wait for voice transcription to finish.' : null,
    // A cloud AI prompt may be 16,000 UTF-16 units; JSON and UTF-8 encode each in at most 6 bytes.
    limits: { '/api/ai/transcribe': { bytes: Math.ceil(MAX_AUDIO_BYTES * 4 / 3) + 1024 }, '/api/ai/cloud/jobs': { bytes: MAX_PROMPT * 6 + 1024 } },
    get: {
      '/api/ai/speech-status': () => speech.status(),
      '/api/ai/cloud/status': () => cloud.status(),
      '/api/ai/cloud/job': ({ query }) => cloud.job(query.get('id'))
    },
    post: {
      '/api/ai/cloud/jobs': async ({ body, json }) => json(202, await cloud.start(body)),
      '/api/ai/cloud/cancel': ({ body }) => cloud.cancel(body.id),
      '/api/ai/transcribe': ({ body }) => speech.transcribe(body)
    }
  };
};
