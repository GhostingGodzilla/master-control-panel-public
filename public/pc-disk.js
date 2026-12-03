'use strict';
// My PC → Disk space: free space per drive, a big-folder finder that opens one level at a time, and
// caches that are safe to clear (with their size first; nothing is deleted without a second click).
(() => {
  const el = (tag, text = '', className = '') => { const n = document.createElement(tag); n.textContent = text; if (className) n.className = className; return n; };
  const card = title => { const n = el('section', '', 'pc-card'); n.append(el('h2', title)); return n; };
  function size(n) { if (!Number.isFinite(Number(n))) return '—'; const u = ['B', 'KB', 'MB', 'GB', 'TB']; let v = Number(n), i = 0; while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; } return `${v.toFixed(v >= 100 || i === 0 ? 0 : 1)} ${u[i]}`; }
  const base = p => { const parts = String(p).replace(/[\\/]+$/, '').split(/[\\/]/); return parts.at(-1) || p; };
  function bar(fraction, cls = '') { const outer = el('div', '', `pcx-bar ${cls}`); const inner = el('div', '', 'pcx-bar-fill'); inner.style.width = `${Math.max(0, Math.min(100, fraction * 100)).toFixed(1)}%`; outer.append(inner); outer.setAttribute('aria-hidden', 'true'); return outer; }
  function button(text, onClick, cls = 'btn quiet small') { const b = el('button', text, cls); b.type = 'button'; b.onclick = onClick; return b; }
  async function request(route, body) {
    const r = await fetch(route, body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const d = await r.json().catch(() => ({})); if (!r.ok) throw new Error(d.error || `Request failed (${r.status}).`); return d;
  }

  window.pcDiskView = function (view) {
    let stopped = false, timer = null, data = null, browsing = null, cleanupData = null, armed = null, armTimer = null;
    const head = el('div', '', 'page-head'), heading = el('div');
    heading.append(el('p', 'MY COMPUTER', 'eyebrow'), el('h1', 'Disk space'), el('p', 'Free space on every drive, what takes the space, and caches you can clear safely.', 'sub'));
    head.append(heading);
    const status = el('p', '', 'x-status'); status.setAttribute('role', 'status');
    const drives = card('Drives'), finder = card('Find big folders'), cleanup = card('Clean up');
    view.append(head, status, drives, finder, cleanup);
    const say = (text, error = false) => { if (stopped) return; status.textContent = text; status.className = `x-status${error ? ' c-red' : ''}`; };
    async function act(body, then) {
      try { const r = await request('/api/pc/disk', body); say(r.message || 'Done.'); await then?.(); }
      catch (e) { say(e.message, true); }
    }

    // ---------- drives ----------
    function renderDrives() {
      const list = (data.drives || []).filter(d => d.total >= 1024 ** 3), small = (data.drives || []).length - list.length;
      const rows = el('div', '', 'pcx-drives');
      for (const d of list) {
        const freeShare = d.free / d.total, row = el('div', '', 'pcx-drive');
        const line = el('div', '', 'pcx-drive-line');
        line.append(el('strong', `${d.drive}${d.label ? ` ${d.label}` : ''}`), el('span', `${size(d.free)} free of ${size(d.total)}`, freeShare < 0.05 ? 'c-red' : freeShare < 0.1 ? 'c-yellow' : 'hint'));
        const scan = button('Find big folders', () => startScan(d.root)); scan.setAttribute('aria-label', `Find big folders on ${d.drive}`);
        row.append(line, bar(1 - freeShare, freeShare < 0.05 ? 'pcx-bad' : freeShare < 0.1 ? 'pcx-warn' : ''), scan);
        rows.append(row);
      }
      drives.replaceChildren(el('h2', 'Drives'), rows);
      if (small) drives.append(el('p', `${small} small volume${small === 1 ? '' : 's'} under 1 GB (recovery or boot partitions) not shown.`, 'hint'));
    }

    // ---------- big folders ----------
    const pathInput = el('input'); pathInput.type = 'text'; pathInput.placeholder = 'C:\\ or D:\\Games'; pathInput.setAttribute('aria-label', 'Folder or drive to scan'); pathInput.className = 'pcx-path';
    const scanButton = button('Scan', () => startScan(pathInput.value), 'btn primary small');
    const cancelButton = button('Cancel', () => act({ action: 'cancel' }, refresh)); cancelButton.hidden = true;
    const scanBar = el('div', '', 'row pcx-scan-bar'); scanBar.append(pathInput, scanButton, cancelButton);
    const progress = el('p', '', 'hint'); progress.setAttribute('role', 'status');
    const saved = el('div', '', 'row pcx-saved'), browser = el('div');
    finder.append(el('p', 'Walks a drive or folder and lists what takes the space, biggest first. Only reads; a whole drive can take a few minutes.', 'hint'), scanBar, progress, saved, browser);
    async function startScan(target) {
      if (!target?.trim()) { say('Type a drive or folder, such as C:\\.', true); return; }
      pathInput.value = target;
      await act({ action: 'scan', path: target }, refresh);
    }
    function renderJob() {
      const j = data.job, running = Boolean(j?.running);
      scanButton.disabled = running; cancelButton.hidden = !running;
      if (running) progress.textContent = `Scanning ${j.root}: ${j.files.toLocaleString()} files, ${size(j.bytes)} so far… ${j.current}`;
      else if (j?.error) progress.textContent = `The scan stopped: ${j.error}`;
      else progress.textContent = '';
      saved.replaceChildren();
      if ((data.scans || []).length) {
        saved.append(el('span', 'Saved scans:', 'hint'));
        for (const s of data.scans) { const b = button(`${s.root} · ${size(s.bytes)}${s.partial ? ' (partial)' : ''}`, () => openFolder(s.root, null)); b.title = `Scanned ${new Date(s.at).toLocaleString()} in ${Math.round(s.durationMs / 1000)} s`; saved.append(b); }
      }
    }
    async function openFolder(root, dir) {
      try {
        const f = await request(`/api/pc/disk/folder?root=${encodeURIComponent(root)}${dir ? `&dir=${encodeURIComponent(dir)}` : ''}`);
        if (stopped) return; browsing = { root, dir: f.dir };
        const crumbs = el('nav', '', 'pcx-crumbs'); crumbs.setAttribute('aria-label', 'Folder path');
        // Crumbs from the scan root down: C:\ › Users › you (drive roots keep their backslash).
        const parts = [f.root];
        for (const segment of f.dir.slice(f.root.length).split(/[\\/]+/).filter(Boolean)) { const last = parts.at(-1); parts.push(/[\\/]$/.test(last) ? last + segment : `${last}\\${segment}`); }
        parts.forEach((p, i) => { if (i) crumbs.append(el('span', ' › ', 'hint')); crumbs.append(i === parts.length - 1 ? el('strong', i === 0 ? p : base(p)) : button(i === 0 ? p : base(p), () => openFolder(root, p), 'btn quiet small pcx-crumb')); });
        const head = el('div', '', 'pcx-browse-head');
        head.append(crumbs, el('span', `${size(f.bytes)} · scanned ${new Date(f.at).toLocaleString()}${f.partial ? ' · partial scan' : ''}`, 'hint'), button('Open in Explorer', () => act({ action: 'open', path: f.dir })));
        const rows = el('div', '', 'pcx-folders');
        const total = f.bytes || f.children.reduce((n, c) => n + c.bytes, 0) || 1;
        for (const c of f.children) {
          const row = el('div', '', 'pcx-folder');
          const name = button(base(c.path), () => openFolder(root, c.path), 'btn quiet small pcx-folder-name'); name.setAttribute('aria-label', `Open ${base(c.path)}, ${size(c.bytes)}`);
          row.append(name, bar(c.bytes / total), el('span', size(c.bytes), 'pcx-size'), button('Explorer', () => act({ action: 'open', path: c.path })));
          rows.append(row);
        }
        if (f.rest) { const row = el('div', '', 'pcx-folder'); row.append(el('span', 'Files here and smaller folders', 'hint pcx-folder-name'), bar(f.rest / total, 'pcx-dim'), el('span', size(f.rest), 'pcx-size'), el('span')); rows.append(row); }
        const parts2 = [head, rows];
        if (!f.children.length) parts2.push(el('p', 'No folder inside is 50 MB or more.', 'hint'));
        if (f.largestFiles.length) {
          const files = el('ul', '', 'pcx-files');
          for (const x of f.largestFiles) { const li = el('li'); li.append(el('span', size(x.bytes), 'pcx-size'), el('span', x.path), button('Show', () => act({ action: 'open', path: x.path }))); files.append(li); }
          parts2.push(el('h3', 'Largest files here'), files);
        }
        if (f.skipped) parts2.push(el('p', `${f.skipped.toLocaleString()} folders or files could not be read (Windows keeps them for administrators) and are not counted.`, 'hint'));
        browser.replaceChildren(...parts2);
      } catch (e) { say(e.message, true); }
    }

    // ---------- clean up ----------
    const cleanStatus = el('p', 'Measuring caches…', 'hint'); cleanStatus.setAttribute('role', 'status');
    const cleanList = el('div', '', 'pcx-clean');
    const storage = button('Open Settings → Storage', () => act({ action: 'storage-settings' }));
    cleanup.append(el('p', 'Caches Windows and your programs rebuild by themselves. Nothing is deleted until you confirm, files in use are skipped, and only these folders are touched.', 'hint'), cleanStatus, cleanList,
      el('p', 'Windows’ own temporary files and Windows Update downloads need administrator rights, which the panel never asks for. Clear them in Settings → Storage → Temporary files.', 'hint'), storage);
    function renderCleanup() {
      const c = cleanupData; if (!c) return;
      cleanStatus.textContent = `Measured ${new Date(c.at).toLocaleTimeString()}.${c.job?.message ? ` Last clean-up: ${c.job.message}` : c.job?.error ? ` Last clean-up failed: ${c.job.error}` : ''}`;
      cleanList.replaceChildren(...c.items.map(item => {
        const row = el('article', '', 'pcx-clean-item'), text = el('div');
        const amount = item.readOnly ? size(item.bytes) : item.id === 'recycle' ? `${size(item.bytes)} in ${item.files.toLocaleString()} items` : item.clearable === item.bytes ? size(item.bytes) : `${size(item.clearable)} of ${size(item.bytes)} can be cleared`;
        text.append(el('strong', item.name), el('span', ` · ${amount}`, 'hint'), el('p', item.what, 'hint'));
        const actions = el('div', '', 'row');
        if (!item.readOnly && item.clearable > 0) {
          const isArmed = armed === item.id;
          const label = isArmed ? `Yes, delete ${size(item.clearable)}` : item.id === 'recycle' ? 'Empty Recycle Bin' : `Clear ${size(item.clearable)}`;
          const b = button(label, () => {
            if (armed !== item.id) { armed = item.id; clearTimeout(armTimer); armTimer = setTimeout(() => { armed = null; renderCleanup(); }, 6000); renderCleanup(); return; }
            armed = null; clearTimeout(armTimer); b.disabled = true; cleanStatus.textContent = `Clearing ${item.name}…`;
            act({ action: 'clear', id: item.id }, () => loadCleanup(true));
          }, isArmed ? 'btn amber small' : 'btn quiet small');
          actions.append(b);
          if (isArmed) actions.append(el('span', 'Click again to confirm.', 'hint'));
        }
        if (item.folder) actions.append(button('Open folder', () => act({ action: 'open', path: item.folder })));
        row.append(text, actions);
        return row;
      }));
    }
    async function loadCleanup(refreshSizes = false) {
      try { cleanupData = await request(`/api/pc/disk/cleanup${refreshSizes ? '?refresh=1' : ''}`); if (!stopped) renderCleanup(); }
      catch (e) { if (!stopped) { cleanStatus.textContent = e.message; cleanStatus.className = 'hint c-red'; } }
    }

    async function refresh() {
      try {
        const next = await request('/api/pc/disk'); if (stopped) return;
        const wasRunning = data?.job?.running; data = next;
        renderDrives(); renderJob();
        if (wasRunning && !data.job?.running && data.job?.root) openFolder(data.job.root, null);
        else if (!browsing && data.scans?.length) openFolder(data.scans[0].root, null);
        clearTimeout(timer); if (data.job?.running) timer = setTimeout(refresh, 1500);
      } catch (e) { say(e.message, true); }
    }
    refresh(); loadCleanup();
    return () => { stopped = true; clearTimeout(timer); clearTimeout(armTimer); };
  };
})();
