'use strict';
// npm run export -- <folder>: makes a clean copy of the panel to share.
// Left out: projects.json, .mcp-data, add-ons marked "private" in addon.json, and what "share" in projects.json lists:
//   "share": { "leaveOut": ["docs/MY-SETUP.md"], "words": ["my nickname", "my-server.example"] }
// Every file is then searched for those words, your Windows and git names, email addresses, personal folders and
// access tokens. If anything is found, nothing is written. The folder must be new, empty or an earlier copy.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { readAddons } = require('../lib/addons');

const root = path.resolve(__dirname, '..');
const MARKER = '.panel-copy';
const KEEP = new Set(['.git', '.mcp-data', '.test-tmp', 'node_modules']);   // in an earlier copy
const TOKENS = /\b(gh[pousr]_[A-Za-z0-9]{30,}|github_pat_\w{30,}|glpat-[\w-]{15,}|sk-[A-Za-z0-9_-]{20,}|AKIA[0-9A-Z]{16}|xox[bap]-[\w-]{10,}|AIza[\w-]{30,}|-----BEGIN [A-Z ]*PRIVATE KEY-----)/;
const slash = file => file.replaceAll('\\', '/');

function personalWords(share) {
  const git = key => spawnSync('git', ['config', key], { cwd: root, encoding: 'utf8', windowsHide: true }).stdout?.trim() || '';
  const email = git('user.email');
  return [...new Set([os.userInfo().username, os.hostname(), git('user.name'), email, email.split('@')[0], ...(share.words || [])].map(w => String(w).trim().toLowerCase()).filter(w => w.length > 2))];
}

// Relative paths of everything to share. Tests use tokens such as glpat-abcdefghijklmno, which are fine.
function listFiles(leaveOut) {
  const files = [];
  (function walk(dir) {
    for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
      const file = slash(path.join(dir, entry.name));
      if (entry.isSymbolicLink() || entry.name === 'node_modules' || (entry.name.startsWith('.') && !['.gitignore', '.gitattributes'].includes(entry.name)) || leaveOut.has(file)) continue;
      if (entry.isDirectory()) walk(file); else files.push(file);
    }
  })('');
  return files;
}

// What package.json needs without the files that were left out.
function packageJson(files, texts) {
  const manifest = JSON.parse(texts.get('package.json'));
  const code = files.filter(f => f.endsWith('.js')).map(f => texts.get(f)).join('\n');
  manifest.scripts = Object.fromEntries(Object.entries(manifest.scripts).filter(([, command]) => (command.match(/(?:addons|scripts)\/[\w./-]+\.js/g) || []).every(f => files.includes(f))));
  manifest.dependencies = Object.fromEntries(Object.entries(manifest.dependencies || {}).filter(([name]) => code.includes(`'${name}'`)));
  if (!Object.keys(manifest.dependencies).length) delete manifest.dependencies;
  return manifest;
}

function problemsIn(file, text, words) {
  const found = [];
  text.split('\n').forEach((line, i) => {
    const lower = line.toLowerCase(), at = `${file}:${i + 1}`;
    // A whole word, so that "vin" is not found in "saving".
    for (const word of words) for (let from = lower.indexOf(word); from >= 0; from = lower.indexOf(word, from + 1)) {
      if (!/[a-z0-9]/.test(lower[from - 1] || '') && !/[a-z0-9]/.test(lower[from + word.length] || '')) { found.push(`${at}  “${word}”`); break; }
    }
    for (const [email] of line.matchAll(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g)) if (!/^git@|^[\w-]+@(?:github|gitlab)\.com$|[@.]example\.(?:com|org|net)$|@\d/i.test(email)) found.push(`${at}  email address`);
    if (TOKENS.test(line) && !line.includes('abcdefghijklmno')) found.push(`${at}  looks like an access token`);
    const home = /[A-Z]:[\\/]+Users[\\/]+([\w.-]+)/i.exec(line);
    if (home && !/^(you|public|default|me|test|user|name|username)$/i.test(home[1])) found.push(`${at}  a personal folder`);
  });
  return found;
}

function main() {
  const target = process.argv[2] && path.resolve(process.argv[2]);
  if (!target) throw new Error('Say where the copy should go:  npm run export -- "D:/panel to share"');
  if (target === root || target.startsWith(root + path.sep) || root.startsWith(target + path.sep)) throw new Error('Choose a folder outside this one.');
  let existing = [];
  try { existing = fs.readdirSync(target); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (existing.some(name => name !== '.git') && !existing.includes(MARKER)) throw new Error(`${target} has other files in it. Choose a new or empty folder.`);

  let share = {};
  try { share = JSON.parse(fs.readFileSync(path.join(root, 'projects.json'), 'utf8').replace(/^\uFEFF/, '')).share || {}; } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const addons = readAddons(path.join(root, 'addons')), hidden = addons.filter(a => !a.manifest || a.manifest.private);
  const files = listFiles(new Set(['projects.json', 'package-lock.json', ...hidden.map(a => `addons/${a.id}`), ...(share.leaveOut || [])]));
  const texts = new Map(files.map(file => [file, fs.readFileSync(path.join(root, file), 'utf8')]));
  const manifest = packageJson(files, texts);
  texts.set('package.json', `${JSON.stringify(manifest, null, 2)}\n`);
  if (manifest.dependencies) { files.push('package-lock.json'); texts.set('package-lock.json', fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8')); }
  const shared = addons.filter(a => !hidden.includes(a)).map(a => a.manifest);
  if (texts.has('README.md')) texts.set('README.md', texts.get('README.md').replace(/<!-- add-ons -->[^]*?<!-- end -->/, () => ['<!-- add-ons -->', '| Add-on | What it does | Needs |', '| --- | --- | --- |', ...shared.map(a => `| ${a.name} | ${a.description} | ${a.needs || 'Nothing else'} |`), '<!-- end -->'].join('\n')));

  const words = personalWords(share), problems = files.flatMap(file => [...problemsIn(file, file, words), ...(file === 'package-lock.json' ? [] : problemsIn(file, texts.get(file), words))]);
  if (problems.length) {
    for (const problem of problems.slice(0, 60)) console.error(` - ${problem}`);
    throw new Error(`${problems.length} personal ${problems.length === 1 ? 'detail was' : 'details were'} found, so nothing was written.`);
  }

  for (const name of existing) if (!KEEP.has(name)) fs.rmSync(path.join(target, name), { recursive: true, force: true });
  for (const file of files) {
    const to = path.join(target, file), from = path.join(root, file);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    if (['package.json', 'README.md'].includes(file)) fs.writeFileSync(to, texts.get(file)); else fs.copyFileSync(from, to);
  }
  fs.writeFileSync(path.join(target, MARKER), 'Made by "npm run export". Making a new copy here replaces these files.\n');
  console.log(`${files.length} files copied to ${target}`);
  console.log(`Add-ons included: ${shared.map(a => a.name).join(', ') || 'none'}`);
  console.log(`Left out: projects.json, .mcp-data, ${[...hidden.map(a => `addons/${a.id}`), ...(share.leaveOut || [])].join(', ') || 'nothing else'}`);
}
try { main(); } catch (error) { console.error(error.message); process.exitCode = 1; }
