'use strict';
// Turbo: one switch for gaming. While it is on, games found in this PC's game libraries get High
// priority, a fixed list of background apps is slowed to Below normal or Idle, loaded Ollama models
// are unloaded to free GPU memory, the fastest power plan is used, and the panel's own daily scan
// waits. Turning it off puts back exactly what Turbo changed. It only does what a normal user may
// (no admin, no system tweaks). It never reads a game's memory: it sets priority only, through the
// same Windows call Task Manager uses. Only programs named on these lists are changed, so Discord,
// Steam, NVIDIA, Logitech, anti-cheat, Windows itself and the panel's servers are never touched.
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const winproc = require('./winproc');

// Node's numbers for the Windows priority classes: lower number, more CPU time.
const PRIORITY = Object.freeze({ high: -14, above: -7, normal: 0, below: 10, idle: 19 });
const LABELS = new Map([[-20, 'Realtime'], [-14, 'High'], [-7, 'Above normal'], [0, 'Normal'], [10, 'Below normal'], [19, 'Idle']]);
const TICK_MS = 10000;
const AFTER_GAME_MS = 15 * 60000, NO_GAME_MS = 2 * 3600000;
const FAST_PLAN_GUIDS = ['8c5e7fda-e8bf-4a96-9a85-a6e23a8c635c', 'e9a42b02-d5df-448d-aa00-03f14749eb61'];

const app = (image, name) => Object.freeze({ image: image.toLowerCase(), name });
const GROUPS = Object.freeze([
  { id: 'coding', name: 'Coding & AI apps', what: 'VS Code, Claude, Codex / ChatGPT and GitHub Copilot.', priority: 'below',
    apps: [app('Code.exe', 'VS Code'), app('Cursor.exe', 'Cursor'), app('claude.exe', 'Claude'), app('ChatGPT.exe', 'Codex / ChatGPT'), app('codex.exe', 'Codex'),
      app('codex-code-mode-host.exe', 'Codex'), app('codex-computer-use.exe', 'Codex'), app('codex-computer-use-swift.exe', 'Codex'), app('node_repl.exe', 'Codex'),
      app('copilot-runtime.exe', 'GitHub Copilot'), app('cloudcode_cli.exe', 'Cloud Code'), app('GitHubDesktop.exe', 'GitHub Desktop')] },
  { id: 'browsers', name: 'Web browsers', what: 'Chrome, Edge, Firefox, Brave and Opera. Videos and streams keep playing.', priority: 'below',
    apps: [app('chrome.exe', 'Chrome'), app('msedge.exe', 'Edge'), app('firefox.exe', 'Firefox'), app('brave.exe', 'Brave'), app('opera.exe', 'Opera'), app('vivaldi.exe', 'Vivaldi')] },
  { id: 'music', name: 'Music', what: 'Spotify and other music apps keep playing.', priority: 'below',
    apps: [app('Spotify.exe', 'Spotify'), app('SpotifyXboxGamebarWebView.exe', 'Spotify'), app('AppleMusic.exe', 'Apple Music'), app('iTunes.exe', 'iTunes'), app('TIDAL.exe', 'TIDAL')] },
  { id: 'sync', name: 'Cloud sync', what: 'OneDrive, Dropbox and Google Drive only sync when the PC has time to spare.', priority: 'idle',
    apps: [app('OneDrive.exe', 'OneDrive'), app('OneDrive.Sync.Service.exe', 'OneDrive'), app('FileCoAuth.exe', 'OneDrive'), app('Dropbox.exe', 'Dropbox'),
      app('GoogleDriveFS.exe', 'Google Drive'), app('iCloudDrive.exe', 'iCloud'), app('MEGAsync.exe', 'MEGA')] },
  { id: 'launchers', name: 'Other game launchers', what: 'Epic, EA app, Ubisoft Connect, Battle.net and GOG. Steam is never slowed.', priority: 'below',
    apps: [app('EpicGamesLauncher.exe', 'Epic Games'), app('EpicWebHelper.exe', 'Epic Games'), app('EADesktop.exe', 'EA app'), app('Battle.net.exe', 'Battle.net'),
      app('upc.exe', 'Ubisoft Connect'), app('UplayWebCore.exe', 'Ubisoft Connect'), app('GalaxyClient.exe', 'GOG Galaxy'), app('RockstarLauncher.exe', 'Rockstar')] },
  { id: 'windows', name: 'Windows extras', what: 'Phone Link, Widgets, Teams, the new Outlook and Photos.', priority: 'below',
    apps: [app('PhoneExperienceHost.exe', 'Phone Link'), app('CrossDeviceResume.exe', 'Phone Link'), app('CrossDeviceService.exe', 'Phone Link'), app('Widgets.exe', 'Widgets'),
      app('WidgetService.exe', 'Widgets'), app('ms-teams.exe', 'Teams'), app('olk.exe', 'Outlook'), app('Microsoft.Photos.exe', 'Photos')] },
  { id: 'ai', name: 'Local AI (Ollama)', what: 'Unloads its models to free GPU memory, and slows the Ollama server.', priority: 'below',
    apps: [app('ollama.exe', 'Ollama'), app('ollama app.exe', 'Ollama')] },
  { id: 'myst', name: 'MystNodes node', what: 'Slowed down, but it keeps earning.', priority: 'below', apps: [app('myst.exe', 'MystNodes node')] }
].map(g => Object.freeze({ ...g, apps: Object.freeze(g.apps) })));
const BACKGROUND = new Map(GROUPS.flatMap(g => g.apps.map(a => [a.image, { group: g, name: a.name }])));
// Voice chat is never slowed. While Turbo is on it gets Above normal: one step below the game and
// above everything else, so a busy game cannot crowd out voice or screen share.
const VOICE = new Map([app('Discord.exe', 'Discord'), app('DiscordPTB.exe', 'Discord PTB'), app('DiscordCanary.exe', 'Discord Canary'),
  app('TeamSpeak.exe', 'TeamSpeak'), app('ts3client_win64.exe', 'TeamSpeak'), app('mumble.exe', 'Mumble')].map(a => [a.image, a]));
