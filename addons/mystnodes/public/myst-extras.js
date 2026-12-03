'use strict';
(() => {
  const el = (tag, text = '', className = '') => { const node = document.createElement(tag); node.textContent = text; if (className) node.className = className; return node; };
  const button = (text, fn, kind = 'quiet') => { const node = el('button', text, 'btn ' + kind); node.type = 'button'; node.addEventListener('click', fn); return node; };
  const number = value => value !== null && value !== undefined && Number.isFinite(Number(value));
  const myst = value => number(value) ? Number(value).toFixed(4) + ' MYST' : '—';
  function bytes(value) { if (!number(value)) return '—'; const units = ['KB', 'MB', 'GB', 'TB']; let n = Number(value) / 1024, i = 0; while (Math.abs(n) >= 1024 && i < units.length - 1) { n /= 1024; i++; } return n.toFixed(1) + ' ' + units[i]; }
  function date(value) { if (value === null || value === undefined || !Number.isFinite(new Date(value).getTime())) return '—'; const at = new Date(value), minutes = Math.floor((Date.now() - at.getTime()) / 60000); let ago = ''; if (minutes >= 0 && minutes < 10080) ago = minutes < 1 ? 'just now' : minutes < 60 ? minutes + 'm ago' : minutes < 1440 ? Math.floor(minutes / 60) + 'h ago' : Math.floor(minutes / 1440) + 'd ago'; return at.toLocaleString() + (ago ? ' · ' + ago : ''); }
  function card(title) { const node = el('section', '', 'pc-card'); node.append(el('h2', title)); return node; }
  function tile(label, value, detail = '') { const node = el('div', '', 'summary-card'); node.append(el('span', label, 'summary-label'), el('strong', value)); if (detail) node.append(el('span', detail, 'hint')); return node; }
  function table(headings, rows, caption) { const wrap = el('div', '', 'table-wrap'), node = el('table', '', 'x-table'), head = el('thead'), row = el('tr'), body = el('tbody'); node.append(el('caption', caption, 'sr-only')); for (const name of headings) { const th = el('th', name); th.scope = 'col'; row.append(th); } head.append(row); for (const values of rows) { const tr = el('tr'); for (const value of values) { const cell = el('td'); if (value && typeof value === 'object' && value.nodeType) cell.append(value); else cell.textContent = value == null ? '—' : String(value); tr.append(cell); } body.append(tr); } node.append(head, body); wrap.append(node); return wrap; }
  function chart(items, format, emptyText) { if (!items.length) return el('p', emptyText, 'empty'); if (!window.PanelCharts) return el('p', 'Charts are unavailable. Load charts.js before this view.', 'hint'); return window.PanelCharts.bars({ items, format }); }
  window.mystExtrasView = function (view, { section = 'history' } = {}) {
    let stopped = false, timer, pending = false, rerun = false, busy = false, initialized = false, revision = 0;
    const controllers = new Set();
    const message = el('p', 'Reading node history…', 'x-status'); message.setAttribute('role', 'status');
    const head = el('div', '', 'page-head'), heading = el('div');
    const earnings = section === 'earnings';
    heading.append(el('p', 'MYSTNODES', 'eyebrow'), el('h1', earnings ? 'Earnings' : 'Outages & traffic'), el('p', earnings ? 'Live MYST balances, service earnings and recorded daily totals.' : 'Recorded outages, recovery attempts and traffic while the panel is running.', 'sub')); head.append(heading);
    const refreshButton = button('Read again', () => act({ action: 'refresh' }), 'primary');
    if (earnings) head.append(refreshButton);
    view.append(head, message);
    const summary = el('div', '', 'summary-grid'), outages = card('Outages'), restarts = card('Restarts'), recovery = card('Automatic recovery'), traffic = card('Traffic recorded per day'), liveTraffic = card('Live traffic totals'), services = card('Earnings by service'), daily = card('Earned per day'), sessions = card('Sessions in the last 24 hours'), settlements = card('Settlements');
    const liveWarning = el('p', '', 'hint'); liveWarning.hidden = true;
    const autoRecover = el('input'), afterMinutes = el('input'); autoRecover.type = 'checkbox'; afterMinutes.type = 'number'; afterMinutes.min = '5'; afterMinutes.max = '120'; afterMinutes.step = '1'; afterMinutes.value = '10'; autoRecover.disabled = true; afterMinutes.disabled = true;
    const autoLabel = el('label', '', 'x-row'); autoLabel.append(autoRecover, el('span', 'Automatically recover the node'));
    const minutesLabel = el('label', '', 'x-field'); minutesLabel.append(el('span', 'Minutes down before recovery (5–120)'), afterMinutes);
    const save = button('Save', () => { if (!afterMinutes.reportValidity()) return; act({ action: 'settings', settings: { autoRecover: autoRecover.checked, afterMinutes: Number(afterMinutes.value) } }); }, 'primary'); save.disabled = true;
    const settingsForm = el('div', '', 'x-stack'); settingsForm.append(autoLabel, minutesLabel, save);
    recovery.append(settingsForm, el('p', 'Runs Fix it after the node has been down this long. It never runs after a stop you made yourself or while Turbo has the node paused, and tries at most 3 times in 6 hours.', 'hint'));
    traffic.append(el('p', 'Each bar is the last rolling 24-hour byte reading recorded that day, rather than a calendar-day total.', 'hint'));
    // What the node costs this PC: myst.exe CPU and memory, recorded by My PC → Performance (pc-performance.js).
    const nodeLoad = earnings ? null : window.PanelPerformance?.processChart({ name: 'myst', title: 'Node CPU and memory' }) || null;
    if (earnings) view.append(summary, liveWarning, services, daily, sessions, settlements); else view.append(summary, outages, restarts, recovery, liveWarning, liveTraffic, traffic, ...(nodeLoad ? [nodeLoad.el] : []));
    function status(text, error = false) { if (stopped) return; message.textContent = text; message.className = 'x-status' + (error ? ' c-red' : ''); }
    async function request(url, body) { const controller = new AbortController(); controllers.add(controller); try { const response = await fetch(url, body === undefined ? { signal: controller.signal } : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: controller.signal }); const data = await response.json().catch(() => ({})); if (!response.ok) throw new Error(data.error || 'Request failed (' + response.status + ').'); return data; } finally { controllers.delete(controller); } }
    function controls() { if (stopped) return; refreshButton.disabled = busy; save.disabled = busy || !initialized; autoRecover.disabled = busy || !initialized; afterMinutes.disabled = busy || !initialized; }
    async function act(body) { if (stopped || busy) return; busy = true; revision++; controls(); status(body.action === 'refresh' ? 'Reading figures from the node…' : 'Saving recovery settings…'); try { const result = await request('/api/mystnodes/extras', body); if (stopped) return; status(result.message || 'Saved.'); await refresh(); if (stopped) return; } catch (error) { if (!stopped && error.name !== 'AbortError') status(error.message, true); } finally { busy = false; if (!stopped) controls(); } }
    function render(data) {
      if (!initialized && data.settings) { autoRecover.checked = !!data.settings.autoRecover; afterMinutes.value = String(data.settings.afterMinutes ?? 10); initialized = true; controls(); }
      const live = data.live;
      const note = data.liveError || live?.partial || '';
      liveWarning.hidden = !note; liveWarning.textContent = note;
      if (earnings) {
        summary.replaceChildren(tile('Unsettled', myst(live?.unsettled)), tile('Lifetime earnings', myst(live?.lifetime)), tile('Balance', myst(live?.balance)));
        services.replaceChildren(el('h2', 'Earnings by service'), chart((live?.services || []).map(item => ({ label: item.name, value: item.myst })), myst, 'No service earnings are available yet.'));
        daily.replaceChildren(el('h2', 'Earned per day'), chart((data.earnedPerDay || []).map(item => ({ label: item.date, value: item.value })), myst, 'Daily earnings will appear after readings on two days.'));
        const s = live?.sessions24h;
        const sessionGrid = el('div', '', 'summary-grid'); sessionGrid.append(tile('Sessions', number(s?.count) ? String(s.count) : '—'), tile('Earned', myst(s?.myst)), tile('Transferred', bytes(s?.bytes)), tile('Countries', number(s?.countries) ? String(s.countries) : '—')); sessions.replaceChildren(el('h2', 'Sessions in the last 24 hours'), sessionGrid);
        const rows = (live?.settlements || []).map(item => { let link = '—'; if (item.url && /^https:\/\/polygonscan\.com\//.test(item.url)) { link = el('a', 'View transaction'); link.href = item.url; link.target = '_blank'; link.rel = 'noopener noreferrer'; } return [date(item.at), myst(item.myst), myst(item.fees), link]; });
        settlements.replaceChildren(el('h2', 'Settlements'), rows.length ? table(['Date', 'Amount', 'Fees', 'Transaction'], rows, 'Recent MYST settlements') : el('p', 'No settlements are available.', 'empty'));
      } else {
        summary.replaceChildren(tile('Uptime over 7 days', number(data.uptime7d) ? Number(data.uptime7d).toFixed(1) + '%' : 'Collecting history', 'Measured during recorded monitoring time'), tile('Recorded outages', String((data.outages || []).length)), tile('Recorded restarts', String((data.restarts || []).length)));
        const rows = (data.outages || []).map(item => [date(item.start), item.end ? date(item.end) : 'Ongoing', number(item.minutes) ? item.minutes + ' min' : '—', item.title || item.state || 'Unknown', item.recovered === 'auto' ? (item.end ? 'Auto' : 'Auto fix tried, still down') : item.recovered === 'gave-up' ? 'Gave up' : item.end ? 'By hand' : 'Pending']);
        outages.replaceChildren(el('h2', 'Outages'), rows.length ? table(['Start', 'End', 'Minutes down', 'What was wrong', 'Recovered'], rows, 'Recorded node outages') : el('p', 'No outages recorded.', 'empty'));
        const restartList = el('ul', '', 'x-list'); for (const item of data.restarts || []) restartList.append(el('li', date(item.at))); restarts.replaceChildren(el('h2', 'Restarts'), restartList.childElementCount ? restartList : el('p', 'No restarts recorded.', 'empty'));
        const totals = el('div', '', 'summary-grid'); totals.append(tile('Last 24 hours', bytes(live?.traffic?.day)), tile('Last 7 days', bytes(live?.traffic?.week)), tile('Last 30 days', bytes(live?.traffic?.month))); liveTraffic.replaceChildren(el('h2', 'Live traffic totals'), totals);
        traffic.replaceChildren(el('h2', 'Traffic recorded per day'), el('p', 'Each bar is the last rolling 24-hour byte reading recorded that day, rather than a calendar-day total.', 'hint'), chart((data.traffic || []).map(item => ({ label: item.date, value: item.value })), bytes, 'Traffic history will appear as the node is sampled.'));
      }
      return data.liveError;
    }
    async function refresh() { if (stopped) return; if (pending) { rerun = true; return; } pending = true; clearTimeout(timer); const version = revision; try { const data = await request('/api/mystnodes/history'); if (stopped) return; if (version !== revision) { rerun = true; return; } const error = render(data); if (error) status(error, true); else if (!busy) status('Updated ' + new Date().toLocaleString() + '.'); } catch (error) { if (!stopped && error.name !== 'AbortError') status(error.message, true); } finally { pending = false; if (!stopped) { if (rerun) { rerun = false; refresh(); } else timer = setTimeout(refresh, earnings ? 120000 : 60000); } } }
    refresh();
    return () => { stopped = true; clearTimeout(timer); for (const controller of controllers) controller.abort(); controllers.clear(); nodeLoad?.stop(); };
  };
})();
