'use strict';
// Is there a newer graphics driver? NVIDIA publishes a product list and a driver lookup, so any GeForce
// card can be checked. AMD and Intel have no such lookup: the panel shows the installed driver and links
// to their download page.
const os = require('node:os');
const { gpuDriver } = require('./pc-specs');

const PAGES = Object.freeze({ NVIDIA: 'https://www.nvidia.com/en-us/drivers/', AMD: 'https://www.amd.com/en/support/download/drivers.html', Intel: 'https://www.intel.com/content/www/us/en/download-center/home.html' });
const PRODUCTS = 'https://www.nvidia.com/Download/API/lookupValueSearch.aspx?TypeID=3';
const LOOKUP = 'https://gfwsl.geforce.com/services_toolkit/services/com/nvidia/services/AjaxDriverService.php?func=DriverManualLookup';
const ADAPTERS = `$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false } catch { }
ConvertTo-Json -Compress -InputObject @(Get-CimInstance Win32_VideoController | Where-Object { $_.PNPDeviceID -like 'PCI*' } | ForEach-Object { @{ name = $_.Name; driver = $_.DriverVersion } })`;

const vendorOf = name => /nvidia|geforce/i.test(name) ? 'NVIDIA' : /\bamd\b|radeon|\bati\b/i.test(name) ? 'AMD' : /intel/i.test(name) ? 'Intel' : null;
const plain = name => String(name).replace(/^NVIDIA\s+/i, '').replace(/\s+/g, ' ').trim().toLowerCase();
function newer(a, b) {
  const x = a.split('.').map(Number), y = b.split('.').map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) { if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0); }
  return false;
}
// The product list is XML: <LookupValue ParentID="120"><Name>GeForce GTX 1060</Name><Value>817</Value></LookupValue>
function findProduct(xml, name) {
  for (const m of String(xml).matchAll(/<LookupValue[^>]*\bParentID="(\d+)"[^>]*>\s*<Name>([^<]+)<\/Name>\s*<Value>(\d+)<\/Value>/g)) {
    if (plain(m[2]) === plain(name)) return { series: m[1], product: m[3] };
  }
  return null;
}

// smi: the reading from nvidia-smi ({ name, driver }) or null when there is no NVIDIA driver tool.
async function checkDriver({ smi, fetch, powershell, release = os.release() }) {
  let name = smi?.name, installed = smi?.driver;
  if (!name) {
    const result = await powershell(ADAPTERS, { timeout: 20000 });
    let adapters = [];
    try { adapters = [JSON.parse(String(result.stdout || '').replace(/^﻿/, '').trim())].flat(); } catch { }
    // A laptop lists its built-in graphics as well: the separate card is the one that needs new drivers.
    const card = adapters.filter(a => vendorOf(a?.name || '')).sort((a, b) => /intel/i.test(a.name) - /intel/i.test(b.name))[0];
    if (!card) return { note: 'No NVIDIA, AMD or Intel graphics card was found.' };
    name = card.name; installed = gpuDriver(card.name, card.driver);
  }
  const vendor = vendorOf(name) || 'NVIDIA', found = { vendor, card: name, installed, url: PAGES[vendor] };
  if (vendor !== 'NVIDIA') return { ...found, note: `${vendor} has no automatic lookup. Open its driver page to see whether there is a newer one.` };

  const get = async url => { const r = await fetch(url, { signal: AbortSignal.timeout(20000) }); if (!r.ok) throw new Error('NVIDIA lookup unavailable'); return r; };
  const product = findProduct(await (await get(PRODUCTS)).text(), name);
  if (!product) return { ...found, note: 'NVIDIA’s driver list does not name this card. Open its driver page to check.' };
  const windows11 = Number(release.split('.')[2]) >= 22000;
  const answer = await (await get(`${LOOKUP}&psid=${product.series}&pfid=${product.product}&osID=${windows11 ? 135 : 57}&languageCode=1033&isWHQL=1&dch=1&sort1=0&numberOfResults=1`)).json();
  const latest = answer.IDS?.[0]?.downloadInfo;
  if (!latest || !/^\d+\.\d+$/.test(latest.Version)) throw new Error('NVIDIA returned no valid driver version');
  return { ...found, available: latest.Version, updateAvailable: newer(latest.Version, installed), release: latest.ReleaseDateTime, channel: `Game Ready WHQL · ${windows11 ? 'Windows 11' : 'Windows 10'} · ${name.replace(/^NVIDIA\s+(GeForce\s+)?/i, '')}` };
}

module.exports = { checkDriver, findProduct, newer, vendorOf, PAGES };
