'use strict';
// Pre-installed Windows apps the panel can remove for this Windows account. CATALOG is an allowlist:
// the page can only name an id from it, so anything not listed (Store, Windows Security, Photos,
// codecs, frameworks, Gaming Services, Xbox sign-in, apps you installed yourself) is never offered.
// Removal is per user and undoable from the Microsoft Store. Copies provisioned for new accounts
// need administrator rights and are left alone, so a big Windows update can bring a few back.
const fs = require('node:fs/promises');
const path = require('node:path');
const win = require('./winproc');

const GROUPS = [
  { id: 'extras', name: 'Ads, promos & retired apps', note: 'Safe for almost everyone. Select recommended picks these.' },
  { id: 'apps', name: 'Microsoft apps you might use', note: 'Remove only the ones you never open.' },
  { id: 'gaming', name: 'Xbox & gaming', note: 'Keep these if you use Game Pass, Game Bar (Win+G) or the Xbox app. Xbox sign-in for games is never offered here.' },
  { id: 'other', name: 'Other preinstalled apps', note: 'Often put there by Windows, but leave the ones you installed and use.' }
];
const app = (id, name, group, what, recommended = false) => Object.freeze({ id, name, group, what, recommended });
const CATALOG = Object.freeze([
  app('Microsoft.BingNews', 'Microsoft News', 'extras', 'News feed with ads.', true),
  app('Microsoft.BingWeather', 'Weather (MSN)', 'extras', 'MSN weather app. The taskbar and browser can still show weather.', true),
  app('Microsoft.BingSearch', 'Microsoft Bing', 'extras', 'Bing search app. Windows search keeps working.', true),
  app('Microsoft.BingSports', 'MSN Sports', 'extras', 'Sports news with ads.', true),
  app('Microsoft.BingFinance', 'MSN Money', 'extras', 'Finance news with ads.', true),
  app('Microsoft.Getstarted', 'Tips', 'extras', 'Windows tips and promotions.', true),
  app('Microsoft.MicrosoftOfficeHub', 'Microsoft 365 (Office) hub', 'extras', 'Launcher that advertises Microsoft 365. Removing it does not remove Word, Excel or other Office programs.', true),
  app('Microsoft.SkypeApp', 'Skype', 'extras', 'Microsoft shut Skype down in May 2025.', true),
  app('Microsoft.People', 'People', 'extras', 'Old contacts app, retired by Microsoft.', true),
  app('Microsoft.MixedReality.Portal', 'Mixed Reality Portal', 'extras', 'For Windows Mixed Reality headsets, which Windows no longer supports.', true),
  app('microsoft.windowscommunicationsapps', 'Mail and Calendar', 'extras', 'Stopped working at the end of 2024; replaced by the new Outlook.', true),
  app('Microsoft.Windows.DevHome', 'Dev Home', 'extras', 'Developer dashboard that Microsoft retired in 2025.', true),
  app('Microsoft.WindowsFeedbackHub', 'Feedback Hub', 'extras', 'Sends feedback to Microsoft.', true),
  app('Microsoft.MicrosoftSolitaireCollection', 'Solitaire Collection', 'extras', 'Card games with ads.', true),
  app('Clipchamp.Clipchamp', 'Clipchamp', 'extras', 'Web-based video editor.', true),
  app('Microsoft.WindowsMaps', 'Maps', 'extras', 'Offline maps app.', true),
  app('Microsoft.Microsoft3DViewer', '3D Viewer', 'extras', 'Viewer for 3D models.', true),
  app('Microsoft.MSPaint', 'Paint 3D', 'extras', 'Retired 3D drawing app. Classic Paint is a different app and is not offered.', true),
  app('Microsoft.Print3D', 'Print 3D', 'extras', 'For 3D printers.', true),
  app('Microsoft.549981C3F5F10', 'Cortana', 'extras', 'Retired voice assistant.', true),
  app('Microsoft.PowerAutomateDesktop', 'Power Automate', 'extras', 'Office automation tool.', true),
  app('MicrosoftCorporationII.MicrosoftFamily', 'Microsoft Family Safety', 'extras', 'Parental controls. Only needed if you manage a child’s account.', true),
  app('MicrosoftWindows.Client.WebExperience', 'Widgets', 'extras', 'The taskbar news and weather board. Runs in the background.', true),
  app('Microsoft.Wallet', 'Wallet', 'extras', 'Retired payments app.', true),
  app('Microsoft.Messaging', 'Messaging', 'extras', 'Retired texting app.', true),
  app('Microsoft.OneConnect', 'Mobile Plans', 'extras', 'Buys mobile data for cellular PCs.', true),
  app('king.com.CandyCrushSaga', 'Candy Crush Saga', 'extras', 'Promoted game Windows installs.', true),
  app('king.com.CandyCrushSodaSaga', 'Candy Crush Soda Saga', 'extras', 'Promoted game Windows installs.', true),
  app('king.com.BubbleWitch3Saga', 'Bubble Witch 3 Saga', 'extras', 'Promoted game Windows installs.', true),

  app('Microsoft.GetHelp', 'Get Help', 'apps', 'Microsoft support chat. Some Settings troubleshooters open it.'),
  app('Microsoft.Office.OneNote', 'OneNote for Windows 10', 'apps', 'Old OneNote app. Notes stay in OneDrive and open in the newer OneNote.'),
  app('Microsoft.MicrosoftStickyNotes', 'Sticky Notes', 'apps', 'Desktop notes.'),
  app('Microsoft.WindowsAlarms', 'Clock', 'apps', 'Alarms, timers and focus sessions.'),
  app('Microsoft.Todos', 'Microsoft To Do', 'apps', 'Task lists.'),
  app('Microsoft.WindowsSoundRecorder', 'Sound Recorder', 'apps', 'Records audio.'),
  app('Microsoft.OutlookForWindows', 'Outlook (new)', 'apps', 'Microsoft’s new mail app.'),
  app('Microsoft.YourPhone', 'Phone Link', 'apps', 'Connects an Android phone or iPhone. Runs in the background.'),
  app('MicrosoftWindows.CrossDevice', 'Phone Link helper', 'apps', 'Shows your phone in Start and File Explorer. Runs in the background; remove it with Phone Link.'),
  app('Microsoft.ZuneVideo', 'Movies & TV', 'apps', 'Video player and store.'),
  app('Microsoft.ZuneMusic', 'Media Player', 'apps', 'Windows’ music and video player.'),
  app('MicrosoftTeams', 'Teams (free, built in)', 'apps', 'The chat app Windows 11 shipped with. Not the work or school Teams.'),
  app('MSTeams', 'Microsoft Teams', 'apps', 'Teams for work, school and personal use. Remove only if you never use Teams.'),
  app('MicrosoftCorporationII.QuickAssist', 'Quick Assist', 'apps', 'Lets someone help you remotely.'),
  app('Microsoft.Copilot', 'Copilot', 'apps', 'Microsoft’s AI assistant.'),

  app('Microsoft.GamingApp', 'Xbox app', 'gaming', 'Game Pass library and Xbox store. Runs in the background.'),
  app('Microsoft.XboxGamingOverlay', 'Xbox Game Bar', 'gaming', 'Win+G overlay: screen recording, FPS counter, party chat.'),
  app('Microsoft.XboxGameOverlay', 'Xbox Game Bar plugin', 'gaming', 'Older Game Bar helper.'),
  app('Microsoft.XboxSpeechToTextOverlay', 'Xbox speech-to-text', 'gaming', 'Turns party chat speech into text.'),
  app('Microsoft.Edge.GameAssist', 'Edge Game Assist', 'gaming', 'A browser inside Game Bar. Runs in the background.'),

  app('SpotifyAB.SpotifyMusic', 'Spotify', 'other', 'Music streaming. Often preinstalled; starts with Windows and runs in the background.'),
  app('Disney.37853FC22B2CE', 'Disney+', 'other', 'Streaming app Windows promotes.'),
  app('AmazonVideo.PrimeVideo', 'Prime Video', 'other', 'Streaming app Windows promotes.'),
  app('4DF9E0F8.Netflix', 'Netflix', 'other', 'Streaming app Windows promotes.'),
  app('BytedancePte.Ltd.TikTok', 'TikTok', 'other', 'Social app Windows promotes.'),
  app('Facebook.Facebook', 'Facebook', 'other', 'Social app Windows promotes.'),
  app('Facebook.InstagramBeta', 'Instagram', 'other', 'Social app Windows promotes.'),
  app('7EE7776C.LinkedInforWindows', 'LinkedIn', 'other', 'Social app Windows promotes.')
]);
const BY_ID = new Map(CATALOG.map(a => [a.id.toLowerCase(), a]));
const FULL_NAME = /^[A-Za-z0-9.-]+_[A-Za-z0-9.]+_[A-Za-z0-9]*_[A-Za-z0-9.~-]*_[a-z0-9]{13}$/;
const FAMILY = /^[A-Za-z0-9.-]+_[a-z0-9]{13}$/;
const SCAN_MS = 30000;

