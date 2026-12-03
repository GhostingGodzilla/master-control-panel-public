'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const win = require('../../../lib/winproc');

const fail = (status, message) => Object.assign(new Error(message), { status });
const text = (value, max, label, { empty = false } = {}) => {
  if (typeof value !== 'string' || value.length > max || (!empty && !value.trim())) {
    throw fail(400, `${label} must ${empty ? `be at most ${max}` : `contain 1 to ${max}`} characters.`);
  }
  return value.trim();
};

function parseAddress(value) {
  const address = text(value, 259, 'Server address');
  const match = /^([A-Za-z0-9.-]{1,253}):(\d{1,5})$/.exec(address);
  if (!match) throw fail(400, 'Enter a hostname or IPv4 address followed by a port from 1 to 65535.');
  const host = match[1];
  if (host.split('.').some(label => !label || label.length > 63 || label.startsWith('-') || label.endsWith('-'))) {
    throw fail(400, 'Enter a valid hostname or IPv4 address.');
  }
  if (/^\d+(?:\.\d+){3}$/.test(host) && host.split('.').some(part => Number(part) > 255)) {
    throw fail(400, 'Enter a valid IPv4 address.');
  }
  const port = Number(match[2]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw fail(400, 'Server port must be from 1 to 65535.');
  }
  return `${host}:${port}`;
}

function validDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function cleanConfigLine(line) {
  let quoted = false;
  let escaped = false;
  for (let i = 0; i < line.length - 1; i++) {
    const char = line[i];
    if (escaped) { escaped = false; continue; }
    if (char === '\\') { escaped = true; continue; }
    if (char === '"') quoted = !quoted;
    if (!quoted && char === '/' && line[i + 1] === '/') return line.slice(0, i).trim();
  }
  return line.trim();
}

