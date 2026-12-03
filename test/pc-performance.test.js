'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { PCPerformance, parseGPU, parseTemperatures, driveLimit } = require('../lib/pc-performance');

const MINUTE = 60000, DAY = 86400000, GiB = 1024 ** 3, MiB = 1024 ** 2;
async function tempDir(t) {
  const base = path.join(__dirname, '..', '.test-tmp');
  await fs.mkdir(base, { recursive: true });
  const dir = await fs.mkdtemp(path.join(base, 'pc-performance-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return dir;
}
const sensor = (Text, Value) => ({ Text, Value, Min: Value, Max: Value, ImageURL: 'images/transparent.png', Children: [] });
function temperatureTree(cpu = 45, wear = 3) {
  return { Text: 'Sensor', Children: [{ Text: 'GAMING-PC', ImageURL: 'images/computer.png', Children: [
    { Text: 'Intel Core i7-8700K', ImageURL: 'images/cpu.png', Children: [
      { Text: 'Temperatures', ImageURL: 'images/temperature.png', Children: [sensor('CPU Core #1', '39.0 °C'), sensor('CPU Package', cpu + '.0 °C')] }
    ] },
    { Text: 'Samsung 980 PRO', ImageURL: 'images/hdd.png', Children: [
      { Text: 'Temperatures', Children: [sensor('Temperature', '48.0 °C'), sensor('Temperature #2', '50.0 °C')] },
      { Text: 'Levels', Children: [sensor('Percentage Used', wear + '.0 %')] }
    ] }
  ] }] };
}
// Shaped like LibreHardwareMonitor 0.9.6 on an i7-8700K / Z390 / RTX 2070 PC: typed sensors, HardwareIds,
// a board whose sensor chip sits under the motherboard, limits listed as temperatures, and two identical NVMe drives.
const typed = (Text, Value, Type) => ({ Text, Min: Value, Value, Max: Value, SensorId: '', Type, ImageURL: 'images/transparent.png', Children: [] });
const group = (Text, Children) => ({ Text, Min: '', Value: '', Max: '', ImageURL: 'images_icon/group.png', Children });
const hardware = (Text, HardwareId, ImageURL, Children) => ({ Text, Min: '', Value: '', Max: '', HardwareId, ImageURL, Children });
function realTree() {
  const temp = (name, value) => typed(name, value + ' °C', 'Temperature');
  return { Text: 'Sensor', Min: '', Value: '', Max: '', ImageURL: '', Children: [{ Text: 'GAMING-PC', Min: '', Value: '', Max: '', ImageURL: 'images_icon/computer.png', Children: [
    hardware('ASUS PRIME Z390-A', '/motherboard', 'images_icon/mainboard.png', [
      hardware('Nuvoton NCT6798D', '/lpc/nct6798d/0', 'images_icon/chip.png', [
        group('Voltages', [typed('Vcore', '1.152 V', 'Voltage')]),
        group('Temperatures', [temp('CPU Core', '55.0'), temp('Temperature #1', '46.0'), temp('Temperature #4', '14.0'), temp('Temperature #6', '52.0'), temp('Temperature #7', '-128.0')]),
        group('Fans', [typed('Fan #1', '0 RPM', 'Fan'), typed('Fan #2', '1321 RPM', 'Fan')]),
        group('Controls', [typed('Fan #1', '74.9 %', 'Control')])
      ])
    ]),
    hardware('Intel Core i7-8700K', '/intelcpu/0', 'images_icon/cpu.png', [
      group('Powers', [typed('CPU Package', '30.2 W', 'Power'), typed('CPU Cores', '28.0 W', 'Power')]),
      group('Temperatures', [temp('Core Max', '46.0'), temp('Core Average', '41.2'), temp('CPU Core #1', '41.0'), temp('CPU Core #2', '46.0'), temp('CPU Package', '48.0'), temp('CPU Core #1 Distance to TjMax', '59.0')])
    ]),
    hardware('Total Memory', '/ram', 'images_icon/ram.png', [group('Load', [typed('Memory', '69.0 %', 'Load')])]),
    hardware('DIMM #0', '/memory/dimm/0', 'images_icon/ram.png', [group('Temperatures', [temp('DIMM #0', '47.7'), temp('Temperature Sensor Resolution', '0.1'), temp('Thermal Sensor High Limit', '0.0')])]),
    hardware('DIMM #1', '/memory/dimm/1', 'images_icon/ram.png', [group('Temperatures', [temp('DIMM #1', '44.8')])]),
    hardware('NVIDIA GeForce RTX 2070', '/gpu-nvidia/0', 'images_icon/nvidia.png', [
      group('Temperatures', [temp('GPU Core', '60.0'), temp('GPU Hot Spot', '71.6'), temp('GPU Memory Junction', '74.0')]),
      group('Fans', [typed('GPU Fan 1', '410 RPM', 'Fan'), typed('GPU Fan 2', '409 RPM', 'Fan')])
    ]),
    ...[0, 1].map(i => hardware('Samsung SSD 980 PRO 2TB', '/nvme/' + i, 'images_icon/hdd.png', [
      group('Temperatures', [temp('Composite Temperature', (49 - i) + '.0'), temp('Temperature #2', '54.9'), temp('Warning Temperature', '81.0'), temp('Critical Temperature', '84.0')]),
      group('Levels', [typed('Life', '100.0 %', 'Level'), typed('Percentage Used', i + '.0 %', 'Level')])
    ])),
    hardware('Samsung SSD 860 EVO 500GB ', '/ssd/4', 'images_icon/hdd.png', [group('Temperatures', [temp('Temperature', '36.0')]), group('Levels', [typed('Life', '86.0 %', 'Level')])]),
    hardware('ST6000DM003-2CY186', '/hdd/5', 'images_icon/hdd.png', [group('Temperatures', [temp('Temperature', '42.0')]), group('Load', [typed('Used Space', '48.8 %', 'Load')])]),
    hardware('Ethernet', '/nic/%7BA0B1%7D', 'images_icon/nic.png', [group('Load', [])])
  ] }] };
}
async function fixture(t, extra = {}) {
  const dir = await tempDir(t);
  const state = { at: Date.UTC(2026, 10, 4, 12), busy: 0, idle: 0, free: 24 * GiB, running: false, cpuSeconds: 100, pid: 42, workingSet: 180 * MiB, tree: null, gpuMissing: false, gpuLine: 'NVIDIA GeForce RTX 2070, 59, 22, 1953, 10240, 72.54, 320.00, 0, 1095', calls: [], psCalls: [], fetchCalls: [] };
  const options = {
    dataDir: dir, now: () => state.at,
    os: { cpus: () => Array.from({ length: 20 }, () => ({ times: { user: state.busy, nice: 0, sys: 0, idle: state.idle, irq: 0 } })), totalmem: () => 32 * GiB, freemem: () => state.free },
    run: async (file, args, opts) => {
      state.calls.push({ file, args, opts }); assert.equal(opts.timeout, 5000);
      if (file === 'tasklist.exe') {
        assert.deepEqual(args, ['/FI', 'IMAGENAME eq myst.exe', '/FO', 'CSV', '/NH']);
        return { code: 0, stdout: state.running ? '"myst.exe","42","Console","1","184,320 K"\r\n' : 'INFO: No tasks are running which match the specified criteria.' };
      }
      assert.match(file, /nvidia-smi\.exe$/);
      assert.equal(args[1], '--format=csv,noheader,nounits');
      return { code: state.gpuMissing ? 1 : 0, stdout: state.gpuMissing ? '' : state.gpuLine };
    },
    powershell: async (script, opts) => {
      state.psCalls.push(script); assert.equal(opts.timeout, 5000);
      assert.match(script, /^\$ErrorActionPreference = 'Stop'/);
      assert.match(script, /Get-Process -Name myst \| Select-Object Id, CPU, WorkingSet64/);
      return { code: 0, stdout: '\uFEFF' + JSON.stringify({ Id: state.pid, CPU: state.cpuSeconds, WorkingSet64: state.workingSet }) };
    },
    fetcher: async (url, opts) => {
      state.fetchCalls.push({ url, opts }); assert.equal(url, 'http://127.0.0.1:8085/data.json');
      assert.ok(opts.signal instanceof AbortSignal);
      if (!state.tree) throw new Error('ECONNREFUSED');
      return { ok: true, json: async () => state.tree };
    },
    sessions: () => [], ...extra
  };
  const pc = new PCPerformance(options); await pc.ready;
  return { pc, state, dir, options };
}
const row = (at, cpu = 20, load = 30, temp = 60, myst = 1) => [at, cpu, 8 * GiB, 32 * GiB, 25, load, temp, 2 * GiB, 100, null, myst, 180 * MiB];
// A row with the LibreHardwareMonitor columns that follow the first 12.
const fullRow = (at, s = {}) => [...row(at), s.gpuHotSpot ?? null, s.gpuMemoryTemp ?? null, s.boardTemp ?? null, s.memoryTemp ?? null, s.driveTemp ?? null, s.cpuPower ?? null];

test('NVIDIA CSV parses real fields, multiple cards and unsupported values without inventing zeroes', () => {
  const gpus = parseGPU('\uFEFFNVIDIA GeForce RTX 2070, 59, 22, 1953, 10240, 72.54, 320.00, 0, 1095\r\nNVIDIA Other, [N/A], [Not Supported], [N/A], 8192, [N/A], [Not Supported], [N/A], [N/A]');
  assert.equal(gpus.length, 2);
  assert.deepEqual(gpus[0], { name: 'NVIDIA GeForce RTX 2070', temp: 59, load: 22, memoryUsed: 1953 * MiB, memoryTotal: 10240 * MiB, powerDraw: 72.54, powerLimit: 320, fan: 0, clock: 1095 });
  assert.equal(gpus[1].temp, null); assert.equal(gpus[1].load, null); assert.equal(gpus[1].powerLimit, null);
  assert.equal(gpus[1].memoryUsed, null); assert.equal(gpus[1].memoryTotal, 8192 * MiB);
  assert.deepEqual(parseGPU(''), []); assert.deepEqual(parseGPU('tool error'), []);
});

test('missing NVIDIA tool uses System32 fallback and leaves graphics readings null', async t => {
  const { pc, state } = await fixture(t); state.gpuMissing = true;
  const live = await pc.live();
  assert.equal(live.gpu, null); assert.deepEqual(live.gpus, []); assert.match(live.gpuHint, /NVIDIA.*driver/);
  assert.deepEqual(state.calls.map(c => c.file), ['nvidia-smi.exe', 'C:\\Windows\\System32\\nvidia-smi.exe']);
  const sample = await pc.sample();
  assert.equal(sample.gpuLoad, null); assert.equal(sample.gpuTemp, null); assert.equal(sample.gpuMemoryUsed, null);
  assert.equal(state.psCalls.length, 0);
});

test('System32 fallback is remembered, live calls share a three-second cache, and sample shares GPU read', async t => {
  let gpuCalls = 0;
  const { pc, state } = await fixture(t, { run: async (file, args, opts) => {
    if (file === 'tasklist.exe') return { code: 0, stdout: '' };
    gpuCalls++; assert.equal(opts.timeout, 5000);
    return { code: file === 'nvidia-smi.exe' ? 1 : 0, stdout: 'NVIDIA RTX, 60, 30, 100, 1000, 50, 200, 20, 1000' };
  } });
  const [a, b] = await Promise.all([pc.live(), pc.live(), pc.sample()]);
  assert.strictEqual(a, b); assert.equal(gpuCalls, 2);
  state.at += 2999; await pc.live(); assert.equal(gpuCalls, 2);
  state.at++; await pc.live(); assert.equal(gpuCalls, 3);
  assert.equal(pc.gpuFile, 'C:\\Windows\\System32\\nvidia-smi.exe');
});

test('whole-PC CPU uses OS time deltas, memory uses OS values, and live polling has its own CPU baseline', async t => {
  const { pc, state } = await fixture(t);
  assert.equal((await pc.sample()).cpuPercent, null);
  state.at += 5000; state.busy += 1000; state.idle += 4000; await pc.live();
  state.at += 5000; state.busy += 2500; state.idle += 2500;
  assert.equal((await pc.live()).cpuPercent, 50);
  state.at += 50000; state.busy += 11500; state.idle += 38500;
  const sample = await pc.sample();
  assert.equal(sample.cpuPercent, 25); assert.equal(sample.memoryUsed, 8 * GiB);
  assert.equal(sample.memoryTotal, 32 * GiB); assert.equal(sample.memoryPercent, 25);
  assert.equal(state.psCalls.length, 0);
  state.at += 3 * MINUTE; state.busy += 1; state.idle += 1;
  assert.equal((await pc.sample()).cpuPercent, null, 'sleep interval is not presented as a minute of CPU load');
});

test('Myst CPU cumulative seconds are divided by elapsed seconds and 20 processors; stopped and restarted nodes reset', async t => {
  const { pc, state } = await fixture(t); state.running = true; pc.trackMyst = true;
  let point = await pc.sample(); assert.equal(point.mystCpu, null); assert.equal(point.mystMemory, 180 * MiB);
  state.at += MINUTE; state.cpuSeconds += 12;
  point = await pc.sample(); assert.equal(point.mystCpu, 1);
  state.at += MINUTE; state.cpuSeconds += 48; state.workingSet = 200 * MiB;
  await pc.sample();
  const view = await pc.processView({ name: 'myst' });
  assert.equal(view.summary.cpuAverage, 2.5); assert.equal(view.summary.cpuPeak, 4);
  assert.equal(view.summary.memoryPeak, 200 * MiB); assert.equal(view.summary.samples, 3);
  state.at += MINUTE; state.running = false;
  point = await pc.sample(); assert.equal(point.mystCpu, null); assert.equal(point.mystMemory, null);
  const psCount = state.psCalls.length;
  state.at += MINUTE; state.running = true; state.pid = 99; state.cpuSeconds = 9000;
  assert.equal((await pc.sample()).mystCpu, null); assert.equal(state.psCalls.length, psCount + 1);
});

test('Myst process failures do not fabricate readings or carry CPU counters into a new PID', async t => {
  const { pc, state } = await fixture(t); state.running = true; await pc.sample();
  state.at += MINUTE; state.pid = 100; state.cpuSeconds = 9999;
  assert.equal((await pc.sample()).mystCpu, null);
  pc.ps = async () => ({ code: 1, stdout: '' }); state.at += MINUTE;
  const sample = await pc.sample();
  assert.equal(sample.mystCpu, null); assert.equal(sample.mystMemory, null);
});

test('7-day buckets average loads and process data but preserve maximum GPU temperature', async t => {
  const { pc, state } = await fixture(t);
  const base = Math.floor(state.at / (10 * MINUTE)) * 10 * MINUTE;
  pc.data = [row(base, 10, 20, 59, 1), row(base + MINUTE, 30, 60, 87, 3), row(base + 2 * MINUTE, null, null, null, null)];
  state.at = base + 2 * MINUTE;
  const view = await pc.view({ range: '7d' }), buckets = view.points.filter(p => p.memoryTotal !== null);
  assert.equal(buckets.length, 1); assert.equal(buckets[0].cpuPercent, 20);
  assert.equal(buckets[0].gpuLoad, 40); assert.equal(buckets[0].gpuTemp, 87);
  assert.equal(view.summary.gpuTempAverage, 73); assert.equal(view.summary.gpuTempPeak, 87);
  const process = await pc.processView({ name: 'myst', range: '7d' });
  assert.equal(process.points.find(p => p.memoryBytes !== null).cpuPercent, 2);
  assert.equal(process.summary.cpuAverage, 2); assert.equal(process.summary.cpuPeak, 3);
});

test('gaps break 24-hour and weekly chart paths, including within one weekly bucket; raw data has no zero filler', async t => {
  const { pc, state } = await fixture(t), base = state.at;
  pc.data = [row(base), row(base + MINUTE), row(base + 4 * MINUTE)]; state.at += 8 * MINUTE;
  for (const range of ['24h', '7d']) {
    const view = await pc.view({ range });
    const gap = view.points.find(p => p.at === base + 2 * MINUTE);
    assert.ok(gap); assert.equal(gap.cpuPercent, null); assert.equal(gap.gpuLoad, null);
    const after = view.points.findIndex(p => p.at === base + 4 * MINUTE);
    assert.equal(view.points[after - 1].gpuTemp, null);
    assert.equal(view.points.at(-1).at, state.at); assert.equal(view.points.at(-1).memoryUsed, null);
  }
  assert.equal(pc.data.length, 3);
});

test('retention removes only points older than seven days and persistence round-trips compact rows', async t => {
  const { pc, state, options, dir } = await fixture(t);
  pc.data = [row(state.at - 7 * DAY - 1), row(state.at - 7 * DAY), row(state.at - MINUTE)];
  await pc.save(); assert.equal(pc.data.length, 2);
  const text = await fs.readFile(path.join(dir, 'pc-performance.json'), 'utf8');
  assert.ok(Array.isArray(JSON.parse(text)[0])); assert.ok(text.length < 500);
  const restored = new PCPerformance(options); await restored.ready;
  assert.deepEqual(restored.data, pc.data);
  state.at += MINUTE; await restored.sample(); await restored.stop();
  const again = new PCPerformance(options); await again.ready; assert.deepEqual(again.data, restored.data);
  assert.equal(again.data.length, 2);
});

test('broken persistence is harmless; periodic saving waits five minutes after the last save', async t => {
  const { dir, state, options } = await fixture(t);
  await fs.writeFile(path.join(dir, 'pc-performance.json'), '{broken');
  const pc = new PCPerformance(options); await pc.ready; assert.deepEqual(pc.data, []);
  await pc.sample();
  const initial = await fs.readFile(pc.file, 'utf8');
  for (let i = 1; i <= 4; i++) { state.at += MINUTE; await pc.sample(); }
  assert.equal(await fs.readFile(pc.file, 'utf8'), initial);
  state.at += MINUTE; await pc.sample();
  assert.equal(JSON.parse(await fs.readFile(pc.file, 'utf8')).length, 6);
});

test('LibreHardwareMonitor reads Intel package and NVMe temperature/wear; AMD and remaining-life fallbacks work', () => {
  const parsed = parseTemperatures(temperatureTree());
  assert.equal(parsed.cpuTemp, 45);
  assert.deepEqual(parsed.drives, [{ name: 'Samsung 980 PRO', media: null, temp: 48, limit: null, wearUsed: 3, id: 'Samsung 980 PRO', alertAt: 70 }]);
  const tree = temperatureTree(), cpu = tree.Children[0].Children[0], drive = tree.Children[0].Children[1];
  cpu.Text = 'AMD Ryzen 9'; delete cpu.ImageURL;
  cpu.Children[0].Children = [sensor('Core (Tctl/Tdie)', '72.5 °C'), sensor('CPU Core #1', '55.0 °C')];
  drive.Text = 'NVMe SSD'; delete drive.ImageURL;
  drive.Children[1].Children = [sensor('Remaining Life', '6.0 %')];
  assert.equal(parseTemperatures(tree).cpuTemp, 72.5); assert.equal(parseTemperatures(tree).drives[0].wearUsed, 94);
  cpu.Children[0].Children = [sensor('CPU Core #1', '55.0 °C'), sensor('CPU Core #2', '62.0 °C')];
  assert.equal(parseTemperatures(tree).cpuTemp, 62);
  const empty = parseTemperatures({ Text: 'PC', Children: [] });
  assert.equal(empty.cpuTemp, null); assert.deepEqual(empty.drives, []); assert.deepEqual(empty.hardware, []);
});

test('every part of a real PC is read: CPU cores and power, graphics hot spot and memory, board, memory sticks and drives', () => {
  const r = parseTemperatures(realTree());
  assert.deepEqual(r.hardware.map(h => h.kind), ['cpu', 'gpu', 'board', 'memory'], 'load-only hardware (Total Memory, Ethernet) is left out');
  const [cpu, gpu, board, memory] = r.hardware;
  assert.equal(r.cpuTemp, 48); assert.equal(r.cpuPower, 30.2); assert.equal(cpu.temp, 48); assert.equal(cpu.hottestCore, 46);
  assert.deepEqual(cpu.cores, [{ name: 'Core 1', value: 41 }, { name: 'Core 2', value: 46 }], 'Core Max, Core Average and Distance to TjMax are not cores');
  assert.deepEqual(gpu, { kind: 'gpu', name: 'NVIDIA GeForce RTX 2070', temp: 60, hotSpot: 71.6, memory: 74, fans: [{ name: 'GPU Fan 1', rpm: 410 }, { name: 'GPU Fan 2', rpm: 409 }] });
  assert.equal(board.name, 'ASUS PRIME Z390-A', 'named after the motherboard, not its sensor chip');
  assert.deepEqual(board.temps.map(s => s.name), ['CPU Core', 'Temperature #1', 'Temperature #4', 'Temperature #6'], 'an unconnected -128 °C input is dropped');
  assert.deepEqual(board.fans, [{ name: 'Fan #1', rpm: 0 }, { name: 'Fan #2', rpm: 1321 }], 'fan duty (Controls) is not a fan speed');
  assert.equal(r.boardTemp, 52, 'the board’s CPU input is not the hottest board reading');
  assert.deepEqual(memory.temps, [{ name: 'DIMM #0', value: 47.7 }, { name: 'DIMM #1', value: 44.8 }], 'sensor resolution and limits are not readings');
  assert.equal(r.memoryTemp, 47.7); assert.equal(r.gpuHotSpot, 71.6); assert.equal(r.gpuMemoryTemp, 74); assert.equal(r.driveTemp, 49);
  assert.deepEqual(r.drives, [
    { name: 'Samsung SSD 980 PRO 2TB (1)', media: 'nvme', temp: 49, limit: 81, wearUsed: 0, id: '/nvme/0', alertAt: 81 },
    { name: 'Samsung SSD 980 PRO 2TB (2)', media: 'nvme', temp: 48, limit: 81, wearUsed: 1, id: '/nvme/1', alertAt: 81 },
    { name: 'Samsung SSD 860 EVO 500GB', media: 'ssd', temp: 36, limit: null, wearUsed: 14, id: '/ssd/4', alertAt: 70 },
    { name: 'ST6000DM003-2CY186', media: 'hdd', temp: 42, limit: null, wearUsed: null, id: '/hdd/5', alertAt: 55 }
  ]);
  assert.deepEqual(r.drives.map(driveLimit), [81, 81, 70, 55]);
  assert.equal(driveLimit({ media: 'nvme', limit: null }), 75, 'NVMe drives that report no limit');
});

test('odd trees: a blank sensor keeps its group, old trees sort drives before GPU brands, AMD CCD-only CPUs and GPUs without a core sensor', () => {
  const blank = realTree(), cpuTemps = blank.Children[0].Children[1].Children[1];
  cpuTemps.Children.push(typed('CPU Core #3', '', 'Temperature'));
  assert.equal(parseTemperatures(blank).cpuTemp, 48, 'one sensor without a value does not hide the CPU');
  const node = (Text, ImageURL, Children) => ({ Text, ImageURL, Value: '', Children });
  const old = { Text: 'PC', Children: [
    node('AMD Radeon R7 SSD', 'images/hdd.png', [node('Temperatures', '', [sensor('Temperature', '40.0 °C')])]),
    node('AMD Radeon RX 6800', 'images/ati.png', [node('Temperatures', '', [sensor('GPU Hot Spot', '88.0 °C'), sensor('GPU Memory', '92.0 °C')])])
  ] };
  const parsed = parseTemperatures(old);
  assert.deepEqual(parsed.drives.map(d => d.name), ['AMD Radeon R7 SSD']);
  assert.deepEqual(parsed.hardware.map(h => [h.kind, h.temp, h.hotSpot, h.memory]), [['gpu', null, 88, 92]], 'the hot spot is never reported as the chip');
  const ryzen = { Text: 'PC', Children: [hardware('AMD Ryzen 9 7950X', '/amdcpu/0', 'images_icon/cpu.png', [group('Temperatures', [typed('CCD1 (Tdie)', '74.0 °C', 'Temperature'), typed('CCD2 (Tdie)', '70.5 °C', 'Temperature')])])] };
  assert.equal(parseTemperatures(ryzen).cpuTemp, 74);
});

test('the hottest board reading leaves out the board’s CPU inputs but keeps CPU VRM', () => {
  const tree = realTree(), boardTemps = tree.Children[0].Children[0].Children[0].Children[1];
  boardTemps.Children = [typed('CPUTIN', '91.0 °C', 'Temperature'), typed('PECI 0', '93.0 °C', 'Temperature'), typed('CPU Socket', '89.0 °C', 'Temperature'), typed('Temperature #1', '42.0 °C', 'Temperature')];
  assert.equal(parseTemperatures(tree).boardTemp, 42);
  boardTemps.Children.push(typed('CPU VRM', '78.0 °C', 'Temperature'));
  assert.equal(parseTemperatures(tree).boardTemp, 78);
});

test('a clock set back fetches fresh readings and does not treat future readings as current', async t => {
  const { pc, state } = await fixture(t); state.tree = realTree();
  await pc.temperatures(); assert.equal(state.fetchCalls.length, 1);
  state.at -= 60 * MINUTE; await pc.temperatures(); assert.equal(state.fetchCalls.length, 2);
  pc.temps.cpuTemp = 99; pc.temps.checkedAt = state.at + MINUTE;
  assert.deepEqual(pc.alerts(), []);
});

test('Fahrenheit readings from LibreHardwareMonitor are converted to Celsius', () => {
  const tree = realTree(), cpu = tree.Children[0].Children[1];
  cpu.Children[1].Children.find(s => s.Text === 'CPU Package').Value = '118.4 °F';
  assert.equal(parseTemperatures(tree).cpuTemp, 48);
});

test('LibreHardwareMonitor is optional, backs off ten minutes, then recovers and stays fresh for the 5-second live page', async t => {
  const { pc, state } = await fixture(t);
  const first = await pc.live(); assert.equal(first.temps.available, false); assert.equal(state.fetchCalls.length, 1);
  state.at += 9 * MINUTE; await pc.live(); assert.equal(state.fetchCalls.length, 1);
  state.tree = temperatureTree(); state.at += MINUTE;
  const live = await pc.live();
  assert.equal(state.fetchCalls.length, 2); assert.equal(live.temps.available, true); assert.equal(live.temps.cpuTemp, 45);
  assert.equal(live.temps.checkedAt, state.at); assert.match(live.temps.hint, /8085/);
  state.at += 3999; await pc.live(); assert.equal(state.fetchCalls.length, 2);
  state.at += 1; assert.equal((await pc.sample()).cpuTemp, 45); assert.equal(state.fetchCalls.length, 3);
});

test('a sample records hot spot, graphics memory, board, memory, hottest drive and CPU power, and nulls them without the server', async t => {
  const { pc, state } = await fixture(t); state.tree = realTree();
  const point = await pc.sample();
  assert.deepEqual([point.cpuTemp, point.gpuHotSpot, point.gpuMemoryTemp, point.boardTemp, point.memoryTemp, point.driveTemp, point.cpuPower], [48, 71.6, 74, 52, 47.7, 49, 30.2]);
  assert.equal(pc.data[0].length, 18);
  state.tree = null; state.at += MINUTE;
  const next = await pc.sample();
  assert.deepEqual([next.cpuTemp, next.gpuHotSpot, next.gpuMemoryTemp, next.boardTemp, next.memoryTemp, next.driveTemp, next.cpuPower], [null, null, null, null, null, null, null]);
});

test('rows saved before the new sensor columns still load beside full rows; other lengths are dropped', async t => {
  const { dir, state, options } = await fixture(t);
  const old = row(state.at - 2 * MINUTE), full = fullRow(state.at - MINUTE, { gpuHotSpot: 70, cpuPower: 30 });
  await fs.writeFile(path.join(dir, 'pc-performance.json'), JSON.stringify([old, full, old.slice(0, 11), [...full, 1]]));
  const pc = new PCPerformance(options); await pc.ready;
  assert.deepEqual(pc.data, [old, full]);
  const view = await pc.view({ range: '24h' }), points = view.points.filter(p => p.memoryTotal !== null);
  assert.deepEqual(points.map(p => p.gpuHotSpot), [null, 70]);
  assert.equal(view.summary.gpuHotSpotPeak, 70); assert.equal(view.summary.cpuPowerAverage, 30);
});

test('weekly buckets keep the peak of every temperature and average CPU power', async t => {
  const { pc, state } = await fixture(t);
  const base = Math.floor(state.at / (10 * MINUTE)) * 10 * MINUTE;
  pc.data = [fullRow(base, { gpuHotSpot: 70, gpuMemoryTemp: 80, boardTemp: 40, memoryTemp: 45, driveTemp: 40, cpuPower: 20 }), fullRow(base + MINUTE, { gpuHotSpot: 95, gpuMemoryTemp: 90, boardTemp: 50, memoryTemp: 47, driveTemp: 45, cpuPower: 40 })];
  state.at = base + MINUTE;
  const bucket = (await pc.view({ range: '7d' })).points.find(p => p.memoryTotal !== null);
  assert.deepEqual([bucket.gpuHotSpot, bucket.gpuMemoryTemp, bucket.boardTemp, bucket.memoryTemp, bucket.driveTemp, bucket.cpuPower], [95, 90, 50, 47, 45, 30]);
});

test('sensor alerts: graphics hot spot and memory, memory sticks, motherboard, and each drive against its own limit', async t => {
  const { pc, state } = await fixture(t); state.tree = realTree();
  await pc.live(); assert.deepEqual(pc.alerts(), []);
  pc.data = [fullRow(state.at - MINUTE, { gpuHotSpot: 100, gpuMemoryTemp: 99.9, memoryTemp: 70, boardTemp: 90 })];
  assert.deepEqual(pc.alerts().map(a => a.id), ['pc-performance:gpu-hotspot-hot', 'pc-performance:memory-hot', 'pc-performance:board-hot']);
  assert.match(pc.alerts()[0].detail, /100 °C in the last 10 minutes/);
  pc.data = [fullRow(state.at - MINUTE, { gpuMemoryTemp: 100 })];
  assert.deepEqual(pc.alerts().map(a => a.id), ['pc-performance:gpu-memory-hot']);
  pc.data = [];
  const [nvme1, nvme2, ssd, hdd] = pc.temps.drives;
  nvme1.temp = 81; nvme2.temp = 81; ssd.temp = 69.9; hdd.temp = 55;
  const alerts = pc.alerts();
  assert.deepEqual(alerts.map(a => a.id), ['pc-performance:drive-hot:%2Fnvme%2F0', 'pc-performance:drive-hot:%2Fnvme%2F1', 'pc-performance:drive-hot:%2Fhdd%2F5'], 'identical drives get their own alerts');
  assert.match(alerts[0].detail, /warning limit of 81 °C/); assert.match(alerts[2].detail, /under 55 °C/);
  ssd.temp = 70; assert.equal(pc.alerts().length, 4);
});

test('LibreHardwareMonitor times out at 1.5 seconds even when an injected fetch ignores abort', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { pc, state } = await fixture(t, { fetcher: async () => new Promise(() => {}) });
  const pending = pc.temperatures(); t.mock.timers.tick(1499); assert.equal(pc.temps.checkedAt, null);
  t.mock.timers.tick(1); const temps = await pending;
  assert.equal(temps.available, false); assert.equal(temps.checkedAt, state.at);
  assert.equal(pc.nextTempsAt, state.at + 10 * MINUTE);
});

test('Turbo sessions include overlapping completed and ongoing sessions, game names and range-specific loads', async t => {
  let sessions = [];
  const { pc, state } = await fixture(t, { sessions: () => sessions });
  const now = state.at;
  pc.data = [row(now - 2 * MINUTE, 20, 40, 85), row(now - MINUTE, 40, 60, 70)];
  sessions = [
    { since: now - 3 * MINUTE, until: null, games: ['Game A', { name: 'Game B' }] },
    { since: now - 2 * DAY, until: now - MINUTE, games: [{ name: 'Long game' }] },
    { since: now - 3 * DAY, until: now - 2 * DAY, games: ['Too old'] },
    { since: now + MINUTE, until: null, games: ['Future'] }
  ];
  const view = await pc.view({ range: '24h' });
  assert.equal(view.sessions.length, 2);
  assert.deepEqual(view.sessions[0].games, ['Game A', 'Game B']); assert.equal(view.sessions[0].end, null);
  assert.equal(view.sessions[0].summary.cpuAverage, 30); assert.equal(view.sessions[0].summary.gpuAverage, 50);
  assert.equal(view.sessions[0].summary.gpuTempPeak, 85);
  assert.equal((await pc.view({ range: '7d' })).sessions.length, 3);
});

test('alerts use inclusive thresholds, recent readings, stable IDs and performance links', async t => {
  const { pc, state } = await fixture(t); state.tree = temperatureTree(95, 90);
  pc.data = [row(state.at - 11 * MINUTE, 1, 1, 99), row(state.at - 10 * MINUTE, 1, 1, 85)];
  await pc.live();
  const alerts = pc.alerts();
  assert.equal(alerts.length, 3); assert.ok(alerts.every(a => a.level === 'warn' && a.link === '/pc/performance'));
  assert.match(alerts[0].detail, /85 °C/); assert.doesNotMatch(alerts[0].detail, /99/);
  assert.deepEqual(pc.alerts().map(a => a.id), alerts.map(a => a.id));
  pc.data = [row(state.at, 1, 1, 84.99)]; pc.temps.cpuTemp = 94.99; pc.temps.drives[0].wearUsed = 89.99;
  assert.deepEqual(pc.alerts(), []);
  pc.temps.cpuTemp = 100; pc.temps.checkedAt = state.at - 11 * MINUTE;
  assert.deepEqual(pc.alerts(), []);
});

test('process and range validation reject all unapproved names before calling the system', async t => {
  const { pc, state } = await fixture(t);
  for (const name of ['Myst', 'myst.exe', 'myst; Remove-Item', '', undefined, 'other']) {
    await assert.rejects(pc.processView({ name }), { status: 400 });
  }
  await assert.rejects(pc.processView({ name: 'myst', range: 'month' }), { status: 400 });
  await assert.rejects(pc.view({ range: 'month' }), { status: 400 });
  assert.equal(state.calls.length, 0);
});

test('start is idempotent, first sample is after 30 seconds then every 60, and stop flushes and clears timers', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const { pc, state } = await fixture(t); pc.start(); pc.start();
  t.mock.timers.tick(29999); assert.equal(state.calls.length, 0);
  state.at += 30000; state.busy += 15000; state.idle += 15000;
  t.mock.timers.tick(1); await pc.pending;
  assert.equal(pc.data.length, 1); assert.equal(pc.data[0][1], 50);
  state.at += MINUTE; t.mock.timers.tick(MINUTE); await pc.pending; assert.equal(pc.data.length, 2);
  await pc.stop();
  const count = state.calls.length; state.at += MINUTE; t.mock.timers.tick(MINUTE);
  assert.equal(state.calls.length, count); assert.equal(pc.started, false);
  assert.equal(JSON.parse(await fs.readFile(pc.file, 'utf8')).length, 2);
});

