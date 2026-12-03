'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { PCSpecs, summarize, cpuName, cpuFamily, gpuDriver, driveKind, driveSize, ratedSpeed, chipset } = require('../lib/pc-specs');

// The shape scripts/pc-specs.ps1 prints. The PC is made up.
const ssd850 = { media: 'SSD', name: 'Samsung SSD 860 EVO 500GB', bytes: 500107862016, health: 'Healthy', bus: 'SATA' };
const ssd970 = { media: 'SSD', name: 'Samsung SSD 980 PRO 2TB', bytes: 2000398934016, health: 'Healthy', bus: 'NVMe' };
const stick = { part: 'F4-3600C16-8GTZN', bytes: 8589934592, maker: 'G Skill Intl', type: 26, configured: 3200, speed: 2133, slot: 'BANK 0 Controller0-ChannelA', mv: 1200 };
const stickB = { ...stick, slot: 'BANK 1 Controller0-ChannelB' };
const usb = (vid, pid, name, reported, classes, media = [], extra = {}) => ({ vid, pid, name, reported, classes, media, gamepad: false, printer: false, ...extra });
const letter = (disk, drive, label, bytes) => ({ disk, drive, label, bytes });
const PRINTERS = [
  { port: 'Microsoft.Office.OneNote_16001.14326.22594.0_x64__8wekyb3d8bbwe_microsoft.onenoteim_S-1-5-21-1', default: false, name: 'OneNote for Windows 10', driver: 'Microsoft Software Printer Driver', network: false },
  { port: 'PORTPROMPT:', default: true, name: 'Microsoft Print to PDF', driver: 'Microsoft Print To PDF', network: false },
  { port: 'SHRFAX:', default: false, name: 'Fax', driver: 'Microsoft Shared Fax Driver', network: false }];
const DEVICES = [
  usb('0B05', '18F3', 'USB Composite Device', 'AURA LED Controller', ['HIDClass', 'USB', 'USBDevice']),
  usb('0B05', '1996', 'USB Composite Device', 'USB Audio', ['HIDClass', 'MEDIA', 'USB'], ['Realtek USB2.0 Audio']),
  usb('8087', '0032', 'Intel(R) Wireless Bluetooth(R)', '', ['Bluetooth']),
  usb('B58E', '9E84', 'USB Composite Device', 'Snowball Microphone', ['HIDClass', 'MEDIA', 'USB'], ['Snowball']),
  usb('9886', '0018', 'USB Composite Device', '', ['HIDClass', 'MEDIA', 'USB'], ['Astro MixAmp TR Game', 'Astro MixAmp TR Voice']),
  usb('046D', 'C539', 'G703 LIGHTSPEED', 'USB Receiver', ['HIDClass', 'Keyboard', 'Mouse', 'USB']),
  usb('1058', '25E2', 'USB Mass Storage Device', 'My Passport 25E2', ['USB']),
  usb('1B1C', '0C09', 'Corsair USBXp Driver', 'H115i v2', ['USB']),
  usb('3842', '2612', 'USB Composite Device', 'Z15 Gaming Keyboard', ['HIDClass', 'Keyboard', 'Mouse', 'USB'])];
