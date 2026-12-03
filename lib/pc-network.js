'use strict';
// My PC → Network:
//  - Connection quality: once a minute, 4 pings to the router and 4 to the internet (1.1.1.1), and the
//    data this PC sent and received. Kept 7 days in .mcp-data/pc-network.json. A run of minutes where the
//    internet did not answer is an outage; whether the router answered says where the problem was.
//  - Live speed: download and upload right now, from Windows' network byte counters (netstat -e).
//  - Ports in use: which program listens on which TCP or UDP port, on demand.
// Read-only, no administrator rights.
const fs = require('node:fs/promises');
const path = require('node:path');
const win = require('./winproc');

const MINUTE = 60000, DAY = 86400000, KEEP_MS = 7 * DAY;
const INTERNET = '1.1.1.1';
const PINGS = 4;
const COUNTER_MS = 15000;          // byte counters are 32-bit: read often enough that they wrap at most once
const WRAP = 2 ** 32;
const IPV4 = /^(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)$/;
const RANGES = { '24h': { ms: DAY, bucket: 5 * MINUTE }, '7d': { ms: 7 * DAY, bucket: 30 * MINUTE } };
// Programs that belong to Windows itself; the page folds their ports away.
const WINDOWS = new Set(['system', 'svchost', 'lsass', 'wininit', 'services', 'spoolsv', 'searchindexer', 'smss', 'csrss', 'winlogon', 'lsaiso', 'msmpeng', 'nissrv', 'dashost', 'audiodg', 'idle']);
const KNOWN = { httpd: 'Apache', mysqld: 'MySQL', rustdedicated: 'Rust server', myst: 'MystNodes node', node: 'Node.js', steam: 'Steam', ollama: 'Ollama', code: 'VS Code', php: 'PHP', 'php-cgi': 'PHP' };
const PORTS_SCRIPT = `$ErrorActionPreference = 'SilentlyContinue'
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false } catch { }
$names = @{}; foreach ($p in Get-Process) { $names[[int]$p.Id] = @{ name = [string]$p.ProcessName; path = [string]$p.Path } }
$ports = @()
foreach ($c in @(Get-NetTCPConnection -State Listen)) { $ports += @{ proto = 'TCP'; address = [string]$c.LocalAddress; port = [int]$c.LocalPort; pid = [int]$c.OwningProcess } }
foreach ($u in @(Get-NetUDPEndpoint)) { if ([int]$u.LocalPort -lt 49152) { $ports += @{ proto = 'UDP'; address = [string]$u.LocalAddress; port = [int]$u.LocalPort; pid = [int]$u.OwningProcess } } }
$open = @{}; foreach ($g in @(Get-NetTCPConnection -State Established | Group-Object OwningProcess)) { $open[[string]$g.Name] = $g.Count }
$procs = @(); foreach ($id in @($ports | ForEach-Object { $_.pid } | Sort-Object -Unique)) { $n = $names[[int]$id]; $procs += @{ pid = [int]$id; name = $(if ($n) { $n.name } else { '' }); path = $(if ($n) { $n.path } else { '' }); connections = [int]$open[[string]$id] } }
@{ ports = @($ports); processes = @($procs) } | ConvertTo-Json -Compress -Depth 4`;

const fail = (status, message) => Object.assign(new Error(message), { status });
const list = v => Array.isArray(v) ? v : v ? [v] : [];
const round = (n, d = 1) => Number.isFinite(n) ? Math.round(n * 10 ** d) / 10 ** d : null;
const localDay = t => { const d = new Date(t); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };

