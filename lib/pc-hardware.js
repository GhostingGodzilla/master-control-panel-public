'use strict';
// My PC → Hardware:
//  - Memory speed check: each stick's rated speed (from G.Skill part numbers) against the speed it runs at.
//  - Drive health history: once a day, Windows' health status for every drive (it comes from the
//    drive's own SMART failure prediction) and free space per volume. Temperatures and wear counters
//    need administrator rights, which the panel never asks for.
//  - Hardware change log: differences between successive spec readings (Overview → Your PC): a new
//    drive, driver, BIOS, display mode or Windows build.
// Saved in .mcp-data/pc-hardware.json.
const fs = require('node:fs/promises');
const path = require('node:path');
const win = require('./winproc');
const { gpuDriver, ratedSpeed } = require('./pc-specs');

const DAY = 86400000;
const KEEP_DAYS = 120;
const FIRST_CHECK_MS = 2 * 60000;   // let Windows sign-in settle first
const DRIVE_SCRIPT = `$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false } catch { }
$disks = @(Get-PhysicalDisk | ForEach-Object { @{ name = ([string]$_.FriendlyName).Trim(); serial = ([string]$_.SerialNumber).Trim(); health = [string]$_.HealthStatus; operational = (@($_.OperationalStatus) -join ', '); bytes = [double]$_.Size; media = [string]$_.MediaType; bus = [string]$_.BusType } })
$volumes = @(Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=3' | ForEach-Object { @{ drive = [string]$_.DeviceID; label = [string]$_.VolumeName; bytes = [double]$_.Size; free = [double]$_.FreeSpace } })
@{ disks = $disks; volumes = $volumes } | ConvertTo-Json -Compress -Depth 4`;
const fail = (status, message) => Object.assign(new Error(message), { status });
const localDay = t => { const d = new Date(t); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const list = v => Array.isArray(v) ? v : v ? [v] : [];

// What matters for the change log, from one raw spec reading.
function fingerprint(raw) {
  const f = {};
  for (const c of list(raw.cpu)) f[`Processor`] = c.name;
  list(raw.gpus).forEach((g, i) => { f[`Graphics ${i + 1}`] = g.name; f[`Graphics ${i + 1} driver`] = gpuDriver(g.name, g.driver); });
  f['Memory'] = list(raw.memory).map(m => `${Math.round(m.bytes / 1024 ** 3)} GB ${m.part || ''}`.trim()).sort().join(', ');
  f['Memory speed'] = String(Math.min(...list(raw.memory).map(m => m.configured || m.speed || Infinity)));
  if (raw.board) { f['Motherboard'] = raw.board.model; f['BIOS'] = raw.board.bios; }
  f['Drives'] = list(raw.disks).map(d => d.name).sort().join(', ');
  if (raw.os) f['Windows'] = `${raw.os.name} ${raw.os.release} build ${raw.os.build}.${raw.os.revision}`;
  list(raw.displays).forEach(d => { f[`Display ${d.name || 'unnamed'}`] = `${d.width} × ${d.height} at ${d.hz} Hz`; });
  // Connected adapters only, as before readings listed every adapter (up: false for the rest).
  for (const n of list(raw.network)) if (n.up !== false) f[`Network ${n.name}`] = `${n.description} at ${n.speed}`;
  for (const [k, v] of Object.entries(f)) if (v === undefined || v === 'Infinity' || v === '') delete f[k];
  return f;
}
function differences(before, after) {
  const out = [];
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (before[key] === after[key]) continue;
    out.push({ what: key, before: before[key] ?? null, after: after[key] ?? null });
  }
  return out;
}

class PCHardware {
  constructor({ dataDir, specs, powershell = win.powershell, now = Date.now, activity = null }) {
    this.file = path.join(dataDir, 'pc-hardware.json'); this.specs = specs; this.ps = powershell; this.now = now; this.activity = activity;
    this.data = { drives: {}, volumes: {}, changes: [], fingerprint: null, checkedAt: null };
    this.timer = null; this.pending = null;
    this.ready = fs.readFile(this.file, 'utf8').then(text => { this.data = { ...this.data, ...JSON.parse(text) }; }).catch(() => { });
  }
  async save() {
    const snapshot = JSON.stringify(this.data);
    this.saving = (this.saving || Promise.resolve()).catch(() => { }).then(async () => {
      await fs.mkdir(path.dirname(this.file), { recursive: true });
      await fs.writeFile(`${this.file}.tmp`, snapshot);
      await fs.rename(`${this.file}.tmp`, this.file);
    });
    return this.saving;
  }
  start() {
    if (this.timer) return;
    const first = setTimeout(() => this.check().catch(() => { }), FIRST_CHECK_MS); first.unref?.();
    this.timer = setInterval(() => this.check().catch(() => { }), 6 * 3600000); this.timer.unref?.();
    this.firstTimer = first;
  }
  stop() { clearInterval(this.timer); clearTimeout(this.firstTimer); this.timer = null; }

