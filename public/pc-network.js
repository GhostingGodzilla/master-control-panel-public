'use strict';
// My PC → Network: live speed, connection quality history, outages, data per day and ports in use.
(() => {
  const el = (tag, text = '', className = '') => { const n = document.createElement(tag); n.textContent = text; if (className) n.className = className; return n; };
  const card = title => { const n = el('section', '', 'pc-card'); n.append(el('h2', title)); return n; };
  const finite = v => v !== null && v !== undefined && Number.isFinite(Number(v));
  function size(n) { if (!finite(n)) return '—'; const u = ['B', 'KB', 'MB', 'GB', 'TB']; let v = Number(n), i = 0; while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; } return `${v.toFixed(v >= 100 || i === 0 ? 0 : 1)} ${u[i]}`; }
  // Network speeds read best in bits per second, like an internet plan.
  function speed(bytesPerSecond) { if (!finite(bytesPerSecond)) return '—'; const bits = bytesPerSecond * 8; return bits >= 1e9 ? `${(bits / 1e9).toFixed(2)} Gbps` : bits >= 1e6 ? `${(bits / 1e6).toFixed(1)} Mbps` : bits >= 1e3 ? `${Math.round(bits / 1e3)} kbps` : `${Math.round(bits)} bps`; }
  const ms = v => !finite(v) ? '—' : v < 1 ? '<1 ms' : `${Math.round(v)} ms`;
  const when = t => new Date(t).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' });
  function tile(label, value, detail, cls = '') { const n = el('div', '', 'summary-card'); n.append(el('span', label, 'summary-label'), el('strong', value, cls), el('span', detail, 'hint')); return n; }
  function table(headings, rows, caption) {
    const wrap = el('div', '', 'table-wrap'), t = el('table', '', 'x-table'), head = el('thead'), hr = el('tr'), body = el('tbody');
    t.append(el('caption', caption, 'sr-only'));
    for (const h of headings) { const th = el('th', h); th.scope = 'col'; hr.append(th); }
    head.append(hr);
    for (const cells of rows) { const tr = el('tr'); for (const c of cells) { const td = el('td'); if (c?.nodeType) td.append(c); else td.textContent = c ?? '—'; tr.append(td); } body.append(tr); }
    t.append(head, body); wrap.append(t); return wrap;
  }
  async function getJSON(route, signal) {
    const r = await fetch(route, { signal }); const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(d.error || `Request failed (${r.status}).`); return d;
  }

  window.pcNetworkView = function (view) {
    let stopped = false, range = '24h', liveTimer = null, historyTimer = null, historySig = '', portsData = null;
    const controllers = new Set();
    const fetchJSON = route => { const c = new AbortController(); controllers.add(c); return getJSON(route, c.signal).finally(() => controllers.delete(c)); };
    const head = el('div', '', 'page-head'), heading = el('div');
    heading.append(el('p', 'MY COMPUTER', 'eyebrow'), el('h1', 'Network'), el('p', 'Your connection’s speed and quality, outages, and which programs use which ports.', 'sub'));
    const toggle = el('div', '', 'row pcx-toggle'); toggle.setAttribute('role', 'group'); toggle.setAttribute('aria-label', 'History range');
    const rangeButtons = [['24h', '24 hours'], ['7d', '7 days']].map(([value, label]) => { const b = el('button', label, 'btn quiet small'); b.type = 'button'; b.dataset.range = value; b.setAttribute('aria-pressed', String(value === range)); b.onclick = () => { range = value; for (const x of rangeButtons) x.setAttribute('aria-pressed', String(x.dataset.range === range)); historySig = ''; loadHistory(); }; return b; });
    toggle.append(...rangeButtons); head.append(heading, toggle);
    const status = el('p', 'Reading the connection…', 'x-status'); status.setAttribute('role', 'status');
    const live = el('div', '', 'summary-grid');
    const quality = card('Connection quality'), outages = card('Outages'), usage = card('Data used per day'), ports = card('Ports in use');
    view.append(head, status, live, quality, outages, usage, ports);

    async function loadLive() {
      try {
        const d = await fetchJSON('/api/pc/network/live');
        if (stopped) return;
        const lossText = p => p ? (p.lost ? `${p.lost} of ${p.sent} pings lost` : 'No pings lost') : 'Measured once a minute';
        live.replaceChildren(
          tile('Download now', speed(d.download), d.download === null ? 'Measuring…' : 'This PC, all programs'),
          tile('Upload now', speed(d.upload), d.upload === null ? 'Measuring…' : 'This PC, all programs'),
          tile('Router', d.router ? (d.router.lost === d.router.sent ? 'No answer' : ms(d.router.ms)) : '—', d.gateway ? `${d.gateway} · ${lossText(d.router)}` : lossText(d.router), d.router?.lost ? 'c-yellow' : ''),
          tile('Internet', d.internet ? (d.internet.lost === d.internet.sent ? 'No answer' : ms(d.internet.ms)) : '—', `${d.internet?.host || '1.1.1.1'} · ${lossText(d.internet)}`, d.internet?.lost === d.internet?.sent && d.internet ? 'c-red' : d.internet?.lost ? 'c-yellow' : ''));
      } catch (e) { if (!stopped && e.name !== 'AbortError') { status.textContent = e.message; status.className = 'x-status c-red'; } }
    }

    async function loadHistory() {
      try {
        const d = await fetchJSON(`/api/pc/network?range=${range}`);
        if (stopped) return;
        const sig = JSON.stringify(d); if (sig === historySig) return; historySig = sig;
        const s = d.summary;
        status.className = 'x-status';
        status.textContent = d.minutes ? `${d.minutes.toLocaleString()} minutes recorded in this range. Pings: 4 to your router and 4 to ${d.host} once a minute.` : 'No history yet: the first reading is taken a minute after the panel starts.';
        const xFormat = range === '24h' ? t => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : t => new Date(t).toLocaleDateString([], { weekday: 'short', day: 'numeric' });
        const series = (name, key) => ({ name, points: d.points.map(p => ({ x: p.t, y: p[key] })) });
        const charts = window.PanelCharts;
        quality.replaceChildren(el('h2', 'Connection quality'));
        if (s.internetMs !== null) {
          const loss = s.internetLoss === null ? '' : s.internetLoss === 0 ? ' No pings were lost.' : ` ${s.internetLoss}% of pings were lost.`;
          quality.append(el('p', `Internet: ${ms(s.internetMs)} on average, ${ms(s.internetP95)} or better 95% of the time. Router: ${ms(s.routerMs)} on average.${loss}`, s.internetLoss >= 1 ? 'c-yellow' : ''));
        }
        if (charts) {
          quality.append(charts.line({ series: [series('Internet', 'internetMs'), series('Router', 'routerMs')], height: 220, yLabel: 'Ping (ms)', invert: false, xFormat, yFormat: v => `${Math.round(v)} ms` }));
          if (d.points.some(p => p.internetLoss > 0 || p.routerLoss > 0)) quality.append(el('h3', 'Lost pings'), charts.line({ series: [series('Internet', 'internetLoss'), series('Router', 'routerLoss')], height: 180, yLabel: 'Lost (%)', xFormat, yFormat: v => `${Math.round(v)}%` }));
          quality.append(el('h3', 'Speed (average)'), charts.line({ series: [{ name: 'Download', points: d.points.map(p => ({ x: p.t, y: finite(p.download) ? p.download * 8 / 1e6 : null })) }, { name: 'Upload', points: d.points.map(p => ({ x: p.t, y: finite(p.upload) ? p.upload * 8 / 1e6 : null })) }], height: 180, yLabel: 'Mbps', xFormat, yFormat: v => `${v.toFixed(1)} Mbps` }));
        }
        outages.replaceChildren(el('h2', 'Outages'));
        if (!d.outages.length) outages.append(el('p', 'No outages in this period: the internet answered every minute.', 'hint'));
        else {
          outages.append(el('p', `${d.outages.length} outage${d.outages.length === 1 ? '' : 's'}, ${s.outageMinutes} min in total. “Router” means this PC could not reach your router either (cable, Wi-Fi or the router itself); “Internet” means the router answered, so the line or your provider had the problem.`, 'hint'));
          outages.append(table(['Started', 'Length', 'Where'], d.outages.map(o => [when(o.start), o.ongoing ? `${o.minutes} min so far` : `${o.minutes} min`, o.cause === 'router' ? 'Router' : 'Internet']), 'Internet outages'));
        }
        usage.replaceChildren(el('h2', 'Data used per day'), el('p', `In this range: ${size(s.downloaded)} downloaded, ${size(s.uploaded)} uploaded. Counted only while the panel runs.`, 'hint'));
        if (charts) usage.append(charts.bars({ items: d.days.map(x => ({ label: new Date(`${x.date}T12:00`).toLocaleDateString([], { weekday: 'short', day: 'numeric' }), value: x.download / 1024 ** 3 })), format: v => `${v.toFixed(1)} GB` }), el('p', 'Bars show downloads per day.', 'hint'));
      } catch (e) { if (!stopped && e.name !== 'AbortError') { status.textContent = e.message; status.className = 'x-status c-red'; } }
    }

    // ---------- ports ----------
    const filter = el('input'); filter.type = 'search'; filter.placeholder = 'Port number or program'; filter.setAttribute('aria-label', 'Filter ports by number or program');
    const showWindows = el('input'); showWindows.type = 'checkbox';
    const windowsLabel = el('label', '', 'check'); windowsLabel.append(showWindows, ' Show Windows’ own services');
    const refreshPorts = el('button', 'Refresh', 'btn quiet small'); refreshPorts.type = 'button';
    const portsStatus = el('p', 'Reading ports…', 'hint'); portsStatus.setAttribute('role', 'status');
    const portsBody = el('div');
    const portsBar = el('div', '', 'row pcx-ports-bar'); portsBar.append(filter, windowsLabel, refreshPorts);
    ports.append(el('p', '“Open to your network” means other devices could connect if Windows Firewall allows it; “This PC only” means only programs on this PC can.', 'hint'), portsBar, portsStatus, portsBody);
    function renderPorts() {
      if (!portsData) return;
      const q = filter.value.trim().toLowerCase(), number = /^\d{1,5}$/.test(q) ? Number(q) : null;
      const match = p => !q || (number !== null ? p.ports.some(x => x.port === number) : `${p.name} ${p.label || ''}`.toLowerCase().includes(q));
      const shown = portsData.programs.filter(p => (showWindows.checked || !p.windows || number !== null) && match(p));
      const hidden = portsData.programs.filter(p => p.windows && !showWindows.checked && match(p)).length;
      portsStatus.textContent = `${portsData.count} ports in use by ${portsData.programs.length} programs · read ${new Date(portsData.at).toLocaleTimeString()}${hidden && number === null ? ` · ${hidden} Windows services hidden` : ''}`;
      if (!shown.length) { portsBody.replaceChildren(el('p', number !== null ? `Port ${number} is free: no program is listening on it.` : 'No program matches.', number !== null ? 'c-green' : 'hint')); return; }
      portsBody.replaceChildren(table(['Program', 'Ports', 'Open connections'], shown.map(p => {
        const name = el('div'); name.append(el('strong', p.label || p.name)); if (p.label) name.append(el('span', ` ${p.name}`, 'hint'));
        if (p.windows) name.append(' ', el('span', 'Windows', 'badge'));
        const list = el('div', '', 'pcx-port-list');
        for (const x of p.ports) { const item = el('span', `${x.proto} ${x.port}`, `pcx-port pcx-${x.exposure}${number === x.port ? ' pcx-hit' : ''}`); item.title = x.exposureText; item.setAttribute('aria-label', `${x.proto} port ${x.port}, ${x.exposureText}`); list.append(item); }
        return [name, list, String(p.connections || 0)];
      }), 'Programs listening on ports'), el('p', 'Green: this PC only · blue: open to your network · grey: one network address. Point at a port for details.', 'hint'));
    }
    async function loadPorts(refresh = false) {
      refreshPorts.disabled = true;
      try { portsData = await fetchJSON(`/api/pc/network/ports${refresh ? '?refresh=1' : ''}`); if (!stopped) renderPorts(); }
      catch (e) { if (!stopped && e.name !== 'AbortError') { portsStatus.textContent = e.message; portsStatus.className = 'hint c-red'; } }
      finally { if (!stopped) refreshPorts.disabled = false; }
    }
    filter.addEventListener('input', renderPorts); showWindows.addEventListener('change', renderPorts); refreshPorts.addEventListener('click', () => loadPorts(true));

    loadLive(); loadHistory(); loadPorts();
    liveTimer = setInterval(loadLive, 3000); historyTimer = setInterval(loadHistory, 60000);
    return () => { stopped = true; clearInterval(liveTimer); clearInterval(historyTimer); for (const c of controllers) c.abort(); };
  };
})();