function httpError(status, message) { return Object.assign(new Error(message), { status }); }
function parseJson(text) { const value = JSON.parse(String(text).replace(/^﻿/, '').trim() || '[]'); return Array.isArray(value) ? value : [value]; }
// PowerShell's error record -> one sentence, with plain words for the common deployment failures.
function removalError(stderr) {
  const text = String(stderr || '');
  if (/0x80073CFA/i.test(text)) return 'Windows will not let this app be removed on this PC.';
  if (/0x80073D02/i.test(text)) return 'The app is in use. Close it and try again.';
  if (/0x80073CF1/i.test(text)) return 'It was already removed.';
  const line = text.split(/\r?\n/).map(l => l.replace(/^Remove-AppxPackage\s*:\s*/, '').trim()).find(l => l && !/^(At line|\+|CategoryInfo|FullyQualifiedErrorId)/.test(l));
  return line ? line.slice(0, 240) : 'Windows did not remove it.';
}

class PCApps {
  constructor({ dataDir, powershell = win.powershell, openUrl = win.openUrl }) {
    this.file = path.join(dataDir, 'pc-apps.json');
    this.ps = powershell; this.openUrl = openUrl;
    this.history = { removed: [] };
    this.scanned = null; this.scanning = null; this.sizes = new Map(); this.sizing = null;
    this.job = null; this.last = null; this.preparing = false;
    this.ready = fs.readFile(this.file, 'utf8').then(s => { this.history = { removed: [], ...JSON.parse(s) }; }).catch(e => { if (e.code !== 'ENOENT') throw e; });
  }
  async save() {
    await fs.mkdir(path.dirname(this.file), { recursive: true });
    await fs.writeFile(`${this.file}.tmp`, JSON.stringify(this.history, null, 2));
    await fs.rename(`${this.file}.tmp`, this.file);
  }

