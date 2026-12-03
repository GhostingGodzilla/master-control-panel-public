'use strict';
(() => {
  const el = (tag, content = '', props = {}) => Object.assign(document.createElement(tag), props, { textContent: content });
  const button = (label, action, kind = 'quiet') => {
    const node = el('button', label, { type: 'button', className: `btn ${kind}` });
    node.addEventListener('click', action);
    return node;
  };
  async function request(url, body) {
    const response = await fetch(url, body === undefined ? {} : {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || `Request failed (${response.status}).`);
    return data;
  }
  const formField = (labelText, control) => {
    const label = el('label', labelText, { className: 'cs-field' });
    label.append(control);
    return label;
  };
  const input = (value = '', type = 'text', maxLength) => {
    const node = el('input', '', { type, value });
    if (maxLength) node.maxLength = maxLength;
    return node;
  };
  const textarea = (value, maxLength) => {
    const node = el('textarea');
    node.value = value || '';
    node.maxLength = maxLength;
    return node;
  };
  const setError = (node, error) => {
    node.textContent = error.message;
    node.classList.add('is-error');
  };
  const clearMessage = node => { node.textContent = ''; node.classList.remove('is-error'); };

  window.counterStrikeView = function(view, { section }) {
    let disposed = false;
    let countdown;
    let current;
    let editingServer = null;
    let editingMatch = null;
    const root = el('div', '', { className: 'cs-workspace' });
    const head = el('div', '', { className: 'page-head' });
    const heading = el('div');
    const titles = {
      servers: ['Servers', 'Saved server addresses. Connect opens Counter-Strike 2 and joins; passwords are never stored.'],
      matches: ['Match nights', 'The next match night, the match log, and which maps get played.'],
      configs: ['Config comparison', 'Paste the 5v5 and PUG server configs to see every setting that differs.']
    };
    const [title, subtitle] = titles[section] || titles.servers;
    heading.append(
      el('p', 'COUNTER-STRIKE', { className: 'eyebrow' }),
      el('h1', title),
      el('p', subtitle, { className: 'sub' })
    );
    head.append(heading);
    const message = el('p', '', { className: 'cs-message', role: 'status' });
    const content = el('div');
    root.append(head, message, content);
    view.append(root);

    async function refresh() {
      try {
        const data = await request('/api/counter-strike');
        if (!disposed) { current = data; render(); }
      } catch (error) { if (!disposed) setError(message, error); }
    }
    async function act(body, onSuccess) {
      clearMessage(message);
      try {
        const result = await request('/api/counter-strike/action', body);
        if (disposed) return;
        message.textContent = result.message || 'Done.';
        if (onSuccess) onSuccess();
        await refresh();
      } catch (error) { if (!disposed) setError(message, error); }
    }
    const card = title => {
      const node = el('section', '', { className: 'pc-card' });
      node.append(el('h2', title));
      return node;
    };
    const fieldForm = (className, onSubmit) => {
      const form = el('form', '', { className });
      form.addEventListener('submit', event => { event.preventDefault(); onSubmit(form); });
      return form;
    };
    const makeTable = headings => {
      const table = el('table');
      const headRow = el('tr');
      for (const title of headings) headRow.append(el('th', title, { scope: 'col' }));
      const thead = el('thead'); thead.append(headRow); table.append(thead);
      const body = el('tbody'); table.append(body);
      return { table, body };
    };
    function renderServers() {
      const section = card('Saved servers');
      section.append(el('p', 'Connect opens the server in Steam. Copy the console command to paste it in-game.', { className: 'hint' }));
      if (!current.servers.length) section.append(el('p', 'No server profiles saved yet.', { className: 'empty' }));
      const list = el('div', '', { className: 'cs-server-list' });
      for (const server of current.servers) {
        const item = el('article', '', { className: 'cs-server pc-card' });
        if (editingServer === server.id) {
          item.append(serverForm(server));
        } else {
          const title = el('div', '', { className: 'cs-server-title' });
          title.append(el('h3', server.name), el('span', server.address, { className: 'chip' }));
          item.append(title);
          if (server.notes) item.append(el('p', server.notes, { className: 'hint' }));
          const actions = el('div', '', { className: 'cs-actions' });
          actions.append(
            button('Connect', () => act({ action: 'connect', id: server.id }), 'primary'),
            button('Copy connect command', async () => {
              try {
                await navigator.clipboard.writeText(`connect ${server.address}`);
                clearMessage(message); message.textContent = 'Connect command copied.';
              } catch (error) { setError(message, error); }
            }),
            button('Edit', () => { editingServer = server.id; render(); }),
            button('Remove', () => { if (confirm(`Remove ${server.name}?`)) act({ action: 'server-remove', id: server.id }); }, 'red')
          );
          item.append(actions);
        }
        list.append(item);
      }
      section.append(list);
      const add = card('Add a server');
      add.append(serverForm(null));
      content.replaceChildren(section, add);
    }
    function serverForm(server) {
      const form = fieldForm('cs-form', formNode => {
        const fields = formNode.querySelectorAll('input, textarea');
        act({
          action: server ? 'server-update' : 'server-add',
          ...(server ? { id: server.id } : {}),
          name: fields[0].value,
          address: fields[1].value,
          notes: fields[2].value
        }, () => { if (server) editingServer = null; });
      });
      const name = input(server?.name || '', 'text', 60);
      name.required = true; name.placeholder = 'Server name';
      const address = input(server?.address || '', 'text', 259);
      address.required = true; address.placeholder = 'example.com:27015';
      const notes = textarea(server?.notes || '', 300); notes.placeholder = 'Notes (optional)';
      form.append(formField('Name', name), formField('Address', address), formField('Notes', notes));
      const actions = el('div', '', { className: 'cs-actions' });
      actions.append(el('button', server ? 'Save changes' : 'Add server', { type: 'submit', className: 'btn primary' }));
      if (server) actions.append(button('Cancel', () => { editingServer = null; render(); }));
      form.append(actions);
      return form;
    }
    function renderMatches() {
      const eventCard = card('Next match night');
      const event = current.event || { when: null, title: '', notes: '' };
      const countdownLabel = el('strong', '', { className: 'cs-countdown' });
      if (event.title) eventCard.append(el('h3', event.title));
      if (event.notes) eventCard.append(el('p', event.notes, { className: 'hint' }));
      eventCard.append(countdownLabel);
      const eventForm = fieldForm('cs-form cs-event-form', formNode => {
        const fields = formNode.querySelectorAll('input, textarea');
        const whenValue = fields[0].value;
        act({
          action: 'event-save',
          when: whenValue ? new Date(whenValue).getTime() : null,
          title: fields[1].value,
          notes: fields[2].value
        });
      });
      const eventDate = event.when ? new Date(event.when) : null;
      const localDateTime = eventDate ? `${eventDate.getFullYear()}-${String(eventDate.getMonth() + 1).padStart(2, '0')}-${String(eventDate.getDate()).padStart(2, '0')}T${String(eventDate.getHours()).padStart(2, '0')}:${String(eventDate.getMinutes()).padStart(2, '0')}` : '';
      const dateTime = input(localDateTime, 'datetime-local');
      const title = input(event.title, 'text', 80); title.placeholder = 'Event title';
      const notes = textarea(event.notes, 500); notes.placeholder = 'Notes';
      eventForm.append(formField('When', dateTime), formField('Title', title), formField('Notes', notes));
      eventForm.append(el('button', 'Save next event', { type: 'submit', className: 'btn primary' }));
      eventCard.append(eventForm);
      const links = el('div', '', { className: 'cs-actions' });
      if (current.siteUrl) {
        const link = el('a', 'Open match site', { href: current.siteUrl, target: '_blank', rel: 'noopener noreferrer', className: 'btn quiet' });
        links.append(link);
      }
      eventCard.append(links);

      const addCard = card(editingMatch ? 'Edit match' : 'Log a match');
      addCard.append(matchForm(editingMatch ? current.matches.find(item => item.id === editingMatch) : null));
      const logCard = card('Match log');
      if (!current.matches.length) logCard.append(el('p', 'No matches logged yet.', { className: 'empty' }));
      else {
        const { table, body } = makeTable(['Date', 'Map', 'Teams', 'Score', 'Notes', 'Actions']);
        for (const match of current.matches) {
          const row = el('tr');
          row.append(el('td', match.date), el('td', match.map), el('td', `${match.teamA} vs ${match.teamB}`),
            el('td', match.scoreA === null || match.scoreB === null ? '—' : `${match.scoreA}–${match.scoreB}`),
            el('td', match.notes));
          const actions = el('td', '', { className: 'cs-table-actions' });
          actions.append(button('Edit', () => { editingMatch = match.id; render(); }, 'small'),
            button('Remove', () => { if (confirm('Remove this match?')) act({ action: 'match-remove', id: match.id }); }, 'small red'));
          row.append(actions); body.append(row);
        }
        const wrap = el('div', '', { className: 'table-wrap' }); wrap.append(table); logCard.append(wrap);
      }
      const reportCard = card('Map usage');
      if (!current.report.length) reportCard.append(el('p', 'Map statistics will appear after matches are logged.', { className: 'empty' }));
      else {
        const { table, body } = makeTable(['Map', 'Played', 'Last played', 'A wins', 'B wins', 'Draws', 'Usage']);
        const mostPlayed = Math.max(...current.report.map(item => item.played));
        for (const item of current.report) {
          const row = el('tr');
          row.append(el('td', item.map), el('td', String(item.played)), el('td', item.lastPlayed),
            el('td', String(item.aWins)), el('td', String(item.bWins)), el('td', String(item.draws)));
          const usage = el('td', '', { className: 'cs-bar-cell' });
          const track = el('div', '', { className: 'cs-bar-track' });
          const bar = el('div', '', { className: 'cs-bar' });
          bar.style.width = `${Math.max(1, item.played / mostPlayed * 100)}%`;
          track.append(bar); usage.append(track); row.append(usage); body.append(row);
        }
        const wrap = el('div', '', { className: 'table-wrap' }); wrap.append(table); reportCard.append(wrap);
      }
      content.replaceChildren(eventCard, addCard, logCard, reportCard);
      clearInterval(countdown);
      const tick = () => {
        if (!event.when) { countdownLabel.textContent = 'No event scheduled.'; return; }
        const remaining = event.when - Date.now();
        if (remaining <= 0) { countdownLabel.textContent = 'Event time has arrived.'; return; }
        const days = Math.floor(remaining / 86400000);
        const hours = Math.floor(remaining % 86400000 / 3600000);
        const minutes = Math.floor(remaining % 3600000 / 60000);
        const seconds = Math.floor(remaining % 60000 / 1000);
        countdownLabel.textContent = `Starts in ${days}d ${hours}h ${minutes}m ${seconds}s`;
      };
      tick(); countdown = setInterval(tick, 1000);
    }
    function matchForm(match) {
      const form = fieldForm('cs-form cs-match-form', formNode => {
        const fields = formNode.querySelectorAll('input, textarea');
        const action = match ? 'match-update' : 'match-add';
        act({
          action,
          ...(match ? { id: match.id } : {}),
          date: fields[0].value, map: fields[1].value, teamA: fields[2].value, teamB: fields[3].value,
          scoreA: fields[4].value === '' ? null : Number(fields[4].value),
          scoreB: fields[5].value === '' ? null : Number(fields[5].value),
          notes: fields[6].value
        }, () => { if (match) editingMatch = null; });
      });
      const date = input(match?.date || new Date().toISOString().slice(0, 10), 'date'); date.required = true;
      const map = input(match?.map || '', 'text', 40); map.required = true; map.placeholder = 'de_mirage';
      const teamA = input(match?.teamA || '', 'text', 60); teamA.required = true;
      const teamB = input(match?.teamB || '', 'text', 60); teamB.required = true;
      const scoreA = input(match?.scoreA ?? '', 'number'); scoreA.min = 0; scoreA.max = 99;
      const scoreB = input(match?.scoreB ?? '', 'number'); scoreB.min = 0; scoreB.max = 99;
      const notes = textarea(match?.notes || '', 300); notes.placeholder = 'Notes (optional)';
      for (const [label, control] of [['Date', date], ['Map', map], ['Team A', teamA], ['Team B', teamB],
        ['Score A', scoreA], ['Score B', scoreB], ['Notes', notes]]) form.append(formField(label, control));
      const actions = el('div', '', { className: 'cs-actions' });
      actions.append(el('button', match ? 'Save match' : 'Add match', { type: 'submit', className: 'btn primary' }));
      if (match) actions.append(button('Cancel', () => { editingMatch = null; render(); }));
      form.append(actions);
      return form;
    }
    function renderConfigs() {
      const configCard = card('Compare configs');
      const form = fieldForm('cs-config-form', formNode => {
        const names = formNode.querySelectorAll('input');
        const texts = formNode.querySelectorAll('textarea');
        act({ action: 'configs-save',
          a: { name: names[0].value, text: texts[0].value },
          b: { name: names[1].value, text: texts[1].value }
        });
      });
      const columns = el('div', '', { className: 'cs-config-columns' });
      const configNames = [];
      const configTexts = [];
      for (const key of ['a', 'b']) {
        const config = current.configs[key];
        const pane = el('div', '', { className: 'cs-config-pane' });
        const name = input(config.name, 'text', 60); name.required = true;
        const contentArea = textarea(config.text, 100000);
        contentArea.setAttribute('aria-label', `${config.name} config text`);
        configNames.push(name); configTexts.push(contentArea);
        pane.append(formField(`Config ${key.toUpperCase()} name`, name), formField('Config text', contentArea));
        columns.append(pane);
      }
      form.append(columns, el('button', 'Save and compare', { type: 'submit', className: 'btn primary' }));
      configCard.append(form);
      const result = card('Comparison');
      const comparison = current.comparison;
      const counts = el('div', '', { className: 'summary-grid cs-config-counts' });
      for (const [label, value] of [['Same', comparison.same], ['Different', comparison.different.length],
        ['Only in A', comparison.onlyA.length], ['Only in B', comparison.onlyB.length]]) {
        const item = el('div', '', { className: 'summary-card' });
        item.append(el('span', label, { className: 'summary-label' }), el('strong', String(value)));
        counts.append(item);
      }
      result.append(counts);
      const list = (title, items, formatter) => {
        const group = el('section', '', { className: 'cs-comparison-list' });
        group.append(el('h3', title));
        if (!items.length) group.append(el('p', 'None', { className: 'hint' }));
        else {
          const ul = el('ul');
          for (const item of items) ul.append(el('li', formatter(item)));
          group.append(ul);
        }
        result.append(group);
      };
      list('Different values', comparison.different, item => `${item.name}: ${item.a} → ${item.b}`);
      list(`Only in ${current.configs.a.name}`, comparison.onlyA, item => `${item.name} ${item.value}`);
      list(`Only in ${current.configs.b.name}`, comparison.onlyB, item => `${item.name} ${item.value}`);
      content.replaceChildren(configCard, result);
    }
    function render() {
      if (!current) return;
      clearInterval(countdown);
      if (section === 'servers') renderServers();
      else if (section === 'matches') renderMatches();
      else if (section === 'configs') renderConfigs();
      else {
        content.replaceChildren(el('p', 'Unknown Counter-Strike section.', { className: 'empty' }));
      }
    }
    refresh();
    return () => { disposed = true; clearInterval(countdown); root.remove(); };
  };
})();
(() => {
  const page = section => view => window.counterStrikeView(view, { section });
  window.PanelAddons.register('counter-strike', { pages: { servers: page('servers'), matches: page('matches'), configs: page('configs'), alerts: view => window.PanelTools.alertsView(view, { workspace: 'counter-strike', intro: 'Whether the 5v5 site is answering, and its recent ups and downs.', more: ['/websites/sites', 'Every site’s response history →'] }) } });
})();