const RAW = {
  computer: { ramVisible: 34161074176, name: 'TEST-PC', model: 'System Product Name', maker: 'ASUS', hypervisor: false },
  cpu: [{ threads: 12, name: 'Intel(R) Core(TM) i7-8700K CPU @ 3.70GHz', cores: 6, mhz: 3700, socket: 'LGA1151', l2: 1536, l3: 12288, vt: false }],
  memory: [stick, stick, stickB, stickB], memorySlots: 4,
  gpus: [{ vram: 8589934592, name: 'NVIDIA GeForce RTX 2070', driver: '32.0.15.6094', driverDate: '2026-10-18', maker: '1462' }],
  nvidia: [{ gen: '3', name: 'NVIDIA GeForce RTX 2070', width: '16', vbios: '90.06.18.40.aa', stockWatts: '185.00', cardGen: '4', watts: '216.00' }],
  board: { bios: '1802', biosDate: '2020-12-01', model: 'PRIME Z390-A', maker: 'ASUSTeK COMPUTER INC.', firmware: 'UEFI', secureBoot: 1 },
  tpm: ['Trusted Platform Module 2.0'],
  disks: [{ ...ssd850, id: '3' }, { ...ssd850, id: '4' }, { id: '7', media: 'HDD', name: 'WD My Passport 25E2', bytes: 5000947302400, health: 'Healthy', bus: 'USB' }, { ...ssd970, id: '0' },
    { id: '2', media: 'Unspecified', name: 'ST640LM001-1AB142', bytes: 640135028736, health: 'Healthy', bus: 'SATA' }, { ...ssd970, id: '1' },
    { id: '5', media: 'HDD', name: 'ST6000DM003-2CY186', bytes: 6001175126016, health: 'Healthy', bus: 'SATA' },
    { id: '6', media: 'Unspecified', name: 'ST1000DM010-2EP102', bytes: 1000204886016, health: 'Healthy', bus: 'SATA' }],
  letters: [letter('4', 'C:', 'OS', 498000000000), letter('3', 'D:', '', 100663296), letter('6', 'E:', 'Media', 1000000000000), letter('2', 'F:', 'System Reserved', 104853504),
    letter('5', 'G:', 'Games ', 6000000000000), letter('7', 'H:', 'Backup', 5000000000000), letter('3', 'I:', 'SSD ', 499000000000), letter('1', 'J:', 'Data 1', 2000000000000),
    letter('0', 'K:', 'Data 2', 2000000000000), letter('2', 'L:', 'New Volume', 639000000000)],
  os: { release: '25H2', revision: '1000', arch: '64-bit', name: 'Microsoft Windows 11 Pro', build: '26200', installed: '2025-03-01', systemDrive: 'C:' },
  power: 'Ultimate Performance', antivirus: [{ state: 397568, name: 'Windows Defender' }],
  network: [{ description: 'Intel(R) Ethernet Controller (2) I219-V', name: 'Ethernet', speed: '1 Gbps', up: true, index: 15 },
    { description: 'Intel(R) Wi-Fi 6 AX200 160MHz', name: 'Wi-Fi', speed: '0 bps', up: false, index: 14 }],
  ip: [{ dns: ['1.1.1.1', '1.0.0.1'], gateway: ['192.168.1.1'], address: ['192.168.1.20'], index: 15 }],
  printers: PRINTERS,
  devices: DEVICES, bluetooth: [], bluetoothAdapters: ['Intel(R) Wireless Bluetooth(R)'],
  audio: [{ name: 'NVIDIA High Definition Audio', id: 'HDAUDIO\\FUNC_01&VEN_10DE&DEV_0084&SUBSYS_14620001&REV_1001\\5&ABCDEF&0&0001' }],
  displays: [
    { vendor: 'ACR', name: 'Acer R240HY', hz: 60, width: 1920, maxHz: 60, height: 1080, primary: false, year: 2015, cmWide: 60, cmHigh: 34, link: 4 },
    { vendor: 'ACR', name: 'KG241Q', hz: 60, width: 1920, maxHz: 60, height: 1080, primary: false, year: 2016, cmWide: 60, cmHigh: 34, link: 4 },
    { vendor: 'ACR', name: 'X34 GS', hz: 144, width: 3440, maxHz: 144, height: 1440, primary: true, year: 2019, cmWide: 80, cmHigh: 33, link: 10 }],
  errors: []
};
const byId = cards => Object.fromEntries(cards.map(c => [c.id, c]));
const rows = card => card.items.map(i => [i.text, i.meta]);

