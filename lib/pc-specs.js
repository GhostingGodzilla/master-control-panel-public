'use strict';
// "Your PC" on the Overview: a plain-words hardware summary. scripts/pc-specs.ps1 reads it from Windows
// (read-only, about 15 seconds). Specs barely change, so a reading is kept for 6 hours, also across panel
// restarts (.mcp-data/pc-specs.json); Refresh reads again. Only the raw reading is saved, so the cards
// below always follow the current wording.
const fs = require('node:fs/promises');
const path = require('node:path');
const win = require('./winproc');
const MAX_AGE = 6 * 3600000;
const MIN_REFRESH = 10000;
const RETRY_PARTIAL = 5 * 60000;   // a reading with most parts missing is read again sooner
const failures = saved => saved?.v === VERSION ? list(saved.raw.errors).length : Infinity;
// Bumped when the script reads more: an older saved reading is read again on the next view (and still
// shown if that read fails).
const VERSION = 3;
const GIB = 1024 ** 3;
// SMBIOS memory type codes (Win32_PhysicalMemory.SMBIOSMemoryType).
const MEMORY_TYPES = { 20: 'DDR', 21: 'DDR2', 24: 'DDR3', 26: 'DDR4', 29: 'LPDDR3', 30: 'LPDDR4', 34: 'DDR5', 35: 'LPDDR5' };
// Monitor EDID vendor codes.
const VENDORS = { ACR: 'Acer', AOC: 'AOC', AUS: 'ASUS', BNQ: 'BenQ', DEL: 'Dell', GBT: 'Gigabyte', GSM: 'LG', HWP: 'HP', LEN: 'Lenovo', MSI: 'MSI', PHL: 'Philips', SAM: 'Samsung', SNY: 'Sony', VSC: 'ViewSonic' };
// How a monitor is connected (WmiMonitorConnectionParams.VideoOutputTechnology).
const LINKS = { 0: 'VGA', 4: 'DVI', 5: 'HDMI', 6: 'built-in screen', 10: 'DisplayPort', 11: 'built-in screen', 15: 'wireless (Miracast)', 2147483648: 'built-in screen' };
// Graphics card makers by PCI subsystem vendor (the last four digits of SUBSYS_48973842).
const CARD_MAKERS = { 1043: 'ASUS', 1462: 'MSI', 1458: 'Gigabyte', 3842: 'EVGA', '19DA': 'Zotac', 1569: 'Palit', '10B0': 'Gainward', '1B4C': 'Galax', '196E': 'PNY', '10DE': 'NVIDIA', '1DA2': 'Sapphire', '148C': 'PowerColor', 1682: 'XFX', 1849: 'ASRock', 7377: 'Colorful', 1028: 'Dell', '103C': 'HP', '17AA': 'Lenovo', 1002: 'AMD', 8086: 'Intel' };
// Brands by USB vendor ID (the VID in USB\VID_046D&PID_C539).
const USB_BRANDS = { '046D': 'Logitech', 3842: 'EVGA', B58E: 'Blue', 9886: 'Astro', '1B1C': 'Corsair', '0B05': 'ASUS', 1532: 'Razer', 1038: 'SteelSeries', '0951': 'HyperX', '03F0': 'HP',
  '045E': 'Microsoft', '054C': 'Sony', '057E': 'Nintendo', '28DE': 'Valve', '1E7D': 'ROCCAT', 3434: 'Keychron', '31E3': 'Wooting', 2516: 'Cooler Master', 1395: 'EPOS', '0B0E': 'Jabra',
  '046A': 'Cherry', 1058: 'WD', '0781': 'SanDisk', '0BC2': 'Seagate', '05AC': 'Apple', '04E8': 'Samsung', '0FD9': 'Elgato', 2833: 'Meta', '0BB4': 'HTC', '1E71': 'NZXT', 2433: 'Asetek',
  '0738': 'Mad Catz', '0E6F': 'PDP', '24C6': 'PowerA', '2DC8': '8BitDo', '044F': 'Thrustmaster', '0EB7': 'Fanatec', 1462: 'MSI', '26CE': 'ASRock', '17EF': 'Lenovo', '413C': 'Dell',
  '19F7': 'RODE', 1235: 'Focusrite', '0F0D': 'HORI', 8087: 'Intel', '0BDA': 'Realtek', 2357: 'TP-Link', '0846': 'NETGEAR', 1050: 'Yubico',
  '051D': 'APC', '0764': 'CyberPower', '0463': 'Eaton', '04B8': 'Epson', '04A9': 'Canon', '04F9': 'Brother' };
// Well-known public DNS services.
const DNS = { '1.1.1.1': 'Cloudflare', '1.0.0.1': 'Cloudflare', '1.1.1.2': 'Cloudflare', '1.0.0.2': 'Cloudflare', '1.1.1.3': 'Cloudflare', '1.0.0.3': 'Cloudflare',
  '8.8.8.8': 'Google', '8.8.4.4': 'Google', '9.9.9.9': 'Quad9', '149.112.112.112': 'Quad9', '208.67.222.222': 'OpenDNS', '208.67.220.220': 'OpenDNS', '94.140.14.14': 'AdGuard', '94.140.15.15': 'AdGuard' };