  // Installed catalog apps for this account, with how many of their processes are running now.
  scan(fresh = false) {
    if (!fresh && this.scanned && Date.now() - this.scanned.at < SCAN_MS) return this.scanned;
    if (this.scanning) return this.scanning;
    const names = CATALOG.map(a => `'${a.id}'`).join(',');
    const script = `$ErrorActionPreference = 'SilentlyContinue'
$names = @(${names})
$procs = @(Get-Process | Where-Object Path | ForEach-Object Path)
$apps = @(Get-AppxPackage | Where-Object { $names -contains $_.Name -and -not $_.NonRemovable -and -not $_.IsFramework } | ForEach-Object {
  $loc = $_.InstallLocation
  [pscustomobject]@{ Name = $_.Name; FullName = $_.PackageFullName; Family = $_.PackageFamilyName; Version = [string]$_.Version; Running = $(if ($loc) { @($procs | Where-Object { $_.StartsWith($loc + '\\', [StringComparison]::OrdinalIgnoreCase) }).Count } else { 0 }) }
})
ConvertTo-Json -InputObject $apps -Compress -Depth 3`;
    this.scanning = this.ps(script, { timeout: 60000 }).then(r => {
      if (r.code !== 0 && !r.stdout.trim()) throw new Error('Windows did not list the installed apps. Try Check again.');
      const installed = new Map();
      for (const p of parseJson(r.stdout)) {
        const entry = BY_ID.get(String(p.Name).toLowerCase());
        if (entry && FULL_NAME.test(p.FullName) && FAMILY.test(p.Family)) installed.set(entry.id, { fullName: p.FullName, family: p.Family, version: p.Version, running: Number(p.Running) || 0 });
      }
      this.scanned = { at: Date.now(), installed };
      this.measure(installed);
      return this.scanned;
    }).finally(() => { this.scanning = null; });
    return this.scanning;
  }
  // Folder sizes are slow (seconds), so they fill in after the list appears.
  measure(installed) {
    const wanted = [...installed.values()].map(p => p.fullName).filter(name => !this.sizes.has(name));
    if (!wanted.length || this.sizing) return;
    const script = `$ErrorActionPreference = 'SilentlyContinue'
$full = @(${wanted.map(n => `'${n}'`).join(',')})
$sizes = @(Get-AppxPackage | Where-Object { $full -contains $_.PackageFullName } | ForEach-Object { [pscustomobject]@{ FullName = $_.PackageFullName; Bytes = [double](Get-ChildItem -LiteralPath $_.InstallLocation -Recurse -File -Force | Measure-Object Length -Sum).Sum } })
ConvertTo-Json -InputObject $sizes -Compress`;
    this.sizing = this.ps(script, { timeout: 180000 }).then(r => {
      for (const s of parseJson(r.stdout)) if (wanted.includes(s.FullName)) this.sizes.set(s.FullName, Number(s.Bytes) || 0);
    }).catch(() => { }).finally(() => { this.sizing = null; });
  }