const NEVER = Object.freeze(['Steam', 'NVIDIA (overlay and recording)', 'Logitech G HUB', 'OBS', 'anti-cheat', 'Windows itself', 'the servers and websites this panel runs']);
// Plain names for programs that often top the CPU and memory list.
const PLAIN_NAMES = new Map([['system', 'Windows (System)'], ['memory compression', 'Windows memory compression'], ['msmpeng', 'Windows Security'],
  ['dwm', 'Windows desktop (dwm)'], ['explorer', 'File Explorer'], ['svchost', 'Windows services'], ['steam', 'Steam'], ['steamwebhelper', 'Steam'], ['mystnodes', 'MystNodes Launcher']]);

// Never a game, even when a game folder ships its own copy (some ship msedgewebview2.exe).
const NOT_GAMES = new Set([...BACKGROUND.keys(), ...VOICE.keys(), 'msedgewebview2.exe', 'steam.exe', 'steamwebhelper.exe', 'gameoverlayui.exe', 'discord.exe', 'obs64.exe', 'explorer.exe', 'dwm.exe',
  'conhost.exe', 'cmd.exe', 'powershell.exe', 'pwsh.exe', 'svchost.exe', 'rundll32.exe', 'dllhost.exe', 'msiexec.exe', 'node.exe', 'python.exe', 'pythonw.exe', 'java.exe', 'git.exe',
  'curl.exe', '7z.exe', 'ffmpeg.exe', 'nw.exe', 'electron.exe', 'qtwebengineprocess.exe', 'crashpad_handler.exe', 'nvcontainer.exe', 'audiodg.exe', 'rustdedicated.exe']);
// Helpers, tools and servers that live in game folders.
const HELPER = new RegExp([
  'crash', 'report', 'unins', 'setup', 'redist', 'launcher', 'easyanticheat', '^eac', 'eac\\.exe$', 'battleye', '_be\\.exe$', 'beservice', 'anticheat', 'start_protected',
  'dedicated', 'server', 'srcds', 'service', 'helper', 'updat', 'prereq', 'bootstrap', 'install', 'dxsetup', 'runner', 'cef', 'subprocess', 'browser', 'editor', 'tool', 'diag',
  'info\\.exe$', 'reader', '_zk\\.exe$', 'tracing', 'assistant', 'squirrel', 'fixperm', 'loglite', 'texconv', 'astcenc', 'cubemap', 'errorrpt', 'adapter_info', 'detectarch',
  'directstorage', 'ucsvc', 'simdtest',
  // Source engine SDK tools shipped with Counter-Strike: Source, Team Fortress 2 and others
  'vconsole', 'bspzip', 'captioncompiler', 'demoinfo', 'dmx', 'elementviewer', 'hammer', '^vbsp', '^vvis', '^vrad', '^vtex', '^vpk', 'studiomdl', '^hlmv', 'faceposer', 'glview',
  'height2', 'normal2', 'pfm2tga', 'qc_eyes', 'shadercompile', 'splitskybox', 'mksheet', 'motionmapper', 'makescenes', 'vtf2tga'
].join('|'), 'i');
const SKIP_FOLDER = /(steamworks shared|server|sdk)/i;
const SKIP_DIR = /^(_commonredist|redist|redistributables?|directx|support|docs?|__installer|installers?|movies|paks|maps|sounds?|audio|textures|localization|data|streamingassets|.*_data|engine)$/i;

const DEFAULTS = Object.freeze({ gamePriority: 'high', groups: Object.freeze(Object.fromEntries(GROUPS.map(g => [g.id, true]))), voice: true, pauseMyst: false, powerPlan: true, autoOff: true, autoOn: false, profiles: Object.freeze({}) });
const SWITCHES = ['voice', 'pauseMyst', 'powerPlan', 'autoOff', 'autoOn'];
const WATCH_MS = 15000;          // while Turbo is off and "Turn on by itself" is set: look for a game
const HISTORY_KEEP = 50;
// Per-game profile: { gamePriority: 'high' | 'above', pauseMyst: true | false | null (use the main setting) }.
function cleanProfiles(input, base) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return base;
  const out = {};
  for (const [name, p] of Object.entries(input).slice(0, 60)) {
    if (typeof name !== 'string' || !name.trim() || name.length > 100 || !p || typeof p !== 'object') continue;
    const profile = {};
    if (['high', 'above'].includes(p.gamePriority)) profile.gamePriority = p.gamePriority;
    if (typeof p.pauseMyst === 'boolean') profile.pauseMyst = p.pauseMyst;
    if (Object.keys(profile).length) out[name.trim()] = profile;
  }
  return out;
}

function httpError(status, message) { return Object.assign(new Error(message), { status }); }
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : /s$/.test(word) ? 'es' : 's'}`;
const unique = list => [...new Set(list)];

async function exesIn(dir, depth) {
  let entries;
  try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return []; }
  const found = [];
  for (const entry of entries) {
    if (entry.isFile() && /\.exe$/i.test(entry.name)) found.push(entry.name);
    else if (entry.isDirectory() && depth < 4 && !SKIP_DIR.test(entry.name)) found.push(...await exesIn(path.join(dir, entry.name), depth + 1));
  }
  return found;
}
// Steam's appmanifest files: install folder -> the game's real name ("Counter-Strike Global Offensive" -> "Counter-Strike 2").
async function steamNames(steamapps) {
  const names = new Map();
  let files = [];
  try { files = (await fs.readdir(steamapps)).filter(f => /^appmanifest_\d+\.acf$/i.test(f)); } catch { }
  for (const file of files) {
    try {
      const text = await fs.readFile(path.join(steamapps, file), 'utf8');
      const name = /"name"\s+"([^"]+)"/.exec(text)?.[1], dir = /"installdir"\s+"([^"]+)"/.exec(text)?.[1];
      if (name && dir) names.set(dir.toLowerCase(), name);
    } catch { }
  }
  return names;
}

// Steam games that can be started with steam://rungameid/<appid>: installed (StateFlags bit 4), with
// their folder present (a manifest can outlive a game moved to another library), and not a tool.
const NOT_LAUNCHABLE = /redistributable|dedicated server|\bsdk\b|proton|steam linux runtime|steamvr/i;
async function steamGames(steamapps) {
  const games = [];
  let files = [];
  try { files = (await fs.readdir(steamapps)).filter(f => /^appmanifest_\d+\.acf$/i.test(f)); } catch { }
  for (const file of files) {
    try {
      const text = await fs.readFile(path.join(steamapps, file), 'utf8');
      const get = key => new RegExp(`"${key}"\\s+"([^"]*)"`, 'i').exec(text)?.[1];
      const appid = get('appid'), name = get('name'), dir = get('installdir'), flags = Number(get('StateFlags')), last = Number(get('LastPlayed'));
      if (!/^\d+$/.test(appid || '') || !name || !dir || !(flags & 4) || NOT_LAUNCHABLE.test(name)) continue;
      const stat = await fs.stat(path.join(steamapps, 'common', dir)).catch(() => null);
      if (!stat?.isDirectory()) continue;
      games.push({ appid, name, lastPlayed: last > 0 ? last * 1000 : null, library: path.dirname(steamapps) });
    } catch { }
  }
  return games;
}

