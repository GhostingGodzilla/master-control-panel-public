'use strict';
(() => {
  const el = (tag, text = '', className = '') => { const node = document.createElement(tag); node.textContent = text; if (className) node.className = className; return node; };
  const date = value => value == null || !Number.isFinite(new Date(value).getTime()) ? 'Unknown' : new Date(value).toLocaleString();
  const day = value => new Date(value).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
  const statusLine = text => { const n = el('p', text, 'x-status'); n.setAttribute('role', 'status'); return n; };
  const card = title => { const n = el('section', '', 'pc-card'); n.append(el('h2', title)); return n; };
  const table = (heads, rows, caption) => {
    const wrap = el('div', '', 'table-wrap'), node = el('table', '', 'x-table'), thead = el('thead'), hr = el('tr'), body = el('tbody');
    node.append(el('caption', caption, 'sr-only'));
    for (const h of heads) { const th = el('th', h); th.scope = 'col'; hr.append(th); } thead.append(hr);
    for (const values of rows) { const tr = el('tr'); for (const value of values) { const td = el('td'); if (value?.nodeType) td.append(value); else td.textContent = value == null ? '—' : String(value); tr.append(td); } body.append(tr); }
    node.append(thead, body); wrap.append(node); return wrap;
  };
  const fmtDay = at => at == null ? '' : day(at);
  const levelClass = level => level === 'error' ? 'c-red' : level === 'warn' ? 'c-yellow' : level === 'ok' ? 'c-green' : 'c-dim';
  const count = items => (items || []).length;
  window.pcStabilityView = function (view) {
    let stopped = false, busy = false, revision = 0, signature = '';
    const controllers = new Set();
    const head = el('div', '', 'page-head'), title = el('div'), label = el('label', 'Date range '), select = document.createElement('select');
    select.setAttribute('aria-label', 'Date range');
    for (const value of ['30', '90']) { const option = el('option', value + ' days'); option.value = value; select.append(option); }
    const refresh = el('button', 'Refresh', 'btn primary'); refresh.type = 'button';
    const actions = el('div', '', 'row'); label.append(select); actions.append(label, refresh);
    title.append(el('p', 'MY COMPUTER', 'eyebrow'), el('h1', 'Stability & security'), el('p', 'Bluescreens, sudden shutdowns, hardware errors, program crashes and Windows Security.', 'sub'));
    head.append(title, actions);
    const status = statusLine('Reading Windows stability history…');
    const verdict = el('section', '', 'stab-verdict'), stats = el('div', '', 'summary-grid'), stripCard = card('Daily activity'), timeline = card('What happened'), programs = card('Programs that crashed'), memory = card('Memory tests'), security = card('Windows Security');
    view.append(head, status, verdict, stats, stripCard, timeline, programs, memory, security);
    async function request() {
      const controller = new AbortController(); controllers.add(controller);
      try {
        const response = await fetch('/api/pc/stability?days=' + select.value + (busy ? '&refresh=1' : ''), { signal: controller.signal });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(data.error || 'Request failed (' + response.status + ').');
        return data;
      } finally { controllers.delete(controller); }
    }
    function render(data) {
      const next = JSON.stringify(data); if (next === signature) return; signature = next;
      const v = data.verdict || { level: 'warn', text: 'Windows stability information is unavailable.' };
      verdict.replaceChildren(el('strong', 'What this means'), el('p', v.text || 'No summary is available.', 'stab-verdict-text ' + levelClass(v.level)));
      const appCount = (data.appCrashes || []).reduce((n, app) => n + Number(app.crashes || 0) + Number(app.hangs || 0), 0);
      const items = [
        ['Bluescreens', count(data.bluescreens), data.bluescreens?.[0]?.at],
        ['Sudden shutdowns', count(data.suddenShutdowns), data.suddenShutdowns?.[0]?.at],
        ['Hardware errors', count(data.hardwareErrors), data.hardwareErrors?.[0]?.at],
        ['Program crashes', appCount, data.appCrashes?.[0]?.last]
      ];
      stats.replaceChildren();
      for (const [name, value, latest] of items) { const tile = el('article', '', 'summary-card'); tile.append(el('span', name, 'summary-label'), el('strong', String(value)), el('span', latest ? 'Latest: ' + fmtDay(latest) : 'None recorded', 'hint')); stats.append(tile); }
      stripCard.replaceChildren(el('h2', 'Daily activity'), el('p', 'Each square shows the most serious event recorded that day.', 'hint'));
      const strip = el('div', '', 'stab-day-strip'); strip.setAttribute('role', 'list'); strip.setAttribute('aria-label', 'Daily stability events');
      const end = new Date(), days = Number(data.days) || 30, events = [];
      for (const e of data.bluescreens || []) events.push({ at: e.at, type: 'Bluescreen', level: 'error' });
      for (const e of data.hardwareErrors || []) events.push({ at: e.at, type: e.corrected ? 'Corrected hardware error' : 'Uncorrected hardware error', level: e.corrected ? 'info' : 'error' });
      for (const e of data.suddenShutdowns || []) events.push({ at: e.at, type: 'Sudden shutdown', level: 'warn' });
      const rank = { error: 3, warn: 2, info: 1, ok: 0 };
      for (let i = days - 1; i >= 0; i--) {
        const dt = new Date(end.getFullYear(), end.getMonth(), end.getDate() - i), start = new Date(dt.getFullYear(), dt.getMonth(), dt.getDate()).getTime(), finish = start + 86400000;
        const found = events.filter(e => e.at >= start && e.at < finish).sort((a, b) => rank[b.level] - rank[a.level]);
        const label = dt.toLocaleDateString() + (found.length ? ': ' + found.map(e => e.type).join(', ') : ': no events');
        const square = el('span', '', 'stab-day ' + (found[0] ? 'stab-' + found[0].level : 'stab-clear')); square.title = label; square.setAttribute('aria-label', label); square.setAttribute('role', 'listitem'); square.tabIndex = 0; strip.append(square);
      }
      stripCard.append(strip);
      const timelineEvents = [];
      for (const e of data.bluescreens || []) timelineEvents.push({ at: e.at, text: `Bluescreen: ${e.name} (${e.code}). ${e.meaning}`, level: 'error' });
      for (const e of data.suddenShutdowns || []) timelineEvents.push({ at: e.at, text: 'Your PC shut off without warning.', level: 'warn' });
      for (const e of data.hardwareErrors || []) timelineEvents.push({ at: e.at, text: `${e.corrected ? 'Corrected' : 'Uncorrected'} hardware error: ${e.component} — ${e.type}.`, level: e.corrected ? 'info' : 'error' });
      for (const e of data.memoryTests || []) timelineEvents.push({ at: e.at, text: 'Windows Memory Diagnostic: ' + (e.text || (e.passed ? 'passed' : 'errors found')), level: e.passed ? 'info' : 'error' });
      const times = n => n === 1 ? 'once' : n === 2 ? 'twice' : `${n} times`;
      for (const app of data.appCrashes || []) timelineEvents.push({ at: app.last, text: `${app.app} ${[app.crashes ? `crashed ${times(app.crashes)}` : '', app.hangs ? `stopped responding ${times(app.hangs)}` : ''].filter(Boolean).join(' and ')} in this period.`, level: 'warn' });
      timelineEvents.sort((a, b) => b.at - a.at);
      timeline.replaceChildren(el('h2', 'What happened'));
      if (!timelineEvents.length) timeline.append(el('p', 'No events were recorded in this period.', 'empty'));
      let groupDay = '';
      for (const event of timelineEvents) {
        const key = new Date(event.at).toLocaleDateString();
        if (key !== groupDay) { groupDay = key; timeline.append(el('h3', key, 'stab-timeline-day')); }
        const item = el('article', '', 'stab-event'); item.append(el('time', date(event.at), 'hint'), el('p', event.text, levelClass(event.level))); timeline.append(item);
      }
      programs.replaceChildren(el('h2', 'Programs that crashed'));
      const apps = data.appCrashes || [];
      programs.append(apps.length ? table(['Program', 'Crashes', 'Hangs', 'Last seen'], apps.map(a => [a.app, a.crashes, a.hangs, date(a.last)]), 'Programs that crashed or stopped responding') : el('p', 'No program crashes or hangs were recorded.', 'empty'));
      memory.replaceChildren(el('h2', 'Memory tests'));
      if (data.memoryTests?.length) memory.append(table(['Date', 'Result'], data.memoryTests.map(m => [date(m.at), el('span', m.text || (m.passed ? 'Passed' : 'Errors found'), m.passed ? 'c-green' : 'c-red')]), 'Windows Memory Diagnostic results'));
      else memory.append(el('p', 'No Windows Memory Diagnostic results were found.', 'empty'));
      const sec = data.security || {};
      security.replaceChildren(el('h2', 'Windows Security'));
      if (sec.note) security.append(el('p', sec.note + '.', 'c-yellow'));
      const lines = [
        ['Antivirus', sec.antivirusActive ? 'On' : 'Off', sec.antivirusActive ? 'c-green' : 'c-yellow'],
        ['Real-time protection', sec.realTimeProtectionEnabled === true ? 'On' : sec.realTimeProtectionEnabled === false ? 'Off' : 'Unknown', sec.realTimeProtectionEnabled === false ? 'c-red' : sec.realTimeProtectionEnabled ? 'c-green' : 'c-dim'],
        ['Virus definitions', sec.signatureAge == null ? 'Unknown' : sec.signatureAge + ' days old', sec.signatureAge > 7 ? 'c-yellow' : ''],
        ['Last quick scan', date(sec.quickScanEndTime), ''],
        ['Last full scan', date(sec.fullScanEndTime), '']
      ];
      const secList = el('dl', '', 'stab-security-list');
      for (const [key, value, cls] of lines) { secList.append(el('dt', key), el('dd', value, cls)); }
      for (const f of sec.firewall || []) { secList.append(el('dt', (f.name || 'Windows') + ' firewall'), el('dd', f.enabled ? 'On' : 'Off', f.enabled ? 'c-green' : 'c-red')); }
      security.append(secList, el('p', 'Open Windows Security to review or change these settings.', 'hint'));
      status.textContent = 'Windows history checked ' + date(data.checkedAt) + (Object.keys(data.errors || {}).length ? ' · Some readings were unavailable.' : '.');
      status.className = 'x-status' + (Object.keys(data.errors || {}).length ? ' c-yellow' : '');
    }
    async function load() {
      const current = revision;
      try { const data = await request(); if (!stopped && current === revision) render(data); }
      catch (error) { if (!stopped && error.name !== 'AbortError') { status.textContent = error.message; status.className = 'x-status c-red'; } }
    }
    refresh.addEventListener('click', () => { if (busy) return; busy = true; revision++; refresh.disabled = true; status.textContent = 'Refreshing Windows history…'; load().finally(() => { busy = false; if (!stopped) refresh.disabled = false; }); });
    select.addEventListener('change', () => { revision++; load(); });
    load();
    return () => { stopped = true; for (const controller of controllers) controller.abort(); controllers.clear(); };
  };

  window.PanelDevices = {
    section() {
      let stopped = false, controller = null, signature = '';
      const root = el('section', '', 'section'), head = el('div', '', 'section-head'), heading = el('h2', 'Drivers and Bluetooth batteries'), refresh = el('button', 'Refresh', 'btn quiet small');
      refresh.type = 'button'; head.append(heading, refresh);
      const status = statusLine('Reading device information…'), grid = el('div', '', 'stab-device-grid'), driverCard = card('Drivers'), btCard = card('Bluetooth batteries');
      grid.append(driverCard, btCard); root.append(head, status, grid);
      async function load(force = false) {
        if (controller) controller.abort(); controller = new AbortController(); refresh.disabled = true;
        try {
          const response = await fetch('/api/pc/devices' + (force ? '?refresh=1' : ''), { signal: controller.signal });
          const data = await response.json().catch(() => ({})); if (!response.ok) throw new Error(data.error || 'Request failed (' + response.status + ').');
          if (stopped) return;
          const sig = JSON.stringify(data); if (sig === signature) { status.textContent = 'Device information is up to date.'; return; } signature = sig;
          driverCard.replaceChildren(el('h2', 'Drivers'));
          const all = data.drivers || [], old = all.filter(d => d.old);
          const row = d => {
            const device = el('span'); device.append(document.createTextNode(d.device + ' '));
            if (d.old) device.append(el('span', 'Old', 'badge warn'));
            return [device, d.provider, d.version, d.date === 'Windows/Intel generic date' ? 'Windows/Intel generic date' : new Date(d.date).toLocaleDateString(), d.ageYears == null ? 'Unknown' : d.ageYears.toFixed(1) + ' years'];
          };
          const heads = ['Device', 'Provider', 'Version', 'Date', 'Age'];
          if (!all.length) driverCard.append(el('p', 'No signed driver information is available.', 'empty'));
          else if (old.length) driverCard.append(el('p', `${old.length} of ${all.length} drivers are more than 3 years old:`, 'c-yellow'), table(heads, old.map(row), 'Drivers more than 3 years old'));
          else driverCard.append(el('p', `None of your ${all.length} drivers is more than 3 years old.`, 'c-green'));
          // The full list is long (100+ on a typical PC), so it is folded away, grouped by kind.
          if (all.length) {
            const groups = new Map();
            for (const driver of all) { if (!groups.has(driver.group)) groups.set(driver.group, []); groups.get(driver.group).push(driver); }
            const details = el('details', '', 'stab-all-drivers'); details.append(el('summary', `All drivers (${all.length})`));
            for (const [name, rows] of groups) details.append(el('h3', `${name} (${rows.length})`, 'stab-driver-group'), table(heads, rows.map(row), name + ' drivers'));
            driverCard.append(details);
          }
          driverCard.append(el('p', 'Very old chipset, network and sound drivers are worth updating from your motherboard maker’s site. Generic dates do not show the driver’s real age.', 'hint'));
          btCard.replaceChildren(el('h2', 'Bluetooth batteries'));
          if (!(data.bluetooth || []).length) btCard.append(el('p', 'No Bluetooth devices are connected.', 'empty'), el('p', 'Mice and headsets with their own USB receiver report battery only in their maker’s software.', 'hint'));
          else btCard.append(table(['Device', 'Battery'], data.bluetooth.map(d => [d.device, d.battery == null ? 'Battery level not reported' : d.battery + '%']), 'Connected Bluetooth device battery levels'));
          status.textContent = 'Device information updated.';
        } catch (error) { if (!stopped && error.name !== 'AbortError') { status.textContent = error.message; status.className = 'x-status c-red'; } }
        finally { if (!stopped) refresh.disabled = false; }
      }
      refresh.addEventListener('click', () => load(true));
      load();
      return { el: root, stop() { stopped = true; controller?.abort(); } };
    }
  };
})();
