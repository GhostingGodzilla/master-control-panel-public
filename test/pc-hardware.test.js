'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { PCHardware, fingerprint, differences } = require('../lib/pc-hardware');

async function tempDir(t) {
  const base = path.join(__dirname, '..', '.test-tmp');
  await fs.mkdir(base, { recursive: true });
  const dir = await fs.mkdtemp(path.join(base, 'pc-hardware-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return dir;
}
const GiB = 1024 ** 3;

test('fingerprint captures key hardware and differences identify added, removed and changed specs', () => {
  const before = fingerprint({
    cpu: { name: 'CPU A' }, memory: [{ bytes: 16 * GiB, configured: 3200, part: 'F4-3600C16-8GTZN' }],
    gpus: [{ name: 'NVIDIA GPU', driver: '32.0.16.2101' }], disks: [{ name: 'Drive A' }],
    board: { model: 'Board A', bios: '1.0' }, os: { name: 'Windows', release: '11', build: '1', revision: '2' }
  });
  const after = fingerprint({ cpu: { name: 'CPU B' }, disks: [{ name: 'Drive B' }] });
  assert.equal(before['Memory speed'], '3200');
  assert.equal(before['Graphics 1 driver'], '621.01');
  assert.deepEqual(differences(before, after).find(change => change.what === 'Processor'), { what: 'Processor', before: 'CPU A', after: 'CPU B' });
  assert.ok(differences(before, after).some(change => change.what === 'BIOS' && change.after === null));
  assert.ok(differences(before, after).some(change => change.what === 'Drives' && change.after === 'Drive B'));
  // Network cards that are not connected are listed by newer readings but are not part of the change log.
  const nets = fingerprint({ network: [{ name: 'Ethernet', description: 'Intel I219-V', speed: '1 Gbps', up: true }, { name: 'Wi-Fi', description: 'Intel AX200', speed: '0 bps', up: false }] });
  assert.deepEqual(Object.keys(nets).filter(key => key.startsWith('Network')), ['Network Ethernet']);
});

test('readDrives stores drive and volume history and records health changes', async t => {
  const dir = await tempDir(t), events = [];
  let response = { disks: [{ name: 'Disk', serial: 'S1', bytes: 10, health: 'Healthy', operational: 'OK', media: 'SSD', bus: 'NVMe' }], volumes: [{ drive: 'C:', label: 'System', bytes: 100, free: 50 }] };
  const hardware = new PCHardware({ dataDir: dir, now: () => Date.parse('2026-11-01T12:00:00'), specs: null,
    powershell: async (_script, options) => { assert.equal(options.timeout, 60000); return { stdout: JSON.stringify(response) }; },
    activity: { record: event => events.push(event) } });
  await hardware.ready;
  await hardware.readDrives(hardware.now());
  response = { disks: [{ name: 'Disk', serial: 'S1', bytes: 10, health: 'Warning', operational: 'Degraded', media: 'SSD', bus: 'NVMe' }], volumes: [{ drive: 'C:', label: 'System', bytes: 100, free: 40 }] };
  const tomorrow = Date.parse('2026-11-02T12:00:00');
  await hardware.readDrives(tomorrow);
  assert.equal(Object.values(hardware.data.drives)[0].history.length, 2);
  assert.equal(Object.values(hardware.data.volumes)[0].history[1].free, 40);
  assert.equal(events.length, 1);
  assert.match(events[0].text, /Healthy to Warning/);
  assert.equal(hardware.alerts()[0].level, 'warn');
  await hardware.save();
  const disk = JSON.parse(await fs.readFile(path.join(dir, 'pc-hardware.json'), 'utf8'));
  assert.equal(disk.checkedAt, tomorrow);
});

test('compareSpecs records changes; memory gives rated, below-rated and unknown verdicts', async t => {
  const dir = await tempDir(t), events = [];
  let raw = { cpu: { name: 'CPU A' }, memory: [{ bytes: GiB * 8, part: 'F4-3600C16-8GTZN', configured: 3200, speed: 2133, slot: 'A1' }], memorySlots: 4 };
  const specs = { cache: null, view: async function () { this.cache = { raw }; } };
  const hardware = new PCHardware({ dataDir: dir, specs, now: () => 1, powershell: async () => ({ stdout: '{"disks":[],"volumes":[]}' }), activity: { record: e => events.push(e) } });
  await hardware.ready;
  await hardware.compareSpecs(1);
  assert.equal((await hardware.memory()).verdict, 'below');
  raw = { ...raw, cpu: { name: 'CPU B' }, memory: [{ bytes: GiB * 8, part: 'F4-3600C16-8GTZN', configured: 3600 }] };
  await hardware.compareSpecs(2);
  assert.equal(hardware.data.changes.length, 1);
  assert.equal(hardware.data.changes[0].changes.find(change => change.what === 'Processor').after, 'CPU B');
  assert.equal((await hardware.memory()).verdict, 'rated');
  raw = { memory: [{ bytes: GiB, part: 'Unknown', configured: 1600 }] };
  assert.equal((await hardware.memory()).verdict, 'unknown');
  assert.equal(events.length, 1);
});

test('memory without specs is null and health alerts exclude old or healthy drives', async t => {
  const dir = await tempDir(t);
  const hardware = new PCHardware({ dataDir: dir, specs: null, now: () => 10 * 86400000, powershell: async () => ({ stdout: '{}' }) });
  await hardware.ready;
  assert.equal(await hardware.memory(), null);
  hardware.data.drives = {
    warning: { name: 'Warn', serial: 'W', lastSeen: 10 * 86400000, history: [{ date: 'today', health: 'Warning' }] },
    healthy: { name: 'OK', lastSeen: 10 * 86400000, history: [{ date: 'today', health: 'Healthy' }] },
    old: { name: 'Old', lastSeen: 1, history: [{ date: 'old', health: 'Unhealthy' }] }
  };
  assert.deepEqual(hardware.alerts().map(alert => alert.id), ['drive:W:Warning']);
});