class Turbo {
  // resources: the panel's per-program CPU and memory readings (System tools), for the Turbo page.
  constructor({ dataDir, win = winproc, priority = { get: os.getPriority, set: os.setPriority }, fetch: fetcher = fetch, localAI = null, mystnodes = null, roots = null, now = Date.now, selfPid = process.pid, system = os, resources = null, onEvent = null }) {
    this.file = path.join(dataDir, 'turbo.json');
    this.win = win; this.priority = priority; this.fetch = fetcher; this.localAI = localAI; this.mystnodes = mystnodes;
    this.roots = roots; this.now = now; this.selfPid = selfPid; this.system = system; this.resources = resources; this.onEvent = onEvent;
    this.cpuMark = null; this.cpuLast = null;
    this.state = this.blank();
    this.settings = structuredClone(DEFAULTS);
    this.history = [];
    this.suppressed = new Set();   // games running when you turned Turbo off: no auto turn-on until they close
    this.games = null; this.scanning = null; this.snapshot = null;
    this.timer = null; this.watchTimer = null; this.queue = Promise.resolve(); this.busy = null;
    this.ready = fs.readFile(this.file, 'utf8').then(text => {
      const saved = JSON.parse(text);
      this.settings = this.clean(saved.settings);
      if (Array.isArray(saved.history)) this.history = saved.history.slice(0, HISTORY_KEEP);
      if (saved.state?.on) this.state = { ...this.blank(), ...saved.state, firstLook: false };
      else this.state.last = saved.state?.last || null;
    }).catch(e => { if (e.code !== 'ENOENT') throw e; });
  }
  blank() { return { on: false, since: null, records: {}, power: null, gameMode: null, myst: null, ai: null, sawGame: false, lastGameAt: null, seenGames: [], firstLook: true, last: this.state?.last || null }; }
  get active() { return this.state.on; }
  save() {
    const snapshot = JSON.stringify({ settings: this.settings, state: this.state, history: this.history }, null, 1);
    this.saving = (this.saving || Promise.resolve()).catch(() => { }).then(async () => {
      await fs.mkdir(path.dirname(this.file), { recursive: true });
      await fs.writeFile(`${this.file}.tmp`, snapshot);
      await fs.rename(`${this.file}.tmp`, this.file);
    });
    return this.saving;
  }
  // One change at a time: switching, settings and the 10-second check never overlap.
  run(task) { const next = this.queue.then(task, task); this.queue = next.catch(() => { }); return next; }

  // Valid values from `input` over `base`; anything unknown or invalid keeps the base value.
  clean(input, base = DEFAULTS) {
    const out = { gamePriority: base.gamePriority ?? DEFAULTS.gamePriority, groups: Object.fromEntries(GROUPS.map(g => [g.id, base.groups?.[g.id] ?? true])) };
    for (const key of SWITCHES) out[key] = typeof base[key] === 'boolean' ? base[key] : DEFAULTS[key];
    if (['high', 'above'].includes(input?.gamePriority)) out.gamePriority = input.gamePriority;
    for (const g of GROUPS) if (typeof input?.groups?.[g.id] === 'boolean') out.groups[g.id] = input.groups[g.id];
    for (const key of SWITCHES) if (typeof input?.[key] === 'boolean') out[key] = input[key];
    out.profiles = cleanProfiles(input?.profiles, cleanProfiles(base.profiles, {}));
    return out;
  }
  // The game's own profile wins over the main settings.
  profileFor(gameName) { return this.settings.profiles?.[gameName] || null; }