test('a real reading becomes plain-words spec cards', () => {
  const { computer, cards } = summarize(RAW);
  const c = byId(cards);
  assert.equal(computer, 'TEST-PC');
  assert.deepEqual(cards.map(x => x.id), ['cpu', 'gpu', 'memory', 'board', 'storage', 'displays', 'mouse', 'keyboard', 'audio', 'cooling', 'network', 'windows']);
  assert.deepEqual([c.cpu.value, c.cpu.details], ['Intel Core i7-8700K', ['8th gen Intel Core · unlocked for overclocking', '6 cores · 12 threads', '3.7 GHz base clock',
    'LGA1151 socket · 1.5 MB L2 · 12 MB L3 cache', 'Virtualization (VT-x) off in the BIOS']]);
  assert.deepEqual([c.gpu.value, c.gpu.details], ['NVIDIA GeForce RTX 2070', ['Made by MSI', '8 GB video memory', 'Driver 560.94 (Oct 2026)',
    'PCIe 3.0 x16 · the card supports 4.0', 'Power limit 216 W (stock 185 W)', 'Card BIOS 90.06.18.40.AA']]);
  assert.deepEqual([c.memory.value, c.memory.details], ['32 GB DDR4', ['4 × 8 GB G.Skill', 'Model F4-3600C16-8GTZN', 'Dual channel · 4 of 4 slots used', 'Running at 3200 MT/s · 1.2 V']]);
  assert.match(c.memory.note.text, /Rated 3600 MT\/s/);
  assert.equal(c.memory.note.warn, true);
  assert.deepEqual([c.board.value, c.board.details], ['PRIME Z390-A', ['ASUS · Z390 chipset', 'BIOS 1802 (Dec 2020)', 'UEFI · Secure Boot on · TPM 2.0']]);
  assert.equal(c.storage.value, '17.6 TB in 8 drives');
  assert.deepEqual(c.storage.details, ['4 SSD, 3 hard drives, 1 USB']);
  // Each drive with its letters; the small boot partitions (D:, F:) are left out.
  assert.deepEqual(rows(c.storage), [
    ['Samsung SSD 980 PRO 2TB', ['NVMe SSD · 2 TB', 'J: Data 1']],
    ['Samsung SSD 980 PRO 2TB', ['NVMe SSD · 2 TB', 'K: Data 2']],
    ['Samsung SSD 860 EVO 500GB', ['SATA SSD · 500 GB', 'C: OS (Windows)']],
    ['Samsung SSD 860 EVO 500GB', ['SATA SSD · 500 GB', 'I: SSD']],
    ['ST6000DM003-2CY186', ['Hard drive · 6 TB', 'G: Games']],
    ['ST1000DM010-2EP102', ['Hard drive · 1 TB', 'E: Media']],
    ['ST640LM001-1AB142', ['Hard drive · 640 GB', 'L: New Volume']],
    ['WD My Passport 25E2', ['USB drive · 5 TB', 'H: Backup']]]);
  assert.equal(c.displays.value, '3 displays');
  assert.deepEqual(c.displays.items.map(i => [i.text, i.meta, Boolean(i.warn)]), [
    ['Acer X34 GS', ['3440 × 1440 · 144 Hz · main', '34-inch · DisplayPort · made 2019'], false],
    ['Acer R240HY', ['1920 × 1080 · 60 Hz', '27-inch · DVI · made 2015'], false],
    ['Acer KG241Q', ['1920 × 1080 · 60 Hz', '27-inch · DVI · made 2016'], false]]);
  assert.deepEqual([c.mouse.value, c.mouse.details, c.mouse.items], ['Logitech G703 LIGHTSPEED', ['Wireless · USB receiver'], undefined]);
  assert.deepEqual([c.keyboard.value, c.keyboard.details], ['EVGA Z15 Gaming Keyboard', ['Wired · USB']]);
  assert.equal(c.audio.value, '4 audio devices');
  assert.deepEqual(rows(c.audio), [
    ['Blue Snowball Microphone', 'Microphone · USB'],
    ['Astro MixAmp TR', 'Headset amp · USB'],
    ['Realtek USB2.0 Audio', 'Motherboard sound · built in'],
    ['NVIDIA High Definition Audio', 'Graphics card sound · HDMI or DisplayPort']]);
  assert.deepEqual([c.cooling.value, c.cooling.details, rows(c.cooling)], ['Corsair H115i v2', ['CPU liquid cooler'], [['ASUS AURA LED Controller', 'RGB lighting · built into the motherboard']]]);
  assert.deepEqual([c.network.value, c.network.details], ['Ethernet · 1 Gbps', ['Local IP 192.168.1.20 · router 192.168.1.1', 'DNS 1.1.1.1 (Cloudflare)']]);
  assert.deepEqual(rows(c.network), [
    ['Intel Ethernet Controller (2) I219-V', 'Ethernet · 1 Gbps'],
    ['Intel Wi-Fi 6 AX200 160MHz', 'Wi-Fi · not connected'],
    ['Intel Wireless Bluetooth', 'Bluetooth']]);
  assert.deepEqual([c.windows.value, c.windows.details], ['Windows 11 Pro', ['Version 25H2 · build 26200.1000', '64-bit · installed Mar 2025', 'PC name TEST-PC',
    'Ultimate Performance power plan', 'Antivirus: Windows Defender (on)']]);
  assert.equal(c.windows.note, undefined);
  assert.equal(c.other, undefined, 'hubs, the USB drive, the Bluetooth adapter and software printers are shown elsewhere or not at all');
});