  // Drive health once a day (it is cheap, but daily is all the history needs) and spec changes.
  async check(force = false) {
    if (this.pending) return this.pending;
    this.pending = (async () => {
      await this.ready;
      const now = this.now(), today = localDay(now);
      if (force || !this.data.checkedAt || localDay(this.data.checkedAt) !== today) await this.readDrives(now);
      await this.compareSpecs(now).catch(() => { });
      await this.save();
    })().finally(() => { this.pending = null; });
    return this.pending;
  }
  async readDrives(now) {
    const result = await this.ps(DRIVE_SCRIPT, { timeout: 60000 });
    let raw;
    try { raw = JSON.parse(result.stdout.replace(/^﻿/, '').trim()); } catch { throw fail(502, 'Windows did not return the drive list.'); }
    const day = localDay(now), cutoff = localDay(now - KEEP_DAYS * DAY);
    for (const d of list(raw.disks)) {
      const key = `${d.name}|${d.serial || d.bytes}`;
      const entry = this.data.drives[key] ||= { name: d.name, serial: d.serial, bytes: d.bytes, media: d.media, bus: d.bus, history: [] };
      const previous = entry.history.at(-1);
      entry.history = entry.history.filter(h => h.date !== day && h.date >= cutoff);
      entry.history.push({ date: day, health: d.health, operational: d.operational });
      entry.lastSeen = now;
      if (previous && previous.health !== d.health) this.activity?.record({ source: 'pc', level: /healthy/i.test(d.health) ? 'ok' : 'error', text: `Drive ${d.name}: Windows health changed from ${previous.health} to ${d.health}.`, link: '/pc/hardware' });
    }
    for (const v of list(raw.volumes)) {
      const entry = this.data.volumes[v.drive] ||= { drive: v.drive, history: [] };
      Object.assign(entry, { label: v.label, bytes: v.bytes, lastSeen: now });
      entry.history = entry.history.filter(h => h.date !== day && h.date >= cutoff);
      entry.history.push({ date: day, free: v.free });
    }
    this.data.checkedAt = now;
  }
  async compareSpecs(now) {
    if (!this.specs) return;
    await this.specs.view();
    const raw = this.specs.cache?.raw;
    if (!raw || raw.errors?.length) return;   // a partial reading would look like removed hardware
    const next = fingerprint(raw);
    if (this.data.fingerprint) {
      const diff = differences(this.data.fingerprint, next);
      if (diff.length) {
        this.data.changes.unshift({ at: now, changes: diff });
        this.data.changes = this.data.changes.slice(0, 100);
        this.activity?.record({ source: 'pc', level: 'info', text: `Hardware or driver changed: ${diff.map(d => d.what).join(', ')}.`, link: '/pc/hardware' });
      }
    }
    this.data.fingerprint = next;
  }
  async memory() {
    if (!this.specs) return null;
    let raw;
    try { await this.specs.view(); raw = this.specs.cache?.raw; } catch { return null; }
    const sticks = list(raw?.memory).filter(m => m.bytes > 0).map(m => ({ slot: m.slot || '', bytes: m.bytes, maker: m.maker, part: m.part, jedec: m.speed || null, running: m.configured || m.speed || null, rated: ratedSpeed(m.part) }));
    if (!sticks.length) return null;
    const running = Math.min(...sticks.map(s => s.running || Infinity)), rated = Math.min(...sticks.map(s => s.rated || Infinity));
    const known = Number.isFinite(rated);
    return {
      sticks, running: Number.isFinite(running) ? running : null, rated: known ? rated : null, slots: raw.memorySlots || null,
      verdict: !known ? 'unknown' : running >= rated ? 'rated' : 'below',
      text: !known ? 'The rated speed is only known for G.Skill part numbers. Look up the part number to compare.'
        : running >= rated ? `Your memory runs at its rated ${rated} MT/s.`
          : `Your memory runs at ${running} MT/s but is rated for ${rated} MT/s. In the BIOS (ASUS: Ai Tweaker → Ai Overclock Tuner → XMP I), turning on the XMP profile sets the rated speed. With all four slots filled some processors are only stable a step lower, so test with a game session or MemTest86 after changing it.`
    };
  }
  async view() {
    await this.ready;
    const now = this.now();
    const drives = Object.entries(this.data.drives).map(([key, d]) => ({ key, ...d, current: d.history.at(-1) || null, present: now - (d.lastSeen || 0) < 3 * DAY })).sort((a, b) => Number(b.present) - Number(a.present) || a.name.localeCompare(b.name));
    const volumes = Object.values(this.data.volumes).map(v => {
      const h = v.history, first = h.find(x => x.date >= localDay(now - 30 * DAY)) || h[0], last = h.at(-1);
      return { ...v, free: last?.free ?? null, change30d: first && last && first !== last ? last.free - first.free : null, present: now - (v.lastSeen || 0) < 3 * DAY };
    }).sort((a, b) => a.drive.localeCompare(b.drive));
    return { checkedAt: this.data.checkedAt, checking: Boolean(this.pending), memory: await this.memory(), drives, volumes, changes: this.data.changes.slice(0, 50), adminNote: 'Drive temperatures, wear and error counters need administrator rights, which the panel never asks for. CrystalDiskInfo shows them.' };
  }
  async act(body) {
    if (body.action === 'check') { await this.check(true); return { message: 'Drives and specs checked.' }; }
    throw fail(400, 'Unknown hardware action.');
  }
  alerts() {
    const out = [];
    for (const d of Object.values(this.data.drives)) {
      const last = d.history.at(-1);
      if (last && !/^healthy$/i.test(last.health) && this.now() - (d.lastSeen || 0) < 3 * DAY) out.push({ id: `drive:${d.serial || d.name}:${last.health}`, level: /warning/i.test(last.health) ? 'warn' : 'error', title: `Drive ${d.name}: ${last.health}`, detail: 'Windows predicts a problem with this drive. Back up its data now.', at: d.lastSeen, link: '/pc/hardware' });
    }
    return out;
  }
}

module.exports = { PCHardware, fingerprint, differences };