// Printers Windows and apps add that only make files: Print to PDF, XPS, OneNote, Fax, Snagit...
const SOFTWARE_PRINTER = /PDF|XPS|OneNote|\bFax\b|Snagit|send to|print to|document writer|image writer/i;
const MAKERS = [[/^ASUSTeK/i, 'ASUS'], [/^Micro-Star/i, 'MSI'], [/^Gigabyte/i, 'Gigabyte'], [/^ASRock/i, 'ASRock'], [/^G\.?\s?Skill/i, 'G.Skill'], [/^Hewlett/i, 'HP'], [/^Dell/i, 'Dell'], [/^Lenovo/i, 'Lenovo']];
const BOARD_BRANDS = /^(ASUS|MSI|Gigabyte|ASRock|Biostar|EVGA|NZXT)\b/i;
const DRIVE_ORDER = ['NVMe SSD', 'SATA SSD', 'SSD', 'Hard drive', 'USB drive', 'Drive'];
// Names Windows gives any device of a kind; they say nothing about the model.
const GENERIC = /^(usb (composite|input|mass storage)( device)?|usb (audio|receiver)( device| 2\.0)?|usb device|generic\b.*|hid[- ]compliant\b.*|unknown usb device.*|.*\bhub\b.*)$/i;
const FALLBACK = { mouse: 'Mouse', keyboard: 'Keyboard', audio: 'Sound device', webcam: 'Webcam', controller: 'Game controller', cooling: 'Cooler', lighting: 'Lighting controller', ups: 'UPS', scanner: 'Scanner' };

const list = value => Array.isArray(value) ? value : value ? [value] : [];
const tidy = text => String(text ?? '').replace(/\((?:R|TM|C)\)/gi, '').replace(/\s+/g, ' ').trim();
const maker = text => { const t = tidy(text); return MAKERS.find(([pattern]) => pattern.test(t))?.[1] || t; };
const count = (n, word, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;
const startsWith = (text, word) => text.toLowerCase().startsWith(word.toLowerCase());
const num = value => { const n = parseFloat(value); return Number.isFinite(n) ? n : 0; };
const ordinal = n => `${n}${n % 100 >= 11 && n % 100 <= 13 ? 'th' : { 1: 'st', 2: 'nd', 3: 'rd' }[n % 10] || 'th'}`;
const kb = n => n >= 1024 ? `${Number((n / 1024).toFixed(1))} MB` : `${n} KB`;
function gib(bytes) { const n = bytes / GIB; return `${n >= 10 ? Math.round(n) : Math.round(n * 10) / 10} GB`; }
// Drives are sold in decimal units, so a "2TB" SSD shows as 2 TB rather than 1.8.
function driveSize(bytes) { return bytes >= 1e12 ? `${Number((bytes / 1e12).toFixed(1))} TB` : `${Math.round(bytes / 1e9)} GB`; }
function cpuName(name) {
  return tidy(name).replace(/\s+CPU\s*@.*$/i, '').replace(/\s*@\s*[\d.]+\s*GHz$/i, '').replace(/\s+\d+-Core Processor$/i, '').replace(/\s+Processor$/i, '').trim();
}
// What the model number tells: an i7-8700K is an 8th gen Core that can be overclocked, a Ryzen 7 5800X3D a
// Ryzen 5000 with extra (3D V-Cache) cache.
function cpuFamily(name) {
  const n = cpuName(name);
  let m = /\bCore\s+Ultra\s+[3579]\s+(\d)\d{2}([A-Z]*)\b/i.exec(n);
  if (m) return [`Intel Core Ultra series ${m[1]}`, /^K/i.test(m[2]) && 'unlocked for overclocking', /F/i.test(m[2]) && 'no built-in graphics'].filter(Boolean).join(' · ');
  // Four digits are 2nd to 9th gen (i7-8700K), or 10th to 13th gen laptop chips (i7-1165G7); five digits are 10th gen on.
  m = /\bi[3579]-(\d{4,5})([A-Z][A-Z\d]*)?\b/i.exec(n);
  if (m) {
    const gen = Number(m[1].length === 5 || m[1][0] === '1' ? m[1].slice(0, 2) : m[1][0]), suffix = m[2] || '';
    return [`${ordinal(gen)} gen Intel Core`, /^K/i.test(suffix) && 'unlocked for overclocking', /F/i.test(suffix) && 'no built-in graphics'].filter(Boolean).join(' · ');
  }
  m = /\bRyzen\s+(Threadripper\s+(?:PRO\s+)?)?(?:[3579]\s+)?(\d)\d{3}([A-Z0-9]*)\b/i.exec(n);
  if (m) return [`AMD Ryzen ${m[1] ? 'Threadripper ' : ''}${m[2]}000 series`, /X3D/i.test(m[3]) && '3D V-Cache', /G/i.test(m[3]) && 'built-in graphics'].filter(Boolean).join(' · ');
  return '';
}
// NVIDIA's own driver number is the last five digits of the Windows one: 32.0.16.2101 -> 621.01.
function gpuDriver(name, version) {
  const digits = String(version || '').replace(/\D/g, '');
  if (/nvidia/i.test(name) && digits.length >= 5) { const v = digits.slice(-5); return `${v.slice(0, 3)}.${v.slice(3)}`; }
  return String(version || '');
}
function driveKind(d) {
  const bus = String(d.bus || ''), media = String(d.media || ''), name = String(d.name || '');
  if (bus === 'USB') return 'USB drive';
  if (bus === 'NVMe') return 'NVMe SSD';
  if (media === 'SSD' || /\bSSD\b/i.test(name)) return bus === 'SATA' ? 'SATA SSD' : 'SSD';
  if (media === 'HDD' || /^(WDC|WD\d|ST\d|HGST|Hitachi|TOSHIBA|Seagate)/i.test(name)) return 'Hard drive';
  return 'Drive';
}
// G.Skill part numbers carry the rated (XMP) speed: F4-3600C16-8GTZN is DDR4-3600.
function ratedSpeed(part) { const m = /^F[45]-(\d{4})C\d/i.exec(String(part || '')); return m ? Number(m[1]) : null; }
// The chipset is part of a desktop board's name: PRIME Z390-A, B660M MORTAR, X670E HERO.
function chipset(board) { const m = /(?:^|[\s-])([ABHQXZ]\d{3}E?)(?:M|I)?(?![\dA-Z])/i.exec(String(board || '')); return m ? m[1].toUpperCase() : ''; }
function monthYear(date) {
  const m = /^(\d{4})-(\d{2})/.exec(String(date || ''));
  return m ? new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, 1)).toLocaleDateString('en-US', { month: 'short', year: 'numeric', timeZone: 'UTC' }) : '';
}
const missing = (id, label) => ({ id, label, value: 'Not available', details: ['Windows did not report this. Try Refresh.'] });

