'use strict';
// Video Manager secrets (Google OAuth client, tokens, resumable upload session URIs and the key that
// signs upload approvals) stay on this PC, encrypted with Windows DPAPI for the Windows account that
// runs the panel. Same design as the anime vault, with its own file and entropy, so neither can read
// the other. PowerShell receives data through stdin; secrets never appear in command arguments.
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const win = require('../../../lib/winproc');

const MAX_SECRET_BYTES = 64 * 1024;
const MAX_ENVELOPE_BYTES = 256 * 1024;
const ENTROPY = 'Master Control Panel: video manager credentials v1';
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const fail = message => Object.assign(new Error(message), { status: 500 });
const unavailable = () => fail('Video Manager credential storage needs Windows Data Protection under the same Windows account that saved them.');
const storageError = () => fail('Video Manager credentials could not be read or saved securely. Reconnect YouTube from Video Manager → Uploader.');
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const script = operation => `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security
[Console]::InputEncoding = New-Object System.Text.UTF8Encoding($false)
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$inputBytes = [Convert]::FromBase64String([Console]::In.ReadToEnd().Trim())
$entropy = [System.Text.Encoding]::UTF8.GetBytes('${ENTROPY}')
$result = [System.Security.Cryptography.ProtectedData]::${operation}($inputBytes, $entropy, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)
[Console]::Out.Write([Convert]::ToBase64String($result))
`;
const PROTECT = script('Protect');
const UNPROTECT = script('Unprotect');

class VideoVault {
  constructor({ dataDir, powershell = win.powershell } = {}) {
    this.file = path.join(dataDir, 'video-secrets.dpapi');
    this.powershell = powershell;
    this.queue = Promise.resolve();
  }

  async transform(source, operation) {
    if (process.platform !== 'win32') throw unavailable();
    try {
      const result = await this.powershell(operation, { input: source, timeout: 15000 });
      const encoded = result.stdout.trim();
      if (result.code !== 0 || !encoded || encoded.length > MAX_ENVELOPE_BYTES || !BASE64.test(encoded)) throw storageError();
      return encoded;
    } catch { throw storageError(); }
  }

  // One queue for every read and write, so an update never loses another update's changes.
  enqueue(task) { const run = this.queue.catch(() => { }).then(task); this.queue = run.catch(() => { }); return run; }
  read() { return this.enqueue(() => this.readNow()); }
  write(value) { return this.enqueue(() => this.writeNow(value)); }
  update(change) { return this.enqueue(async () => { const next = await change(await this.readNow()); await this.writeNow(next); return next; }); }

  async readNow() {
    let text;
    try {
      const stat = await fs.stat(this.file);
      if (!stat.isFile() || stat.size > MAX_ENVELOPE_BYTES) throw storageError();
      text = await fs.readFile(this.file, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return {};
      throw storageError();
    }
    try {
      const envelope = JSON.parse(text);
      if (envelope?.version !== 1 || envelope?.protection !== 'windows-current-user' ||
          typeof envelope.protected !== 'string' || !envelope.protected || !BASE64.test(envelope.protected)) throw storageError();
      const decoded = Buffer.from(await this.transform(envelope.protected, UNPROTECT), 'base64');
      if (decoded.length > MAX_SECRET_BYTES) throw storageError();
      const value = JSON.parse(decoded.toString('utf8'));
      if (!object(value)) throw storageError();
      return value;
    } catch {
      if (process.platform !== 'win32') throw unavailable();
      throw storageError();
    }
  }

  async writeNow(value) {
    let source;
    try {
      if (!object(value)) throw storageError();
      const json = JSON.stringify(value);
      if (Buffer.byteLength(json, 'utf8') > MAX_SECRET_BYTES) throw storageError();
      source = Buffer.from(json, 'utf8').toString('base64');
    } catch { throw storageError(); }
    if (process.platform !== 'win32') throw unavailable();
    const protectedValue = await this.transform(source, PROTECT);
    const temporary = this.file + '.' + crypto.randomUUID() + '.tmp';
    try {
      await fs.mkdir(path.dirname(this.file), { recursive: true });
      await fs.writeFile(temporary, JSON.stringify({ version: 1, protection: 'windows-current-user', protected: protectedValue }), { mode: 0o600 });
      await fs.rename(temporary, this.file);
    } catch { throw storageError(); }
    finally { await fs.rm(temporary, { force: true }).catch(() => { }); }
  }
}

// In-memory vault for tests and for machines without DPAPI. Never used by the real panel.
class MemoryVault {
  constructor(value = {}) { this.value = structuredClone(value); this.writes = 0; }
  async read() { return structuredClone(this.value); }
  async write(value) { this.value = structuredClone(value); this.writes++; }
  async update(change) { const next = await change(structuredClone(this.value)); this.value = structuredClone(next); this.writes++; return next; }
}

module.exports = { VideoVault, MemoryVault };
