'use strict';
// npm run check: the syntax of every script in the panel and its add-ons, then every test.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const root = path.resolve(__dirname, '..');
function scripts(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).filter(e => !e.name.startsWith('.') && e.name !== 'node_modules')
    .flatMap(e => e.isDirectory() ? scripts(path.join(dir, e.name)) : e.name.endsWith('.js') ? [path.join(dir, e.name)] : []);
}
const bad = scripts(root).filter(file => spawnSync(process.execPath, ['--check', file], { stdio: 'inherit' }).status !== 0);
if (bad.length) { console.error(`${bad.length} script${bad.length === 1 ? ' has' : 's have'} a syntax error.`); process.exit(1); }
process.exit(spawnSync(process.execPath, ['--test', 'test/*.test.js', 'addons/*/test/*.test.js'], { cwd: root, stdio: 'inherit' }).status ?? 1);