function cpuCard(raw) {
  const cpus = list(raw.cpu).filter(c => c?.name);
  if (!cpus.length) return missing('cpu', 'Processor');
  const c = cpus[0], cores = cpus.reduce((n, x) => n + (x.cores || 0), 0), threads = cpus.reduce((n, x) => n + (x.threads || 0), 0);
  const details = [cpuFamily(c.name), [cores && count(cores, 'core'), threads && count(threads, 'thread')].filter(Boolean).join(' · ')];
  if (c.mhz) details.push(`${(c.mhz / 1000).toFixed(1)} GHz base clock`);
  const socket = /^(LGA|FCLGA|AM\d|sTR|sWRX|TR\d|SP\d|FM\d|Socket)/i.test(tidy(c.socket)) ? tidy(c.socket) : '';
  details.push([socket && `${socket} socket`, c.l2 > 0 && `${kb(c.l2)} L2`, c.l3 > 0 && `${kb(c.l3)} L3 cache`].filter(Boolean).join(' · '));
  // Virtualization is what WSL 2, Docker, Windows Sandbox and virtual machines need. While Windows' own hypervisor
  // runs, the processor reports it as off, so a running hypervisor counts as on.
  if (typeof c.vt === 'boolean') {
    const tech = /\bAMD\b/i.test(c.name) ? 'AMD-V' : 'VT-x';
    details.push(c.vt || raw.computer?.hypervisor ? `Virtualization (${tech}) on` : `Virtualization (${tech}) off in the BIOS`);
  }
  if (cpus.length > 1) details.push(`${cpus.length} processors`);
  return { id: 'cpu', label: 'Processor', value: cpuName(c.name), details: details.filter(Boolean) };
}
function gpuCard(raw) {
  const gpus = list(raw.gpus).filter(g => g?.name).sort((a, b) => (b.vram || 0) - (a.vram || 0));
  if (!gpus.length) return missing('gpu', 'Graphics');
  const [g, ...others] = gpus, driver = gpuDriver(g.name, g.driver), date = monthYear(g.driverDate);
  // A card's maker is worth saying unless it is the chip's maker already in the name (NVIDIA's own cards).
  const brand = CARD_MAKERS[String(g.maker || '').toUpperCase()];
  const card = { id: 'gpu', label: 'Graphics', value: tidy(g.name), details: [
    brand && !startsWith(tidy(g.name), brand) ? `Made by ${brand}` : null,
    g.vram > 0 ? `${gib(g.vram)} video memory` : null,
    driver ? `Driver ${driver}${date ? ` (${date})` : ''}` : null].filter(Boolean) };
  // NVIDIA's tool (nvidia-smi) adds the PCIe link, power limit and card BIOS.
  const smis = list(raw.nvidia).filter(n => n?.name);
  const smi = smis.find(n => tidy(n.name) === tidy(g.name)) || (smis.length === 1 && /nvidia/i.test(g.name) ? smis[0] : null);
  if (smi) {
    const gen = num(smi.gen), width = num(smi.width), cardGen = num(smi.cardGen), watts = Math.round(num(smi.watts)), stock = Math.round(num(smi.stockWatts));
    if (gen) card.details.push(`PCIe ${gen}.0${width ? ` x${width}` : ''}${cardGen > gen ? ` · the card supports ${cardGen}.0` : ''}`);
    if (watts) card.details.push(`Power limit ${watts} W${stock && stock !== watts ? ` (stock ${stock} W)` : ''}`);
    if (smi.vbios && !/N\/A/i.test(smi.vbios)) card.details.push(`Card BIOS ${String(smi.vbios).toUpperCase()}`);
  }
  if (others.length) card.items = others.map(o => ({ text: tidy(o.name), meta: o.vram > 0 ? `${gib(o.vram)} video memory` : 'Also installed' }));
  return card;
}
function memoryCard(raw) {
  const sticks = list(raw.memory).filter(m => m?.bytes > 0);
  const total = sticks.reduce((n, m) => n + m.bytes, 0) || raw.computer?.ramVisible || 0;
  if (!total) return missing('memory', 'Memory');
  const type = MEMORY_TYPES[sticks[0]?.type] || '';
  const card = { id: 'memory', label: 'Memory', value: `${gib(total)}${type ? ` ${type}` : ''}`, details: [] };
  if (sticks.length) {
    const sameSize = sticks.every(m => m.bytes === sticks[0].bytes), brand = maker(sticks[0].maker);
    const sameBrand = sticks.every(m => maker(m.maker) === brand) && brand && !/^(unknown|undefined|0+)$/i.test(brand);
    const label = `${gib(sticks[0].bytes)}${sameBrand ? ` ${brand}` : ''}`;
    card.details.push(!sameSize ? count(sticks.length, 'stick') : sticks.length > 1 ? `${sticks.length} × ${label}` : `${label} stick`);
    const parts = [...new Set(sticks.map(m => tidy(m.part)).filter(p => p && !/^(unknown|undefined|0+)$/i.test(p)))];
    if (parts.length) card.details.push(`Model ${parts.join(', ')}`);
  }
  // Slot names say which memory channel a stick is on: "BANK 0 Controller0-ChannelA", "P0 CHANNEL A".
  const channels = new Set(sticks.map(m => /(?:controller\s*(\d+)\D*?)?channel\s*-?\s*([A-H])(?![A-Z])/i.exec(String(m.slot || ''))).filter(Boolean).map(m => `${m[1] || 0}${m[2].toUpperCase()}`));
  const mode = { 1: 'Single channel', 2: 'Dual channel', 3: 'Triple channel', 4: 'Quad channel' }[channels.size] || '';
  const slots = raw.memorySlots >= sticks.length && sticks.length ? `${sticks.length} of ${raw.memorySlots} slots used` : '';
  if (mode || slots) card.details.push([mode, slots].filter(Boolean).join(' · '));
  const running = Math.min(...sticks.map(m => m.configured || m.speed || Infinity));
  const mv = sticks.map(m => m.mv).find(v => v > 0);
  if (Number.isFinite(running)) card.details.push(`Running at ${running} MT/s${mv ? ` · ${Number((mv / 1000).toFixed(2))} V` : ''}`);
  const rated = Math.min(...sticks.map(m => ratedSpeed(m.part) || Infinity));
  if (Number.isFinite(rated) && Number.isFinite(running) && rated > running) card.note = { warn: true, text: `Rated ${rated} MT/s. The XMP profile in the BIOS sets the rated speed.` };
  return card;
}
function boardCard(raw) {
  const b = raw.board;
  if (!b?.model) return missing('board', 'Motherboard');
  const date = monthYear(b.biosDate), brand = maker(b.maker), chip = BOARD_BRANDS.test(brand) ? chipset(b.model) : '';
  // How the PC starts: UEFI or legacy BIOS mode, Secure Boot, and the TPM security chip Windows 11 asks for.
  const tpm = list(raw.tpm).map(tidy).find(Boolean), tpmVersion = tpm ? /(\d\.\d)/.exec(tpm)?.[1] : '';
  const boot = [/^uefi$/i.test(b.firmware || '') ? 'UEFI' : /legacy/i.test(b.firmware || '') ? 'Legacy BIOS mode' : '',
    b.secureBoot === 1 ? 'Secure Boot on' : b.secureBoot === 0 ? 'Secure Boot off' : '', tpm ? `TPM${tpmVersion ? ` ${tpmVersion}` : ''}` : ''].filter(Boolean).join(' · ');
  return { id: 'board', label: 'Motherboard', value: tidy(b.model), details: [[brand, chip && `${chip} chipset`].filter(Boolean).join(' · '), b.bios ? `BIOS ${b.bios}${date ? ` (${date})` : ''}` : null, boot].filter(Boolean) };
}
function storageCard(raw) {
  const drives = list(raw.disks).filter(d => d?.bytes > 0).map(d => ({ ...d, kind: driveKind(d) }));
  if (!drives.length) return missing('storage', 'Storage');
  const total = drives.reduce((n, d) => n + d.bytes, 0);
  const ssd = drives.filter(d => /SSD/.test(d.kind)).length, hdd = drives.filter(d => d.kind === 'Hard drive').length, usb = drives.filter(d => d.kind === 'USB drive').length;
  const mix = [ssd && `${ssd} SSD`, hdd && count(hdd, 'hard drive'), usb && `${usb} USB`].filter(Boolean).join(', ');
  const card = { id: 'storage', label: 'Storage', value: `${driveSize(total)} in ${count(drives.length, 'drive')}`, details: mix ? [mix] : [] };
  const problem = d => d.health && !/^healthy$/i.test(d.health) ? d.health : '';
  if (Array.isArray(raw.letters) && drives.every(d => d.id != null && d.id !== '')) {
    // Each drive with the letters on it. Partitions under 1 GB (boot, recovery) only when the drive has nothing else.
    const system = String(raw.os?.systemDrive || '').toUpperCase();
    card.items = drives.map(d => {
      const mine = raw.letters.filter(l => l?.drive && String(l.disk) === String(d.id)).sort((a, b) => a.drive.localeCompare(b.drive));
      const big = mine.filter(l => l.bytes >= 1e9), shown = big.length ? big : mine;
      const where = shown.map(l => [l.drive, tidy(l.label), l.drive.toUpperCase() === system ? '(Windows)' : ''].filter(Boolean).join(' ')).join(' · ');
      return { ...d, where: where || 'No drive letter', first: shown[0]?.drive || '~' };
    }).sort((a, b) => DRIVE_ORDER.indexOf(a.kind) - DRIVE_ORDER.indexOf(b.kind) || b.bytes - a.bytes || a.first.localeCompare(b.first))
      .map(d => ({ text: d.name, meta: [`${d.kind} · ${driveSize(d.bytes)}${problem(d) ? ` · Windows reports: ${problem(d)}` : ''}`, d.where], ...(problem(d) ? { warn: true } : {}) }));
    return card;
  }
  // Readings from before 2026-11 have no letters: identical drives are grouped.
  const groups = new Map();
  for (const d of drives) {
    const key = `${d.name}|${d.kind}|${d.bytes}`;
    const group = groups.get(key) || { ...d, n: 0, unhealthy: [] };
    group.n++;
    if (problem(d)) group.unhealthy.push(problem(d));
    groups.set(key, group);
  }
  card.items = [...groups.values()]
    .sort((a, b) => DRIVE_ORDER.indexOf(a.kind) - DRIVE_ORDER.indexOf(b.kind) || b.bytes - a.bytes)
    .map(g => ({ text: `${g.n > 1 ? `${g.n} × ` : ''}${g.name}`, meta: `${g.kind} · ${driveSize(g.bytes)}${g.n > 1 ? ' each' : ''}${g.unhealthy.length ? ` · Windows reports: ${g.unhealthy[0]}` : ''}`, ...(g.unhealthy.length ? { warn: true } : {}) }));
  return card;
}
function displaysCard(raw) {
  const displays = list(raw.displays).filter(d => d?.width > 0).sort((a, b) => Number(b.primary) - Number(a.primary));
  if (!displays.length) return missing('displays', 'Displays');
  const items = displays.map(d => {
    const vendor = VENDORS[String(d.vendor || '').toUpperCase()];
    const name = tidy(d.name) || 'Display';
    const better = d.maxHz > d.hz;
    // EDID gives the picture size in whole centimetres, enough for the usual inch sizes (80 × 33 cm is 34-inch).
    const inches = d.cmWide > 0 && d.cmHigh > 0 ? Math.round(Math.hypot(d.cmWide, d.cmHigh) / 2.54) : 0;
    const about = [inches && `${inches}-inch`, LINKS[d.link], d.year > 1990 && `made ${d.year}`].filter(Boolean).join(' · ');
    return { text: vendor && !startsWith(name, vendor) ? `${vendor} ${name}` : name,
      meta: [`${d.width} × ${d.height} · ${d.hz} Hz${d.primary ? ' · main' : ''}${better ? ` · can run at ${d.maxHz} Hz` : ''}`, about].filter(Boolean), ...(better ? { warn: true } : {}) };
  });
  return { id: 'displays', label: 'Displays', value: displays.length === 1 ? items[0].text : count(displays.length, 'display'), items };
}