test('printers, a UPS and a scanner are other devices; software printers and copies are left out', () => {
  const raw = { ...RAW, devices: [...DEVICES,
    usb('051D', '0002', 'American Power Conversion USB UPS', 'Back-UPS ES 700G FW:871.O4 .I', ['Battery', 'HIDClass', 'USB']),
    usb('04B8', '013A', 'USB Composite Device', 'Perfection V39', ['Image', 'USB']),
    usb('03F0', '2B17', 'USB Printing Support', 'OfficeJet Pro 9010', ['Image', 'USB'], [], { printer: true })],
  printers: [...PRINTERS,
    { name: 'HP OfficeJet Pro 9010 series', driver: 'HP OfficeJet Pro 9010 PCL-3', port: 'USB001', network: false, default: true },
    { name: 'HP OfficeJet Pro 9010 series (Copy 1)', driver: 'HP OfficeJet Pro 9010 PCL-3', port: 'USB001', network: false, default: false },
    { name: 'HP OfficeJet Pro 9010 series (Fax)', driver: 'HP OfficeJet Pro 9010 Fax', port: 'USB001', network: false, default: false },
    { name: 'Brother HL-L2350DW', driver: 'Brother Laser Type1 Class Driver', port: 'WSD-1d4c5e2f-0b3a-4b8e-9d61-1c2e3f4a5b6c', network: false, default: false },
    { name: '\\\\OFFICE-PC\\Canon TS3300', driver: 'Canon TS3300 series', port: 'Ne01:', network: true, default: false },
    { name: 'Adobe PDF', driver: 'Adobe PDF Converter', port: 'Documents\\*.pdf', network: false, default: false },
    { name: 'Brother HL-L2350DW (redirected 2)', driver: 'Remote Desktop Easy Print', port: 'TS001', network: false, default: false }] };
  const c = byId(summarize(raw).cards);
  assert.equal(c.other.value, '5 devices');
  assert.deepEqual(rows(c.other), [
    ['HP OfficeJet Pro 9010 series', 'Printer · USB · default'],
    ['Brother HL-L2350DW', 'Printer · network'],
    ['Canon TS3300', 'Printer · shared by another PC'],
    ['Epson Perfection V39', 'Scanner · USB'],
    ['APC Back-UPS ES 700G FW:871.O4 .I', 'Battery backup (UPS) · USB']]);
});

test('extra details from other PCs: AMD, older drivers, router DNS, antivirus off, legacy BIOS', () => {
  const raw = { ...RAW,
    computer: { ...RAW.computer, hypervisor: true },
    cpu: [{ name: 'AMD Ryzen 7 5800X3D 8-Core Processor', cores: 8, threads: 16, mhz: 3400, socket: 'AM4', l2: 4096, l3: 98304, vt: false }],
    nvidia: [{ ...RAW.nvidia[0], cardGen: '', watts: '320.00', stockWatts: '320.00', vbios: '[N/A]' }],
    board: { ...RAW.board, firmware: 'Legacy', secureBoot: undefined }, tpm: [],
    memory: [{ ...stick, mv: 0 }],
    ip: [{ ...RAW.ip[0], dns: ['192.168.1.1'] }],
    antivirus: [{ name: 'Windows Defender', state: 393472 }], power: undefined, os: { ...RAW.os, installed: '' } };
  const c = byId(summarize(raw).cards);
  assert.deepEqual(c.cpu.details, ['AMD Ryzen 5000 series · 3D V-Cache', '8 cores · 16 threads', '3.4 GHz base clock', 'AM4 socket · 4 MB L2 · 96 MB L3 cache', 'Virtualization (AMD-V) on'],
    'with Windows\' hypervisor running, virtualization is on even though the processor says off');
  assert.deepEqual(c.gpu.details.slice(3), ['PCIe 3.0 x16', 'Power limit 320 W']);
  assert.deepEqual(c.board.details.at(-1), 'Legacy BIOS mode');
  assert.equal(c.memory.details.at(-1), 'Running at 3200 MT/s');
  assert.deepEqual(c.network.details, ['Local IP 192.168.1.20 · router 192.168.1.1', 'DNS from the router']);
  assert.deepEqual(c.windows.details, ['Version 25H2 · build 26200.1000', '64-bit', 'PC name TEST-PC']);
  assert.deepEqual(c.windows.note, { warn: true, text: 'Windows reports Windows Defender as turned off.' });
  assert.deepEqual(['Intel(R) Core(TM) i7-8700K CPU @ 3.70GHz', 'Intel(R) Core(TM) i5-1135G7 @ 2.40GHz', 'Intel(R) Core(TM) i5-12400F', 'Intel(R) Core(TM) i9-14900KF',
    'Intel(R) Core(TM) Ultra 9 285K', 'AMD Ryzen 5 5600G with Radeon Graphics', 'AMD Ryzen Threadripper 3970X 32-Core Processor', 'Intel(R) Core(TM) i3-2100 CPU @ 3.10GHz',
    'AMD Ryzen AI 9 HX 370 w/ Radeon 890M', 'Intel(R) Xeon(R) W-2295 CPU @ 3.00GHz'].map(cpuFamily), [
    '8th gen Intel Core · unlocked for overclocking', '11th gen Intel Core', '12th gen Intel Core · no built-in graphics',
    '14th gen Intel Core · unlocked for overclocking · no built-in graphics', 'Intel Core Ultra series 2 · unlocked for overclocking',
    'AMD Ryzen 5000 series · built-in graphics', 'AMD Ryzen Threadripper 3000 series', '2nd gen Intel Core', '', '']);
});