// ping.exe output: one line per reply ("Reply from 192.168.1.1: bytes=32 time=3ms TTL=64", "time<1ms"),
// "Request timed out." or "Destination host unreachable." for a lost one. Language-neutral: a reply is
// a line with a time in ms followed by TTL.
function parsePing(stdout, sent = PINGS) {
  const times = [];
  for (const line of String(stdout).split(/\r?\n/)) {
    const m = /([=<])\s*(\d+)\s*ms\b.*\bTTL\b/i.exec(line);
    if (m) times.push(m[1] === '<' ? 0.5 : Number(m[2]));
  }
  const replies = Math.min(times.length, sent);
  return { ms: replies ? round(times.reduce((a, b) => a + b, 0) / replies, 1) : null, lost: sent - replies, max: replies ? Math.max(...times) : null };
}
// route print: the default route with the lowest metric. Persistent routes have no interface column.
function parseGateway(stdout) {
  let best = null;
  for (const m of String(stdout).matchAll(/^\s*0\.0\.0\.0\s+0\.0\.0\.0\s+(\d+\.\d+\.\d+\.\d+)\s+(\d+\.\d+\.\d+\.\d+)\s+(\d+)\s*$/gm)) {
    if (IPV4.test(m[1]) && (!best || Number(m[3]) < best.metric)) best = { gateway: m[1], local: m[2], metric: Number(m[3]) };
  }
  return best;
}
// netstat -e: "Bytes   <received>   <sent>".
function parseCounters(stdout) {
  const m = /^\s*Bytes\s+(\d+)\s+(\d+)\s*$/im.exec(String(stdout));
  return m ? { rx: Number(m[1]), tx: Number(m[2]) } : null;
}
function delta(after, before) {
  let d = after - before;
  if (d < 0 && before < WRAP) d += WRAP;   // 32-bit counter wrapped once
  return d >= 0 ? d : null;
}
function exposure(address) {
  if (/^(127\.|::1$)/.test(address)) return { kind: 'local', text: 'This PC only' };
  if (address === '0.0.0.0' || address === '::') return { kind: 'open', text: 'Open to your network' };
  return { kind: 'card', text: `One network address (${address})` };
}

class PCNetwork {
  constructor({ dataDir, run = win.run, powershell = win.powershell, now = Date.now, activity = null }) {
    this.file = path.join(dataDir, 'pc-network.json');
    this.run = run; this.ps = powershell; this.now = now; this.activity = activity;
    this.data = { samples: [], outages: [] };
    this.counter = null; this.acc = { rx: 0, tx: 0 }; this.rate = null;
    this.gateway = { at: 0, value: null };
    this.portsCache = { at: 0, value: null, pending: null };
    this.timers = [];
    this.ready = fs.readFile(this.file, 'utf8').then(text => {
      const saved = JSON.parse(text);
      if (Array.isArray(saved.samples)) this.data.samples = saved.samples;
      if (Array.isArray(saved.outages)) this.data.outages = saved.outages;
    }).catch(() => { });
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
    if (this.timers.length) return;
    const every = (fn, ms) => { const t = setInterval(() => fn().catch(() => { }), ms); t.unref?.(); this.timers.push(t); };
    const once = setTimeout(() => this.sample().catch(() => { }), 20000); once.unref?.(); this.timers.push(once);
    every(() => this.readCounters(), COUNTER_MS);
    every(() => this.sample(), MINUTE);
    every(() => this.save(), 5 * MINUTE);
    this.readCounters().catch(() => { });
  }
  // Saves only when it was recording: a panel that never started it (tests) writes nothing on close.
  stop() {
    if (!this.timers.length) return Promise.resolve();
    for (const t of this.timers) { clearInterval(t); clearTimeout(t); }
    this.timers = [];
    return this.save().catch(() => { });
  }