// ---------- mouse, keyboard, sound, cooling and other devices ----------
// The shortest name all parts share, cut at a whole word: "Headset X Game" + "... Voice" -> "Headset X".
function commonStart(names) {
  if (!names.length) return '';
  let start = names[0];
  for (const n of names.slice(1)) { let i = 0; while (i < start.length && i < n.length && start[i].toLowerCase() === n[i].toLowerCase()) i++; start = start.slice(0, i); }
  if (names.some(n => n.length > start.length && /\S/.test(n[start.length])) && /\S$/.test(start)) start = start.replace(/\S+$/, '');
  return start.trim().length >= 3 ? start.trim() : '';
}
function audioKind(name) {
  if (/micro?phone|\bmic\b|yeti|snowball|quadcast|seiren|podmic/i.test(name)) return 'Microphone';
  if (/mixamp|\bamp\b|\bdac\b/i.test(name)) return 'Headset amp';
  if (/sound ?card|sound ?blaster|audio interface|scarlett|focusrite|go ?xlr/i.test(name)) return 'Sound card';
  if (/headphone|earbuds|\bbuds\b|airpods|\bW[HF]-/i.test(name)) return 'Headphones';
  if (/headset|arctis|\bcloud\b|kraken|blackshark|virtuoso|\bvoid\b/i.test(name)) return 'Headset';
  if (/speaker|soundbar/i.test(name)) return 'Speakers';
  return 'Sound device';
}
function usbKind(label, d) {
  const classes = new Set(list(d.classes)), names = `${d.name || ''} ${d.reported || ''}`;
  // Shown elsewhere: drives under Storage, network and Bluetooth adapters under Network.
  if (classes.has('Bluetooth') || classes.has('Net') || classes.has('DiskDrive') || /mass storage|\bUAS\b|billboard/i.test(names)) return null;
  // Printers come from Windows' printer list, which has their proper names.
  if (d.printer) return null;
  if (/scanner|scanjet|canoscan|perfection v\d/i.test(label)) return 'scanner';
  if (classes.has('Camera') || classes.has('Image') || /webcam|camera|\bbrio\b|facecam|kiyo/i.test(label)) return 'webcam';
  if (/keyboard|keypad|huntsman|blackwidow|ornata|cynosa|apex pro|alloy|vulcan/i.test(label)) return 'keyboard';
  if (/\bmouse\b|\bmice\b/i.test(label)) return 'mouse';
  if (d.gamepad || /gamepad|joystick|dualsense|dualshock|xbox|pro controller|joy-con|racing wheel|hotas/i.test(label)) return 'controller';
  if ((classes.has('Battery') && !classes.has('Mouse') && !classes.has('Keyboard')) || /\bUPS\b|back-?ups|smart-?ups/i.test(label)) return 'ups';
  if (classes.has('MEDIA')) return 'audio';
  if (/\bH\d{2,3}i\b|cooler|\bAIO\b|liquid|capellix|commander|fan controller|smart device/i.test(label) || (/kraken/i.test(label) && d.vid === '1E71')) return 'cooling';
  if (/\bLED\b|RGB|\baura\b|lighting|polychrome|mystic light|fusion|lamp ?array/i.test(label)) return 'lighting';
  if (/microphone|headset|headphone|speaker|audio|sound/i.test(label)) return 'audio';
  // Gaming mice also have a keyboard part (for macro buttons), and gaming keyboards a mouse part.
  if (classes.has('Mouse')) return 'mouse';
  if (classes.has('Keyboard')) return 'keyboard';
  return 'other';
}
function devices(raw) {
  const board = maker(raw.board?.maker), found = [];
  for (const d of list(raw.devices)) {
    const media = list(d.media).map(tidy).filter(Boolean);
    let label = [d.reported, d.name].map(tidy).find(n => n && !GENERIC.test(n)) || commonStart(media) || media[0] || '';
    const kind = usbKind(label, d);
    if (!kind || (kind === 'other' && !label)) continue;
    const brand = USB_BRANDS[String(d.vid || '').toUpperCase()] || '';
    if (!label) label = brand ? `${FALLBACK[kind].toLowerCase()}` : `USB ${FALLBACK[kind].toLowerCase()}`;
    // The motherboard's own sound chip and lighting are connected inside the PC over USB.
    const onboard = !!brand && brand === board && (kind === 'audio' || kind === 'lighting');
    // The sound chip's name is its own maker's (Realtek), so the board's brand is not added to it.
    const text = brand && !(onboard && kind === 'audio') && !startsWith(label, brand) ? `${brand} ${label}` : label;
    // Wireless mice and keyboards connect through a receiver, and its name says so.
    const wireless = /lightspeed|receiver|unifying|\bbolt\b|wireless|dongle|hyperspeed|slipstream|2\.4 ?G/i.test(`${d.name} ${d.reported}`);
    const meta = {
      mouse: wireless ? 'Wireless · USB receiver' : 'Wired · USB', keyboard: wireless ? 'Wireless · USB receiver' : 'Wired · USB',
      audio: onboard ? 'Motherboard sound · built in' : `${audioKind(text)} · USB`,
      webcam: 'Webcam · USB', controller: 'Game controller · USB',
      cooling: /\bH\d{2,3}i\b|kraken|liquid|\bAIO\b|capellix/i.test(label) ? 'CPU liquid cooler' : /commander|fan|smart device/i.test(label) ? 'Fan controller' : 'Cooling',
      lighting: onboard ? 'RGB lighting · built into the motherboard' : 'RGB lighting · USB',
      ups: 'Battery backup (UPS) · USB', scanner: 'Scanner · USB',
      other: 'USB',
    }[kind];
    found.push({ kind, text: text.charAt(0).toUpperCase() + text.slice(1), meta, onboard });
  }
  for (const name of list(raw.bluetooth).map(tidy).filter(Boolean)) {
    const kind = /keyboard|\bkeys\b/i.test(name) ? 'keyboard' : /mouse|mx master|mx anywhere|trackpad|trackball/i.test(name) ? 'mouse'
      : /controller|gamepad|xbox|dualsense|dualshock|joy-con/i.test(name) ? 'controller'
        : /headphone|headset|buds|airpods|speaker|soundbar|\bWH-|\bWF-|\bjbl\b|\bbose\b|\bbeats\b|audio/i.test(name) ? 'audio' : 'other';
    found.push({ kind, text: name, meta: kind === 'audio' ? `${audioKind(name)} · Bluetooth` : 'Bluetooth' });
  }
  // Sound that is not USB: the motherboard's chip (Realtek and others) or the graphics card, over HDMI or DisplayPort.
  for (const a of list(raw.audio)) {
    const name = tidy(a.name);
    if (!name) continue;
    const gpu = /nvidia|radeon|\bamd\b|\bati\b|display audio|hdmi|displayport/i.test(name) || /VEN_(10DE|1002)\b/i.test(a.id);
    const builtIn = /VEN_(10EC|1106|14F1|11D4|8384)\b/i.test(a.id) || /realtek|conexant|\bvia\b/i.test(name);
    found.push({ kind: 'audio', text: name, meta: gpu ? 'Graphics card sound · HDMI or DisplayPort' : builtIn ? 'Motherboard sound · built in' : 'Sound card', onboard: !gpu, gpu });
  }
  found.push(...printers(raw));
  return found;
}
function printers(raw) {
  const seen = new Set(), found = [];
  for (const p of list(raw.printers)) {
    // Printers of a remote desktop session are not this PC's.
    if (!p?.name || /\(redirected[^)]*\)\s*$/i.test(p.name) || SOFTWARE_PRINTER.test(`${p.name} ${p.driver || ''}`) || /^(PORTPROMPT|SHRFAX|nul|XPSPort|FILE):?/i.test(p.port || '')) continue;
    // "\\OFFICE-PC\HP LaserJet" is shared by another PC; "HP LaserJet (Copy 1)" is the same printer added twice.
    const shared = /^\\\\[^\\]+\\/.test(p.name), name = tidy(p.name.replace(/^\\\\[^\\]+\\/, '').replace(/\s*\(copy \d+\)\s*$/i, ''));
    if (!name || seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());
    const port = String(p.port || '');
    const how = shared ? 'shared by another PC' : /^USB\d/i.test(port) ? 'USB' : p.network || /^(WSD|IP_|TCP)|^\d{1,3}(\.\d{1,3}){3}/i.test(port) ? 'network' : '';
    found.push({ kind: 'printer', text: name, meta: ['Printer', how, p.default && 'default'].filter(Boolean).join(' · ') });
  }
  return found;
}
// One device: its name is the card's value. Several: the card counts them and lists each.
function deviceCard(id, label, items, { noun = 'device', many, lead = false, none } = {}) {
  if (!items.length) return none ? { id, label, value: 'Not found', details: [none] } : null;
  const rows = items.map(i => ({ text: i.text, meta: i.meta }));
  if (items.length === 1 || lead) return { id, label, value: rows[0].text, details: [rows[0].meta], ...(rows.length > 1 ? { items: rows.slice(1) } : {}) };
  return { id, label, value: count(items.length, noun, many), items: rows };
}
function deviceCards(raw) {
  // Readings from before 2026-11 have no devices: those cards wait for the next reading.
  if (raw.devices == null) return [missing('mouse', 'Mouse'), missing('keyboard', 'Keyboard')];
  const found = devices(raw), of = kind => found.filter(d => d.kind === kind);
  // Your own gear first, then the motherboard's sound, then the graphics card's.
  const sound = [...of('audio').filter(d => !d.onboard && !d.gpu), ...of('audio').filter(d => d.onboard && !d.gpu), ...of('audio').filter(d => d.gpu)];
  return [
    deviceCard('mouse', 'Mouse', of('mouse'), { noun: 'mouse', many: 'mice', lead: true, none: 'No USB or Bluetooth mouse found.' }),
    deviceCard('keyboard', 'Keyboard', of('keyboard'), { noun: 'keyboard', lead: true, none: 'No USB or Bluetooth keyboard found.' }),
    deviceCard('audio', 'Audio', sound, { noun: 'audio device' }),
    deviceCard('cooling', 'Cooling & lighting', [...of('cooling'), ...of('lighting')], { lead: of('cooling').length > 0 }),
    deviceCard('other', 'Other devices', [...of('webcam'), ...of('controller'), ...of('printer'), ...of('scanner'), ...of('ups'), ...of('other')]),
  ].filter(Boolean);
}
function networkCard(raw) {
  const nets = list(raw.network).filter(n => n?.description), bluetooth = list(raw.bluetoothAdapters).map(tidy).filter(Boolean);
  if (!nets.length && !bluetooth.length) return missing('network', 'Network');
  // Readings from before 2026-11 listed only connected adapters, without "up".
  const up = nets.filter(n => n.up !== false), down = nets.filter(n => n.up === false);
  const items = [...up, ...down].map(n => ({ text: tidy(n.description), meta: [n.name, n.up === false ? 'not connected' : n.speed].filter(Boolean).join(' · ') }));
  for (const b of bluetooth) items.push({ text: b, meta: 'Bluetooth' });
  // The connected adapter's address on your home network, the router, and who answers DNS lookups.
  const details = [], ip = up[0]?.index != null ? list(raw.ip).find(i => i?.index === up[0].index && list(i.address).length) : null;
  if (ip) {
    const router = list(ip.gateway)[0], dns = list(ip.dns)[0];
    details.push([`Local IP ${list(ip.address)[0]}`, router && `router ${router}`].filter(Boolean).join(' · '));
    if (dns) details.push(dns === router ? 'DNS from the router' : `DNS ${dns}${DNS[dns] ? ` (${DNS[dns]})` : ''}`);
  }
  return { id: 'network', label: 'Network', value: up.length ? [up[0].name, up[0].speed].filter(Boolean).join(' · ') : 'Not connected', details, items };
}
function windowsCard(raw) {
  const os = raw.os;
  if (!os?.name) return missing('windows', 'Windows');
  const build = os.build ? `build ${os.build}${os.revision ? `.${os.revision}` : ''}` : '';
  const installed = monthYear(os.installed);
  const card = { id: 'windows', label: 'Windows', value: tidy(os.name).replace(/^Microsoft\s+/i, '') || 'Windows',
    details: [[os.release ? `Version ${os.release}` : '', build].filter(Boolean).join(' · '), [os.arch || '', installed && `installed ${installed}`].filter(Boolean).join(' · '),
      raw.computer?.name ? `PC name ${raw.computer.name}` : '', raw.power ? `${tidy(raw.power)} power plan` : ''].filter(Boolean) };
  // Security Center's productState: bits 12 to 15 are 1 while the antivirus is on.
  const av = list(raw.antivirus).filter(a => a?.name), on = av.filter(a => ((a.state >> 12) & 0xF) === 1);
  if (on.length) card.details.push(`Antivirus: ${on.map(a => tidy(a.name)).join(', ')} (on)`);
  else if (av.length) card.note = { warn: true, text: `Windows reports ${av.map(a => tidy(a.name)).join(', ')} as turned off.` };
  return card;
}