function parseCfg(source) {
  if (typeof source !== 'string') throw new TypeError('Config text must be a string.');
  const cvars = new Map();
  const commands = [];
  for (const rawLine of source.split(/\r?\n/)) {
    const line = cleanConfigLine(rawLine);
    if (!line) continue;
    const first = /^(\S+)/.exec(line);
    if (!first) continue;
    if (/^(exec|alias|bind|echo|say)$/i.test(first[1])) {
      commands.push(line);
      continue;
    }
    const match = /^([A-Za-z0-9_]+)\s+([\s\S]+)$/.exec(line);
    if (!match) continue;
    let value = match[2].trim();
    if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
      value = value.slice(1, -1).replace(/\\(["\\])/g, '$1');
    }
    cvars.set(match[1].toLowerCase(), { name: match[1], value });
  }
  return { cvars: [...cvars.values()], commands };
}

function compareCfg(a, b) {
  const left = parseCfg(a);
  const right = parseCfg(b);
  const aByName = new Map(left.cvars.map(item => [item.name.toLowerCase(), item]));
  const bByName = new Map(right.cvars.map(item => [item.name.toLowerCase(), item]));
  const onlyA = [];
  const onlyB = [];
  const different = [];
  let same = 0;
  for (const [key, itemA] of aByName) {
    const itemB = bByName.get(key);
    if (!itemB) onlyA.push(itemA);
    else if (itemA.value !== itemB.value) different.push({ name: itemA.name, a: itemA.value, b: itemB.value });
    else same++;
  }
  for (const [key, itemB] of bByName) if (!aByName.has(key)) onlyB.push(itemB);
  const byName = (x, y) => x.name.localeCompare(y.name);
  onlyA.sort(byName);
  onlyB.sort(byName);
  different.sort(byName);
  return { onlyA, onlyB, different, same };
}

function mapReport(matches) {
  const grouped = new Map();
  for (const match of matches || []) {
    if (typeof match.map !== 'string') continue;
    let report = grouped.get(match.map);
    if (!report) {
      report = { map: match.map, played: 0, lastPlayed: null, aWins: 0, bWins: 0, draws: 0 };
      grouped.set(match.map, report);
    }
    report.played++;
    if (!report.lastPlayed || match.date > report.lastPlayed) report.lastPlayed = match.date;
    if (Number.isInteger(match.scoreA) && Number.isInteger(match.scoreB)) {
      if (match.scoreA > match.scoreB) report.aWins++;
      else if (match.scoreB > match.scoreA) report.bWins++;
      else report.draws++;
    }
  }
  return [...grouped.values()].sort((a, b) => b.played - a.played || a.map.localeCompare(b.map));
}

class CounterStrikeTools {
  constructor({ dataDir, openUrl = win.openUrl, now = Date.now } = {}) {
    if (typeof dataDir !== 'string' || !dataDir) throw new TypeError('dataDir is required.');
    this.file = path.join(dataDir, 'counter-strike.json');
    this.openUrl = openUrl;
    this.now = now;
    this.state = {
      servers: [],
      event: { when: null, title: '', notes: '' },
      matches: [],
      configs: { a: { name: '5v5', text: '' }, b: { name: 'PUG', text: '' } }
    };
    this.ready = fs.readFile(this.file, 'utf8').then(saved => {
      const parsed = JSON.parse(saved);
      this.state = {
        ...this.state,
        ...parsed,
        event: { ...this.state.event, ...(parsed.event || {}) },
        configs: {
          a: { ...this.state.configs.a, ...(parsed.configs?.a || {}) },
          b: { ...this.state.configs.b, ...(parsed.configs?.b || {}) }
        }
      };
    }).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    this.queue = Promise.resolve();
  }

  async mutate(change) {
    const job = this.queue.catch(() => {}).then(async () => {
      await this.ready;
      const draft = structuredClone(this.state);
      const result = change(draft);
      await fs.mkdir(path.dirname(this.file), { recursive: true });
      const temporary = `${this.file}.tmp`;
      await fs.writeFile(temporary, JSON.stringify(draft, null, 2));
      await fs.rename(temporary, this.file);
      this.state = draft;
      return result;
    });
    this.queue = job;
    return job;
  }

  async view() {
    await this.ready;
    await this.queue.catch(() => {});
    const matches = structuredClone(this.state.matches);
    return {
      servers: structuredClone(this.state.servers),
      event: structuredClone(this.state.event),
      matches,
      report: mapReport(matches),
      configs: structuredClone(this.state.configs),
      comparison: compareCfg(this.state.configs.a.text, this.state.configs.b.text)
    };
  }

  async act(body) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw fail(400, 'Invalid Counter-Strike action.');
    if (body.action === 'connect') {
      await this.ready;
      const server = this.state.servers.find(item => item.id === body.id);
      if (!server) throw fail(404, 'Server not found.');
      const address = parseAddress(server.address);
      await this.openUrl(`steam://connect/${address}`);
      return { message: `Opening ${server.name}. If Steam does not connect, open the console and run: connect ${address}` };
    }
    return this.mutate(state => {
      if (body.action === 'server-add') {
        if (state.servers.length >= 50) throw fail(409, 'Keep up to 50 server profiles. Remove one before adding another.');
        const name = text(body.name, 60, 'Server name');
        const address = parseAddress(body.address);
        const notes = text(body.notes ?? '', 300, 'Server notes', { empty: true });
        state.servers.unshift({ id: crypto.randomUUID(), name, address, notes, createdAt: this.now() });
        return { message: 'Server profile added.' };
      }
      if (body.action === 'server-update') {
        const server = state.servers.find(item => item.id === body.id);
        if (!server) throw fail(404, 'Server not found.');
        server.name = text(body.name, 60, 'Server name');
        server.address = parseAddress(body.address);
        server.notes = text(body.notes ?? '', 300, 'Server notes', { empty: true });
        return { message: 'Server profile updated.' };
      }
      if (body.action === 'server-remove') {
        const index = state.servers.findIndex(item => item.id === body.id);
        if (index < 0) throw fail(404, 'Server not found.');
        state.servers.splice(index, 1);
        return { message: 'Server profile removed.' };
      }
      if (body.action === 'event-save') {
        const when = body.when ?? null;
        if (when !== null && (!Number.isSafeInteger(when) || when < 0 || when > 4102444800000)) {
          throw fail(400, 'Choose a valid event date and time.');
        }
        state.event = {
          when,
          title: text(body.title ?? '', 80, 'Event title', { empty: true }),
          notes: text(body.notes ?? '', 500, 'Event notes', { empty: true })
        };
        return { message: 'Next event saved.' };
      }
      if (body.action === 'match-add' || body.action === 'match-update') {
        const editing = body.action === 'match-update';
        let match = editing ? state.matches.find(item => item.id === body.id) : null;
        if (editing && !match) throw fail(404, 'Match not found.');
        if (!editing && state.matches.length >= 500) throw fail(409, 'Keep up to 500 matches. Remove older matches before adding another.');
        if (!validDate(body.date)) throw fail(400, 'Enter a valid match date.');
        if (typeof body.map !== 'string' || !/^[A-Za-z0-9_]{1,40}$/.test(body.map.trim())) {
          throw fail(400, 'Map must be 1 to 40 letters, numbers or underscores.');
        }
        const score = (value, label) => {
          if (value === null || value === '' || value === undefined) return null;
          if (!Number.isInteger(value) || value < 0 || value > 99) throw fail(400, `${label} must be from 0 to 99 or blank.`);
          return value;
        };
        const fields = {
          date: body.date,
          map: body.map.trim(),
          teamA: text(body.teamA, 60, 'Team A'),
          teamB: text(body.teamB, 60, 'Team B'),
          scoreA: score(body.scoreA, 'Team A score'),
          scoreB: score(body.scoreB, 'Team B score'),
          notes: text(body.notes ?? '', 300, 'Match notes', { empty: true })
        };
        if (editing) Object.assign(match, fields);
        else state.matches.unshift({ id: crypto.randomUUID(), ...fields });
        state.matches.sort((a, b) => b.date.localeCompare(a.date));
        return { message: editing ? 'Match updated.' : 'Match added.' };
      }
      if (body.action === 'match-remove') {
        const index = state.matches.findIndex(item => item.id === body.id);
        if (index < 0) throw fail(404, 'Match not found.');
        state.matches.splice(index, 1);
        return { message: 'Match removed.' };
      }
      if (body.action === 'configs-save') {
        const config = (value, fallback) => {
          if (!value || typeof value !== 'object' || Array.isArray(value)) throw fail(400, `Provide config ${fallback}.`);
          return {
            name: text(value.name, 60, `Config ${fallback} name`),
            text: text(value.text ?? '', 100000, `Config ${fallback} text`, { empty: true })
          };
        };
        state.configs = { a: config(body.a, 'A'), b: config(body.b, 'B') };
        return { message: 'Configs saved and compared.' };
      }
      throw fail(400, 'Unknown Counter-Strike action.');
    });
  }
}

module.exports = { CounterStrikeTools, parseCfg, compareCfg, mapReport };
