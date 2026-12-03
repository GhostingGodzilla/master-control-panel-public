'use strict';
// Account credentials stay on this PC, encrypted for the Windows account running the panel.
// PowerShell receives data through stdin; neither secrets nor ciphertext enter command arguments.
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const win = require('../../../lib/winproc');

const MAX_SECRET_BYTES = 64 * 1024;
const MAX_ENVELOPE_BYTES = 256 * 1024;
const ENTROPY = 'Master Control Panel: anime account connections v1';
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const fail = message => Object.assign(new Error(message), { status: 500 });
const unavailable = () => fail('Anime account storage needs Windows Data Protection under the same Windows account that saved the connection.');
const storageError = () => fail('Anime account credentials could not be read or saved securely. Reconnect the accounts from Anime setup.');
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

class AnimeVault {
  constructor({ dataDir } = {}) {
    this.file = path.join(dataDir, 'anime-secrets.dpapi');
    this.queue = Promise.resolve();
  }

  async transform(source, operation) {
    if (process.platform !== 'win32') throw unavailable();
    try {
      const result = await win.powershell(operation, { input: source, timeout: 15000 });
      const encoded = result.stdout.trim();
      if (result.code !== 0 || !encoded || encoded.length > MAX_ENVELOPE_BYTES || !BASE64.test(encoded)) throw storageError();
      return encoded;
    } catch { throw storageError(); }
  }

  async read() {
    await this.queue.catch(() => { });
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
    } catch (error) {
      if (process.platform !== 'win32') throw unavailable();
      throw storageError();
    }
  }

  async write(value) {
    let source;
    try {
      if (!object(value)) throw storageError();
      const json = JSON.stringify(value);
      if (Buffer.byteLength(json, 'utf8') > MAX_SECRET_BYTES) throw storageError();
      source = Buffer.from(json, 'utf8').toString('base64');
    } catch { throw storageError(); }
    if (process.platform !== 'win32') throw unavailable();
    const save = this.queue.catch(() => { }).then(async () => {
      const protectedValue = await this.transform(source, PROTECT);
      const temporary = this.file + '.' + crypto.randomUUID() + '.tmp';
      try {
        await fs.mkdir(path.dirname(this.file), { recursive: true });
        await fs.writeFile(temporary, JSON.stringify({ version: 1, protection: 'windows-current-user', protected: protectedValue }), { mode: 0o600 });
        await fs.rename(temporary, this.file);
      } catch { throw storageError(); }
      finally { await fs.rm(temporary, { force: true }).catch(() => { }); }
    });
    this.queue = save;
    await save;
  }
}

module.exports = { AnimeVault };