  // Every reading of the byte counters adds what moved since the previous one to this minute's total,
  // and gives the live speed when the previous reading was recent.
  async readCounters() {
    const r = await this.run('netstat.exe', ['-e'], { timeout: 10000 });
    const c = parseCounters(r.stdout);
    if (!c) throw fail(502, 'Windows did not return its network counters.');
    const at = this.now(), prev = this.counter;
    if (prev && at > prev.at) {
      const gap = at - prev.at, rx = delta(c.rx, prev.rx), tx = delta(c.tx, prev.tx);
      if (rx !== null && tx !== null && gap <= 5 * MINUTE) {
        this.acc.rx += rx; this.acc.tx += tx;
        if (gap >= 1000 && gap <= MINUTE) this.rate = { at, download: rx / gap * 1000, upload: tx / gap * 1000 };
      }
    }
    this.counter = { at, ...c };
    return this.rate;
  }
  async findGateway() {
    if (this.gateway.value && this.now() - this.gateway.at < 10 * MINUTE) return this.gateway.value;
    const r = await this.run('route.exe', ['print', '-4', '0.0.0.0'], { timeout: 10000 });
    this.gateway = { at: this.now(), value: parseGateway(r.stdout)?.gateway || null };
    return this.gateway.value;
  }
  async ping(host) {
    if (!IPV4.test(host || '')) return { ms: null, lost: PINGS, max: null, skipped: true };
    const r = await this.run('ping.exe', ['-n', String(PINGS), '-w', '1000', host], { timeout: 15000 });
    return parsePing(r.stdout);
  }
  // One minute's row: [time, router ms, router lost, internet ms, internet lost, bytes received, bytes sent].
  async sample() {
    await this.ready;
    await this.readCounters().catch(() => { });
    const gateway = await this.findGateway().catch(() => null);
    const [router, internet] = await Promise.all([gateway ? this.ping(gateway) : Promise.resolve({ ms: null, lost: null }), this.ping(INTERNET)]);
    const at = this.now();
    const row = [at, router.ms, router.lost, internet.ms, internet.lost, this.acc.rx, this.acc.tx];
    this.acc = { rx: 0, tx: 0 };
    this.data.samples.push(row);
    const cutoff = at - KEEP_MS;
    while (this.data.samples.length && this.data.samples[0][0] < cutoff) this.data.samples.shift();
    this.trackOutage(row);
    return row;
  }
  // An outage starts at the first minute where every internet ping was lost and ends at the next minute
  // with an answer. cause: 'router' when the router did not answer either (cable, Wi-Fi or the router
  // itself), else 'internet' (the line or the provider).
  trackOutage(row) {
    const [at, , routerLost, , netLost] = row;
    const down = netLost === PINGS, open = this.data.outages.find(o => !o.end);
    if (down) {
      const routerDown = routerLost === PINGS;
      if (open) { open.last = at; if (routerDown) open.cause = 'router'; }
      else this.data.outages.push({ start: at, last: at, end: null, cause: routerDown ? 'router' : 'internet' });
    } else if (open) {
      open.end = at;
      const minutes = Math.max(1, Math.round((open.end - open.start) / MINUTE));
      this.activity?.record({ source: 'pc', level: 'warn', text: `The internet connection was down for ${minutes} min (${open.cause === 'router' ? 'the router did not answer either' : 'the router answered, so the line or provider'}).`, link: '/pc/network' });
    }
    this.data.outages = this.data.outages.filter(o => !o.end || o.end >= this.now() - KEEP_MS).slice(-200);
  }

  async live() {
    await this.ready;
    const fresh = this.rate && this.now() - this.rate.at < 3000;
    if (!fresh) await this.readCounters().catch(() => { });
    const last = this.data.samples.at(-1);
    const recent = last && this.now() - last[0] < 3 * MINUTE;
    return {
      at: this.now(),
      download: this.rate && this.now() - this.rate.at < 90000 ? Math.round(this.rate.download) : null,
      upload: this.rate && this.now() - this.rate.at < 90000 ? Math.round(this.rate.upload) : null,
      router: recent ? { ms: last[1], lost: last[2], sent: PINGS } : null,
      internet: recent ? { ms: last[3], lost: last[4], sent: PINGS, host: INTERNET } : null,
      gateway: this.gateway.value
    };
  }