  // ---------- games ----------
  async gameRoots() {
    const steam = new Map();   // lower-case path -> path: Steam writes the same folder as j:/steam and J:\Steam
    const add = dir => { const full = path.join(path.resolve(dir), 'steamapps'); if (!steam.has(full.toLowerCase())) steam.set(full.toLowerCase(), full); };
    const reg = await this.win.run('reg.exe', ['query', 'HKCU\\Software\\Valve\\Steam', '/v', 'SteamPath'], { timeout: 10000 }).catch(() => ({ stdout: '' }));
    const steamPath = /SteamPath\s+REG_SZ\s+(.+)/.exec(reg.stdout)?.[1]?.trim();
    for (const base of [steamPath, 'C:/Program Files (x86)/Steam'].filter(Boolean)) {
      add(base);
      let vdf = '';
      try { vdf = await fs.readFile(path.join(base, 'steamapps', 'libraryfolders.vdf'), 'utf8'); } catch { }
      for (const m of vdf.matchAll(/"path"\s+"([^"]+)"/g)) add(m[1].replace(/\\\\/g, '\\'));
    }
    const others = ['C:/Program Files/Epic Games', 'C:/XboxGames', 'C:/Program Files/EA Games', 'C:/Riot Games', 'C:/Program Files (x86)/Ubisoft/Ubisoft Game Launcher/games', 'C:/Program Files (x86)/GOG Galaxy/Games'];
    return [...[...steam.values()].map(steamapps => ({ steamapps })), ...others.map(dir => ({ dir }))];
  }
  // Program name -> game, from each game folder (about 1.5 s for 30 games, so it is cached for 30 minutes).
  gameExes(fresh = false) {
    if (!fresh && this.games && this.now() - this.games.at < 1800000) return Promise.resolve(this.games.map);
    if (!this.scanning) this.scanning = this.scanGames().then(map => { this.games = { at: this.now(), map }; return map; }).finally(() => { this.scanning = null; });
    return this.scanning;
  }
  async scanGames() {
    const found = new Map();   // image -> { exe, name, folders }
    for (const root of this.roots || await this.gameRoots()) {
      const names = root.steamapps ? await steamNames(root.steamapps) : new Map();
      const dir = root.steamapps ? path.join(root.steamapps, 'common') : root.dir;
      let folders = [];
      try { folders = await fs.readdir(dir, { withFileTypes: true }); } catch { continue; }
      for (const folder of folders) {
        if (!folder.isDirectory() || SKIP_FOLDER.test(folder.name)) continue;
        const name = names.get(folder.name.toLowerCase()) || folder.name;
        for (const exe of await exesIn(path.join(dir, folder.name), 1)) {
          const image = exe.toLowerCase();
          if (HELPER.test(exe) || NOT_GAMES.has(image)) continue;
          const entry = found.get(image) || { exe, name, folders: new Set() };
          entry.folders.add(folder.name.toLowerCase());
          found.set(image, entry);
        }
      }
    }
    // A program that several games ship is a shared engine tool, not one game.
    return new Map([...found].filter(([, e]) => e.folders.size === 1).map(([image, e]) => [image, { exe: e.exe, name: e.name }]));
  }

  // ---------- priorities ----------
  read(pid) { try { return this.priority.get(pid); } catch { return null; } }
  boost(pid, image, target) {
    const key = String(pid), rec = this.state.records[key];
    if (rec?.image === image) {
      // Keep it boosted if the game lowered itself.
      if (rec.blocked) return false;
      const now = this.read(pid);
      if (now === null || now <= target) return false;
      try { this.priority.set(pid, target); rec.applied = target; } catch { rec.blocked = true; }
      return true;
    }
    const prior = this.read(pid);
    if (prior !== null && prior <= target) this.state.records[key] = { image, kind: 'game', prior, applied: prior, restore: false };
    else {
      // A game started by a launcher Turbo slowed inherits Below normal; turning Turbo off gives it Normal, never less.
      try { this.priority.set(pid, target); this.state.records[key] = { image, kind: 'game', prior: Math.min(prior ?? PRIORITY.normal, PRIORITY.normal), applied: target, restore: prior !== null }; }
      catch { this.state.records[key] = { image, kind: 'game', prior, blocked: true }; }
    }
    return true;
  }
  lift(pid, image) {
    const key = String(pid);
    if (this.state.records[key]?.image === image) return false;
    const target = PRIORITY.above, prior = this.read(pid);
    if (prior !== null && prior <= target) { this.state.records[key] = { image, kind: 'voice', prior, applied: prior, restore: false }; return true; }
    try { this.priority.set(pid, target); this.state.records[key] = { image, kind: 'voice', prior: Math.min(prior ?? PRIORITY.normal, PRIORITY.normal), applied: target, restore: prior !== null }; }
    catch { this.state.records[key] = { image, kind: 'voice', prior, skipped: true }; }
    return true;
  }
  slow(pid, image, group) {
    const key = String(pid);
    if (this.state.records[key]?.image === image) return false;
    const target = PRIORITY[group.priority], prior = this.read(pid);
    if (prior === null) { this.state.records[key] = { image, kind: 'background', group: group.id, skipped: true }; return true; }
    if (prior >= target) {
      // Already this low. At Turbo's first look that is the app's own choice (Chrome's efficiency
      // mode); later it is usually a child of something Turbo slowed, which inherits Below normal.
      const inherited = !this.state.firstLook && prior === target;
      this.state.records[key] = { image, kind: 'background', group: group.id, prior: inherited ? PRIORITY.normal : prior, applied: prior, restore: inherited };
      return true;
    }
    try { this.priority.set(pid, target); this.state.records[key] = { image, kind: 'background', group: group.id, prior, applied: target, restore: true }; }
    catch { this.state.records[key] = { image, kind: 'background', group: group.id, prior, skipped: true }; }
    return true;
  }
  // Puts back what Turbo set, unless the program changed its own priority since.
  async restore(filter = () => true) {
    this.win.forgetProcesses();
    const list = await this.win.processList();
    let count = 0;
    for (const [key, rec] of Object.entries(this.state.records)) {
      if (!filter(rec)) continue;
      delete this.state.records[key];
      const pid = Number(key);
      if (!rec.restore || rec.blocked || rec.skipped || !(list.get(rec.image) || []).includes(pid)) continue;
      if (this.read(pid) !== rec.applied) continue;
      try { this.priority.set(pid, rec.prior); count++; } catch { }
    }
    return count;
  }

