'use strict';
// MystNodes extras built on lib/mystnodes.js, checked once a minute while the panel runs:
//  - Outage history: when the node stopped serving and when it came back, plus restarts seen from
//    the node's own uptime counter.
//  - Automatic recovery (off until switched on): runs Fix it (or Start) after the node has been down
//    for a while. Never for a stop you made yourself, never while Turbo has it paused, at most 3 times
//    in 6 hours.
//  - Earnings and traffic from the node's local API (127.0.0.1:4050), with an hourly record so
//    day-by-day history builds up. Saved in .mcp-data/mystnodes-history.json.
const fs = require('node:fs/promises');
const path = require('node:path');

const CHECK_MS = 60000;
const SAMPLE_MS = 3600000;
const LIVE_MS = 5 * 60000;
const MAX_FIXES = 3, FIX_WINDOW = 6 * 3600000;
const DOWN = new Set(['duplicate', 'hung-node', 'port-taken', 'launcher-data', 'stuck-launcher', 'stopped', 'no-services']);
const fail = (status, message) => Object.assign(new Error(message), { status });
const myst = tokens => { const n = Number(tokens?.ether); return Number.isFinite(n) ? n : null; };
const localDay = t => { const d = new Date(t); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };

class MystExtras {
  constructor({ myst: node, dataDir, fetch: fetcher = fetch, now = Date.now, activity = null }) {
    this.myst = node; this.fetch = fetcher; this.now = now; this.activity = activity;
    this.file = path.join(dataDir, 'mystnodes-history.json');
    this.data = { settings: { autoRecover: false, afterMinutes: 10 }, outages: [], restarts: [], fixes: [], traffic: [], earnings: [] };
    this.lastUptime = null; this.lastSample = 0; this.live = null; this.timer = null; this.checking = null;
    this.ready = fs.readFile(this.file, 'utf8').then(text => {
      const saved = JSON.parse(text);
      for (const key of ['outages', 'restarts', 'fixes', 'traffic', 'earnings']) if (Array.isArray(saved[key])) this.data[key] = saved[key];
      if (saved.settings) this.data.settings = this.cleanSettings(saved.settings);
      this.lastSample = Math.max(0, ...this.data.traffic.map(t => t.at));
    }).catch(() => { });
  }
  cleanSettings(input, base = this.data.settings) {
    const out = { ...base };
    if (typeof input.autoRecover === 'boolean') out.autoRecover = input.autoRecover;
    if (input.afterMinutes !== undefined) {
      const m = Number(input.afterMinutes);
      if (!Number.isInteger(m) || m < 5 || m > 120) throw fail(400, 'Choose 5 to 120 minutes.');
      out.afterMinutes = m;
    }
    return out;
  }
  async save() {
    const cut = (list, n) => list.slice(-n);
    const d = this.data;
    const snapshot = JSON.stringify({ settings: d.settings, outages: cut(d.outages, 300), restarts: cut(d.restarts, 300), fixes: cut(d.fixes, 100), traffic: cut(d.traffic, 24 * 90), earnings: cut(d.earnings, 24 * 90) });
    this.saving = (this.saving || Promise.resolve()).catch(() => { }).then(async () => {
      await fs.mkdir(path.dirname(this.file), { recursive: true });
      await fs.writeFile(`${this.file}.tmp`, snapshot);
      await fs.rename(`${this.file}.tmp`, this.file);
    });
    return this.saving;
  }
  start() { if (this.timer) return; this.timer = setInterval(() => this.check().catch(() => { }), CHECK_MS); this.timer.unref?.(); this.check().catch(() => { }); }
  stop() { clearInterval(this.timer); this.timer = null; }
  open() { const last = this.data.outages.at(-1); return last && !last.end ? last : null; }