  async view({ range = '24h' } = {}) {
    await this.ready;
    const spec = RANGES[range];
    if (!spec) throw fail(400, 'Range must be 24h or 7d.');
    const now = this.now(), from = now - spec.ms;
    const rows = this.data.samples.filter(r => r[0] >= from);
    const buckets = new Map();
    for (const r of rows) {
      const key = Math.floor(r[0] / spec.bucket) * spec.bucket;
      const b = buckets.get(key) || { routerMs: [], netMs: [], routerLost: 0, routerSent: 0, netLost: 0, netSent: 0, rx: 0, tx: 0, minutes: 0 };
      if (Number.isFinite(r[1])) b.routerMs.push(r[1]);
      if (Number.isFinite(r[2])) { b.routerLost += r[2]; b.routerSent += PINGS; }
      if (Number.isFinite(r[3])) b.netMs.push(r[3]);
      if (Number.isFinite(r[4])) { b.netLost += r[4]; b.netSent += PINGS; }
      b.rx += r[5] || 0; b.tx += r[6] || 0; b.minutes++;
      buckets.set(key, b);
    }
    const avg = a => a.length ? round(a.reduce((x, y) => x + y, 0) / a.length, 1) : null;
    const points = [...buckets.entries()].sort((a, b) => a[0] - b[0]).map(([t, b]) => ({
      t: t + spec.bucket / 2, routerMs: avg(b.routerMs), internetMs: avg(b.netMs),
      routerLoss: b.routerSent ? round(b.routerLost / b.routerSent * 100, 1) : null,
      internetLoss: b.netSent ? round(b.netLost / b.netSent * 100, 1) : null,
      download: round(b.rx / (b.minutes * 60), 0), upload: round(b.tx / (b.minutes * 60), 0)
    }));
    const netTimes = rows.map(r => r[3]).filter(Number.isFinite), routerTimes = rows.map(r => r[1]).filter(Number.isFinite);
    const netSent = rows.filter(r => Number.isFinite(r[4])).length * PINGS, netLost = rows.reduce((n, r) => n + (r[4] || 0), 0);
    const sorted = [...netTimes].sort((a, b) => a - b);
    const days = new Map();
    for (const r of this.data.samples) { const d = localDay(r[0]); const e = days.get(d) || { date: d, download: 0, upload: 0 }; e.download += r[5] || 0; e.upload += r[6] || 0; days.set(d, e); }
    const outages = this.data.outages.filter(o => (o.end || now) >= from).map(o => ({ start: o.start, end: o.end, minutes: Math.max(1, Math.round(((o.end || o.last) - o.start) / MINUTE) || 1), cause: o.cause, ongoing: !o.end })).reverse();
    return {
      range, checkedAt: rows.at(-1)?.[0] || null, minutes: rows.length, points, outages,
      days: [...days.values()].sort((a, b) => a.date.localeCompare(b.date)).slice(-7),
      summary: {
        internetMs: avg(netTimes), routerMs: avg(routerTimes),
        internetP95: sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] : null,
        internetLoss: netSent ? round(netLost / netSent * 100, 2) : null,
        downloaded: rows.reduce((n, r) => n + (r[5] || 0), 0), uploaded: rows.reduce((n, r) => n + (r[6] || 0), 0),
        outages: outages.length, outageMinutes: outages.reduce((n, o) => n + o.minutes, 0)
      },
      host: INTERNET, gateway: this.gateway.value
    };
  }

  async ports({ refresh = false } = {}) {
    const cache = this.portsCache;
    if (!refresh && cache.value && this.now() - cache.at < 10000) return cache.value;
    if (cache.pending) return cache.pending;
    cache.pending = (async () => {
      const r = await this.ps(PORTS_SCRIPT, { timeout: 30000 });
      let raw;
      try { raw = JSON.parse(String(r.stdout).replace(/^﻿/, '').trim()); } catch { throw fail(502, 'Windows did not return the list of ports.'); }
      const procs = new Map(list(raw.processes).map(p => [p.pid, p]));
      const programs = new Map();
      for (const p of list(raw.ports)) {
        const proc = procs.get(p.pid) || { pid: p.pid, name: '', path: '', connections: 0 };
        const image = (proc.name || (p.pid === 4 ? 'System' : '')).toLowerCase();
        const key = String(p.pid);
        const program = programs.get(key) || {
          pid: p.pid, name: proc.name || (p.pid === 4 ? 'System' : `Process ${p.pid}`), label: KNOWN[image] || null, path: proc.path || null,
          windows: WINDOWS.has(image) || p.pid === 4, connections: proc.connections || 0, ports: []
        };
        const ex = exposure(p.address);
        if (!program.ports.some(x => x.proto === p.proto && x.port === p.port && x.exposure === ex.kind)) program.ports.push({ proto: p.proto, port: p.port, address: p.address, exposure: ex.kind, exposureText: ex.text });
        programs.set(key, program);
      }
      const out = [...programs.values()].map(p => ({ ...p, ports: p.ports.sort((a, b) => a.port - b.port || a.proto.localeCompare(b.proto)) }))
        .sort((a, b) => Number(a.windows) - Number(b.windows) || a.ports[0].port - b.ports[0].port);
      const value = { at: this.now(), programs: out, count: out.reduce((n, p) => n + p.ports.length, 0) };
      this.portsCache = { at: this.now(), value, pending: null };
      return value;
    })().finally(() => { this.portsCache.pending = null; });
    return cache.pending;
  }

  alerts() {
    const out = [], now = this.now();
    const recent = this.data.samples.filter(r => r[0] >= now - 6 * MINUTE);
    const down = recent.filter(r => r[4] === PINGS).length;
    // Down for at least 3 of the last 6 minutes and still down now: it clears as soon as the internet answers.
    if (recent.length >= 3 && down >= 3 && recent.at(-1)[4] === PINGS) {
      const open = this.data.outages.find(o => !o.end);
      out.push({ id: `internet-down:${open?.start || recent[0][0]}`, level: 'warn', title: open?.cause === 'router' ? 'Your router is not answering' : 'The internet is not answering',
        detail: open?.cause === 'router' ? 'This PC cannot reach your router: check the cable or Wi-Fi, or restart the router.' : 'Your router answers but the internet does not: the line or your provider has a problem.', at: open?.start || recent[0][0], link: '/pc/network' });
    }
    return out;
  }
}

module.exports = { PCNetwork, parsePing, parseGateway, parseCounters, delta, exposure, PINGS };
