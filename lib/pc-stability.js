'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const win = require('./winproc');

const DAY = 86400000;
const STABILITY_TTL = 10 * 60000;
const DEVICES_TTL = 6 * 3600000;
const FIRST_CHECK_MS = 3 * 60000;
const list = v => Array.isArray(v) ? v : v ? [v] : [];
const fail = (status, message) => Object.assign(new Error(message), { status });
const localDay = value => { const d = new Date(value); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const SYSTEM_SCRIPT = `$ErrorActionPreference = 'SilentlyContinue'
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false } catch { }
$start = (Get-Date).AddDays(-90)
$events = @(Get-WinEvent -FilterHashtable @{ LogName='System'; StartTime=$start; ProviderName=@('Microsoft-Windows-Kernel-Power','Microsoft-Windows-WER-SystemErrorReporting','EventLog'); Id=@(41,1001,6008) } -ErrorAction SilentlyContinue | ForEach-Object { [pscustomobject]@{ at=$_.TimeCreated.ToUniversalTime().ToString('o'); id=$_.Id; provider=$_.ProviderName; message=$_.Message; bugcheckCode=$_.Properties[0].Value } })
ConvertTo-Json -InputObject @($events) -Compress -Depth 4`;
const WHEA_SCRIPT = `$ErrorActionPreference = 'SilentlyContinue'
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false } catch { }
$start = (Get-Date).AddDays(-90)
$events = @(Get-WinEvent -FilterHashtable @{ LogName='System'; StartTime=$start; ProviderName=@('Microsoft-Windows-WHEA-Logger','WHEA-Logger'); Id=@(18,19,20,46,47) } -ErrorAction SilentlyContinue | ForEach-Object { [pscustomobject]@{ at=$_.TimeCreated.ToUniversalTime().ToString('o'); id=$_.Id; level=[string]$_.LevelDisplayName; message=$_.Message } })
ConvertTo-Json -InputObject @($events) -Compress -Depth 3`;
const APP_SCRIPT = `$ErrorActionPreference = 'SilentlyContinue'
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false } catch { }
$start = (Get-Date).AddDays(-90)
$events = @()
foreach ($provider in @(@{ name='Application Error'; id=1000 },@{ name='Application Hang'; id=1002 })) {
  $events += @(Get-WinEvent -FilterHashtable @{ LogName='Application'; StartTime=$start; ProviderName=$provider.name; Id=$provider.id } -ErrorAction SilentlyContinue | ForEach-Object { [pscustomobject]@{ at=$_.TimeCreated.ToUniversalTime().ToString('o'); id=$_.Id; provider=$_.ProviderName; message=$_.Message; app=$(if ($_.Properties.Count) { [string]$_.Properties[0].Value } else { '' }) } })
}
ConvertTo-Json -InputObject @($events) -Compress -Depth 3`;
const MEMORY_SCRIPT = `$ErrorActionPreference = 'SilentlyContinue'
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false } catch { }
$start = (Get-Date).AddDays(-90)
$events = @(Get-WinEvent -FilterHashtable @{ LogName='System'; StartTime=$start; ProviderName='Microsoft-Windows-MemoryDiagnostics-Results'; Id=@(1101,1102,1201,1202) } -ErrorAction SilentlyContinue | ForEach-Object { [pscustomobject]@{ at=$_.TimeCreated.ToUniversalTime().ToString('o'); id=$_.Id; message=$_.Message } })
ConvertTo-Json -InputObject @($events) -Compress -Depth 3`;
const SECURITY_SCRIPT = `$ErrorActionPreference = 'SilentlyContinue'
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false } catch { }
$mp = $null; $fw = @()
try { $s=Get-MpComputerStatus -ErrorAction Stop; $mp=@{ AMServiceEnabled=$s.AMServiceEnabled; AntivirusEnabled=$s.AntivirusEnabled; RealTimeProtectionEnabled=$s.RealTimeProtectionEnabled; AntivirusSignatureAge=$s.AntivirusSignatureAge; AntivirusSignatureLastUpdated=$(if($s.AntivirusSignatureLastUpdated){$s.AntivirusSignatureLastUpdated.ToUniversalTime().ToString('o')}else{$null}); QuickScanEndTime=$(if($s.QuickScanEndTime){$s.QuickScanEndTime.ToUniversalTime().ToString('o')}else{$null}); FullScanEndTime=$(if($s.FullScanEndTime){$s.FullScanEndTime.ToUniversalTime().ToString('o')}else{$null}); IsTamperProtected=$s.IsTamperProtected } } catch { }
try { $fw=@(Get-NetFirewallProfile -ErrorAction Stop | ForEach-Object { @{ name=[string]$_.Name; enabled=[bool]$_.Enabled } }) } catch { }
@{ defender=$mp; firewall=$fw } | ConvertTo-Json -Compress -Depth 4`;
const DEVICES_SCRIPT = `$ErrorActionPreference = 'SilentlyContinue'
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false } catch { }
$classes=@('DISPLAY','NET','MEDIA','SYSTEM','BLUETOOTH','HDC','SCSIADAPTER','USB')
$drivers=@(Get-CimInstance Win32_PnPSignedDriver -ErrorAction SilentlyContinue | Where-Object { $classes -contains $_.DeviceClass -or $_.DriverProviderName -ne 'Microsoft' } | ForEach-Object { @{ device=[string]$_.DeviceName; provider=[string]$_.DriverProviderName; version=[string]$_.DriverVersion; date=$(if($_.DriverDate){$_.DriverDate.ToUniversalTime().ToString('o')}else{$null}); class=[string]$_.DeviceClass } })
$bt=@(Get-PnpDevice -Class Bluetooth -PresentOnly -ErrorAction SilentlyContinue | Where-Object { $_.FriendlyName -notmatch 'adapter|enumerator|service' } | ForEach-Object { $p=Get-PnpDeviceProperty -InstanceId $_.InstanceId -KeyName '{104EA319-6EE2-4701-BD47-8DDBF425BBE5} 2' -ErrorAction SilentlyContinue; @{ device=[string]$_.FriendlyName; battery=$(if($p){$p.Data}else{$null}) } })
@{ drivers=$drivers; bluetooth=$bt } | ConvertTo-Json -Compress -Depth 4`;

const STOP_CODES = {
  '0xA': ['IRQL_NOT_LESS_OR_EQUAL', 'A driver or system process accessed memory at an invalid priority.'],
  '0x1A': ['MEMORY_MANAGEMENT', 'Windows found a serious problem with memory management.'],
  '0x1E': ['KMODE_EXCEPTION_NOT_HANDLED', 'A kernel-mode program raised an error Windows could not handle.'],
  '0x3B': ['SYSTEM_SERVICE_EXCEPTION', 'A system service or driver raised an exception.'],
  '0x50': ['PAGE_FAULT_IN_NONPAGED_AREA', 'Windows referenced memory that should always be available.'],
  '0x7E': ['SYSTEM_THREAD_EXCEPTION_NOT_HANDLED', 'A system thread raised an error Windows could not handle.'],
  '0x1000007E': ['SYSTEM_THREAD_EXCEPTION_NOT_HANDLED', 'A system thread raised an error Windows could not handle.'],
  '0x8E': ['KERNEL_MODE_EXCEPTION_NOT_HANDLED', 'A kernel-mode program raised an error Windows could not handle.'],
  '0x9F': ['DRIVER_POWER_STATE_FAILURE', 'A driver did not handle a power-state change correctly.'],
  '0xC2': ['BAD_POOL_CALLER', 'A driver made an invalid request for system memory.'],
  '0xD1': ['DRIVER_IRQL_NOT_LESS_OR_EQUAL', 'A driver accessed memory incorrectly.'],
  '0xEF': ['CRITICAL_PROCESS_DIED', 'A process required by Windows stopped unexpectedly.'],
  '0x116': ['VIDEO_TDR_FAILURE', 'The graphics driver or GPU did not respond in time.'],
  '0x117': ['VIDEO_TDR_TIMEOUT_DETECTED', 'The graphics driver or GPU stopped responding temporarily.'],
  '0x119': ['VIDEO_SCHEDULER_INTERNAL_ERROR', 'Windows found an error in graphics scheduling.'],
  '0x124': ['WHEA_UNCORRECTABLE_ERROR', 'The processor reported a serious hardware error.'],
  '0x133': ['DPC_WATCHDOG_VIOLATION', 'A driver or device took too long to complete work.'],
  '0x139': ['KERNEL_SECURITY_CHECK_FAILURE', 'Windows found corruption in a critical data structure.'],
  '0x13A': ['KERNEL_MODE_HEAP_CORRUPTION', 'Windows found corruption in kernel memory.'],
  '0x154': ['UNEXPECTED_STORE_EXCEPTION', 'Windows could not recover from a storage or memory error.'],
  '0x19': ['BAD_POOL_HEADER', 'A driver damaged a system-memory allocation.'],
  '0x7F': ['UNEXPECTED_KERNEL_MODE_TRAP', 'The processor encountered an unexpected kernel-mode condition.'],
  '0xBE': ['ATTEMPTED_WRITE_TO_READONLY_MEMORY', 'A driver tried to write to protected memory.'],
  '0xFC': ['ATTEMPTED_EXECUTE_OF_NOEXECUTE_MEMORY', 'Windows blocked code running from protected memory.'],
  '0x101': ['CLOCK_WATCHDOG_TIMEOUT', 'A processor core stopped responding.'],
  '0x12B': ['FAULTY_HARDWARE_CORRUPTED_PAGE', 'Windows detected corrupted memory, possibly from faulty hardware.'],
  '0x1D2': ['BUGCODE_USB3_DRIVER', 'A USB driver or device encountered a serious error.']
};
function codeKey(value) {
  if (value === null || value === undefined || value === '') return null;
  const s = String(value).trim();
  const n = /^0x/i.test(s) ? Number.parseInt(s.slice(2), 16) : Number(s);
  return Number.isFinite(n) ? '0x' + n.toString(16).toUpperCase() : null;
}
function codeHex(value) { const key = codeKey(value); return key ? '0x' + key.slice(2).padStart(8, '0') : null; }
function parseJson(result, label) {
  const text = String(result?.stdout || '').replace(/^\uFEFF/, '').trim();
  if (!text) throw fail(502, `Windows did not return ${label}.`);
  try { return JSON.parse(text); } catch { throw fail(502, `Windows returned an unreadable ${label}.`); }
}
function asDate(value) { const n = new Date(value).getTime(); return Number.isFinite(n) ? n : null; }
function getCodeFromMessage(message) { const match = /(?:bugcheck|stop(?:\s+code)?)[^\r\n]{0,80}?(0x[0-9a-f]{1,8})/i.exec(message || ''); return match?.[1] || null; }
function driverGroup(row) {
  const c = String(row.class || '').toUpperCase();
  if (c === 'DISPLAY') return 'Graphics';
  if (c === 'NET') return 'Network';
  if (c === 'MEDIA') return 'Sound';
  if (c === 'BLUETOOTH') return 'Bluetooth';
  if (['HDC', 'SCSIADAPTER'].includes(c)) return 'Storage controllers';
  if (c === 'USB') return 'USB';
  return 'Chipset & system';
}
function parseWheaText(message) {
  const component = /Reported by component:\s*([^\r\n]+)/i.exec(message || '')?.[1]?.trim() || 'Unknown component';
  const type = /Error Type:\s*([^\r\n]+)/i.exec(message || '')?.[1]?.trim() || 'Hardware error';
  return { component, type };
}
const PLACEHOLDER_DATES = new Set(['1968-07-17', '2006-06-21']);

class PCStability {
  constructor({ dataDir, powershell = win.powershell, now = Date.now, activity = null }) {
    this.file = path.join(dataDir, 'pc-stability.json'); this.ps = powershell; this.now = now; this.activity = activity;
    this.data = { checkedAt: null, reading: null, devicesAt: null, devices: null, seen: {}, initialized: false };
    this.ready = fs.readFile(this.file, 'utf8').then(text => { this.data = { ...this.data, ...JSON.parse(text) }; }).catch(() => {});
    this.timer = null; this.firstTimer = null; this.pending = null; this.devicePending = null; this.saving = Promise.resolve();
  }
  async save() {
    const snapshot = JSON.stringify(this.data);
    this.saving = this.saving.catch(() => {}).then(async () => {
      await fs.mkdir(path.dirname(this.file), { recursive: true });
      await fs.writeFile(`${this.file}.tmp`, snapshot);
      await fs.rename(`${this.file}.tmp`, this.file);
    });
    return this.saving;
  }
  start() {
    if (this.timer) return;
    this.firstTimer = setTimeout(() => this.view({ refresh: true }).catch(() => {}), FIRST_CHECK_MS); this.firstTimer.unref?.();
    this.timer = setInterval(() => this.view({ refresh: true }).catch(() => {}), 6 * 3600000); this.timer.unref?.();
  }
  stop() { clearInterval(this.timer); clearTimeout(this.firstTimer); this.timer = null; this.firstTimer = null; }
  async readStability() {
    if (this.pending) return this.pending;
    this.pending = (async () => {
      await this.ready;
      const errors = {};
      const read = async (name, script, label) => {
        try { return parseJson(await this.ps(script, { timeout: 60000 }), label); }
        catch (error) { errors[name] = error.message; return null; }
      };
      const [system, whea, apps, memory, security] = await Promise.all([
        read('system', SYSTEM_SCRIPT, 'system events'), read('hardware', WHEA_SCRIPT, 'hardware events'),
        read('applications', APP_SCRIPT, 'application events'), read('memory', MEMORY_SCRIPT, 'memory test events'),
        read('security', SECURITY_SCRIPT, 'Windows Security status')
      ]);
      const first = !this.data.initialized;
      const raw = { system: system || [], whea: whea || [], apps: apps || [], memory: memory || [], security: security || null };
      const significant = [];
      for (const [kind, events] of [['bsod', this.makeBluescreens(raw.system)], ['power-loss', this.makeShutdowns(raw.system)], ['hardware', this.makeHardware(raw.whea)]]) {
        for (const event of events) significant.push({ kind, at: event.at, corrected: event.corrected, code: event.code, type: event.type, key: `${kind}:${event.at}:${event.code || event.type || ''}` });
      }
      const newEvents = significant.filter(event => !this.data.seen[event.key]);
      if (first) {
        if (significant.length) this.activity?.record({ source: 'pc', level: 'info', text: `Stability check found ${significant.length} earlier bluescreen, sudden shutdown or hardware event${significant.length === 1 ? '' : 's'}.`, link: '/pc/stability' });
        for (const event of significant) this.data.seen[event.key] = true;
      } else {
        for (const event of newEvents) {
          this.activity?.record({ source: 'pc', level: event.kind === 'bsod' || (event.kind === 'hardware' && !event.corrected) ? 'error' : event.kind === 'power-loss' ? 'warn' : 'info', text: event.kind === 'bsod' ? `Windows stopped unexpectedly (${event.code}).` : event.kind === 'power-loss' ? 'Your PC shut off without warning.' : `Windows reported a hardware error: ${event.type || 'unknown error'}.`, link: '/pc/stability' });
          this.data.seen[event.key] = true;
        }
      }
      this.data.initialized = true;
      this.data.reading = raw; this.data.errors = errors; this.data.checkedAt = this.now();
      await this.save();
    })().finally(() => { this.pending = null; });
    return this.pending;
  }
  makeBluescreens(raw) {
    const events = list(raw).filter(e => e?.provider === 'Microsoft-Windows-Kernel-Power' && Number(e.id) === 41 && Number(e.bugcheckCode ?? e.BugcheckCode) !== 0);
    const wer = list(raw).filter(e => e?.provider === 'Microsoft-Windows-WER-SystemErrorReporting' && Number(e.id) === 1001);
    const normalized = (event, value) => {
      const at = event.at == null || event.at === '' ? null : asDate(event.at), code = codeHex(value);
      return at === null || !code || codeKey(value) === '0x0' ? [] : [{ at, code }];
    };
    const kernels = events.flatMap(event => normalized(event, event.bugcheckCode ?? event.BugcheckCode)).sort((a, b) => a.at - b.at);
    const reports = wer.flatMap(event => normalized(event, getCodeFromMessage(event.message))).sort((a, b) => a.at - b.at);
    const combined = [...kernels], matchedKernels = new Set();
    // Pair the two sources one-to-one. Two nearby records from the same source are separate crashes.
    // Oldest-first pairing also keeps a delayed WER record from consuming an already paired reboot.
    for (const report of reports) {
      const index = kernels.findIndex((event, i) => !matchedKernels.has(i) && event.code === report.code && Math.abs(event.at - report.at) <= 15 * 60000);
      if (index >= 0) matchedKernels.add(index);
      else combined.push(report); // WER may be the only surviving record in a rotated event log.
    }
    return combined.map(event => {
      const key = codeKey(event.code), known = STOP_CODES[key];
      return { at: event.at, code: event.code, name: known?.[0] || `Stop code ${key || event.code}`, meaning: known?.[1] || 'Windows stopped after an unexpected system error. The stop code alone does not identify the cause.' };
    }).sort((a, b) => b.at - a.at);
  }
  makeShutdowns(raw) {
    return list(raw).filter(e => e?.provider === 'Microsoft-Windows-Kernel-Power' && Number(e.id) === 41 && Number(e.bugcheckCode ?? e.BugcheckCode) === 0)
      .map(e => ({ at: asDate(e.at) })).filter(e => e.at !== null).sort((a, b) => b.at - a.at);
  }
  makeHardware(raw) {
    return list(raw).filter(e => e?.provider === undefined || e.provider === 'Microsoft-Windows-WHEA-Logger' || e.provider === 'WHEA-Logger')
      .filter(e => [18, 19, 20, 46, 47].includes(Number(e.id))).map(e => {
        const fields = parseWheaText(e.message), id = Number(e.id);
        return { at: asDate(e.at), corrected: [19, 47].includes(id), component: e.component || fields.component, type: e.type || fields.type, level: e.level || (id === 19 || id === 47 ? 'Information' : 'Error') };
      }).filter(e => e.at !== null).sort((a, b) => b.at - a.at);
  }
  async view({ days = 30, refresh = false } = {}) {
    await this.ready;
    if (![30, 90].includes(Number(days))) throw fail(400, 'Choose a 30- or 90-day range.');
    days = Number(days);
    if (refresh || !this.data.checkedAt || this.now() - this.data.checkedAt >= STABILITY_TTL) await this.readStability();
    const raw = this.data.reading || {}, cutoff = this.now() - days * DAY;
    const inRange = items => items.filter(e => e.at >= cutoff && e.at <= this.now());
    const bluescreens = inRange(this.makeBluescreens(raw.system));
    const suddenShutdowns = inRange(this.makeShutdowns(raw.system));
    const hardwareErrors = inRange(this.makeHardware(raw.whea));
    const appsByName = new Map();
    for (const e of list(raw.apps)) {
      if (!['Application Error', 'Application Hang'].includes(e.provider)) continue;
      const at = asDate(e.at); if (at === null || at < cutoff || at > this.now()) continue;
      const app = String(e.app || (e.message || '').split(/\r?\n/)[0] || 'Unknown program').trim() || 'Unknown program';
      if (!appsByName.has(app)) appsByName.set(app, { app, crashes: 0, hangs: 0, last: at });
      const group = appsByName.get(app); if (Number(e.id) === 1000 && e.provider === 'Application Error') group.crashes++; else if (Number(e.id) === 1002 && e.provider === 'Application Hang') group.hangs++;
      group.last = Math.max(group.last, at);
    }
    const appCrashes = [...appsByName.values()].sort((a, b) => b.last - a.last).slice(0, 25);
    const memoryTests = list(raw.memory).filter(e => [1101, 1102, 1201, 1202].includes(Number(e.id))).map(e => ({ at: asDate(e.at), passed: [1101, 1201].includes(Number(e.id)), text: e.message || ([1101, 1201].includes(Number(e.id)) ? 'Windows Memory Diagnostic found no errors.' : 'Windows Memory Diagnostic found errors.') })).filter(e => e.at !== null && e.at >= cutoff && e.at <= this.now()).sort((a, b) => b.at - a.at);
    const verdict = this.makeVerdict(bluescreens, hardwareErrors, suddenShutdowns, memoryTests);
    return { bluescreens, suddenShutdowns, hardwareErrors, appCrashes, memoryTests, verdict, security: this.security(raw.security), checkedAt: this.data.checkedAt, days, errors: this.data.errors || {} };
  }
  makeVerdict(bluescreens, hardware, shutdowns, memoryTests = []) {
    const processorMemory = hardware.some(e => /processor|memory/i.test(e.component + ' ' + e.type));
    const mixed = new Set(bluescreens.map(e => e.code)).size > 1;
    const latest = Math.max(0, ...[...bluescreens, ...hardware, ...shutdowns].map(e => e.at));
    const since = latest ? ` The last one was on ${new Date(latest).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}.` : '';
    // Windows Memory Diagnostic is quick but misses faults that only show under load or at XMP speed.
    const passed = memoryTests.find(t => t.passed);
    const next = passed ? 'Windows Memory Diagnostic found no errors, but it misses faults that only show at full XMP speed: test a few days with XMP off, or run MemTest86 overnight.' : 'Run Windows Memory Diagnostic, or test a few days with XMP off.';
    if (bluescreens.length && (processorMemory || mixed)) return { level: 'error', text: `${mixed ? 'Different stop codes' : 'Bluescreens'}${processorMemory ? ' together with processor or memory errors' : ''} usually point to memory or processor stability (often XMP or overclock settings); a driver can also cause this. ${next}${since}` };
    if (bluescreens.length) return { level: 'error', text: `Windows recorded bluescreens with the same stop code each time, which more often points to one driver than to hardware. Check the stop code below and update that driver.${since}` };
    if (hardware.some(e => !e.corrected)) return { level: 'error', text: 'Windows recorded an uncorrected hardware error. Check the component named below and back up important files.' };
    if (hardware.length || shutdowns.length) return { level: 'warn', text: 'Windows recorded hardware errors or sudden shutdowns. Check the dates below and watch for them to happen again.' };
    return { level: 'ok', text: 'No bluescreens, sudden shutdowns or hardware errors were found in this period.' };
  }
  security(raw) {
    if (!raw?.defender) return { antivirusActive: false, note: 'Windows Security is not your active antivirus', realTimeProtectionEnabled: null, signatureAge: null, signatureLastUpdated: null, quickScanEndTime: null, fullScanEndTime: null, tamperProtected: null, firewall: list(raw?.firewall) };
    const d = raw.defender;
    return { antivirusActive: !!(d.AMServiceEnabled && d.AntivirusEnabled), note: d.AMServiceEnabled && d.AntivirusEnabled ? null : 'Windows Security is not your active antivirus', realTimeProtectionEnabled: d.RealTimeProtectionEnabled == null ? null : !!d.RealTimeProtectionEnabled, signatureAge: Number.isFinite(Number(d.AntivirusSignatureAge)) ? Number(d.AntivirusSignatureAge) : null, signatureLastUpdated: d.AntivirusSignatureLastUpdated || null, quickScanEndTime: d.QuickScanEndTime || null, fullScanEndTime: d.FullScanEndTime || null, tamperProtected: d.IsTamperProtected == null ? null : !!d.IsTamperProtected, firewall: list(raw.firewall).map(f => ({ name: f.name || f.Name, enabled: f.enabled ?? f.Enabled })) };
  }
  async devices({ refresh = false } = {}) {
    await this.ready;
    if (!refresh && this.data.devices && this.now() - this.data.devicesAt < DEVICES_TTL) return this.data.devices;
    if (this.devicePending) return this.devicePending;
    this.devicePending = (async () => {
      const parsed = parseJson(await this.ps(DEVICES_SCRIPT, { timeout: 60000 }), 'device list');
      const seen = new Set(), drivers = [];
      for (const row of list(parsed.drivers)) {
        const device = String(row.device || '').trim(), provider = String(row.provider || '').trim(), version = String(row.version || '').trim();
        if (!device || !version) continue;
        const key = `${device.toLowerCase()}|${version.toLowerCase()}`; if (seen.has(key)) continue; seen.add(key);
        const dateString = row.date ? String(row.date).slice(0, 10) : '';
        const placeholder = PLACEHOLDER_DATES.has(dateString);
        const parsedDate = asDate(row.date);
        const ageYears = parsedDate === null || placeholder ? null : Math.max(0, (this.now() - parsedDate) / (365.25 * DAY));
        drivers.push({ group: driverGroup(row), device, provider: provider || 'Unknown', version, date: placeholder ? 'Windows/Intel generic date' : row.date || null, ageYears, old: ageYears !== null && ageYears > 3 });
      }
      const bluetooth = list(parsed.bluetooth).map(row => {
        const value = row.battery == null || String(row.battery).trim() === '' ? NaN : Number(row.battery);
        return { device: String(row.device || 'Bluetooth device'), battery: Number.isFinite(value) && value >= 0 && value <= 100 ? value : null };
      });
      this.data.devices = { drivers, bluetooth }; this.data.devicesAt = this.now();
      await this.save();
      return this.data.devices;
    })().finally(() => { this.devicePending = null; });
    return this.devicePending;
  }
  alerts() {
    const raw = this.data.reading || {}, now = this.now(), cutoff = now - 7 * DAY, out = [];
    for (const e of this.makeBluescreens(raw.system).filter(x => x.at >= cutoff)) out.push({ id: `bsod:${e.at}`, level: 'error', title: 'Windows stopped unexpectedly', detail: `${e.name}: ${e.meaning}`, at: e.at, link: '/pc/stability' });
    for (const e of this.makeShutdowns(raw.system).filter(x => x.at >= cutoff)) out.push({ id: `power-loss:${e.at}`, level: 'warn', title: 'Your PC shut off without warning', detail: 'Power cut, reset button, holding the power button, or a hard freeze.', at: e.at, link: '/pc/stability' });
    const hw = this.makeHardware(raw.whea).filter(x => x.at >= cutoff);
    for (const e of hw.filter(x => !x.corrected)) out.push({ id: `hardware:${e.at}:${e.type}`, level: 'error', title: 'Uncorrected hardware error', detail: `${e.component}: ${e.type}`, at: e.at, link: '/pc/stability' });
    const correctedDays = new Map();
    for (const e of hw.filter(x => x.corrected)) { const day = localDay(e.at); correctedDays.set(day, (correctedDays.get(day) || 0) + 1); }
    for (const [day, count] of correctedDays) out.push({ id: `hardware-corrected:${day}`, level: 'info', title: 'Corrected hardware errors', detail: `${count} corrected hardware error${count === 1 ? '' : 's'} on ${day}.`, at: asDate(day), link: '/pc/stability' });
    const sec = this.security(raw.security);
    if (sec.antivirusActive && sec.realTimeProtectionEnabled === false) out.push({ id: 'security:realtime-off', level: 'error', title: 'Real-time virus protection is off', detail: 'Turn on real-time protection in Windows Security.', at: this.data.checkedAt, link: '/pc/stability' });
    if (sec.antivirusActive && sec.signatureAge > 7) out.push({ id: 'security:signatures-old', level: 'warn', title: 'Virus definitions are out of date', detail: `Definitions are ${sec.signatureAge} days old.`, at: this.data.checkedAt, link: '/pc/stability' });
    for (const f of sec.firewall) if (f.enabled === false) out.push({ id: `firewall:${f.name}`, level: 'warn', title: `${f.name} firewall is off`, detail: 'Turn on this Windows firewall profile.', at: this.data.checkedAt, link: '/pc/stability' });
    return out.sort((a, b) => (b.at || 0) - (a.at || 0));
  }
}

module.exports = { PCStability, STOP_CODES, codeKey, codeHex, driverGroup };