test('devices: several mice, Bluetooth, controllers and names that say nothing', () => {
  const raw = { ...RAW, devices: [...DEVICES,
    usb('1532', '0084', 'USB Input Device', 'Razer DeathAdder V2', ['HIDClass', 'Mouse', 'USB']),
    usb('045E', '0B12', 'Xbox Controller', '', ['XnaComposite', 'USB']),
    usb('ABCD', '1234', 'USB Composite Device', 'USB Receiver', ['HIDClass', 'Mouse', 'USB'])],
  bluetooth: ['WH-1000XM4', 'MX Keys', 'Pixel 8'], audio: [] };
  const c = byId(summarize(raw).cards);
  assert.deepEqual([c.mouse.value, c.mouse.details], ['Logitech G703 LIGHTSPEED', ['Wireless · USB receiver']]);
  assert.deepEqual(rows(c.mouse), [['Razer DeathAdder V2', 'Wired · USB'], ['USB mouse', 'Wireless · USB receiver']]);
  assert.deepEqual(rows(c.keyboard), [['MX Keys', 'Bluetooth']]);
  assert.deepEqual(rows(c.audio).find(([text]) => text === 'WH-1000XM4'), ['WH-1000XM4', 'Headphones · Bluetooth']);
  assert.deepEqual(rows(c.other), [['Microsoft Xbox Controller', 'Game controller · USB'], ['Pixel 8', 'Bluetooth']]);
  const none = byId(summarize({ ...RAW, devices: [], audio: [] }).cards);
  assert.deepEqual([none.mouse.value, none.keyboard.value, none.audio, none.cooling], ['Not found', 'Not found', undefined, undefined]);
});

test('warnings: a display below its best refresh rate and an unhealthy drive', () => {
  const raw = { ...RAW, displays: [{ ...RAW.displays[2], hz: 60 }], disks: [{ ...ssd970, id: '9', health: 'Warning' }], memory: [{ ...stick, configured: 3600 }] };
  const c = byId(summarize(raw).cards);
  assert.deepEqual(c.displays.items, [{ text: 'Acer X34 GS', meta: ['3440 × 1440 · 60 Hz · main · can run at 144 Hz', '34-inch · DisplayPort · made 2019'], warn: true }]);
  assert.equal(c.displays.value, 'Acer X34 GS');
  assert.deepEqual(c.storage.items, [{ text: 'Samsung SSD 980 PRO 2TB', meta: ['NVMe SSD · 2 TB · Windows reports: Warning', 'No drive letter'], warn: true }]);
  assert.equal(c.memory.note, undefined, 'memory already at its rated speed has no note');
  assert.deepEqual(c.memory.details.slice(0, 3), ['8 GB G.Skill stick', 'Model F4-3600C16-8GTZN', 'Single channel · 1 of 4 slots used']);
});

