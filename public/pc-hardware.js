'use strict';
(() => {
  const el = (tag, text = '', className = '') => { const node = document.createElement(tag); node.textContent = text; if (className) node.className = className; return node; };
  const number = value => value !== null && value !== undefined && Number.isFinite(Number(value));
  function bytes(value) { if (!number(value)) return '—'; const units = ['KB', 'MB', 'GB', 'TB']; let n = Number(value) / 1024, i = 0; while (Math.abs(n) >= 1024 && i < units.length - 1) { n /= 1024; i++; } return n.toFixed(1) + ' ' + units[i]; }
  function date(value) { if (value === null || value === undefined || !Number.isFinite(new Date(value).getTime())) return 'Not checked yet'; const at = new Date(value), minutes = Math.floor((Date.now() - at.getTime()) / 60000); const ago = minutes < 0 || minutes >= 10080 ? '' : minutes < 1 ? 'just now' : minutes < 60 ? minutes + 'm ago' : minutes < 1440 ? Math.floor(minutes / 60) + 'h ago' : Math.floor(minutes / 1440) + 'd ago'; return at.toLocaleString() + (ago ? ' · ' + ago : ''); }
  const speed = value => number(value) ? Number(value).toLocaleString() + ' MT/s' : 'Unknown';
  const healthKind = value => /^healthy$/i.test(value || '') ? 'good' : /warning|degraded/i.test(value || '') ? 'warning' : /unhealthy|failed|critical|lost|error/i.test(value || '') ? 'bad' : 'unknown';
  function badge(text, kind) { return el('span', text, 'badge ' + (kind === 'good' ? 'on' : kind === 'bad' ? 'off' : kind === 'warning' ? 'warn' : '')); }
  function table(headings, rows, caption) { const wrap = el('div', '', 'table-wrap'), node = el('table', '', 'x-table'), head = el('thead'), row = el('tr'), body = el('tbody'); node.append(el('caption', caption, 'sr-only')); for (const name of headings) { const th = el('th', name); th.scope = 'col'; row.append(th); } head.append(row); for (const values of rows) { const tr = el('tr'); for (const value of values) { const cell = el('td'); if (value && typeof value === 'object' && value.nodeType) cell.append(value); else cell.textContent = value == null ? '—' : String(value); tr.append(cell); } body.append(tr); } node.append(head, body); wrap.append(node); return wrap; }
  function card(title) { const node = el('section', '', 'pc-card'); node.append(el('h2', title)); return node; }
  window.pcHardwareView = function (view) {
    let stopped = false, busy = false, checking = false, revision = 0;
    const controllers = new Set();
    const message = el('p', 'Reading hardware history…', 'x-status'); message.setAttribute('role', 'status');
    const check = el('button', 'Check now', 'btn primary'); check.type = 'button';
    const head = el('div', '', 'page-head'), heading = el('div'); heading.append(el('p', 'MY COMPUTER', 'eyebrow'), el('h1', 'Hardware'), el('p', 'Check memory speed, Windows drive health and changes to your PC.', 'sub')); head.append(heading, check);
    const checked = el('p', '', 'hint'), memory = card('Memory speed check'), drives = card('Drive health'), volumes = card('Free space per volume'), changes = card('Hardware change log'), note = el('p', '', 'hint'), overview = el('a', 'My PC → Your PC: full specifications'); overview.href = '/pc'; overview.setAttribute('data-link', '');
    // Drivers and Bluetooth batteries (pc-stability.js).
    const devices = window.PanelDevices?.section() || null;
    view.append(head, message, checked, memory, drives, volumes, ...(devices ? [devices.el] : []), changes, note, overview);
    function status(text, error = false) { if (stopped) return; message.textContent = text; message.className = 'x-status' + (error ? ' c-red' : ''); }
    function controls() { if (!stopped) check.disabled = busy || checking; }
    async function request(body) { const controller = new AbortController(); controllers.add(controller); try { const response = await fetch('/api/pc/hardware', body === undefined ? { signal: controller.signal } : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: controller.signal }); const data = await response.json().catch(() => ({})); if (!response.ok) throw new Error(data.error || 'Request failed (' + response.status + ').'); return data; } finally { controllers.delete(controller); } }
    function render(data) {
      checking = !!data.checking; controls(); checked.textContent = 'Last check: ' + date(data.checkedAt) + (checking ? ' · A check is running.' : ''); note.textContent = data.adminNote || '';
      memory.replaceChildren(el('h2', 'Memory speed check'));
      if (data.memory) { const m = data.memory; memory.append(el('p', m.text || 'Memory speed information is unavailable.', m.verdict === 'below' ? 'c-yellow' : ''), table(['Slot', 'Size', 'Part', 'Maker', 'Rated', 'Running'], (m.sticks || []).map(stick => [stick.slot || 'Unknown', bytes(stick.bytes), stick.part || 'Unknown', stick.maker || 'Unknown', speed(stick.rated), speed(stick.running)]), 'Installed memory sticks')); }
      else memory.append(el('p', 'No memory speed reading is available yet.', 'empty'));
      drives.replaceChildren(el('h2', 'Drive health'), el('p', 'The squares show the last 30 recorded daily Windows health results. Point to or focus a square for its date and status.', 'hint'));
      const driveList = el('div', '', 'x-stack');
      for (const drive of data.drives || []) {
        const item = el('article', '', 'x-block'), line = el('div', '', 'x-row'); line.append(el('h3', drive.name || 'Unnamed drive'), badge(drive.current?.health || 'Unknown', healthKind(drive.current?.health)), badge(drive.present ? 'Present' : 'Absent', drive.present ? 'good' : 'unknown')); item.append(line, el('p', [drive.bus || 'Unknown bus', drive.media || 'Unknown media', bytes(drive.bytes)].join(' · '), 'hint'));
        if (drive.current?.operational) item.append(el('p', 'Windows operational status: ' + drive.current.operational, 'hint'));
        if (!drive.present) item.append(el('p', 'Last seen: ' + date(drive.lastSeen), 'hint'));
        const strip = el('div', '', 'x-health-strip'); strip.setAttribute('role', 'list'); strip.setAttribute('aria-label', (drive.name || 'Drive') + ' daily health history');
        for (const sample of (drive.history || []).slice(-30)) { const square = el('span', '', 'x-health-square x-' + healthKind(sample.health)); const label = sample.date + ': ' + (sample.health || 'Unknown') + (sample.operational ? ' · ' + sample.operational : ''); square.title = label; square.setAttribute('aria-label', label); square.setAttribute('role', 'listitem'); square.tabIndex = 0; strip.append(square); }
        item.append(strip.childElementCount ? strip : el('p', 'No daily health history recorded.', 'hint')); driveList.append(item);
      }
      drives.append(driveList.childElementCount ? driveList : el('p', 'No drive readings are available yet. Choose Check now to read Windows health.', 'empty'));
      const rows = (data.volumes || []).map(volume => {
        const delta = el('span', number(volume.change30d) ? (Number(volume.change30d) > 0 ? '+' : Number(volume.change30d) < 0 ? '−' : '') + bytes(Math.abs(Number(volume.change30d))) : 'Collecting history', number(volume.change30d) ? Number(volume.change30d) > 0 ? 'c-green' : Number(volume.change30d) < 0 ? 'c-red' : 'c-dim' : 'c-dim');
        let spark = el('span', 'No history', 'hint'); const history = (volume.history || []).slice(-30).map(sample => sample.free); if (window.PanelCharts && history.length) { spark = window.PanelCharts.spark(history); spark.setAttribute('aria-label', volume.drive + ' recorded free space, last ' + history.length + ' readings'); }
        const drive = el('div', '', 'x-row'); drive.append(el('strong', volume.drive || 'Unknown'), badge(volume.present ? 'Present' : 'Absent', volume.present ? 'good' : 'unknown'));
        return [drive, volume.label || '—', bytes(volume.free) + ' free of ' + bytes(volume.bytes), delta, spark];
      });
      volumes.replaceChildren(el('h2', 'Free space per volume'), rows.length ? table(['Drive', 'Label', 'Free of total', 'Change over 30 days', 'Free space history'], rows, 'Volume free space and recorded change') : el('p', 'No volume readings are available yet.', 'empty'));
      changes.replaceChildren(el('h2', 'Hardware change log'));
      if (!(data.changes || []).length) changes.append(el('p', 'No hardware or driver changes recorded. Future checks compare against the first complete specification reading.', 'empty'));
      for (const entry of data.changes || []) { const group = el('article', '', 'x-block'); group.append(el('h3', date(entry.at))); const list = el('ul', '', 'x-list'); for (const change of entry.changes || []) { const item = el('li'); item.append(el('strong', change.what + ': '), el('span', (change.before ?? 'Not present') + ' → ' + (change.after ?? 'Not present'))); list.append(item); } group.append(list); changes.append(group); }
    }
    async function refresh() { const version = revision; try { const data = await request(); if (stopped || version !== revision) return; render(data); if (!busy) status('Hardware history is up to date.'); } catch (error) { if (!stopped && version === revision && error.name !== 'AbortError') status(error.message, true); } }
    check.addEventListener('click', async () => { if (stopped || busy) return; busy = true; revision++; controls(); status('Checking Windows drives and hardware…'); try { const result = await request({ action: 'check' }); if (stopped) return; status(result.message || 'Check completed.'); await refresh(); if (stopped) return; } catch (error) { if (!stopped && error.name !== 'AbortError') status(error.message, true); } finally { busy = false; if (!stopped) controls(); } });
    refresh();
    return () => { stopped = true; for (const controller of controllers) controller.abort(); controllers.clear(); devices?.stop(); };
  };
})();
