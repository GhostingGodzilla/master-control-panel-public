'use strict';
// Starts the Master Control Panel in the background if it is not running, then opens it in the
// browser. Used by "Start Master Control Panel.cmd" and the desktop shortcut.
//   node scripts/launch.js                      opens the overview
//   node scripts/launch.js --open=/pc/updates   opens that page
//   node scripts/launch.js --no-browser         starts it without opening a browser tab (e.g. at Windows sign-in)
//   node scripts/launch.js --after=1234         waits for that process to end first (Restart panel)
// MCP_PORT runs a second copy on another port, for example while testing an update.
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const root = path.resolve(__dirname, '..');
const port = Number(process.env.MCP_PORT) || 38761;
const address = `http://127.0.0.1:${port}`;

async function health() {
  let response;
  try { response = await fetch(`${address}/api/health`, { signal: AbortSignal.timeout(1500) }); }
  catch { return null; }
  try { return await response.json(); } catch { throw new Error(`Port ${port} is used by another program. Close it, then try again.`); }
}
// A restarting panel answers until its last request is done, and must not be mistaken for the new one.
async function waitForEnd(pid) {
  for (let i = 0; i < 150; i++) {
    try { process.kill(pid, 0); } catch { return; }
    await delay(200);
  }
  throw new Error('The old panel did not stop, so it was not restarted.');
}
async function main() {
  if (Number(process.versions.node.split('.')[0]) < 22) throw new Error(`The panel needs Node.js 22 or newer, and this PC has ${process.versions.node}. Install the newest one from https://nodejs.org.`);
  const after = Number((process.argv.find(v => v.startsWith('--after=')) || '').slice(8));
  if (Number.isInteger(after) && after > 0) await waitForEnd(after);
  const current = await health();
  if (current && (current.app !== 'master-control-panel' || path.resolve(current.root || '') !== root)) throw new Error(`Another program is using port ${port}. Stop it first.`);
  if (!current) {
    const storage = path.join(root, '.mcp-data');
    fs.mkdirSync(storage, { recursive: true });
    const out = fs.openSync(path.join(storage, 'panel.log'), 'a');
    const err = fs.openSync(path.join(storage, 'panel-error.log'), 'a');
    let child;
    try {
      // Started from a VS Code terminal, this process carries VS Code's ELECTRON_*/VSCODE_* settings; the panel must not.
      const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(ELECTRON_|VSCODE_)/i.test(key)));
      child = spawn(process.execPath, [path.join(root, 'server.js')], { cwd: root, env, detached: true, windowsHide: true, stdio: ['ignore', out, err] });
      await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
    } finally { fs.closeSync(out); fs.closeSync(err); }
    child.unref();
    let ready = false;
    for (let attempt = 0; attempt < 40; attempt++) {
      await delay(200);
      if (await health()) { ready = true; break; }
      if (child.exitCode !== null) break;
    }
    if (!ready) throw new Error('The panel could not start. See .mcp-data\\panel-error.log in the Master control panel folder.');
  }
  if (process.argv.includes('--no-browser')) { console.log(`Master Control Panel is running: ${address}`); return; }
  const page = (process.argv.find(a => a.startsWith('--open=')) || '').slice(7);
  const target = /^\/[A-Za-z0-9/_-]*$/.test(page) ? `${address}${page}` : address;
  const browser = spawn('rundll32.exe', ['url.dll,FileProtocolHandler', target], { detached: true, windowsHide: true, stdio: 'ignore' });
  await new Promise((resolve, reject) => { browser.once('spawn', resolve); browser.once('error', reject); });
  browser.unref();
  console.log(`Opened Master Control Panel: ${target}`);
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
