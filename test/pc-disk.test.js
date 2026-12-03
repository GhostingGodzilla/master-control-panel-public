'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { PCDisk, cleanupTargets, inside } = require('../lib/pc-disk');

async function tempDir(t) {
  const base = path.join(__dirname, '..', '.test-tmp');
  await fs.mkdir(base, { recursive: true });
  const dir = await fs.mkdtemp(path.join(base, 'pc-disk-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return dir;
}
const MB = 1024 ** 2, DAY = 86400000;
async function file(p, bytes, ageDays = 0) {
  await fs.mkdir(path.dirname(p), { recursive: true });
  const handle = await fs.open(p, 'w'); await handle.truncate(bytes); await handle.close();   // sparse: instant, no real disk use
  if (ageDays) { const t = new Date(Date.now() - ageDays * DAY); await fs.utimes(p, t, t); }
}
// Small sizes stand in for big ones: the module keeps folders of 50 MB or more, so tests use sparse files.

test('a scan keeps folders of 50 MB or more, opens them one level at a time and lists the largest files', async t => {
  const dir = await tempDir(t), root = path.join(dir, 'drive');
  await file(path.join(root, 'Games', 'Big', 'data.pak'), 300 * MB);
  await file(path.join(root, 'Games', 'Big', 'small.txt'), 10);
  await file(path.join(root, 'Games', 'Tiny', 'save.dat'), 2 * MB);
  await file(path.join(root, 'Videos', 'clip.mp4'), 120 * MB);
  await file(path.join(root, 'readme.txt'), 1 * MB);
  const disk = new PCDisk({ dataDir: path.join(dir, 'data'), statfs: async () => { throw new Error('none'); } });
  await assert.rejects(disk.startScan('relative\\path'), /full folder path/);
  await assert.rejects(disk.startScan(path.join(root, 'missing')), /does not exist/);
  await assert.rejects(disk.startScan(path.join(root, 'readme.txt')), /a file, not a folder/);
  await disk.startScan(root);
  await assert.rejects(disk.startScan(root), /already running/);
  while (disk.job.running) await new Promise(r => setTimeout(r, 20));
  assert.equal(disk.job.error, null);
  const top = await disk.folder({ root });
  assert.equal(top.bytes, 423 * MB + 10);
  assert.deepEqual(top.children.map(c => path.basename(c.path)), ['Games', 'Videos']);
  assert.equal(top.rest, 1 * MB);                         // readme.txt directly in the root
  assert.equal(top.parent, null);
  assert.equal(top.largestFiles[0].bytes, 300 * MB);
  const games = await disk.folder({ root, dir: path.join(root, 'Games') });
  assert.deepEqual(games.children.map(c => path.basename(c.path)), ['Big']);   // Tiny is under 50 MB
  assert.equal(games.rest, 2 * MB);
  assert.equal(games.parent, root);
  assert.deepEqual(games.largestFiles.map(f => path.basename(f.path)), ['data.pak', 'save.dat', 'small.txt']);
  await assert.rejects(disk.folder({ root, dir: dir }), /not part of this scan/);
  await assert.rejects(disk.folder({ root: path.join(dir, 'other') }), /No scan/);
  // Saved, and opening is limited to folders inside a scan.
  const again = new PCDisk({ dataDir: path.join(dir, 'data'), open: async p => { again.opened = p; } });
  await again.ready;
  assert.equal(again.data.scans[0].root, root);
  await again.act({ action: 'open', path: path.join(root, 'Games') });
  assert.equal(again.opened, path.join(root, 'Games'));
  await assert.rejects(again.act({ action: 'open', path: 'C:\\Windows' }), /Only folders/);
});

test('clean-up measures first, deletes only old enough files inside its folders, and never clears Downloads', async t => {
  const dir = await tempDir(t), temp = path.join(dir, 'Temp'), cache = path.join(dir, 'DXCache'), downloads = path.join(dir, 'Downloads'), outside = path.join(dir, 'Keep');
  await file(path.join(temp, 'old-installer.tmp'), 5 * MB, 10);
  await file(path.join(temp, 'nested', 'old.log'), 1 * MB, 30);
  await file(path.join(temp, 'fresh.tmp'), 2 * MB, 1);          // younger than 7 days: kept
  await file(path.join(cache, 'shader.bin'), 3 * MB);           // age 0 allowed for caches
  await file(path.join(downloads, 'setup.exe'), 4 * MB, 100);
  await file(path.join(outside, 'precious.doc'), 1 * MB, 100);
  const targets = [
    { id: 'temp', name: 'Temporary files', minAgeDays: 7, paths: [temp], what: '' },
    { id: 'shaders', name: 'Graphics shader caches', minAgeDays: 0, paths: [cache, path.join(dir, 'NotThere')], what: '' },
    { id: 'downloads', name: 'Downloads folder', readOnly: true, paths: [downloads], what: '' }
  ];
  const disk = new PCDisk({ dataDir: path.join(dir, 'data'), targets, recycleRoots: [] });
  const sizes = await disk.cleanup();
  const byId = Object.fromEntries(sizes.items.map(i => [i.id, i]));
  assert.equal(byId.temp.bytes, 8 * MB);
  assert.equal(byId.temp.clearable, 6 * MB);
  assert.equal(byId.shaders.clearable, 3 * MB);
  assert.equal(byId.downloads.clearable, 0);
  await assert.rejects(disk.act({ action: 'clear', id: 'downloads' }), /never cleared/);
  await assert.rejects(disk.act({ action: 'clear', id: 'nope' }), /Unknown clean-up/);
  const result = await disk.act({ action: 'clear', id: 'temp' });
  assert.match(result.message, /Cleared 6\.0 MB from Temporary files \(2 files\)\./);
  await assert.rejects(fs.access(path.join(temp, 'old-installer.tmp')));
  await assert.rejects(fs.access(path.join(temp, 'nested')));          // emptied folder removed
  await fs.access(path.join(temp, 'fresh.tmp'));
  await fs.access(temp);                                                // the target folder itself stays
  await fs.access(path.join(outside, 'precious.doc'));
  await fs.access(path.join(downloads, 'setup.exe'));
  await disk.act({ action: 'clear', id: 'shaders' });
  await assert.rejects(fs.access(path.join(cache, 'shader.bin')));
});

test('the Recycle Bin size comes from its $I index files; emptying uses Clear-RecycleBin', async t => {
  const dir = await tempDir(t), bin = path.join(dir, '$Recycle.Bin', 'S-1-5-21-1');
  await fs.mkdir(bin, { recursive: true });
  for (const [name, size] of [['$IABC123.txt', 5 * MB], ['$IDEF456', 2 * 1024 ** 3]]) {
    const b = Buffer.alloc(544); b.writeBigInt64LE(2n, 0); b.writeBigInt64LE(BigInt(size), 8); await fs.writeFile(path.join(bin, name), b);
  }
  await fs.writeFile(path.join(bin, '$RABC123.txt'), 'deleted content');
  await fs.writeFile(path.join(bin, '$Ibroken'), 'x');
  const scripts = [];
  const disk = new PCDisk({ dataDir: path.join(dir, 'data'), targets: cleanupTargets({ LOCALAPPDATA: dir, TEMP: path.join(dir, 'T') }).filter(x => x.id === 'recycle'), recycleRoots: [bin], powershell: async s => { scripts.push(s); return { code: 0, stdout: '' }; } });
  const item = (await disk.cleanup()).items[0];
  assert.equal(item.bytes, 2 * 1024 ** 3 + 5 * MB);
  assert.equal(item.files, 2);
  const r = await disk.act({ action: 'clear', id: 'recycle' });
  assert.match(r.message, /Emptied the Recycle Bin \(2\.00 GB\)/);
  assert.match(scripts[0], /Clear-RecycleBin -Force/);
});

test('drives come from statfs and skip letters without a drive', async t => {
  const dir = await tempDir(t);
  const disk = new PCDisk({ dataDir: dir, labels: () => ({ 'C:': 'Windows' }),
    statfs: async root => { if (root === 'C:\\') return { bsize: 4096, blocks: 1000, bavail: 250 }; if (root === 'E:\\') return { bsize: 4096, blocks: 0, bavail: 0 }; throw new Error('ENOENT'); } });
  assert.deepEqual(await disk.drives(), [{ drive: 'C:', root: 'C:\\', label: 'Windows', total: 4096000, free: 1024000, used: 3072000 }]);
  assert.equal(inside('C:\\a\\b', 'C:\\a'), true);
  assert.equal(inside('C:\\ab', 'C:\\a'), false);
});