  async view() {
    await this.ready;
    let scan, error = null;
    try { scan = await this.scan(); } catch (e) { error = e.message; scan = this.scanned || { at: null, installed: new Map() }; }
    const removedBefore = new Set(this.history.removed.map(r => r.id));
    const apps = CATALOG.filter(a => scan.installed.has(a.id)).map(a => {
      const p = scan.installed.get(a.id);
      return { ...a, version: p.version, running: p.running, bytes: this.sizes.get(p.fullName) ?? null, cameBack: removedBefore.has(a.id) };
    });
    const removed = this.history.removed.filter(r => !scan.installed.has(r.id)).map(r => ({ id: r.id, name: r.name, at: r.at }));
    return { groups: GROUPS, apps, removed, scannedAt: scan.at, sizing: Boolean(this.sizing), error, job: this.job, last: this.last };
  }

  async act(body) {
    await this.ready;
    if (body.action === 'refresh') { if (!this.job) await this.scan(true); return { message: 'App list updated.' }; }
    if (body.action === 'reinstall') {
      const entry = this.history.removed.find(r => r.id === String(body.id));
      if (!entry || !FAMILY.test(entry.family)) throw httpError(404, 'That app is not in the removed list.');
      await this.openUrl(`ms-windows-store://pdp/?PFN=${entry.family}`);
      return { message: `Opening ${entry.name} in the Microsoft Store. Press Get or Install there.` };
    }
    if (body.action !== 'remove') throw httpError(400, 'Unknown app action.');
    if (this.job || this.preparing) throw httpError(409, 'Apps are already being removed. Wait for that to finish.');
    if (!Array.isArray(body.ids) || !body.ids.length || body.ids.length > CATALOG.length) throw httpError(400, 'Choose the apps to remove.');
    const ids = [...new Set(body.ids.map(String))];
    if (ids.some(id => !BY_ID.has(id.toLowerCase()) || BY_ID.get(id.toLowerCase()).id !== id)) throw httpError(400, 'Only apps on this list can be removed.');
    this.preparing = true;
    let installed;
    try { ({ installed } = await this.scan(true)); }
    finally { this.preparing = false; }
    const queue = CATALOG.filter(a => ids.includes(a.id) && installed.has(a.id)).map(a => ({ ...a, ...installed.get(a.id) }));
    if (!queue.length) throw httpError(400, 'None of the chosen apps are installed any more.');
    this.job = { total: queue.length, done: 0, current: queue[0].name, results: [] };
    this.removalPromise = this.removeAll(queue).finally(() => { this.scan(true).catch(() => { }); });
    return { message: `Removing ${queue.length} app${queue.length === 1 ? '' : 's'}…` };
  }
  // One at a time: Windows queues app deployments anyway, and each result shows up as it finishes.
  async removeAll(queue) {
    const job = this.job;
    try {
      for (const item of queue) {
        job.current = item.name;
        let r;
        try { r = await this.ps(`$ErrorActionPreference = 'Stop'; Remove-AppxPackage -Package '${item.fullName}'`, { timeout: 300000 }); }
        catch (e) { r = { code: 1, stdout: '', stderr: e.message || 'Windows did not remove it.' }; }
        const ok = r.code === 0 || /0x80073CF1/i.test(r.stderr);
        job.results.push({ id: item.id, name: item.name, ok, message: ok ? 'Removed' : removalError(r.stderr) });
        if (ok) {
          this.history.removed = this.history.removed.filter(x => x.id !== item.id);
          this.history.removed.push({ id: item.id, name: item.name, family: item.family, version: item.version, at: Date.now() });
          await this.save().catch(() => { job.results.at(-1).message = 'Removed, but the reinstall history could not be saved.'; });
        }
        job.done++;
      }
    } finally {
      const removed = job.results.filter(r => r.ok).length;
      const freed = queue.filter(q => job.results.find(r => r.id === q.id)?.ok).reduce((sum, q) => sum + (this.sizes.get(q.fullName) || 0), 0);
      this.last = { at: Date.now(), removed, failed: job.results.length - removed, freed, results: job.results };
      this.job = null;
    }
  }
}
module.exports = { PCApps, CATALOG, GROUPS, removalError };
