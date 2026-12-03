'use strict';
// Provision the same pinned, checksum-verified local Whisper runtime already installed for VS Code.
const fs = require('node:fs/promises'); const path = require('node:path'); const crypto = require('node:crypto');
(async () => {
 const extensions = path.join(process.env.USERPROFILE, '.vscode/extensions');
 const candidates = (await fs.readdir(extensions)).filter(n => n.startsWith('gcalpay.vscode-universal-dictate-')).sort().reverse();
 if (!candidates.length) throw new Error('Install Universal Dictate in VS Code first.');
 const source = path.join(extensions, candidates[0]);
 const model = path.join(process.env.APPDATA, 'Code/User/globalStorage/gcalpay.vscode-universal-dictate/models/ggml-base.bin');
 const digest = crypto.createHash('sha256').update(await fs.readFile(model)).digest('hex');
 if (digest !== '60ed5bc3dd14eea856493d334349b405782ddcaf0028d4b5df4088345fba2efe') throw new Error('Speech model checksum mismatch.');
 const target = path.join(__dirname, '../../../.mcp-data/speech'); await fs.mkdir(target, { recursive: true });
 await fs.cp(path.join(source, 'resources/whisper'), target, { recursive: true });
 await fs.copyFile(model, path.join(target, 'ggml-base.bin'));
 for (const name of ['LICENSE', 'THIRD_PARTY_NOTICES.md']) { try { await fs.copyFile(path.join(source,name),path.join(target,name)); } catch(e) { if(e.code !== 'ENOENT') throw e; } }
 console.log('Panel speech runtime installed; model SHA-256 verified.');
})().catch(e => { console.error(e.message); process.exitCode = 1; });
