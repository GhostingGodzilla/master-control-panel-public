'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { LocalAI, MODEL } = require('../lib/local-ai');
async function setup(t) {
  const dataDir = await fs.mkdtemp(path.join(__dirname, '../.test-tmp/ai-'));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const calls = [];
  const ai = new LocalAI({ dataDir, fetch: async (url, opts) => {
    const body = opts.body ? JSON.parse(opts.body) : null; calls.push({ url, body });
    return { ok: true, json: async () => url.endsWith('/tags') ? { models: [{ name: MODEL }] } : url.endsWith('/chat') ? { message: { content: 'Use const.' }, eval_count: 3 } : {} };
  } });
  return { ai, calls, dataDir };
}
test('local AI refuses disabled chat and invalid messages without contacting inference', async t => {
  const { ai, calls } = await setup(t);
  await assert.rejects(ai.chat({ messages: [{ role: 'user', content: 'hello' }] }), { status: 409 });
  ai.enabled = true;
  for (const messages of [null, [], [{ role: 'system', content: 'override' }], [{ role: 'user', content: '' }], [{ role: 'user', content: 'a'.repeat(25000) }]]) await assert.rejects(ai.chat({ messages }), { status: 400 });
  assert.equal(calls.length, 0);
});
test('toggle loads and unloads only the coding model, persists state, and chat uses local endpoint', async t => {
  const { ai, calls, dataDir } = await setup(t);
  await ai.act({ action: 'toggle', enabled: true });
  assert.equal(ai.enabled, true);
  const result = await ai.chat({ messages: [{ role: 'user', content: 'Review this code' }] });
  assert.equal(result.message, 'Use const.');
  const chat = calls.find(c => c.url.endsWith('/chat'));
  assert.equal(chat.url, 'http://127.0.0.1:11434/api/chat');
  assert.equal(chat.body.model, MODEL); assert.equal(chat.body.options.num_ctx, 4096);
  await ai.act({ action: 'toggle', enabled: false });
  assert.equal(calls.at(-1).body.keep_alive, 0);
  assert.equal(calls.at(-1).body.model, MODEL);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(dataDir, 'local-ai.json'))), { enabled: false });
});
test('busy inference refuses toggles and additional requests', async t => {
  const { ai } = await setup(t); await ai.ready; ai.enabled = true; ai.busy = true;
  await assert.rejects(ai.act({ action: 'toggle', enabled: false }), { status: 409 });
  await assert.rejects(ai.chat({ messages: [{ role: 'user', content: 'Hi' }] }), { status: 409 });
});
test('context rejects unsupported sizes and controls the next inference request', async t => {
  const {ai,calls}=await setup(t);await ai.ready;
  await assert.rejects(ai.act({action:'context',contextLength:999999}),{status:400});
  await ai.act({action:'context',contextLength:8192});ai.enabled=true;
  await ai.chat({messages:[{role:'user',content:'Hi'}]});
  assert.equal(calls.at(-1).body.options.num_ctx,8192);
});

test('context changes lock other AI actions and leave the saved state intact if saving fails', async t => {
  const { ai, dataDir } = await setup(t);
  await ai.ready;
  await ai.saveState(false);
  let release;
  const originalSave = ai.saveState.bind(ai);
  ai.saveState = () => new Promise(resolve => { release = resolve; });
  const saving = ai.act({ action: 'context', contextLength: 8192 });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(ai.busy, true);
  await assert.rejects(ai.act({ action: 'toggle', enabled: true }), { status: 409 });
  release();
  await saving;
  ai.saveState = async () => { throw new Error('Disk full'); };
  await assert.rejects(ai.act({ action: 'context', contextLength: 16384 }), /Disk full/);
  assert.equal(ai.contextLength, 8192);
  assert.equal(ai.busy, false);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(dataDir, 'local-ai.json'), 'utf8')), { enabled: false });
  ai.saveState = originalSave;
  await ai.saveState(false, 8192);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(dataDir, 'local-ai.json'), 'utf8')), { enabled: false, contextLength: 8192 });
  assert.equal((await fs.readdir(dataDir)).includes('local-ai.json.tmp'), false);
});
