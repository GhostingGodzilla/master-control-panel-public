'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const win = require('./winproc');
const MINUTE = 60000, DAY = 86400000, KEEP = 7 * DAY;
// Row schema is private; public memory values are bytes and loads are whole-PC percentages.
const KEYS = ['at', 'cpuPercent', 'memoryUsed', 'memoryTotal', 'memoryPercent', 'gpuLoad', 'gpuTemp', 'gpuMemoryUsed', 'gpuPower', 'cpuTemp', 'mystCpu', 'mystMemory', 'gpuHotSpot', 'gpuMemoryTemp', 'boardTemp', 'memoryTemp', 'driveTemp', 'cpuPower'];
// Rows saved before the LibreHardwareMonitor columns existed have 12 values; the missing ones read as null.
const FIRST_ROW_LENGTH = 12;
// Readings that only LibreHardwareMonitor gives, recorded once a minute beside cpuTemp.
const SENSOR_KEYS = ['gpuHotSpot', 'gpuMemoryTemp', 'boardTemp', 'memoryTemp', 'driveTemp', 'cpuPower'];
// Weekly buckets keep the hottest minute of a temperature instead of hiding a spike in an average.
const PEAK_KEYS = new Set(['gpuTemp', 'cpuTemp', 'gpuHotSpot', 'gpuMemoryTemp', 'boardTemp', 'memoryTemp', 'driveTemp']);
const TEMPS_FRESH = 4000;
const GPU_ARGS = ['--query-gpu=name,temperature.gpu,utilization.gpu,memory.used,memory.total,power.draw,power.limit,fan.speed,clocks.gr', '--format=csv,noheader,nounits'];
const MYST_SCRIPT = `$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false } catch { }
@(Get-Process -Name myst | Select-Object Id, CPU, WorkingSet64) | ConvertTo-Json -Compress -Depth 3`;
const HINT = 'Windows only gives CPU and drive temperatures and SSD wear to administrators, and the panel never asks for administrator rights. Install and run LibreHardwareMonitor, then turn on Options → Remote Web Server → Run. The panel reads its local server on port 8085.';
const list = v => Array.isArray(v) ? v : v ? [v] : [];
const finite = v => typeof v === 'number' && Number.isFinite(v);
const rounded = v => finite(v) ? Math.round(v * 100) / 100 : null;
const clamp = v => Math.max(0, Math.min(100, v));
const fail = message => Object.assign(new Error(message), { status: 400 });
function numeric(value) {
  if (value == null || String(value).trim() === '') return null;
  const n = Number(String(value).trim()); return Number.isFinite(n) && n >= 0 ? n : null;
}
function parseGPU(stdout) {
  return String(stdout || '').replace(/^\uFEFF/, '').trim().split(/\r?\n/).flatMap(line => {
    const cells = line.split(',').map(s => s.trim());
    if (cells.length !== 9 || !cells[0]) return [];
    const [temp, load, used, total, powerDraw, powerLimit, fan, clock] = cells.slice(1).map(numeric);
    return [{ name: cells[0], temp, load, memoryUsed: used === null ? null : used * 1024 ** 2, memoryTotal: total === null ? null : total * 1024 ** 2, powerDraw, powerLimit, fan, clock }];
  });
}
function sensorNumber(node) {
  const text = String(node?.Value ?? '').replace(/,/g, '');
  const match = /^\s*(-?\d+(?:\.\d+)?)/.exec(text);
  if (!match) return null;
  // LibreHardwareMonitor can be switched to Fahrenheit; the panel always works in Celsius.
  return /°\s*F/i.test(text) ? Math.round((Number(match[1]) - 32) * 50 / 9) / 10 : Number(match[1]);
}
// LibreHardwareMonitor's tree is computer → hardware (→ sub-hardware) → sensor group → sensor.
const GROUP_TYPES = [[/^temperatures?$/i, 'Temperature'], [/^fans?$/i, 'Fan'], [/^powers?$/i, 'Power'], [/^levels?$/i, 'Level']];
// Listed as temperatures, but these are limits, resolutions or distances, not readings.
const NOT_A_READING = /distance to tjmax|resolution|limit|warning|critical|threshold/i;
// Unconnected inputs report values such as -128, 0 or 127.
const plausible = v => finite(v) && v > 0 && v < 125;
const leaf = node => !list(node?.Children).length;
const isSensor = node => leaf(node) && String(node?.Value ?? '').trim() !== '';
// One sensor without a value must not hide the rest of its group; a group of only empty entries is not one.
const isGroup = node => list(node?.Children).length > 0 && list(node.Children).every(leaf) && list(node.Children).some(isSensor);
// The board's own inputs for the CPU (it has its own reading and alert); "CPU VRM" and the like stay board readings.
const BOARD_CPU_INPUT = /^(?:cpu(?:\s*(?:core|socket|package))?|cputin|cpu\s*_?\s*temp(?:erature)?|cpu\s*\d+|peci\b.*)$/i;
const highest = values => { const v = values.filter(finite); return v.length ? Math.max(...v) : null; };
function hardwareNodes(tree) {
  const out = [];
  (function walk(node, parent) {
    const children = list(node?.Children), groups = children.filter(isGroup);
    if (groups.length) out.push({ node, parent, groups });
    for (const child of children) if (!isGroup(child) && !leaf(child)) walk(child, node);
  })({ Children: list(tree) }, null);
  return out;
}
function sensorsOf(groups) {
  return groups.flatMap(group => {
    const fallback = GROUP_TYPES.find(([pattern]) => pattern.test(String(group.Text || '')))?.[1] || null;
    return list(group.Children).map(s => ({ name: String(s.Text || '').trim(), type: typeof s.Type === 'string' ? s.Type : fallback, value: sensorNumber(s) })).filter(s => s.name && s.value !== null);
  });
}
function kindOf(node) {
  const id = String(node.HardwareId || ''), image = String(node.ImageURL || ''), text = String(node.Text || '');
  if (/^\/(?:intelcpu|amdcpu)\//i.test(id)) return 'cpu';
  if (/^\/gpu-/i.test(id)) return 'gpu';
  if (/^\/(?:lpc|ec|motherboard)(?:\/|$)/i.test(id)) return 'board';
  if (/^\/memory\/dimm\//i.test(id)) return 'memory';
  if (/^\/(?:nvme|hdd|ssd|storage)\//i.test(id)) return 'drive';
  // Older versions have no HardwareId: the icon first, then the name ("AMD Radeon R7 SSD" is a drive).
  if (/cpu\.png$/i.test(image)) return 'cpu';
  if (/(?:hdd|ssd|nvme)\.png$/i.test(image)) return 'drive';
  if (/(?:mainboard|chip)\.png$/i.test(image)) return 'board';
  if (/(?:nvidia|ati|amd)\.png$/i.test(image)) return 'gpu';
  if (/(?:intel.*core|amd.*(?:ryzen|threadripper|epyc)|\bprocessor\b)/i.test(text)) return 'cpu';
  if (/\b(?:nvme|ssd|hdd)\b/i.test(text)) return 'drive';
  if (/\b(?:geforce|radeon)\b/i.test(text)) return 'gpu';
  if (/^dimm\b/i.test(text)) return 'memory';
  return 'other';
}
function mediaOf(node) {
  const id = String(node.HardwareId || ''), text = String(node.Text || '');
  if (/^\/nvme\//i.test(id) || /\bnvme\b/i.test(text)) return 'nvme';
  if (/^\/ssd\//i.test(id) || /\bssd\b/i.test(text)) return 'ssd';
  return /^\/hdd\//i.test(id) ? 'hdd' : null;
}
const readings = sensors => sensors.filter(s => s.type === 'Temperature' && !NOT_A_READING.test(s.name) && plausible(s.value));
const fansOf = sensors => sensors.filter(s => s.type === 'Fan' && s.value >= 0 && s.value < 30000).map(s => ({ name: s.name, rpm: Math.round(s.value) }));
const find = (sensors, pattern) => sensors.find(s => pattern.test(s.name)) || null;
function parseTemperatures(tree) {
  const cpus = [], gpus = [], others = [], drives = [], dimms = [], board = { kind: 'board', name: '', temps: [], fans: [] };
  for (const { node, parent, groups } of hardwareNodes(tree)) {
    const kind = kindOf(node), name = String(node.Text || '').trim(), sensors = sensorsOf(groups), temps = readings(sensors);
    if (kind === 'cpu') {
      const pkg = find(temps, /^(?:CPU Package|Core \(Tctl\/Tdie\))$/i);
      const cores = temps.filter(s => /core\s*#\s*\d+|^ccd\s*\d+/i.test(s.name)).map(s => ({ name: s.name.replace(/^CPU\s+/i, '').replace(/\s*#\s*/, ' '), value: s.value }));
      // Without a package sensor, the hottest core (or CCD, on AMD) stands in for the CPU.
      const hottestCore = highest(cores.map(c => c.value));
      const temp = pkg ? pkg.value : highest(temps.filter(s => /core/i.test(s.name)).map(s => s.value)) ?? hottestCore;
      const power = sensors.find(s => s.type === 'Power' && /^(?:CPU )?Package$/i.test(s.name));
      if (finite(temp) || cores.length) cpus.push({ kind, name: name || 'CPU', temp, hottestCore, cores, power: power ? power.value : null });
    } else if (kind === 'gpu') {
      const hotSpot = find(temps, /hot\s*spot/i), memory = find(temps, /memory junction|^GPU Memory$/i);
      // Never report the hot spot or memory as the chip temperature.
      const core = find(temps, /^GPU Core$/i) || temps.find(s => s !== hotSpot && s !== memory) || null;
      const fans = fansOf(sensors);
      if (core || hotSpot || memory || fans.length) gpus.push({ kind, name: name || 'Graphics card', temp: core ? core.value : null, hotSpot: hotSpot ? hotSpot.value : null, memory: memory ? memory.value : null, fans });
    } else if (kind === 'board') {
      // The sensors sit on a chip (for example Nuvoton NCT6798D) under the motherboard; name them after the board.
      const parentIsBoard = parent && (/^\/motherboard$/i.test(String(parent.HardwareId || '')) || /mainboard\.png$/i.test(String(parent.ImageURL || '')));
      board.name = board.name || String((parentIsBoard ? parent.Text : name) || '').trim() || 'Motherboard';
      board.temps.push(...temps.map(s => ({ name: s.name, value: s.value }))); board.fans.push(...fansOf(sensors));
    } else if (kind === 'memory') {
      const own = temps.find(s => s.name.toLowerCase() === name.toLowerCase()) || temps[0];
      if (own) dimms.push({ name: name || 'Memory stick', value: own.value });
    } else if (kind === 'drive') {
      const temp = find(temps, /^composite temperature$/i) || find(temps, /^temperature$/i) || find(temps, /^temperature\s*#?\s*\d+$/i) || temps[0];
      const limit = sensors.find(s => s.type === 'Temperature' && /^warning temperature$/i.test(s.name) && plausible(s.value));
      const levels = sensors.filter(s => s.type === 'Level'), used = find(levels, /^percentage used$/i), remaining = find(levels, /^(?:remaining )?life$/i);
      const wear = used ? used.value : remaining ? 100 - remaining.value : null;
      if (temp || finite(wear)) drives.push({ hardwareId: String(node.HardwareId || ''), name: name || 'Storage drive', media: mediaOf(node), temp: temp ? temp.value : null, limit: limit ? limit.value : null, wearUsed: finite(wear) ? clamp(wear) : null });
    } else {
      const fans = fansOf(sensors);
      if (temps.length || fans.length) others.push({ kind: 'other', name: name || 'Other hardware', temps: temps.map(s => ({ name: s.name, value: s.value })), fans });
    }
  }
  // Two identical drives (two 980 PRO, say) need different labels and alert IDs.
  const counts = new Map(); for (const d of drives) counts.set(d.name, (counts.get(d.name) || 0) + 1);
  const seen = new Map();
  const labelled = drives.map(({ hardwareId, ...d }) => {
    const n = (seen.get(d.name) || 0) + 1; seen.set(d.name, n);
    const name = counts.get(d.name) > 1 ? d.name + ' (' + n + ')' : d.name;
    return { ...d, id: hardwareId || name, name, alertAt: driveLimit(d) };
  });
  const memory = dimms.length ? [{ kind: 'memory', name: 'Memory', temps: dimms }] : [];
  const hardware = [...cpus, ...gpus, ...(board.temps.length || board.fans.length ? [board] : []), ...memory, ...others];
  return {
    cpuTemp: highest(cpus.map(c => c.temp)), cpuPower: highest(cpus.map(c => c.power)),
    gpuHotSpot: highest(gpus.map(g => g.hotSpot)), gpuMemoryTemp: highest(gpus.map(g => g.memory)),
    boardTemp: highest(board.temps.filter(t => !BOARD_CPU_INPUT.test(t.name)).map(t => t.value)), memoryTemp: highest(dimms.map(d => d.value)), driveTemp: highest(labelled.map(d => d.temp)),
    hardware, drives: labelled
  };
}
// The drive's own warning limit when it reports one (NVMe does), otherwise the usual limit for its kind.
function driveLimit(drive) { return finite(drive.limit) ? drive.limit : drive.media === 'hdd' ? 55 : drive.media === 'nvme' ? 75 : 70; }
function emptyTemps(checkedAt = null) {
  return { available: false, cpuTemp: null, cpuPower: null, gpuHotSpot: null, gpuMemoryTemp: null, boardTemp: null, memoryTemp: null, driveTemp: null, hardware: [], drives: [], checkedAt, hint: HINT };
}
function unpack(row) { return Object.fromEntries(KEYS.map((key, i) => [key, row[i] ?? null])); }
function mean(points, key) { const values = points.map(p => p[key]).filter(finite); return values.length ? rounded(values.reduce((a, b) => a + b, 0) / values.length) : null; }
function peak(points, key) { const values = points.map(p => p[key]).filter(finite); return values.length ? Math.max(...values) : null; }
function summary(points) {
  return { samples: points.length, cpuAverage: mean(points, 'cpuPercent'), cpuPeak: peak(points, 'cpuPercent'), gpuAverage: mean(points, 'gpuLoad'), gpuPeak: peak(points, 'gpuLoad'), memoryAverage: mean(points, 'memoryPercent'), memoryPeak: peak(points, 'memoryPercent'), gpuTempAverage: mean(points, 'gpuTemp'), gpuTempPeak: peak(points, 'gpuTemp'), cpuTempPeak: peak(points, 'cpuTemp'), gpuMemoryAverage: mean(points, 'gpuMemoryUsed'), gpuMemoryPeak: peak(points, 'gpuMemoryUsed'), gpuPowerAverage: mean(points, 'gpuPower'), gpuPowerPeak: peak(points, 'gpuPower'),
    gpuHotSpotPeak: peak(points, 'gpuHotSpot'), gpuMemoryTempPeak: peak(points, 'gpuMemoryTemp'), boardTempPeak: peak(points, 'boardTemp'), memoryTempPeak: peak(points, 'memoryTemp'), driveTempPeak: peak(points, 'driveTemp'), cpuPowerAverage: mean(points, 'cpuPower'), cpuPowerPeak: peak(points, 'cpuPower') };
}
// Split even within a ten-minute bucket, so a missed minute never becomes a drawn line.
function chartPoints(points, range, cutoff, now) {
  if (!points.length) return [];
  const out = [], segments = []; let segment = [];
  for (const point of points) {
    if (segment.length && point.at - segment.at(-1).at > 90000) { segments.push(segment); segment = []; }
    segment.push(point);
  }
  if (segment.length) segments.push(segment);
  const gap = at => Object.fromEntries(KEYS.map(key => [key, key === 'at' ? at : null]));
  if (points[0].at - cutoff > 90000) out.push(gap(cutoff));
  for (let i = 0; i < segments.length; i++) {
    const part = segments[i];
    if (i) out.push(gap(segments[i - 1].at(-1).at + MINUTE));
    if (range === '24h') { out.push(...part); continue; }
    const buckets = new Map();
    for (const point of part) { const key = Math.floor(point.at / (10 * MINUTE)); if (!buckets.has(key)) buckets.set(key, []); buckets.get(key).push(point); }
    for (const bucket of buckets.values()) out.push(Object.fromEntries(KEYS.map(key => [key, key === 'at' ? bucket[0].at : PEAK_KEYS.has(key) ? peak(bucket, key) : mean(bucket, key)])));
  }
  if (now - points.at(-1).at > 90000) out.push(gap(points.at(-1).at + MINUTE), gap(now));
  return out;
}
class PCPerformance {
  constructor({ dataDir, run = win.run, powershell = win.powershell, fetcher = fetch, now = Date.now, os = require('node:os'), sessions = () => [], activity = null }) {
    this.file = path.join(dataDir, 'pc-performance.json');
    Object.assign(this, { run, ps: powershell, fetcher, now, os, sessions, activity });
    this.data = []; this.timer = null; this.firstTimer = null; this.started = false;
    this.temps = emptyTemps();
    this.nextTempsAt = -Infinity; this.lastSavedAt = null;
    this.ready = fs.readFile(this.file, 'utf8').then(text => {
      const rows = JSON.parse(text);
      if (Array.isArray(rows)) this.data = rows.filter(r => Array.isArray(r) && r.length >= FIRST_ROW_LENGTH && r.length <= KEYS.length && finite(r[0]) && r.slice(1).every(v => v === null || finite(v))).sort((a, b) => a[0] - b[0]);
      this.prune();
    }).catch(() => {});
  }
  prune() { const now = this.now(); this.data = this.data.filter(r => r[0] >= now - KEEP && r[0] <= now); }
  async save() {
    await this.ready; this.prune(); const snapshot = JSON.stringify(this.data);
    this.saving = (this.saving || Promise.resolve()).catch(() => {}).then(async () => {
      await fs.mkdir(path.dirname(this.file), { recursive: true });
      await fs.writeFile(this.file + '.tmp', snapshot); await fs.rename(this.file + '.tmp', this.file);
    });
    await this.saving; this.lastSavedAt = this.now();
  }
  start() {
    if (this.started) return;
    this.started = true; this.sampleCPU = null; this.liveCPU = null; this.mystPrevious = null;
    this.readCPU('sampleCPU'); this.readCPU('liveCPU');
    this.firstTimer = setTimeout(() => {
      this.firstTimer = null; if (!this.started) return;
      this.sample().catch(() => {});
      this.timer = setInterval(() => this.sample().catch(() => {}), MINUTE); this.timer.unref?.();
    }, 30000); this.firstTimer.unref?.();
  }
  async stop() {
    // Saves only when it was recording: a panel that never started it (tests) writes nothing on close.
    const wasStarted = this.started;
    this.started = false; clearTimeout(this.firstTimer); clearInterval(this.timer); this.firstTimer = this.timer = null;
    if (this.pending) await this.pending.catch(() => {});
    if (wasStarted) await this.save();
  }
  readCPU(slot) {
    const cpus = this.os.cpus(), at = this.now();
    const counters = cpus.map(c => ({ idle: c.times.idle, total: Object.values(c.times).reduce((a, b) => a + b, 0) }));
    const previous = this[slot]; this[slot] = { at, counters };
    if (!previous || previous.counters.length !== counters.length || !counters.length || at <= previous.at || at - previous.at > 90000) return null;
    let idle = 0, total = 0;
    for (let i = 0; i < counters.length; i++) {
      const dt = counters[i].total - previous.counters[i].total, di = counters[i].idle - previous.counters[i].idle;
      if (dt < 0 || di < 0) return null;
      total += dt; idle += di;
    }
    return total > 0 ? rounded(clamp((1 - idle / total) * 100)) : null;
  }
  memory() {
    const memoryTotal = this.os.totalmem(), memoryUsed = Math.max(0, memoryTotal - this.os.freemem());
    return { memoryTotal, memoryUsed, memoryPercent: memoryTotal > 0 ? rounded(clamp(memoryUsed / memoryTotal * 100)) : null };
  }
  async graphics() {
    const now = this.now();
    if (this.gpuCache && now - this.gpuCache.at < 3000 && now >= this.gpuCache.at) return this.gpuCache.value;
    if (this.gpuPending) return this.gpuPending;
    this.gpuPending = (async () => {
      let result;
      try { result = await this.run(this.gpuFile || 'nvidia-smi.exe', GPU_ARGS, { timeout: 5000 }); } catch { result = { code: 1 }; }
      if (result.code !== 0 && !this.gpuFile) {
        try { result = await this.run('C:\\Windows\\System32\\nvidia-smi.exe', GPU_ARGS, { timeout: 5000 }); if (result.code === 0) this.gpuFile = 'C:\\Windows\\System32\\nvidia-smi.exe'; } catch { result = { code: 1 }; }
      }
      const value = result.code === 0 ? parseGPU(result.stdout) : [];
      this.gpuCache = { at: this.now(), value }; return value;
    })().finally(() => { this.gpuPending = null; });
    return this.gpuPending;
  }
  async temperatures() {
    if (this.tempsPending) return this.tempsPending;
    // A clock set back would otherwise keep the last readings until it catches up.
    if (this.now() < this.nextTempsAt && (this.temps.checkedAt === null || this.now() >= this.temps.checkedAt)) return this.temps;
    this.tempsPending = (async () => {
      const controller = new AbortController(); let timeout;
      try {
        const tree = await Promise.race([
          (async () => { const response = await this.fetcher('http://127.0.0.1:8085/data.json', { signal: controller.signal }); if (!response.ok) throw new Error('No temperature server'); return response.json(); })(),
          new Promise((_, reject) => { timeout = setTimeout(() => { controller.abort(); reject(new Error('Temperature server timed out')); }, 1500); timeout.unref?.(); })
        ]);
        const values = parseTemperatures(tree), available = finite(values.cpuTemp) || values.hardware.length > 0 || values.drives.some(d => finite(d.temp) || finite(d.wearUsed));
        this.temps = { ...values, available, checkedAt: this.now(), hint: HINT };
        // Fresh enough for the 5-second live page; a missing server is retried every 10 minutes.
        this.nextTempsAt = this.now() + (available ? TEMPS_FRESH : 10 * MINUTE);
      } catch {
        this.temps = emptyTemps(this.now());
        this.nextTempsAt = this.now() + 10 * MINUTE;
      } finally { clearTimeout(timeout); }
      return this.temps;
    })().finally(() => { this.tempsPending = null; });
    return this.tempsPending;
  }
  // The MystNodes add-on sets trackMyst, so nobody else pays for looking for its process every minute.
  async myst(at) {
    if (!this.trackMyst) return { cpu: null, memory: null };
    let result;
    try { result = await this.run('tasklist.exe', ['/FI', 'IMAGENAME eq myst.exe', '/FO', 'CSV', '/NH'], { timeout: 5000 }); } catch { result = { code: 1 }; }
    if (result.code !== 0 || !/^\s*"myst\.exe",/im.test(result.stdout || '')) { this.mystPrevious = null; return { cpu: null, memory: null }; }
    try {
      const raw = await this.ps(MYST_SCRIPT, { timeout: 5000 });
      if (raw.code !== 0) throw new Error('No process reading');
      const processes = list(JSON.parse(raw.stdout.replace(/^\uFEFF/, '').trim())).filter(p => finite(p.Id) && finite(p.WorkingSet64));
      if (!processes.length) throw new Error('No process reading');
      const previous = this.mystPrevious, current = new Map(processes.filter(p => finite(p.CPU)).map(p => [p.Id, p.CPU]));
      this.mystPrevious = { at, values: current };
      let cpu = null;
      if (previous && at > previous.at && at - previous.at <= 90000) {
        const deltas = [...current].filter(([id, seconds]) => previous.values.has(id) && seconds >= previous.values.get(id)).map(([id, seconds]) => seconds - previous.values.get(id));
        const processors = this.os.cpus().length;
        if (deltas.length && processors) cpu = rounded(clamp(deltas.reduce((a, b) => a + b, 0) / ((at - previous.at) / 1000 * processors) * 100));
      }
      return { cpu, memory: processes.reduce((sum, p) => sum + p.WorkingSet64, 0) };
    } catch { this.mystPrevious = null; return { cpu: null, memory: null }; }
  }
  async live() {
    if (this.liveCache && this.now() >= this.liveCache.at && this.now() - this.liveCache.at < 3000) return this.liveCache;
    if (this.livePending) return this.livePending;
    this.livePending = (async () => {
      const at = this.now(), cpuPercent = this.readCPU('liveCPU'), memory = this.memory();
      const [gpus, temps] = await Promise.all([this.graphics(), this.temperatures()]);
      this.liveCache = { at, cpuPercent, ...memory, gpu: gpus[0] || null, gpus, temps, gpuHint: gpus.length ? null : 'Live load, memory and power need an NVIDIA graphics card and driver. Temperatures of other cards come from LibreHardwareMonitor.' };
      return this.liveCache;
    })().finally(() => { this.livePending = null; });
    return this.livePending;
  }
  async sample() {
    if (this.pending) return this.pending;
    this.pending = (async () => {
      await this.ready;
      const at = this.now(), cpuPercent = this.readCPU('sampleCPU'), memory = this.memory();
      const [gpus, temps, myst] = await Promise.all([this.graphics(), this.temperatures(), this.myst(at)]), gpu = gpus[0];
      const point = { at, cpuPercent, ...memory, gpuLoad: gpu?.load ?? null, gpuTemp: peak(gpus, 'temp'), gpuMemoryUsed: gpu?.memoryUsed ?? null, gpuPower: gpu?.powerDraw ?? null, cpuTemp: temps.available ? temps.cpuTemp : null, mystCpu: myst.cpu, mystMemory: myst.memory,
        ...Object.fromEntries(SENSOR_KEYS.map(key => [key, temps.available && finite(temps[key]) ? temps[key] : null])) };
      this.prune(); this.data = this.data.filter(r => Math.floor(r[0] / MINUTE) !== Math.floor(at / MINUTE));
      this.data.push(KEYS.map(key => rounded(point[key]))); this.data.sort((a, b) => a[0] - b[0]);
      if (this.lastSavedAt === null || this.now() - this.lastSavedAt >= 5 * MINUTE) await this.save();
      return point;
    })().finally(() => { this.pending = null; });
    return this.pending;
  }
  range(range = '24h') { if (range !== '24h' && range !== '7d') throw fail('Choose 24 hours or 7 days of history.'); return { range, cutoff: this.now() - (range === '7d' ? KEEP : DAY) }; }
  points(cutoff) { this.prune(); return this.data.filter(r => r[0] >= cutoff).map(unpack); }
  async view({ range = '24h' } = {}) {
    const selected = this.range(range); await this.ready;
    const live = await this.live(), now = this.now(), points = this.points(selected.cutoff);
    const sessions = list(await this.sessions()).filter(s => finite(s.since) && s.since <= now && (s.until == null || finite(s.until) && s.until >= selected.cutoff)).map(s => ({
      start: s.since, end: s.until ?? null, games: list(s.games).map(g => typeof g === 'string' ? g : g?.name).filter(n => typeof n === 'string' && n.length),
      summary: summary(points.filter(p => p.at >= s.since && p.at <= (s.until ?? now)))
    }));
    return { range, live, points: chartPoints(points, range, selected.cutoff, now), sessions, temps: this.temps, summary: summary(points) };
  }
  async processView({ name, range = '24h' } = {}) {
    if (name !== 'myst') throw fail('Only the MystNodes node history is available.');
    const selected = this.range(range); await this.ready; const points = this.points(selected.cutoff);
    return { name, range, points: chartPoints(points.filter(p => p.mystMemory !== null), range, selected.cutoff, this.now()).map(p => ({ at: p.at, cpuPercent: p.mystCpu, memoryBytes: p.mystMemory })), summary: { samples: points.filter(p => p.mystMemory !== null).length, cpuAverage: mean(points, 'mystCpu'), cpuPeak: peak(points, 'mystCpu'), memoryAverage: mean(points, 'mystMemory'), memoryPeak: peak(points, 'mystMemory') } };
  }
  alerts() {
    const now = this.now(), recent = this.data.map(unpack).filter(p => p.at >= now - 10 * MINUTE && p.at <= now), out = [];
    // Readings recorded in the last 10 minutes, so a short spike between page visits still shows.
    for (const [id, key, limit, title, what] of [
      ['gpu-hot', 'gpuTemp', 85, 'Graphics card is hot', 'The graphics card'],
      ['gpu-hotspot-hot', 'gpuHotSpot', 100, 'Graphics card hot spot is hot', 'The hottest point on the graphics chip'],
      ['gpu-memory-hot', 'gpuMemoryTemp', 100, 'Graphics card memory is hot', 'The graphics card’s memory'],
      ['memory-hot', 'memoryTemp', 70, 'Memory is hot', 'A memory stick'],
      ['board-hot', 'boardTemp', 90, 'Motherboard is hot', 'A motherboard sensor']
    ]) {
      const hit = recent.filter(p => finite(p[key]) && p[key] >= limit).at(-1);
      if (hit) out.push({ id: 'pc-performance:' + id, level: 'warn', title, detail: what + ' reached ' + peak(recent, key) + ' °C in the last 10 minutes.', at: hit.at, link: '/pc/performance' });
    }
    if (this.temps.available && now >= this.temps.checkedAt && now - this.temps.checkedAt <= 10 * MINUTE) {
      if (finite(this.temps.cpuTemp) && this.temps.cpuTemp >= 95) out.push({ id: 'pc-performance:cpu-hot', level: 'warn', title: 'CPU is hot', detail: 'The CPU package is ' + this.temps.cpuTemp + ' °C.', at: this.temps.checkedAt, link: '/pc/performance' });
      for (const drive of this.temps.drives) {
        const key = encodeURIComponent(drive.id || drive.name), limit = driveLimit(drive);
        if (finite(drive.temp) && drive.temp >= limit) out.push({ id: 'pc-performance:drive-hot:' + key, level: 'warn', title: drive.name + ' is hot', detail: 'The drive is ' + drive.temp + ' °C' + (finite(drive.limit) ? ', at or above its own warning limit of ' + drive.limit + ' °C.' : '. Drives like this one should stay under ' + limit + ' °C.'), at: this.temps.checkedAt, link: '/pc/performance' });
        if (finite(drive.wearUsed) && drive.wearUsed >= 90) out.push({ id: 'pc-performance:drive-wear:' + key, level: 'warn', title: drive.name + ': high SSD wear', detail: drive.wearUsed + ' % of the drive’s rated life has been used. Keep a current backup.', at: this.temps.checkedAt, link: '/pc/performance' });
      }
    }
    return out;
  }
}
module.exports = { PCPerformance, parseGPU, parseTemperatures, driveLimit };