test('missing parts show as not available instead of breaking the section', () => {
  const { cards } = summarize({ errors: ['cpu', 'gpu'] });
  assert.deepEqual(cards.map(c => c.id), ['cpu', 'gpu', 'memory', 'board', 'storage', 'displays', 'mouse', 'keyboard', 'network', 'windows']);
  for (const card of cards) assert.equal(card.value, 'Not available');
});

test('a reading from before devices were read still shows, and only connected adapters count as up', () => {
  const old = { ...RAW, network: [{ description: 'Intel(R) Ethernet Controller (2) I219-V', name: 'Ethernet', speed: '1 Gbps' }],
    disks: RAW.disks.map(({ id, ...d }) => d), cpu: RAW.cpu.map(({ l2, vt, ...c }) => c) };
  for (const key of ['devices', 'bluetooth', 'bluetoothAdapters', 'audio', 'letters', 'ip', 'nvidia', 'tpm', 'printers', 'antivirus', 'power']) delete old[key];
  const c = byId(summarize(old).cards);
  assert.equal(c.mouse.value, 'Not available');
  assert.deepEqual([c.network.value, c.network.details, rows(c.network)], ['Ethernet · 1 Gbps', [], [['Intel Ethernet Controller (2) I219-V', 'Ethernet · 1 Gbps']]]);
  assert.deepEqual(c.cpu.details, ['8th gen Intel Core · unlocked for overclocking', '6 cores · 12 threads', '3.7 GHz base clock', 'LGA1151 socket · 12 MB L3 cache']);
  // Without drive letters, identical drives are grouped as before.
  assert.deepEqual(rows(c.storage).slice(0, 2), [['2 × Samsung SSD 980 PRO 2TB', 'NVMe SSD · 2 TB each'], ['2 × Samsung SSD 860 EVO 500GB', 'SATA SSD · 500 GB each']]);
  assert.equal(c.gpu.details.length, 3);
});

test('names, drivers and sizes', () => {
  assert.equal(cpuName('AMD Ryzen 9 5900X 12-Core Processor'), 'AMD Ryzen 9 5900X');
  assert.equal(cpuName('12th Gen Intel(R) Core(TM) i7-12700K'), '12th Gen Intel Core i7-12700K');
  assert.equal(gpuDriver('NVIDIA GeForce RTX 2070', '32.0.15.6094'), '560.94');
  assert.equal(gpuDriver('AMD Radeon RX 6800', '31.0.21001.45002'), '31.0.21001.45002');
  assert.equal(driveKind({ name: 'ST2000DM008-2FR102', media: 'Unspecified', bus: 'SATA' }), 'Hard drive');
  assert.equal(driveKind({ name: 'Mystery', media: 'Unspecified', bus: 'RAID' }), 'Drive');
  assert.equal(driveSize(256060514304), '256 GB');
  assert.equal(driveSize(4000787030016), '4 TB');
  assert.equal(ratedSpeed('F4-3200C16-16GVK'), 3200);
  assert.equal(ratedSpeed('CMK16GX4M2B3200C16'), null);
  assert.deepEqual(['PRIME Z390-A', 'MAG B660M MORTAR WIFI', 'X670E AORUS MASTER', 'ROG STRIX B550-I GAMING', 'System Product Name', '0X8DXD'].map(chipset),
    ['Z390', 'B660', 'X670E', 'B550', '', '']);
});

