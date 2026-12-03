'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { PCStability, codeHex, driverGroup } = require('../lib/pc-stability');

async function tempDir(t) {
  const base = path.join(__dirname, '..', '.test-tmp');
  await fs.mkdir(base, { recursive: true });
  const dir = await fs.mkdtemp(path.join(base, 'pc-stability-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return dir;
}
const now = Date.parse('2026-11-04T12:00:00Z');
const when = days => new Date(now - days * 86400000).toISOString();
function fixture() {
  return {
    system: [
      { at: when(4), id: 41, provider: 'Microsoft-Windows-Kernel-Power', bugcheckCode: 268435582, message: '' },
      { at: when(4), id: 1001, provider: 'Microsoft-Windows-WER-SystemErrorReporting', message: 'The bugcheck was: 0x1000007E' },
      { at: when(3), id: 41, provider: 'Microsoft-Windows-Kernel-Power', bugcheckCode: 0, message: '' },
      { at: when(3), id: 41, provider: 'Microsoft-Windows-Hyper-V-Hypervisor', bugcheckCode: 0, message: '' },
      { at: when(3), id: 6008, provider: 'EventLog', bugcheckCode: 0, message: 'unexpected shutdown' },
      { at: when(5), id: 41, provider: 'Microsoft-Windows-Kernel-Power', bugcheckCode: 313, message: '' },
      { at: when(5), id: 1001, provider: 'Microsoft-Windows-WER-SystemErrorReporting', message: 'The bugcheck was: 0x00000139' }
    ],
    whea: [
      { at: when(5), id: 19, provider: 'Microsoft-Windows-WHEA-Logger', message: 'Reported by component: Processor Core\r\nError Type: Internal parity error', level: 'Information' },
      { at: when(1), id: 18, provider: 'Microsoft-Windows-WHEA-Logger', message: 'Reported by component: Memory\r\nError Type: Uncorrected error', level: 'Error' }
    ],
    apps: [
      { at: when(2), id: 1000, provider: 'Application Error', app: 'sample.exe' },
      { at: when(1), id: 1002, provider: 'Application Hang', app: 'sample.exe' },
      { at: when(2), id: 1000, provider: 'Codex sandbox service', app: 'irrelevant.exe' },
      { at: when(45), id: 1000, provider: 'Application Error', app: 'sample.exe' }
    ],
    memory: [{ at: when(7), id: 1101, message: 'The memory test passed.' }],
    security: {
      defender: { AMServiceEnabled: true, AntivirusEnabled: true, RealTimeProtectionEnabled: false, AntivirusSignatureAge: 9, AntivirusSignatureLastUpdated: when(9), QuickScanEndTime: when(2), FullScanEndTime: null, IsTamperProtected: true },
      firewall: [{ name: 'Public', enabled: false }, { name: 'Private', enabled: true }]
    }
  };
}
function fakePowerShell(readings, devices = { drivers: [], bluetooth: [] }) {
  return async script => {
    if (script.includes('Get-CimInstance Win32_PnPSignedDriver')) return { code: 0, stdout: JSON.stringify(devices), stderr: '' };
    if (script.includes('Microsoft-Windows-Kernel-Power')) return { code: 0, stdout: JSON.stringify(readings.system), stderr: '' };
    if (script.includes("'Microsoft-Windows-WHEA-Logger','WHEA-Logger'")) return { code: 0, stdout: JSON.stringify(readings.whea), stderr: '' };
    if (script.includes("name='Application Error'")) return { code: 0, stdout: JSON.stringify(readings.apps), stderr: '' };
    if (script.includes("Microsoft-Windows-MemoryDiagnostics-Results")) return { code: 0, stdout: JSON.stringify(readings.memory), stderr: '' };
    if (script.includes('Get-MpComputerStatus')) return { code: 0, stdout: JSON.stringify(readings.security), stderr: '' };
    throw new Error('Unexpected PowerShell script');
  };
}

test('stability reading filters providers, counts paired stop records once and builds the requested range', async t => {
  const dir = await tempDir(t), readings = fixture();
  const pc = new PCStability({ dataDir: dir, now: () => now, powershell: fakePowerShell(readings) });
  const result = await pc.view({ refresh: true, days: 30 });
  assert.equal(result.bluescreens.length, 2);
  assert.equal(result.bluescreens[0].code, '0x1000007E');
  assert.equal(result.bluescreens[0].name, 'SYSTEM_THREAD_EXCEPTION_NOT_HANDLED');
  assert.equal(result.bluescreens[1].name, 'KERNEL_SECURITY_CHECK_FAILURE');
  assert.equal(result.suddenShutdowns.length, 1);
  assert.equal(result.hardwareErrors.length, 2);
  assert.equal(result.hardwareErrors.find(e => e.corrected).component, 'Processor Core');
  assert.equal(result.appCrashes.length, 1);
  assert.deepEqual([result.appCrashes[0].crashes, result.appCrashes[0].hangs], [1, 1]);
  assert.equal(result.memoryTests[0].passed, true);
  assert.match(result.verdict.text, /different stop codes.*memory or processor stability.*XMP.*driver/i);
  const short = await pc.view({ days: 30 });
  assert.equal(short.days, 30);
  assert.equal(short.appCrashes[0].crashes, 1);
  const long = await pc.view({ days: 90 });
  assert.equal(long.appCrashes[0].crashes, 2);
  const persisted = JSON.parse(await fs.readFile(path.join(dir, 'pc-stability.json'), 'utf8'));
  assert.ok(persisted.reading);
});

test('security status, alerts, stable alert ids, and WER stop-code parsing', async t => {
  const dir = await tempDir(t), pc = new PCStability({ dataDir: dir, now: () => now, powershell: fakePowerShell(fixture()) });
  await pc.view({ refresh: true });
  const alerts = pc.alerts();
  assert.ok(alerts.some(a => a.id.startsWith('bsod:') && a.level === 'error'));
  assert.ok(alerts.some(a => a.id.startsWith('power-loss:') && a.level === 'warn'));
  assert.ok(alerts.some(a => a.id.startsWith('hardware-corrected:') && a.level === 'info'));
  assert.ok(alerts.some(a => a.id === 'security:realtime-off'));
  assert.ok(alerts.some(a => a.id === 'security:signatures-old'));
  assert.ok(alerts.some(a => a.id === 'firewall:Public'));
  assert.deepEqual(pc.alerts().map(a => a.id), alerts.map(a => a.id));
  assert.equal(codeHex(268435582), '0x1000007E');
});

test('nearby same-code crashes are preserved and cross-source reports are paired only once', () => {
  const pc = Object.create(PCStability.prototype);
  const at = minutes => new Date(now - minutes * 60000).toISOString();
  const kernel = minutes => ({ at: at(minutes), id: 41, provider: 'Microsoft-Windows-Kernel-Power', bugcheckCode: 209 });
  const report = minutes => ({ at: at(minutes), id: 1001, provider: 'Microsoft-Windows-WER-SystemErrorReporting', message: 'The bugcheck was: 0x000000d1' });
  const twoKernels = [kernel(5), kernel(10)];
  assert.equal(pc.makeBluescreens(twoKernels).length, 2);
  assert.equal(pc.makeBluescreens([report(4.9), ...twoKernels, report(9.9)]).length, 2);
  assert.equal(pc.makeBluescreens([kernel(5), report(4.9), report(9.9)]).length, 2);
  assert.equal(pc.makeBluescreens([report(4.9), report(9.9)]).length, 2);
  assert.equal(pc.makeBluescreens([kernel(5), { ...report(4.9), message: 'The bugcheck was: 0x00000139' }]).length, 2);
  assert.equal(pc.makeBluescreens([kernel(5), report(30)]).length, 2);
  assert.deepEqual(pc.makeBluescreens([
    { ...kernel(5), at: null }, { ...report(5), at: 'invalid' },
    { ...kernel(5), bugcheckCode: undefined }, { ...report(5), message: 'No stop code available' }
  ]), []);
});

test('first read summarizes historical activity; later new events are recorded individually', async t => {
  const dir = await tempDir(t), readings = fixture(), events = [];
  const pc = new PCStability({ dataDir: dir, now: () => now, powershell: fakePowerShell(readings), activity: { record: e => events.push(e) } });
  await pc.view({ refresh: true });
  assert.equal(events.length, 1);
  assert.match(events[0].text, /found 5 earlier/);
  readings.system.push({ at: when(0), id: 41, provider: 'Microsoft-Windows-Kernel-Power', bugcheckCode: 0, message: '' });
  await pc.view({ refresh: true });
  assert.equal(events.length, 2);
  assert.match(events[1].text, /shut off without warning/);
});

test('security command failure is reported without hiding other sources', async t => {
  const dir = await tempDir(t), readings = fixture();
  const ps = async script => {
    if (script.includes('Get-MpComputerStatus')) return { code: 1, stdout: '', stderr: 'not available' };
    return fakePowerShell(readings)(script);
  };
  const pc = new PCStability({ dataDir: dir, now: () => now, powershell: ps });
  const result = await pc.view({ refresh: true });
  assert.equal(result.bluescreens.length, 2);
  assert.match(result.errors.security, /did not return Windows Security/);
  assert.equal(result.security.note, 'Windows Security is not your active antivirus');
});

test('device scan deduplicates drivers, treats generic dates as placeholders and handles Bluetooth battery levels', async t => {
  const dir = await tempDir(t);
  const devices = { drivers: [
    { device: 'Intel Chipset', provider: 'Intel', version: '1.0', date: '1968-07-17T00:00:00Z', class: 'SYSTEM' },
    { device: 'Intel Chipset', provider: 'Intel', version: '1.0', date: '1968-07-17T00:00:00Z', class: 'SYSTEM' },
    { device: 'Network card', provider: 'Maker', version: '2.0', date: '2020-01-01T00:00:00Z', class: 'NET' },
    { device: 'Sound', provider: 'Maker', version: '3.0', date: '2022-01-01T00:00:00Z', class: 'MEDIA' }
  ], bluetooth: [{ device: 'Headset', battery: 62 }] };
  const pc = new PCStability({ dataDir: dir, now: () => now, powershell: fakePowerShell(fixture(), devices) });
  const result = await pc.devices({ refresh: true });
  assert.equal(result.drivers.length, 3);
  assert.equal(result.drivers[0].date, 'Windows/Intel generic date');
  assert.equal(result.drivers[0].old, false);
  assert.equal(result.drivers.find(d => d.group === 'Network').old, true);
  assert.equal(result.drivers.find(d => d.group === 'Sound').old, true);
  assert.deepEqual(result.bluetooth, [{ device: 'Headset', battery: 62 }]);
  assert.equal(driverGroup({ class: 'SCSIADAPTER' }), 'Storage controllers');
});

test('device scan represents no connected Bluetooth devices cleanly and validates input', async t => {
  const dir = await tempDir(t), pc = new PCStability({ dataDir: dir, now: () => now, powershell: fakePowerShell(fixture()) });
  assert.deepEqual((await pc.devices()).bluetooth, []);
  await assert.rejects(() => pc.view({ days: 14 }), error => error.status === 400);
});

test('Bluetooth batteries preserve missing values while retaining a real zero-percent reading', async t => {
  const dir = await tempDir(t);
  const values = [null, undefined, '', '  ', 0, '0', 62, '75', -1, 101, 'unknown'];
  const devices = { drivers: [], bluetooth: values.map((battery, index) => ({ device: `Device ${index}`, battery })) };
  const pc = new PCStability({ dataDir: dir, now: () => now, powershell: fakePowerShell(fixture(), devices) });
  assert.deepEqual((await pc.devices()).bluetooth.map(d => d.battery), [null, null, null, null, 0, 0, 62, 75, null, null, null]);
});

test('empty source output is isolated and missing device command output is an explicit error', async t => {
  const dir = await tempDir(t), good = fakePowerShell(fixture());
  const ps = async script => script.includes("name='Application Error'") ? { code: 1, stdout: ' ', stderr: 'event source unavailable' }
    : script.includes('Get-CimInstance Win32_PnPSignedDriver') ? { code: 1, stdout: '', stderr: 'cmdlet missing' } : good(script);
  const pc = new PCStability({ dataDir: dir, now: () => now, powershell: ps });
  const result = await pc.view({ refresh: true });
  assert.equal(result.bluescreens.length, 2);
  assert.match(result.errors.applications, /did not return application events/);
  await assert.rejects(() => pc.devices({ refresh: true }), error => error.status === 502);
});
