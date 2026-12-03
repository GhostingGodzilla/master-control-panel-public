'use strict';
(() => {
  const bytes = value => {
    const n = Number(value) || 0;
    if (n >= 1024 ** 3) return (n / 1024 ** 3).toFixed(1).replace(/\.0$/, '') + ' GB';
    if (n >= 1024 ** 2) return (n / 1024 ** 2).toFixed(1).replace(/\.0$/, '') + ' MB';
    if (n >= 1024) return (n / 1024).toFixed(1).replace(/\.0$/, '') + ' KB';
    return n + ' B';
  };
  const el = (tag, text = '', props = {}) => Object.assign(document.createElement(tag), props, { textContent: text });
  function setStatus(elNode, text, kind) {
    elNode.textContent = text;
    elNode.className = 'hint' + (kind === 'error' ? ' c-red' : kind === 'warn' ? ' c-yellow' : '');
  }
  window.PanelRepoSizes = {
    section() {
      let disposed = false;
      let timer = null;
      const root = el('details', '', { className: 'section details-panel' });
      // Closed by default: the first measurement walks every checkout, so it starts when opened.
      const summary = el('summary', 'Repository sizes');
      const panel = el('div', '', { className: 'pc-card' });
      const status = el('p', 'Loading repository sizes…', { className: 'hint' });
      const controls = el('div', '', { className: 'row' });
      const reload = el('button', 'Measure again', { type: 'button', className: 'btn quiet small' });
      controls.append(reload);
      panel.append(status, controls);
      root.append(summary, panel);
      async function load(refresh = false) {
        if (disposed) return;
        try {
          const route = '/api/repos/sizes' + (refresh ? '?refresh=1' : '');
          const response = await fetch(route);
          const data = await response.json().catch(() => ({}));
          if (!response.ok) throw new Error(data.error || 'Repository size check failed.');
          render(data);
          if (data.running) {
            if (!timer) timer = setInterval(() => load(false), 3000);
          } else if (timer) {
            clearInterval(timer); timer = null;
          }
        } catch (error) {
          setStatus(status, error.message, 'error');
          if (timer) { clearInterval(timer); timer = null; }
        }
      }
      function render(data) {
        const totals = data.totals || { git: 0, work: 0, dependencies: 0, total: 0 };
        const repos = (data.repos || []).slice().sort((a, b) => {
          const aFlag = Number(Boolean(a.flag)); const bFlag = Number(Boolean(b.flag));
          return bFlag - aFlag || (b.total || 0) - (a.total || 0);
        });
        panel.replaceChildren();
        const summaryRow = el('div', '', { className: 'stats' });
        const cards = [
          { title: 'History (.git)', value: bytes(totals.git) },
          { title: 'Files', value: bytes(totals.work) },
          { title: 'Dependencies', value: bytes(totals.dependencies) },
          { title: 'Total', value: bytes(totals.total) }
        ];
        for (const card of cards) {
          const node = el('div', '', { className: 'stat' });
          node.append(el('div', card.title, { className: 'stat-title' }), el('div', card.value, { className: 'stat-value' }));
          summaryRow.append(node);
        }
        const actionRow = el('div', '', { className: 'row' });
        actionRow.append(reload);
        const note = el('p', data.running ? 'Refreshing repo sizes…' : 'Repository sizes are last updated ' + (data.at ? new Date(data.at).toLocaleString() : 'just now') + '.', { className: 'hint' });
        panel.append(summaryRow, actionRow, note);
        const tableWrap = el('div', '', { className: 'table-wrap' });
        const table = el('table', '', { className: 'x-table' });
        const caption = el('caption', 'Repository size report'); caption.className = 'sr-only';
        table.append(caption);
        const headRow = el('tr');
        for (const label of ['Repository', 'History (.git)', 'Files', 'Dependencies', 'Total', 'Note']) {
          const th = el('th', label); th.scope = 'col'; headRow.append(th);
        }
        const thead = el('thead'); thead.append(headRow); table.append(thead);
        const tbody = el('tbody');
        for (const repo of repos) {
          const row = el('tr');
          const repoCell = el('td');
          const label = el('strong', repo.name || 'Repository');
          repoCell.append(label);
          row.append(repoCell, el('td', bytes(repo.git)), el('td', bytes(repo.work)), el('td', bytes(repo.dependencies)), el('td', bytes(repo.total)), el('td'));
          const noteCell = row.lastChild;
          if (repo.flag) {
            const badge = el('span', 'Large', { className: 'badge warn' });
            noteCell.append(badge, el('span', ' ' + repo.flag));
          } else {
            noteCell.textContent = 'Healthy';
          }
          tbody.append(row);
        }
        table.append(tbody); tableWrap.append(table); panel.append(tableWrap);
      }
      reload.onclick = () => load(true);
      let loaded = false;
      root.addEventListener('toggle', () => { if (root.open && !loaded) { loaded = true; load(false); } });
      return { el: root, stop() { disposed = true; if (timer) clearInterval(timer); timer = null; } };
    }
  };
})();
