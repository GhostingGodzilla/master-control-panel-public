'use strict';
(() => {
  const el = (tag, text = '', cls = '') => { const node = document.createElement(tag); node.textContent = text; if (cls) node.className = cls; return node; };
  const valid = value => typeof value === 'number' && Number.isFinite(value);
  const number = value => valid(value) ? value.toLocaleString(undefined, { maximumFractionDigits: 1 }) : '—';
  const unit = (value, suffix) => valid(value) ? number(value) + ' ' + suffix : '—';
  const percent = value => unit(value, '%');
  const temp = value => unit(value, '°C');
  const rpm = value => valid(value) ? Math.round(value).toLocaleString() + ' RPM' : '—';
  // Yellow when getting warm, red at the limit the alerts use.
  const heat = (value, warm, hot) => !valid(value) ? '' : value >= hot ? 'perf-hot' : value >= warm ? 'perf-warm' : '';
  const driveHeat = drive => valid(drive?.alertAt) ? heat(drive.temp, drive.alertAt - 10, drive.alertAt) : '';
  const stick = name => String(name || '').replace(/^DIMM\s*#?\s*(\d+)$/i, (_, n) => 'Stick ' + (Number(n) + 1));
  const bytes = value => { if (!valid(value)) return '—'; const scale = value >= 1024 ** 3 ? 1024 ** 3 : 1024 ** 2; return number(value / scale) + (scale === 1024 ** 3 ? ' GB' : ' MB'); };
  const date = value => valid(value) ? new Date(value).toLocaleString() : 'Not checked yet';
  const unavailable = 'Graphics readings need an NVIDIA graphics card and driver.';
  function status() { const node = el('p', '', 'perf-status hint'); node.setAttribute('role', 'status'); return node; }
  function say(node, text, error = false) { node.textContent = text; node.classList.toggle('c-red', error); }
  function card(title) { const node = el('section', '', 'pc-card perf-card'); node.append(el('h2', title)); return node; }
  function life() {
    let stopped = false;
    const requests = new Map(), timers = new Set();
    return {
      get stopped() { return stopped; },
      cancel(key) { requests.get(key)?.abort(); requests.delete(key); },
      async get(key, route) {
        if (stopped || requests.has(key)) return null;
        const controller = new AbortController(); requests.set(key, controller);
        const timeout = setTimeout(() => controller.abort(), 20000);
        try {
          const response = await fetch(route, { signal: controller.signal });
          const data = await response.json().catch(() => ({}));
          if (!response.ok) throw new Error(data.error || 'Could not read performance (' + response.status + ').');
          return stopped || controller.signal.aborted ? null : data;
        } finally { clearTimeout(timeout); if (requests.get(key) === controller) requests.delete(key); }
      },
      every(fn, ms) { const timer = setInterval(fn, ms); timers.add(timer); },
      stop() { stopped = true; for (const timer of timers) clearInterval(timer); timers.clear(); for (const controller of requests.values()) controller.abort(); requests.clear(); }
    };
  }
  function rangeToggle(change) {
    const node = el('div', '', 'perf-toggle'); node.setAttribute('role', 'group'); node.setAttribute('aria-label', 'History range');
    const buttons = new Map();
    for (const [range, label] of [['24h', '24 hours'], ['7d', '7 days']]) {
      const button = el('button', label, 'btn quiet small'); button.type = 'button'; button.setAttribute('aria-pressed', String(range === '24h'));
      button.addEventListener('click', () => change(range)); buttons.set(range, button); node.append(button);
    }
    return { el: node, set(range) { for (const [key, button] of buttons) button.setAttribute('aria-pressed', String(key === range)); } };
  }
  function metric(label) {
    const node = el('div', '', 'summary-card perf-tile'), value = el('strong', '—'), detail = el('span', '', 'hint');
    node.append(el('span', label, 'summary-label'), value, detail);
    return { el: node, set(text, hint = '', level = '') { if (value.textContent !== text) value.textContent = text; if (detail.textContent !== hint) detail.textContent = hint; value.classList.toggle('perf-warm', level === 'perf-warm'); value.classList.toggle('perf-hot', level === 'perf-hot'); } };
  }
  function chart(points, definitions, range, label, format) {
    if (!window.PanelCharts?.line) return el('p', 'History charts could not be loaded.', 'hint');
    return window.PanelCharts.line({
      series: definitions.map(([name, key, scale = 1]) => ({ name, points: points.map(point => ({ x: point.at, y: valid(point[key]) ? point[key] / scale : null })) })),
      height: 230, yLabel: label,
      xFormat: value => new Date(value).toLocaleString(undefined, range === '7d' ? { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' } : { hour: '2-digit', minute: '2-digit' }),
      yFormat: format
    });
  }
  function plot(title, points, definitions, range, label, format) {
    const node = el('div', '', 'perf-plot'); node.append(el('h3', title), chart(points, definitions, range, label, format)); return node;
  }
  function missingSensors() {
    return [el('p', 'Windows only gives CPU, motherboard, memory and drive temperatures, fan speeds and SSD wear to administrators, and the panel never asks for administrator rights.', 'hint'), el('p', 'Install LibreHardwareMonitor, run it as administrator, then turn on Options → Remote Web Server → Run.', 'hint'), el('p', 'The panel then reads its readings on port 8085.', 'hint')];
  }
  function reading(list, label, value, cls = '') { const dd = el('dd', value, cls); list.append(el('dt', label), dd); }
  function part(title, name = '') { const node = el('div', '', 'perf-part'); node.append(el('h3', title)); if (name && name !== title) node.append(el('p', name, 'hint perf-part-name')); return node; }
  function renderSensors(node, data) {
    node.replaceChildren();
    if (!data?.available) { node.append(...missingSensors()); return; }
    const parts = el('div', '', 'perf-parts');
    // A panel still running the previous server sends only the CPU package and drives.
    const hardware = Array.isArray(data.hardware) ? data.hardware : valid(data.cpuTemp) ? [{ kind: 'cpu', name: '', temp: data.cpuTemp, cores: [] }] : [];
    for (const hw of hardware) {
      const list = el('dl', '', 'perf-readings');
      if (hw.kind === 'cpu') {
        const box = part('CPU', hw.name);
        reading(list, 'Package', temp(hw.temp), heat(hw.temp, 80, 95));
        if (valid(hw.hottestCore)) reading(list, 'Hottest core', temp(hw.hottestCore), heat(hw.hottestCore, 80, 95));
        if (valid(hw.power)) reading(list, 'Power', unit(hw.power, 'W'));
        box.append(list);
        if (hw.cores?.length) {
          const cores = el('ul', '', 'perf-cores'); cores.setAttribute('aria-label', 'Temperature of each core');
          for (const core of hw.cores) { const item = el('li'); item.append(el('span', core.name, 'hint'), el('strong', temp(core.value), heat(core.value, 80, 95))); cores.append(item); }
          box.append(cores);
        }
        parts.append(box);
      } else if (hw.kind === 'gpu') {
        const box = part('Graphics card', hw.name);
        reading(list, 'Chip', temp(hw.temp), heat(hw.temp, 80, 85));
        if (valid(hw.hotSpot)) reading(list, 'Hot spot', temp(hw.hotSpot), heat(hw.hotSpot, 90, 100));
        if (valid(hw.memory)) reading(list, 'Memory', temp(hw.memory), heat(hw.memory, 90, 100));
        for (const fan of hw.fans || []) reading(list, fan.name, rpm(fan.rpm));
        box.append(list); parts.append(box);
      } else if (hw.kind === 'board') {
        const box = part('Motherboard', hw.name), fans = hw.fans || [], isStopped = f => valid(f.rpm) && f.rpm <= 0, stopped = fans.filter(isStopped);
        for (const sensor of hw.temps || []) reading(list, sensor.name, temp(sensor.value), heat(sensor.value, 80, 90));
        for (const fan of fans.filter(f => !isStopped(f))) reading(list, fan.name, rpm(fan.rpm));
        box.append(list);
        if (stopped.length) box.append(el('p', stopped.map(f => f.name).join(', ') + (stopped.length === 1 ? ' reads' : ' read') + ' 0 RPM: nothing is plugged in there, or the fan is stopped.', 'hint'));
        if ([...(hw.temps || []), ...fans].some(s => /#\s*\d+$/.test(s.name))) box.append(el('p', 'The board maker doesn’t name these sensors, so they keep LibreHardwareMonitor’s numbers. A reading far below room temperature usually means nothing is connected to it.', 'hint'));
        parts.append(box);
      } else if (hw.kind === 'memory') {
        const box = part('Memory');
        for (const sensor of hw.temps || []) reading(list, stick(sensor.name), temp(sensor.value), heat(sensor.value, 60, 70));
        box.append(list); parts.append(box);
      } else {
        const box = part(hw.name || 'Other hardware');
        for (const sensor of hw.temps || []) reading(list, sensor.name, temp(sensor.value));
        for (const fan of hw.fans || []) reading(list, fan.name, rpm(fan.rpm));
        box.append(list); parts.append(box);
      }
    }
    if (data.drives?.length) {
      const box = part('Drives'), list = el('dl', '', 'perf-readings perf-drives'); box.classList.add('perf-part-wide');
      for (const drive of data.drives) {
        const wear = valid(drive.wearUsed) ? percent(drive.wearUsed) + ' wear used' : drive.media === 'hdd' ? 'Hard drive' : 'Wear unavailable';
        reading(list, drive.name || 'Drive', temp(drive.temp) + ' · ' + wear, driveHeat(drive));
      }
      box.append(list); parts.append(box);
    }
    node.append(parts);
  }
  function renderSessions(node, sessions) {
    node.replaceChildren();
    if (!sessions.length) { node.append(el('p', 'No gaming sessions in this range.', 'hint')); return; }
    const list = el('ul', '', 'perf-sessions');
    for (const session of sessions) {
      const item = el('li'), summary = session.summary || {};
      item.append(el('h3', (session.games || []).map(game => typeof game === 'string' ? game : game.name).filter(Boolean).join(', ') || 'Gaming mode'), el('p', date(session.start) + ' → ' + (session.end == null ? 'still on' : date(session.end)), 'hint'));
      item.append(el('p', summary.samples === 0 ? 'No load readings during this session in this range.' : 'Average loads: CPU ' + percent(summary.cpuAverage) + ', graphics ' + percent(summary.gpuAverage) + ', memory ' + percent(summary.memoryAverage) + '. Peak graphics temperature: ' + temp(summary.gpuTempPeak) + (valid(summary.cpuTempPeak) ? '; CPU: ' + temp(summary.cpuTempPeak) : '') + '.', 'hint'));
      list.append(item);
    }
    node.append(list);
  }
  window.pcPerformanceView = function (view) {
    const lifecycle = life(); let range = '24h', revision = 0, chartsSignature = '', sessionsSignature = '', tempsSignature = '';
    const head = el('div', '', 'page-head'), heading = el('div');
    heading.append(el('p', 'MY COMPUTER', 'eyebrow'), el('h1', 'Performance'), el('p', 'Live load and temperatures, and the last 24 hours or 7 days of history.', 'sub')); head.append(heading);
    const liveStatus = status(), historyStatus = status(), liveGrid = el('div', '', 'summary-grid perf-live');
    const tiles = {};
    for (const [key, label] of [['cpu', 'CPU load'], ['cpuTemp', 'CPU temperature'], ['memory', 'Memory used'], ['gpu', 'Graphics load'], ['temp', 'Graphics temperature'], ['vram', 'Graphics memory'], ['power', 'Graphics power'], ['fan', 'Graphics fan']]) { tiles[key] = metric(label); liveGrid.append(tiles[key].el); }
    const gpuName = el('p', 'Reading graphics card…', 'hint');
    const historyHead = el('div', '', 'section-head perf-history-head'), historyTitle = el('div'); historyTitle.append(el('h2', 'History'), el('p', 'One reading per minute. Blank spaces mean no reading was recorded.', 'hint'));
    const toggle = rangeToggle(next => { if (range === next || lifecycle.stopped) return; range = next; revision++; toggle.set(range); lifecycle.cancel('history'); refreshHistory(); }); historyHead.append(historyTitle, toggle.el);
    const charts = el('div', '', 'perf-stack'), sessions = card('Gaming sessions'), sessionBody = el('div'), temps = card('Temperatures and fans'), tempBody = el('div'), tempChecked = el('p', '', 'hint'); sessions.append(sessionBody); temps.append(tempBody, tempChecked); renderSensors(tempBody, null);
    const history = el('section', '', 'section perf-history'); history.append(historyHead, historyStatus, charts);
    view.append(head, liveStatus, gpuName, liveGrid, temps, history, sessions);
    function renderLive(data) {
      const gpu = data.gpu, sensors = data.temps || {}, ok = !!sensors.available, cpu = ok ? (sensors.hardware || []).find(hw => hw.kind === 'cpu') : null;
      const join = parts => parts.filter(Boolean).join(' · ');
      tiles.cpu.set(percent(data.cpuPercent), valid(data.cpuPercent) ? 'Whole PC' : 'Waiting for another reading');
      // Tiles turn red at the same temperature as their alert: CPU 95 °C, graphics chip 85 °C.
      tiles.cpuTemp.set(ok ? temp(sensors.cpuTemp) : '—', ok ? join([valid(cpu?.hottestCore) && 'Hottest core ' + temp(cpu.hottestCore), valid(sensors.cpuPower) && unit(sensors.cpuPower, 'W')]) : 'Needs LibreHardwareMonitor', ok ? heat(sensors.cpuTemp, 80, 95) : '');
      tiles.memory.set(bytes(data.memoryUsed), 'of ' + bytes(data.memoryTotal) + ' · ' + percent(data.memoryPercent));
      tiles.gpu.set(percent(gpu?.load)); tiles.temp.set(temp(gpu?.temp), ok ? join([valid(sensors.gpuHotSpot) && 'Hot spot ' + temp(sensors.gpuHotSpot), valid(sensors.gpuMemoryTemp) && 'Memory ' + temp(sensors.gpuMemoryTemp)]) : '', heat(gpu?.temp, 80, 85));
      tiles.vram.set(bytes(gpu?.memoryUsed), 'of ' + bytes(gpu?.memoryTotal));
      tiles.power.set(unit(gpu?.powerDraw, 'W'), 'of ' + unit(gpu?.powerLimit, 'W')); tiles.fan.set(percent(gpu?.fan));
      gpuName.textContent = gpu ? (gpu.name || 'NVIDIA graphics card') : unavailable;
      // The check time changes every refresh; redraw the readings only when a reading changes.
      const { checkedAt, ...readings } = data.temps || {}, signature = JSON.stringify(readings);
      if (signature !== tempsSignature) { tempsSignature = signature; renderSensors(tempBody, data.temps); }
      tempChecked.textContent = ok ? 'LibreHardwareMonitor · Checked ' + date(checkedAt) + '. Yellow is getting warm; red has reached the level that raises an alert.' : '';
    }
    async function refreshLive() {
      try { const data = await lifecycle.get('live', '/api/pc/performance/live'); if (!data || lifecycle.stopped) return; renderLive(data); say(liveStatus, 'Live readings update every 5 seconds.'); }
      catch (error) { if (!lifecycle.stopped && error.name !== 'AbortError') say(liveStatus, error.message, true); }
    }
    async function refreshHistory() {
      const version = revision, selected = range; say(historyStatus, 'Reading ' + (selected === '7d' ? '7 days' : '24 hours') + ' of history…');
      try {
        const data = await lifecycle.get('history', '/api/pc/performance?range=' + selected); if (!data || lifecycle.stopped || revision !== version) return;
        const points = data.points || [], signature = JSON.stringify([selected, points]);
        if (signature !== chartsSignature) {
          chartsSignature = signature;
          const has = key => points.some(point => valid(point[key]));
          const load = card('Load'); load.append(chart(points, [['CPU', 'cpuPercent'], ['Graphics', 'gpuLoad'], ['Memory', 'memoryPercent']], selected, 'Load (%)', percent));
          // Readings from LibreHardwareMonitor appear once it has recorded them in this range.
          const temperatures = card('Temperatures');
          temperatures.append(plot('CPU and graphics card', points, [['Graphics', 'gpuTemp'], ['Graphics hot spot', 'gpuHotSpot'], ['Graphics memory', 'gpuMemoryTemp'], ['CPU package', 'cpuTemp']].filter(([, key]) => key === 'gpuTemp' || has(key)), selected, 'Temperature (°C)', temp));
          const others = [['Motherboard (hottest)', 'boardTemp'], ['Memory (hottest stick)', 'memoryTemp'], ['Drives (hottest)', 'driveTemp']].filter(([, key]) => has(key));
          if (others.length) temperatures.append(plot('Motherboard, memory and drives', points, others, selected, 'Temperature (°C)', temp));
          const graphics = card('Graphics memory and power'); graphics.append(plot('Graphics memory', points, [['Graphics memory', 'gpuMemoryUsed', 1024 ** 3]], selected, 'Graphics memory (GB)', value => unit(value, 'GB')), plot('Power draw', points, [['Graphics card', 'gpuPower'], ...(has('cpuPower') ? [['CPU package', 'cpuPower']] : [])], selected, 'Power (W)', value => unit(value, 'W')));
          charts.replaceChildren(load, temperatures, graphics);
        }
        const sessionSignature = JSON.stringify(data.sessions || []); if (sessionSignature !== sessionsSignature) { sessionsSignature = sessionSignature; renderSessions(sessionBody, data.sessions || []); }
        const summary = data.summary || {};
        say(historyStatus, (selected === '7d' ? '10-minute averages; temperatures keep each bucket’s peak. ' : '1-minute readings. ') + (summary.samples === 0 ? 'No history recorded yet.' : 'Average CPU ' + percent(summary.cpuAverage) + ' · Average graphics ' + percent(summary.gpuAverage) + ' · Peak graphics temperature ' + temp(summary.gpuTempPeak) + '.'));
      } catch (error) { if (!lifecycle.stopped && revision === version && error.name !== 'AbortError') say(historyStatus, error.message, true); }
    }
    refreshLive(); refreshHistory(); lifecycle.every(refreshLive, 5000); lifecycle.every(refreshHistory, 60000);
    return () => lifecycle.stop();
  };
  function gpuCard() {
    const lifecycle = life(), node = card('Graphics card'), name = el('p', 'Reading graphics card…', 'hint'), readings = el('dl', '', 'perf-readings'), message = status(), link = el('a', 'Performance history →'); let signature = '';
    link.href = '/pc/performance'; link.setAttribute('data-link', ''); node.append(name, readings, message, link);
    async function refresh() {
      try {
        const data = await lifecycle.get('live', '/api/pc/performance/live'); if (!data || lifecycle.stopped) return;
        const gpu = data.gpu, sensors = data.temps?.available ? data.temps : {}, next = JSON.stringify([gpu, sensors.gpuHotSpot, sensors.gpuMemoryTemp]); if (next !== signature) {
          signature = next; name.textContent = gpu?.name || unavailable; readings.replaceChildren();
          const rows = gpu ? [['Temperature', temp(gpu.temp), heat(gpu.temp, 80, 85)], ['Load', percent(gpu.load)], ['Graphics memory', bytes(gpu.memoryUsed) + ' of ' + bytes(gpu.memoryTotal)], ['Power draw', unit(gpu.powerDraw, 'W') + ' of ' + unit(gpu.powerLimit, 'W')]] : [];
          // Hot spot and memory temperatures come from LibreHardwareMonitor, not the NVIDIA tool.
          if (gpu && valid(sensors.gpuHotSpot)) rows.splice(1, 0, ['Hot spot', temp(sensors.gpuHotSpot), heat(sensors.gpuHotSpot, 90, 100)]);
          if (gpu && valid(sensors.gpuMemoryTemp)) rows.splice(valid(sensors.gpuHotSpot) ? 2 : 1, 0, ['Memory temperature', temp(sensors.gpuMemoryTemp), heat(sensors.gpuMemoryTemp, 90, 100)]);
          for (const [label, value, cls = ''] of rows) readings.append(el('dt', label), el('dd', value, cls));
        }
        say(message, 'Updates every 5 seconds.');
      } catch (error) { if (!lifecycle.stopped && error.name !== 'AbortError') say(message, error.message, true); }
    }
    refresh(); lifecycle.every(refresh, 5000); return { el: node, stop: () => lifecycle.stop() };
  }
  // The hottest reading of each part, for the My PC overview; the full list is on Performance.
  function tempsCard() {
    const lifecycle = life(), node = card('Temperatures'), body = el('div'), message = status(), link = el('a', 'All temperatures and fans →'); let signature = '';
    link.href = '/pc/performance'; link.setAttribute('data-link', ''); node.append(body, message, link);
    function render(sensors, gpu) {
      body.replaceChildren();
      if (!sensors?.available) { body.append(...missingSensors()); return; }
      const list = el('dl', '', 'perf-readings'), cpu = (sensors.hardware || []).find(hw => hw.kind === 'cpu');
      const drives = (sensors.drives || []).filter(d => valid(d.temp)), hottest = drives.reduce((a, b) => (b.temp > a.temp ? b : a), drives[0]);
      reading(list, 'CPU', temp(sensors.cpuTemp) + (valid(cpu?.hottestCore) ? ' · hottest core ' + temp(cpu.hottestCore) : ''), heat(sensors.cpuTemp, 80, 95));
      if (gpu || valid(sensors.gpuHotSpot)) reading(list, 'Graphics card', temp(gpu?.temp) + (valid(sensors.gpuHotSpot) ? ' · hot spot ' + temp(sensors.gpuHotSpot) : ''), heat(gpu?.temp, 80, 85));
      if (valid(sensors.gpuMemoryTemp)) reading(list, 'Graphics memory', temp(sensors.gpuMemoryTemp), heat(sensors.gpuMemoryTemp, 90, 100));
      if (valid(sensors.boardTemp)) reading(list, 'Motherboard', temp(sensors.boardTemp) + ' hottest', heat(sensors.boardTemp, 80, 90));
      if (valid(sensors.memoryTemp)) reading(list, 'Memory', temp(sensors.memoryTemp) + ' hottest stick', heat(sensors.memoryTemp, 60, 70));
      if (hottest) reading(list, 'Drives', temp(hottest.temp) + ' · ' + hottest.name, driveHeat(hottest));
      body.append(list);
    }
    async function refresh() {
      try {
        const data = await lifecycle.get('live', '/api/pc/performance/live'); if (!data || lifecycle.stopped) return;
        const { checkedAt, ...readings } = data.temps || {}, next = JSON.stringify([readings, data.gpu?.temp]);
        if (next !== signature) { signature = next; render(data.temps, data.gpu); }
        say(message, data.temps?.available ? 'From LibreHardwareMonitor · Updates every 5 seconds.' : '');
      } catch (error) { if (!lifecycle.stopped && error.name !== 'AbortError') say(message, error.message, true); }
    }
    refresh(); lifecycle.every(refresh, 5000); return { el: node, stop: () => lifecycle.stop() };
  }
  function processChart({ name = 'myst', title = 'MystNodes load' } = {}) {
    const node = card(title), lifecycle = life(), message = status(), summary = el('p', '', 'hint'), charts = el('div', '', 'perf-stack'); let range = '24h', revision = 0, signature = '';
    if (name !== 'myst') { say(message, 'Only the MystNodes process has a performance history.', true); node.append(message); return { el: node, stop: () => lifecycle.stop() }; }
    const toggle = rangeToggle(next => { if (range === next || lifecycle.stopped) return; range = next; revision++; toggle.set(range); lifecycle.cancel('process'); refresh(); });
    node.append(toggle.el, message, summary, charts, el('p', 'CPU is a share of the whole PC. Blank spaces mean the node was stopped or no reading was recorded.', 'hint'));
    async function refresh() {
      const version = revision, selected = range;
      try {
        const data = await lifecycle.get('process', '/api/pc/performance/process?name=' + encodeURIComponent(name) + '&range=' + selected); if (!data || lifecycle.stopped || version !== revision) return;
        const points = data.points || [], next = JSON.stringify([selected, points]);
        if (next !== signature) { signature = next; charts.replaceChildren(plot('CPU load', points, [['Node CPU', 'cpuPercent']], selected, 'CPU (%)', percent), plot('Memory', points, [['Node memory', 'memoryBytes', 1024 ** 2]], selected, 'Memory (MB)', value => unit(value, 'MB'))); }
        const s = data.summary || {};
        summary.textContent = valid(s.cpuAverage) ? 'The node used ' + percent(s.cpuAverage) + ' CPU on average, ' + percent(s.cpuPeak) + ' at most, and about ' + bytes(s.memoryAverage) + ' of memory.' : valid(s.memoryAverage) ? 'The node used about ' + bytes(s.memoryAverage) + ' of memory. CPU history needs another reading.' : 'No node readings in this range yet.';
        say(message, selected === '7d' ? '10-minute averages · Updates every minute.' : '1-minute readings · Updates every minute.');
      } catch (error) { if (!lifecycle.stopped && version === revision && error.name !== 'AbortError') say(message, error.message, true); }
    }
    refresh(); lifecycle.every(refresh, 60000); return { el: node, stop: () => lifecycle.stop() };
  }
  window.PanelPerformance = { gpuCard, tempsCard, processChart };
})();