function summarize(raw = {}) {
  return { computer: raw.computer?.name || '', cards: [cpuCard(raw), gpuCard(raw), memoryCard(raw), boardCard(raw), storageCard(raw), displaysCard(raw), ...deviceCards(raw), networkCard(raw), windowsCard(raw)] };
}

class PCSpecs {
  constructor({ dataDir, run = win.run, now = Date.now } = {}) {
    this.dataDir = dataDir; this.file = path.join(dataDir, 'pc-specs.json'); this.run = run; this.now = now;
    this.cache = null; this.pending = null; this.lastError = null; this.lastAttempt = -Infinity;
    this.ready = fs.readFile(this.file, 'utf8').then(text => {
      const saved = JSON.parse(text);
      if (saved && Number.isFinite(saved.at) && saved.raw && typeof saved.raw === 'object') this.cache = saved;
    }).catch(() => {});
  }
  async read() {
    const script = path.join(__dirname, '../scripts/pc-specs.ps1');
    const result = await this.run(win.POWERSHELL, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script], { timeout: 60000 });
    let raw = null;
    try { raw = result.code ? null : JSON.parse(result.stdout.replace(/^﻿/, '').trim()); } catch { }
    if (!raw || typeof raw !== 'object') throw new Error('Windows did not return the PC specs. Try Refresh in a moment.');
    // Windows sometimes answers nothing for a while (for example right after starting up). Keep what is already known.
    if (list(raw.errors).length > 2 && failures(this.cache) < list(raw.errors).length) throw new Error('Windows did not answer this time, so this is the last complete reading. Try Refresh in a moment.');
    this.cache = { v: VERSION, at: this.now(), raw };
    await fs.mkdir(this.dataDir, { recursive: true });
    const temp = `${this.file}.tmp`;
    await fs.writeFile(temp, JSON.stringify(this.cache));
    await fs.rename(temp, this.file);
    return this.cache;
  }
  async view({ refresh = false } = {}) {
    await this.ready;
    const now = this.now(), age = this.cache?.v === VERSION ? now - this.cache.at : Infinity;
    // Nothing is read again within 10 seconds of the last attempt, failed or not, so repeated clicks
    // or page loads never queue PowerShell runs.
    if (!this.pending && now - this.lastAttempt >= MIN_REFRESH && (age >= (failures(this.cache) > 2 ? RETRY_PARTIAL : MAX_AGE) || refresh)) {
      this.lastAttempt = now;
      this.pending = this.read().then(() => { this.lastError = null; }, error => { this.lastError = error.message; }).finally(() => { this.pending = null; });
    }
    if (this.pending) await this.pending;
    if (!this.cache) throw Object.assign(new Error(this.lastError || 'PC specs are not available yet.'), { status: 503 });
    return { at: this.cache.at, ...summarize(this.cache.raw), ...(this.cache.raw.errors?.length ? { partial: list(this.cache.raw.errors) } : {}), ...(this.lastError ? { stale: this.lastError } : {}) };
  }
}

module.exports = { PCSpecs, summarize, cpuName, cpuFamily, gpuDriver, driveKind, driveSize, ratedSpeed, chipset };