  async check() {
    if (this.checking) return this.checking;
    this.checking = (async () => {
      await this.ready;
      const s = await this.myst.status();
      const now = this.now(), state = s.diagnosis.state;
      let changed = false;
      // Outages: the node is not serving (and not paused by Turbo, starting or being fixed).
      const down = DOWN.has(state), current = this.open();
      if (down && !current) { this.data.outages.push({ start: now, end: null, state, title: s.diagnosis.title, recovered: null }); changed = true; this.activity?.record({ source: 'mystnodes', level: 'warn', text: `Node down: ${s.diagnosis.title}.`, link: '/mystnodes/history' }); }
      else if (current && (state === 'online' || state === 'no-launcher')) { current.end = now; changed = true; this.activity?.record({ source: 'mystnodes', level: 'ok', text: `Node back online after ${Math.max(1, Math.round((now - current.start) / 60000))} min.`, link: '/mystnodes/history' }); }
      else if (current && down && current.state !== state) { current.state = state; current.title = s.diagnosis.title; changed = true; }
      // Restarts: the node's uptime went backwards.
      const uptime = s.node.uptimeMs;
      if (uptime != null) {
        if (this.lastUptime != null && uptime + 90000 < this.lastUptime) { this.data.restarts.push({ at: now - uptime }); changed = true; }
        this.lastUptime = uptime;
      }
      if (await this.recover(s, now)) changed = true;
      if (s.node.answering && now - this.lastSample >= SAMPLE_MS) { await this.sample(now).catch(() => { }); changed = true; }
      if (changed) await this.save();
      return s;
    })().finally(() => { this.checking = null; });
    return this.checking;
  }
  async recover(s, now) {
    const current = this.open(), settings = this.data.settings;
    if (!settings.autoRecover || !current || s.job || s.pausedBy || current.recovered === 'gave-up') return false;
    if (now - current.start < settings.afterMinutes * 60000) return false;
    // A stop you pressed yourself stays stopped.
    if (current.state === 'stopped' && /stop/i.test(this.myst.last?.label || '') && this.myst.last.ok) return false;
    const recent = this.data.fixes.filter(f => now - f.at < FIX_WINDOW);
    if (recent.length >= MAX_FIXES) {
      current.recovered = 'gave-up';
      this.activity?.record({ source: 'mystnodes', level: 'error', text: `Automatic recovery gave up after ${MAX_FIXES} tries in 6 hours. Open the Node page.`, link: '/mystnodes/node' });
      return true;
    }
    if (recent.some(f => now - f.at < 10 * 60000)) return false;   // let the last attempt finish first
    const action = current.state === 'stopped' ? 'start' : 'fix';
    try { this.myst.act({ action }); } catch { return false; }
    this.data.fixes.push({ at: now, action, state: current.state });
    current.recovered = 'auto';
    this.activity?.record({ source: 'mystnodes', level: 'warn', text: `Automatic recovery: ran ${action === 'fix' ? 'Fix it' : 'Start'} after ${Math.round((now - current.start) / 60000)} min down (${current.title}).`, link: '/mystnodes/node' });
    return true;
  }
  async api(route) {
    const response = await this.fetch(`${this.myst.api}${route}`, { signal: AbortSignal.timeout(5000) });
    if (!response.ok) throw new Error(`The node API answered ${response.status} for ${route}.`);
    return response.json();
  }
  async identity() {
    if (this.identityId) return this.identityId;
    const list = (await this.api('/identities')).identities || [];
    this.identityId = list[0]?.id || null;
    return this.identityId;
  }
  async sample(now) {
    this.lastSample = now;
    const [day, id] = await Promise.all([this.api('/node/provider/transferred-data?range=1d'), this.identity()]);
    this.data.traffic.push({ at: now, bytes24h: Number(day.transferred_data_bytes) || 0 });
    if (id) { const ident = await this.api(`/identities/${id}`); this.data.earnings.push({ at: now, total: myst(ident.earnings_total_tokens), unsettled: myst(ident.earnings_tokens) }); }
  }
  // Live figures for the Earnings and History pages, cached 5 minutes.
  async liveFigures(force = false) {
    if (!force && this.live && this.now() - this.live.at < LIVE_MS) return this.live.value;
    const id = await this.identity();
    // Each figure is read on its own: the node's API sometimes fails one route while the rest answer.
    const missing = [];
    const read = (route, fallback) => this.api(route).catch(() => { missing.push(route); return fallback; });
    const [ident, services, settlements, sessions, d1, d7, d30] = await Promise.all([
      id ? read(`/identities/${id}`, null) : null, read('/node/provider/service-earnings', null), read('/transactor/settle/history?page_size=10', { items: [] }),
      read('/node/provider/sessions?range=1d', { sessions: [] }),
      ...['1d', '7d', '30d'].map(r => read(`/node/provider/transferred-data?range=${r}`, null))
    ]);
    if (!ident && !services && !d1) throw new Error('The node API did not answer. The node must be running to read live figures.');
    const list = sessions.sessions || [];
    const value = {
      identity: id, registered: ident?.registration_status || null,
      unsettled: myst(ident?.earnings_tokens), lifetime: myst(ident?.earnings_total_tokens), balance: myst(ident?.balance_tokens),
      services: [['dvpn_tokens', 'VPN'], ['data_transfer_tokens', 'Data transfer'], ['scraping_tokens', 'Scraping'], ['public_tokens', 'Public'], ['monitoring_tokens', 'Monitoring']].map(([key, name]) => ({ name, myst: myst(services?.[key]) })).filter(s => s.myst),
      settlements: (settlements.items || []).map(t => ({ at: Date.parse(t.settled_at), myst: Number(t.amount) / 1e18, fees: Number(t.fees) / 1e18, withdrawal: Boolean(t.is_withdrawal), url: /^https:\/\/polygonscan\.com\//.test(t.block_explorer_url) ? t.block_explorer_url : null })),
      sessions24h: { count: list.length, myst: list.reduce((n, s) => n + (myst(s.earnings) || 0), 0), bytes: list.reduce((n, s) => n + (Number(s.transferred_bytes) || 0), 0), countries: [...new Set(list.map(s => s.consumer_country).filter(Boolean))].length },
      traffic: { day: d1?.transferred_data_bytes ?? null, week: d7?.transferred_data_bytes ?? null, month: d30?.transferred_data_bytes ?? null },
      partial: missing.length ? `The node did not answer for ${missing.length} of the figures this time; they show as — until the next read.` : null
    };
    this.live = { at: this.now(), value };
    return value;
  }
  // One point per day: the last reading of that day (traffic is the rolling 24 hours; earnings is
  // the lifetime total, so the difference between days is what that day earned).
  daily(list, key) {
    const days = new Map();
    for (const p of list) if (Number.isFinite(p[key])) days.set(localDay(p.at), p[key]);
    return [...days].map(([date, value]) => ({ date, value })).slice(-30);
  }
  async view() {
    await this.ready;
    const now = this.now(), week = now - 7 * 86400000;
    const outages = this.data.outages.slice(-100).reverse().map(o => ({ ...o, minutes: Math.max(0, Math.round(((o.end || now) - o.start) / 60000)) }));
    const downMs = this.data.outages.reduce((n, o) => n + Math.max(0, Math.min(o.end || now, now) - Math.max(o.start, week)), 0);
    const watched = Math.min(7 * 86400000, now - (this.data.traffic[0]?.at ?? this.data.outages[0]?.start ?? now));
    let live = null, liveError = null;
    try { live = await this.liveFigures(); } catch (error) { liveError = error.message; }
    const totals = this.daily(this.data.earnings, 'total');
    return {
      settings: this.data.settings, outages, restarts: this.data.restarts.slice(-30).reverse(), fixes: this.data.fixes.slice(-20).reverse(),
      uptime7d: watched > 3600000 ? Math.max(0, Math.round((1 - downMs / watched) * 1000) / 10) : null,
      traffic: this.daily(this.data.traffic, 'bytes24h'),
      earnedPerDay: totals.slice(1).map((d, i) => ({ date: d.date, value: Math.max(0, Math.round((d.value - totals[i].value) * 1e4) / 1e4) })),
      live, liveError
    };
  }
  async act(body) {
    await this.ready;
    if (body.action === 'settings') {
      this.data.settings = this.cleanSettings(body.settings || {});
      await this.save();
      return { message: this.data.settings.autoRecover ? `Automatic recovery is on: Fix it runs after ${this.data.settings.afterMinutes} minutes down.` : 'Automatic recovery is off.' };
    }
    if (body.action === 'refresh') { await this.liveFigures(true); return { message: 'Figures read from the node again.' }; }
    throw fail(400, 'Unknown MystNodes action.');
  }
  alerts() {
    const list = [], current = this.open(), now = this.now();
    if (current && now - current.start >= 5 * 60000) list.push({ id: `down:${current.start}`, level: 'error', workspace: 'mystnodes', title: `MystNodes node down for ${Math.round((now - current.start) / 60000)} min`, detail: `${current.title}.${this.data.settings.autoRecover ? (current.recovered === 'gave-up' ? ' Automatic recovery gave up.' : ' Automatic recovery is on.') : ' Automatic recovery is off.'}`, at: current.start, link: '/mystnodes/node' });
    return list;
  }
}

module.exports = { MystExtras, DOWN };
