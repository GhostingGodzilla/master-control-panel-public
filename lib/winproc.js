'use strict';
// Small Windows helpers: list processes, run PowerShell hidden, open folders and files, test ports.
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { execFile, spawn } = require('node:child_process');
const POWERSHELL = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const VSCODE = path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Microsoft VS Code', 'Code.exe');

// Environment for every program the panel starts. When the panel itself was started from a VS Code
// terminal it inherits ELECTRON_RUN_AS_NODE and VS Code's internal VSCODE_* settings; passed on,
// they make Code.exe run as plain Node and exit instead of opening a window.
function childEnv(extra) {
  const env = { ...process.env, ...extra };
  for (const key of Object.keys(env)) if (/^(ELECTRON_|VSCODE_)/i.test(key)) delete env[key];
  return env;
}

function run(file, args, { input, timeout = 30000, cwd, env } = {}) {
  return new Promise(resolve => {
    const child = execFile(file, args, { windowsHide: true, timeout, cwd, env: childEnv(env), maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      resolve({ code: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stdout: String(stdout), stderr: String(stderr), error });
    });
    if (input !== undefined) { child.stdin.end(input); }
  });
}

function powershell(script, options) {
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  return run(POWERSHELL, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], options);
}

// Image name (lower case) -> list of PIDs. One tasklist call is cheap and serves every card.
let listCache = { at: 0, value: null, pending: null };
async function processList(maxAge = 1500) {
  if (listCache.value && Date.now() - listCache.at < maxAge) return listCache.value;
  if (listCache.pending) return listCache.pending;
  listCache.pending = run('tasklist.exe', ['/FO', 'CSV', '/NH'], { timeout: 15000 }).then(result => {
    const map = new Map();
    for (const line of result.stdout.split(/\r?\n/)) {
      const m = /^"([^"]+)","(\d+)"/.exec(line);
      if (!m) continue;
      const image = m[1].toLowerCase();
      if (!map.has(image)) map.set(image, []);
      map.get(image).push(Number(m[2]));
    }
    listCache = { at: Date.now(), value: map, pending: null };
    return map;
  }, error => { listCache.pending = null; throw error; });
  return listCache.pending;
}
function forgetProcesses() { listCache.at = 0; }

// Command line, path and start time for every process with this image name (CIM via PowerShell).
async function processDetails(image) {
  const script = `$ErrorActionPreference='SilentlyContinue'; @(Get-CimInstance Win32_Process -Filter "Name = '${image.replace(/'/g, "''")}'" | ForEach-Object { [pscustomobject]@{ Pid = $_.ProcessId; Path = $_.ExecutablePath; CommandLine = $_.CommandLine; Start = $(if ($_.CreationDate) { $_.CreationDate.ToUniversalTime().ToString('o') } else { $null }) } }) | ConvertTo-Json -Compress -Depth 3`;
  const result = await powershell(script, { timeout: 20000 });
  const text = result.stdout.trim();
  if (!text) return [];
  try { const parsed = JSON.parse(text); return Array.isArray(parsed) ? parsed : [parsed]; } catch { return []; }
}

function portOpen(port, host = '127.0.0.1', timeout = 700) {
  return new Promise(resolve => {
    const socket = net.connect({ port, host });
    const done = value => { socket.destroy(); resolve(value); };
    socket.setTimeout(timeout, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

// gui: a program with windows (VS Code, Explorer). windowsHide would hide its first window, because
// Windows applies the launcher's show setting to a new program's first ShowWindow call.
function detached(file, args, { cwd, out, gui = false } = {}) {
  return new Promise((resolve, reject) => {
    let fd = 'ignore';
    if (out) { fs.mkdirSync(path.dirname(out), { recursive: true }); fd = fs.openSync(out, 'a'); }
    const child = spawn(file, args, { cwd, env: childEnv(), detached: true, windowsHide: !gui, stdio: ['ignore', fd, fd] });
    const close = () => { if (typeof fd === 'number') fs.closeSync(fd); };
    child.once('error', error => { close(); reject(error); });
    child.once('spawn', () => { close(); child.unref(); resolve(child); });
  });
}

// how: 'folder' opens Explorer (selecting a file), 'vscode' opens VS Code, 'default' uses the file's app.
async function openTarget(target, how = 'folder') {
  const stat = fs.statSync(target);
  if (how === 'vscode') {
    if (!fs.existsSync(VSCODE)) throw new Error('VS Code was not found in its usual install folder.');
    return detached(VSCODE, [target], { gui: true });
  }
  if (how === 'folder' && !stat.isDirectory()) return detached('explorer.exe', [`/select,${target}`], { gui: true });
  return detached('explorer.exe', [target], { gui: true });
}
// Opens a URL such as steam://connect/... with the registered app.
function openUrl(url) { return detached('rundll32.exe', ['url.dll,FileProtocolHandler', url], { gui: true }); }

module.exports = { POWERSHELL, VSCODE, childEnv, run, powershell, processList, forgetProcesses, processDetails, portOpen, detached, openTarget, openUrl };