test('a full week of realistic compact samples stays well under 2 MB', async t => {
  const { pc, state } = await fixture(t);
  pc.data = Array.from({ length: 10080 }, (_, i) => row(state.at - (10079 - i) * MINUTE, 24.68, 31.22, 77.25, 1.24));
  await pc.save();
  assert.ok((await fs.stat(pc.file)).size < 1500000);
  // The same JSON save() writes, measured without a second large file on disk.
  const week = Array.from({ length: 10080 }, (_, i) => fullRow(state.at - (10079 - i) * MINUTE, { gpuHotSpot: 88.4, gpuMemoryTemp: 92.25, boardTemp: 52.5, memoryTemp: 47.75, driveTemp: 49.9, cpuPower: 120.43 }));
  assert.ok(Buffer.byteLength(JSON.stringify(week)) < 2000000);
});

test('weekly Myst timeline preserves a stopped minute inside a ten-minute bucket', async t => {
  const { pc, state } = await fixture(t), base = state.at;
  const stopped = row(base + MINUTE); stopped[10] = null; stopped[11] = null;
  pc.data = [row(base, 20, 30, 60, 1), stopped, row(base + 2 * MINUTE, 20, 30, 60, 4)];
  state.at += 2 * MINUTE;
  const view = await pc.processView({ name: 'myst', range: '7d' });
  const gap = view.points.find(p => p.at === base + MINUTE);
  assert.ok(gap); assert.equal(gap.cpuPercent, null); assert.equal(gap.memoryBytes, null);
  assert.deepEqual(view.points.filter(p => p.memoryBytes !== null).map(p => p.cpuPercent), [1, 4]);
  assert.equal(view.summary.cpuAverage, 2.5); assert.equal(view.summary.memoryAverage, 180 * MiB);
});