async function tempDir(t) {
  const base = path.join(__dirname, '..', '.test-tmp');
  await fs.mkdir(base, { recursive: true });
  const dir = await fs.mkdtemp(path.join(base, 'specs-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return dir;
}

test('one reading is shared, saved, and reused until it is 6 hours old or refreshed', async t => {
  const dir = await tempDir(t);
  let now = 1_000_000, runs = 0;
  const run = async (file, args) => { runs++; assert.match(args.at(-1), /pc-specs\.ps1$/); return { code: 0, stdout: '﻿' + JSON.stringify(RAW), stderr: '' }; };
  const specs = new PCSpecs({ dataDir: dir, run, now: () => now });
  const [a, b] = await Promise.all([specs.view(), specs.view()]);
  assert.equal(runs, 1, 'parallel requests share one PowerShell run');
  assert.equal(a.at, now);
  assert.deepEqual(a, b);
  now += 5000; await specs.view({ refresh: true });
  assert.equal(runs, 1, 'Refresh right after a reading reuses it');
  now += 60000; await specs.view({ refresh: true });
  assert.equal(runs, 2);
  now += 3600000; await specs.view();
  assert.equal(runs, 2, 'an hour-old reading is still used');

  const saved = JSON.parse(await fs.readFile(path.join(dir, 'pc-specs.json'), 'utf8'));
  assert.equal(saved.raw.computer.name, 'TEST-PC');
  const restarted = new PCSpecs({ dataDir: dir, run, now: () => now });
  assert.equal((await restarted.view()).computer, 'TEST-PC');
  assert.equal(runs, 2, 'a panel restart uses the saved reading');
  now += 6 * 3600000; await restarted.view();
  assert.equal(runs, 3, 'a 6-hour-old reading is read again');

  // A reading saved before the script read devices is shown, but read again at once.
  await fs.writeFile(path.join(dir, 'pc-specs.json'), JSON.stringify({ at: now, raw: RAW }));
  now += 60000;
  const upgraded = new PCSpecs({ dataDir: dir, run, now: () => now });
  await upgraded.view();
  assert.equal(runs, 4, 'an older kind of reading is read again');
  assert.equal(JSON.parse(await fs.readFile(path.join(dir, 'pc-specs.json'), 'utf8')).v, 3);
});

test('a failed read keeps the last good reading, or reports why there is none', async t => {
  const dir = await tempDir(t);
  let now = 0, fail = true, runs = 0;
  const run = async () => { runs++; return fail ? { code: 1, stdout: '', stderr: 'boom' } : { code: 0, stdout: JSON.stringify(RAW), stderr: '' }; };
  const specs = new PCSpecs({ dataDir: dir, run, now: () => now });
  await assert.rejects(specs.view(), error => error.status === 503 && /did not return the PC specs/.test(error.message));
  now += 5000;
  await assert.rejects(specs.view({ refresh: true }), /did not return the PC specs/);
  assert.equal(runs, 1, 'a failed read is not retried within 10 seconds');
  fail = false; now += 20000;
  assert.equal((await specs.view()).stale, undefined);
  fail = true; now += 20000;
  const view = await specs.view({ refresh: true });
  assert.equal(view.computer, 'TEST-PC');
  assert.match(view.stale, /did not return/);
});

test('a mostly empty reading never replaces a complete one, and is read again after 5 minutes', async t => {
  const dir = await tempDir(t), empty = { power: 'Balanced', errors: ['cpu', 'memory', 'gpu', 'board'] };
  let now = 1_000_000, raw = empty, runs = 0;
  const specs = new PCSpecs({ dataDir: dir, now: () => now, run: async () => { runs++; return { code: 0, stdout: JSON.stringify(raw), stderr: '' }; } });
  assert.equal((await specs.view()).partial.length, 4);
  now += 60000; await specs.view();
  assert.equal(runs, 1);
  raw = RAW; now += 5 * 60000;
  assert.equal((await specs.view()).computer, 'TEST-PC');
  raw = empty; now += 60000;
  const view = await specs.view({ refresh: true });
  assert.equal(view.computer, 'TEST-PC');
  assert.match(view.stale, /last complete reading/);
  assert.equal(runs, 3);
});

test('the specs route is served from the panel', async t => {
  const { createServer } = require('../server');
  const dir = await tempDir(t);
  const calls = [];
  const pcSpecs = { view: async options => { calls.push(options); return { at: 1, ...summarize(RAW) }; } };
  const config = { base: dir, workspaces: [], services: [], logs: [], projects: [], places: [] };
  const app = await createServer({ addons: [], config, dataDir: path.join(dir, 'data'), pcSpecs });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { app.server.close(resolve); app.server.closeAllConnections(); }));
  const origin = `http://127.0.0.1:${app.server.address().port}`;
  const body = await (await fetch(`${origin}/api/pc/specs`)).json();
  assert.equal(body.cards.length, 12);
  await fetch(`${origin}/api/pc/specs?refresh=1`);
  assert.deepEqual(calls, [{ refresh: false }, { refresh: true }]);
  assert.equal((await fetch(`${origin}/charts.js`)).status, 200);
});