  // ---------- power plan and Game Mode ----------
  async plans() {
    const r = await this.win.run('powercfg.exe', ['/list'], { timeout: 10000 });
    return [...r.stdout.matchAll(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\s+\(([^)]*)\)(\s*\*)?/gi)].map(m => ({ guid: m[1].toLowerCase(), name: m[2], active: Boolean(m[3]) }));
  }
  fast(plan) { return FAST_PLAN_GUIDS.includes(plan.guid) || /ultimate performance|high performance/i.test(plan.name); }
  async applyPower() {
    const plans = await this.plans(), active = plans.find(p => p.active);
    if (!active) return { note: 'Windows did not report a power plan.' };
    if (this.fast(active)) return { name: active.name, changed: false };
    const target = plans.find(p => /ultimate performance/i.test(p.name)) || plans.find(p => this.fast(p));
    if (!target) return { name: active.name, changed: false, note: 'This PC has no High performance plan.' };
    const r = await this.win.run('powercfg.exe', ['/setactive', target.guid], { timeout: 10000 });
    return r.code === 0 ? { name: target.name, changed: true, before: { guid: active.guid, name: active.name }, set: target.guid } : { name: active.name, changed: false, note: 'Windows did not switch the power plan.' };
  }
  async restorePower() {
    const p = this.state.power;
    if (!p?.changed) return;
    const active = (await this.plans()).find(x => x.active);
    if (active?.guid === p.set) await this.win.run('powercfg.exe', ['/setactive', p.before.guid], { timeout: 10000 });
  }
  async gameModeOn() {
    const r = await this.win.run('reg.exe', ['query', 'HKCU\\Software\\Microsoft\\GameBar', '/v', 'AutoGameModeEnabled'], { timeout: 10000 });
    const m = /AutoGameModeEnabled\s+REG_DWORD\s+0x([0-9a-f]+)/i.exec(r.stdout);
    return m ? parseInt(m[1], 16) !== 0 : true;   // missing means Windows' default: on
  }
  setGameMode(on) { return this.win.run('reg.exe', ['add', 'HKCU\\Software\\Microsoft\\GameBar', '/v', 'AutoGameModeEnabled', '/t', 'REG_DWORD', '/d', on ? '1' : '0', '/f'], { timeout: 10000 }); }

  // ---------- Ollama and MystNodes ----------
  async models() {
    try { const r = await this.fetch('http://127.0.0.1:11434/api/ps', { signal: AbortSignal.timeout(1500) }); return (await r.json()).models || []; } catch { return []; }
  }
  async unloadModels() {
    if (!this.localAI) return;
    const models = await this.models();
    if (!models.length) return;
    this.state.ai ||= { wasEnabled: false, unloaded: 0, freed: 0 };
    try {
      await this.localAI.act({ action: 'unload-all' });
      this.state.ai.unloaded += models.length;
      this.state.ai.freed += models.reduce((sum, m) => sum + (Number(m.size_vram) || 0), 0);
    } catch { }
  }
  async pauseMyst() {
    if (!this.mystnodes) return { paused: false };
    const s = await this.mystnodes.status();
    if (!s.node.running && !s.node.answering) return { paused: false, note: 'The node was not running.' };
    try { this.mystnodes.act({ action: 'stop' }); } catch (e) { return { paused: false, note: e.message }; }
    this.mystnodes.pausedBy = 'Turbo';
    return { paused: true };
  }
  resumeMyst(tries = 0) {
    if (!this.mystnodes) return;
    this.mystnodes.pausedBy = null;
    try { this.mystnodes.act({ action: 'start' }); }
    catch (e) { if (e.status === 409 && tries < 10) setTimeout(() => this.resumeMyst(tries + 1), 30000).unref(); }
  }

  // ---------- switching ----------
  act(body) {
    if (body.action === 'on') return this.run(() => this.turnOn());
    if (body.action === 'off') return this.run(async () => {
      // Games still running stay "seen": Turn on by itself waits until they close.
      if (this.snapshot?.games?.length) for (const g of this.snapshot.games) this.suppressed.add(String(g.image).toLowerCase());
      return this.turnOff('You turned Turbo off.');
    });
    if (body.action === 'settings') return this.run(() => this.saveSettings(body.settings));
    if (body.action === 'clear-history') return this.run(async () => { this.history = []; await this.save(); return { message: 'Turbo history cleared.' }; });
    if (body.action === 'launch') return this.launch(body.appid);
    return Promise.reject(httpError(400, 'Unknown Turbo action.'));
  }

  // ---------- Launch a game with Turbo ----------
  // Installed Steam games, most recently played first (cached 30 minutes, like the game scan).
  async launchable(fresh = false) {
    if (!fresh && this.launchCache && this.now() - this.launchCache.at < 1800000) return this.launchCache.games;
    const byId = new Map();
    for (const root of this.roots || await this.gameRoots()) {
      if (!root.steamapps) continue;
      for (const g of await steamGames(root.steamapps)) if (!byId.has(g.appid)) byId.set(g.appid, g);
    }
    const games = [...byId.values()].sort((a, b) => (b.lastPlayed || 0) - (a.lastPlayed || 0) || a.name.localeCompare(b.name));
    this.launchCache = { at: this.now(), games };
    return games;
  }
  // Turns Turbo on (when it is off) and asks Steam to start the game. Only appids from the list above.
  async launch(appid) {
    const id = String(appid ?? '');
    if (!/^\d{1,10}$/.test(id)) throw httpError(400, 'Choose a game from the list.');
    const game = (await this.launchable()).find(g => g.appid === id);
    if (!game) throw httpError(404, 'That game is not installed in a Steam library on this PC.');
    return this.run(async () => {
      const wasOn = this.state.on;
      if (!wasOn) await this.turnOn();
      await this.win.openUrl(`steam://rungameid/${id}`);
      if (this.launchCache) for (const g of this.launchCache.games) if (g.appid === id) g.lastPlayed = this.now();
      return { message: `${wasOn ? 'Turbo was already on.' : 'Turbo is on.'} Steam is starting ${game.name}.` };
    });
  }

  // ---------- Turn on by itself ----------
  // While Turbo is off and the setting is on, look for a known game every 15 seconds (one tasklist call).
  watch() {
    clearInterval(this.watchTimer); this.watchTimer = null;
    if (!this.settings.autoOn) return;
    this.watchTimer = setInterval(() => this.lookForGame().catch(() => { }), WATCH_MS);
    this.watchTimer.unref?.();
  }
  async lookForGame() {
    await this.ready;
    if (this.state.on || this.busy || !this.settings.autoOn) return null;
    const games = await this.gameExes().catch(() => new Map());
    this.win.forgetProcesses();
    const list = await this.win.processList();
    for (const image of this.suppressed) if (!list.has(image)) this.suppressed.delete(image);
    const found = [...list.keys()].map(image => [image, games.get(image)]).find(([image, game]) => game && !this.suppressed.has(image));
    if (!found) return null;
    return this.run(() => this.turnOn(found[1].name));
  }
  async turnOn(autoFor = null) {
    await this.ready;
    if (this.state.on) return { message: 'Turbo is already on.' };
    this.busy = 'on';
    try {
      this.state = { ...this.blank(), on: true, since: this.now(), auto: autoFor || null, ai: { wasEnabled: Boolean(this.localAI?.enabled), unloaded: 0, freed: 0 } };
      if (autoFor) this.onEvent?.({ level: 'info', text: `Turbo turned itself on: ${autoFor} started.` });
      await this.save();
      await this.gameExes(true).catch(() => new Map());
      if (this.settings.powerPlan) this.state.power = await this.applyPower().catch(e => ({ note: e.message }));
      this.state.gameMode = await this.gameModeOn().then(async on => { if (on) return { turnedOn: false }; await this.setGameMode(true); return { turnedOn: true }; }).catch(() => null);
      if (this.settings.pauseMyst) this.state.myst = await this.pauseMyst().catch(e => ({ paused: false, note: e.message }));
      try { this.priority.set(this.selfPid, PRIORITY.below); } catch { }
      await this.tick();
      this.schedule();
      const games = this.snapshot?.games || [], slowed = this.snapshot?.slowedCount || 0;
      const game = games.find(g => !g.blocked), blocked = games.find(g => g.blocked);
      const first = game ? `${game.name} has ${game.priority} priority.`
        : blocked ? `${blocked.name}'s anti-cheat blocks priority changes, which is normal and safe.`
          : `Start your game: it gets ${LABELS.get(PRIORITY[this.settings.gamePriority])} priority within 10 seconds.`;
      const voice = (this.snapshot?.voice || []).filter(v => v.priority).map(v => v.name);
      return { message: `Turbo is on. ${first}${slowed ? ` ${plural(slowed, 'background process')} slowed down.` : ''}${voice.length ? ` ${voice.join(' and ')} kept smooth at Above normal.` : ''}` };
    } finally { this.busy = null; }
  }
  async turnOff(reason) {
    await this.ready;
    if (!this.state.on) return { message: 'Turbo is already off.' };
    this.busy = 'off';
    try {
      this.stop();
      const restored = await this.restore();
      await this.restorePower().catch(() => { });
      if (this.state.gameMode?.turnedOn) await this.setGameMode(false).catch(() => { });
      if (this.state.myst?.paused) this.resumeMyst();
      if (this.state.ai?.wasEnabled && this.localAI && !this.localAI.enabled) this.localAI.act({ action: 'toggle', enabled: true }).catch(() => { });
      try { this.priority.set(this.selfPid, PRIORITY.normal); } catch { }
      const s = this.state;
      const last = { since: s.since, until: this.now(), reason, games: s.seenGames || [], restored, freed: s.ai?.freed || 0, auto: s.auto || null, mystPaused: Boolean(s.myst?.paused), power: s.power?.changed ? s.power.name : null };
      this.state = { ...this.blank(), last };
      this.history.unshift(last);
      this.history.length = Math.min(this.history.length, HISTORY_KEEP);
      this.snapshot = null;
      await this.save();
      this.watch();
      if (!/^You turned/.test(reason)) this.onEvent?.({ level: 'info', text: reason });
      return { message: `${reason} ${plural(restored, 'process')} back to normal.` };
    } finally { this.busy = null; }
  }
  async saveSettings(input) {
    await this.ready;
    if (!input || typeof input !== 'object') throw httpError(400, 'Choose your Turbo settings.');
    const before = this.settings, next = this.clean(input, before);
    this.settings = next;
    if (this.state.on) {
      // Apply changes now: put back groups that were switched off, re-boost the game at its new priority.
      const off = new Set(GROUPS.filter(g => before.groups[g.id] && !next.groups[g.id]).map(g => g.id));
      if (off.size) await this.restore(rec => rec.kind === 'background' && off.has(rec.group));
      if (before.gamePriority !== next.gamePriority) await this.restore(rec => rec.kind === 'game');
      if (before.voice && !next.voice) await this.restore(rec => rec.kind === 'voice');
      if (!before.pauseMyst && next.pauseMyst && !this.state.myst?.paused) this.state.myst = await this.pauseMyst().catch(e => ({ paused: false, note: e.message }));
      if (before.pauseMyst && !next.pauseMyst && this.state.myst?.paused) { this.resumeMyst(); this.state.myst = { paused: false }; }
      if (!before.powerPlan && next.powerPlan && !this.state.power?.changed) this.state.power = await this.applyPower().catch(e => ({ note: e.message }));
      if (before.powerPlan && !next.powerPlan) { await this.restorePower().catch(() => { }); this.state.power = null; }
      await this.tick();
    }
    await this.save();
    this.watch();
    return { message: this.state.on ? 'Turbo settings saved and applied.' : 'Turbo settings saved.' };
  }
  unwatch() { clearInterval(this.watchTimer); this.watchTimer = null; }

  schedule() { clearInterval(this.timer); this.timer = setInterval(() => this.run(() => this.tick()).catch(() => { }), TICK_MS); this.timer.unref?.(); }
  stop() { clearInterval(this.timer); this.timer = null; }
  // After a panel restart: keep going if Turbo was on.
  async resume() {
    await this.ready;
    this.watch();
    if (!this.state.on) return;
    try { this.priority.set(this.selfPid, PRIORITY.below); } catch { }
    this.schedule();
    this.run(() => this.tick()).catch(() => { });
  }

  // The 10-second check: boost games that started, slow background apps that started, forget ended ones.
  async tick() {
    if (!this.state.on) return;
    const games = await this.gameExes().catch(() => new Map());
    this.win.forgetProcesses();
    const list = await this.win.processList();
    const running = [], slowed = new Map(), voices = new Map(), seenGames = this.state.seenGames ||= [];
    let changed = false, pauseFor = null;
    for (const [image, pids] of list) {
      const game = games.get(image), voice = !game && this.settings.voice ? VOICE.get(image) : null, bg = game || voice ? null : BACKGROUND.get(image);
      if (!game && !voice && !(bg && this.settings.groups[bg.group.id])) continue;
      const profile = game ? this.profileFor(game.name) : null;
      const target = PRIORITY[profile?.gamePriority || this.settings.gamePriority];
      if (profile?.pauseMyst && !this.settings.pauseMyst) pauseFor = game.name;
      for (const pid of pids) {
        if (pid === this.selfPid) continue;
        if (game ? this.boost(pid, image, target) : voice ? this.lift(pid, image) : this.slow(pid, image, bg.group)) changed = true;
      }
      if (voice) {
        const recs = pids.map(pid => this.state.records[String(pid)]).filter(r => r && !r.skipped);
        const entry = voices.get(voice.name) || { name: voice.name, count: 0, priority: null };
        entry.count += pids.length;
        entry.priority = LABELS.get(Math.min(...recs.map(r => r.applied))) || entry.priority;
        voices.set(voice.name, entry);
      } else if (game) {
        const recs = pids.map(pid => this.state.records[String(pid)]).filter(Boolean);
        const blocked = recs.length > 0 && recs.every(r => r.blocked);
        running.push({ name: game.name, image: game.exe, pids: pids.length, blocked, priority: blocked ? null : LABELS.get(recs.find(r => !r.blocked)?.applied) || null });
        if (!seenGames.includes(game.name)) { seenGames.push(game.name); changed = true; }
      } else {
        const slow = pids.filter(pid => { const r = this.state.records[String(pid)]; return r && !r.skipped && r.applied >= PRIORITY[bg.group.priority]; }).length;
        if (slow) {
          const entry = slowed.get(bg.group.id) || { id: bg.group.id, name: bg.group.name, priority: LABELS.get(PRIORITY[bg.group.priority]), apps: new Map() };
          entry.apps.set(bg.name, (entry.apps.get(bg.name) || 0) + slow);
          slowed.set(bg.group.id, entry);
        }
      }
    }
    // Forget processes that ended, or whose number now belongs to another program.
    for (const [key, rec] of Object.entries(this.state.records)) if (!(list.get(rec.image) || []).includes(Number(key))) { delete this.state.records[key]; changed = true; }
    const now = this.now();
    if (running.length) {
      // While a game runs, the time is saved once a minute rather than every check.
      if (!this.state.sawGame || now - (this.gameSavedAt || 0) >= 60000) { changed = true; this.gameSavedAt = now; }
      this.state.sawGame = true; this.state.lastGameAt = now;
    }
    // A game whose profile says "pause MystNodes" pauses it for the rest of this Turbo session.
    if (pauseFor && !this.state.myst?.paused) { this.state.myst = await this.pauseMyst().catch(e => ({ paused: false, note: e.message })); if (this.state.myst?.paused) this.state.myst.by = pauseFor; changed = true; }
    if (this.settings.groups.ai) await this.unloadModels();
    const groups = [...slowed.values()].map(g => ({ ...g, apps: [...g.apps].map(([name, count]) => ({ name, count })) }));
    this.snapshot = { at: now, games: running, voice: [...voices.values()], slowed: groups, slowedCount: groups.reduce((n, g) => n + g.apps.reduce((m, a) => m + a.count, 0), 0) };
    if (this.state.firstLook) { this.state.firstLook = false; changed = true; }
    if (this.settings.autoOff) {
      if (this.state.sawGame && !running.length && now - this.state.lastGameAt >= AFTER_GAME_MS) return this.turnOff('Turbo turned itself off 15 minutes after your game closed.');
      if (!this.state.sawGame && now - this.state.since >= NO_GAME_MS) return this.turnOff('Turbo turned itself off because no game started within 2 hours.');
    }
    if (changed) await this.save();
  }

  // ---------- what the page shows ----------
  view() {
    const s = this.state, snap = this.snapshot;
    const autoOff = !this.settings.autoOff || !s.on ? null : s.sawGame ? (snap?.games.length ? 'after your game closes' : `in about ${Math.max(1, Math.round((s.lastGameAt + AFTER_GAME_MS - this.now()) / 60000))} min`) : `in about ${Math.max(1, Math.round((s.since + NO_GAME_MS - this.now()) / 60000))} min unless a game starts`;
    return {
      on: s.on, busy: this.busy, since: s.since, settings: this.settings,
      groups: GROUPS.map(g => ({ id: g.id, name: g.name, what: g.what, priority: LABELS.get(PRIORITY[g.priority]) })), never: NEVER,
      games: snap?.games || [], voice: snap?.voice || [], slowed: snap?.slowed || [], slowedCount: snap?.slowedCount || 0, checkedAt: snap?.at || null,
      power: s.power, gameMode: s.gameMode, myst: s.myst, ai: s.ai, autoOff, last: s.last,
      auto: s.auto || null, watching: Boolean(this.watchTimer), history: this.history.slice(0, 30),
      knownGames: this.games ? [...new Set([...this.games.map.values()].map(g => g.name))].sort((a, b) => a.localeCompare(b)) : []
    };
  }
  // What Turbo would do right now, for the page while it is off. Changes nothing.
  async preview() {
    await this.ready;
    const [games, list, models, plans, gameMode] = await Promise.all([this.gameExes().catch(() => new Map()), (this.win.forgetProcesses(), this.win.processList()), this.models(), this.plans().catch(() => []), this.gameModeOn().catch(() => null)]);
    const groups = new Map(), voice = new Map();
    for (const [image, pids] of list) {
      const v = VOICE.get(image);
      if (v) voice.set(v.name, (voice.get(v.name) || 0) + pids.length);
      const bg = BACKGROUND.get(image);
      if (!bg) continue;
      const entry = groups.get(bg.group.id) || { id: bg.group.id, name: bg.group.name, priority: LABELS.get(PRIORITY[bg.group.priority]), apps: new Map() };
      entry.apps.set(bg.name, (entry.apps.get(bg.name) || 0) + pids.length);
      groups.set(bg.group.id, entry);
    }
    const names = unique([...games.values()].map(g => g.name)).sort((a, b) => a.localeCompare(b));
    const runningGames = unique([...list.keys()].filter(image => games.has(image)).map(image => games.get(image).name));
    const active = plans.find(p => p.active);
    return {
      games: { count: names.length, names, running: runningGames },
      voice: [...voice].map(([name, count]) => ({ name, count })),
      slow: [...groups.values()].map(g => ({ ...g, apps: [...g.apps].map(([name, count]) => ({ name, count })) })),
      models: models.map(m => ({ name: m.name, vram: Number(m.size_vram) || 0 })),
      power: active ? { name: active.name, fast: this.fast(active), target: this.fast(active) ? null : (plans.find(p => /ultimate performance/i.test(p.name)) || plans.find(p => this.fast(p)))?.name || null } : null,
      gameMode
    };
  }

  // ---------- CPU and RAM right now ----------
  // Share of time all cores were busy since the last reading, or over half a second when there is none.
  async cpuBusy() {
    const read = () => this.system.cpus().reduce((t, c) => { const x = c.times; t.idle += x.idle; t.all += x.user + x.nice + x.sys + x.idle + x.irq; return t; }, { at: this.now(), idle: 0, all: 0 });
    let from = this.cpuMark;
    if (!from || this.now() - from.at > 30000) { from = read(); await new Promise(resolve => setTimeout(resolve, 500)); }
    else if (this.now() - from.at < 1000 && this.cpuLast !== null) return this.cpuLast;
    const to = read(), all = to.all - from.all;
    this.cpuMark = to;
    return this.cpuLast = all > 0 ? Math.min(100, Math.max(0, Math.round(100 * (1 - (to.idle - from.idle) / all)))) : null;
  }
  // What Turbo does to one program from the readings (name without .exe, its process numbers),
  // or would do while it is off.
  describe(row, games) {
    const key = row.name.toLowerCase(), image = `${key}.exe`;
    const game = games.get(image), voice = VOICE.get(image), bg = BACKGROUND.get(image);
    const name = game?.name || voice?.name || bg?.name || PLAIN_NAMES.get(key) || row.name;
    const recs = this.state.on ? (row.pids || []).map(pid => this.state.records[String(pid)]).filter(r => r?.image === image) : [];
    const target = game ? 'game' : voice && this.settings.voice ? 'voice' : bg && this.settings.groups[bg.group.id] ? 'slowed' : null;
    // Resource readings can see a new process before the 10-second priority check does.
    // While on, report it as waiting rather than presenting a prediction as an applied change.
    if (this.state.on && target && recs.length < (row.pids || []).length) return { name, turbo: { kind: 'pending', target } };
    const kept = recs.filter(r => !r.skipped), of = kind => kept.filter(r => r.kind === kind);
    let turbo = null;
    if (of('game').length) turbo = of('game').every(r => r.blocked) ? { kind: 'protected' } : { kind: 'game', priority: LABELS.get(Math.min(...of('game').filter(r => !r.blocked).map(r => r.applied))) };
    else if (of('voice').length) turbo = { kind: 'voice', priority: LABELS.get(Math.min(...of('voice').map(r => r.applied))) };
    else if (bg && of('background').length) turbo = { kind: 'slowed', priority: LABELS.get(PRIORITY[bg.group.priority]) };
    else if (recs.length) turbo = { kind: 'skipped' };
    // While Turbo is off, preview what the next session would do.
    else if (game) turbo = { kind: 'game', priority: LABELS.get(PRIORITY[this.settings.gamePriority]) };
    else if (voice && this.settings.voice) turbo = { kind: 'voice', priority: LABELS.get(PRIORITY.above) };
    else if (bg) turbo = this.settings.groups[bg.group.id] ? { kind: 'slowed', priority: LABELS.get(PRIORITY[bg.group.priority]) } : { kind: 'left' };
    return { name, turbo };
  }
  // The Turbo page's "Right now" card: CPU and RAM in use, and the programs using the most with what
  // Turbo does to each. The page asks only while it is open; program readings come from System tools.
  async usage() {
    await this.ready;
    const [cpu, sample, games] = await Promise.all([this.cpuBusy(),
      this.resources ? Promise.resolve().then(() => this.resources()).catch(e => ({ error: e.message })) : { error: 'Program readings are not available.' },
      this.gameExes().catch(() => new Map())]);
    const total = this.system.totalmem(), cpuTop = sample.cpuTop || [], memoryTop = sample.memoryTop || [];
    // The top 5 for CPU and for memory, plus your game and voice chat when they are in the top 10.
    const rows = new Map();
    const add = row => { if (!rows.has(row.name.toLowerCase())) rows.set(row.name.toLowerCase(), { row, ...this.describe(row, games) }); };
    for (const row of [...cpuTop.slice(0, 5), ...memoryTop.slice(0, 5)]) add(row);
    for (const row of [...cpuTop, ...memoryTop]) {
      const effect = this.describe(row, games).turbo;
      if (['game', 'protected', 'voice'].includes(effect?.kind) || effect?.kind === 'pending' && ['game', 'voice'].includes(effect.target)) add(row);
    }
    const programs = new Map();   // Spotify's two programs, or Steam's, are one line
    for (const { row, name, turbo } of rows.values()) {
      const p = programs.get(name) || { name, count: 0, cpu: 0, memory: 0, turbo };
      p.count += row.processes || 1; p.cpu += row.cpuPercent || 0; p.memory += row.memoryBytes || 0; p.turbo ||= turbo;
      programs.set(name, p);
    }
    return {
      at: this.now(), on: this.state.on, cpu, memory: { used: Math.max(0, total - this.system.freemem()), total },
      programs: [...programs.values()].map(p => ({ ...p, cpu: Math.round(p.cpu * 10) / 10 })).sort((a, b) => b.memory - a.memory),
      sampledAt: sample.at || null, error: sample.error || null
    };
  }
}
module.exports = { Turbo, GROUPS, PRIORITY, NOT_GAMES, HELPER };
