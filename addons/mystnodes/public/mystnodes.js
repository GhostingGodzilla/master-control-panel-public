'use strict';
(() => {
  const { h, api, post, toast, openTarget, ago, poller, confirmBox, makeConsole, header, pageLink, statCard, setDot } = window.PanelHost;

  // MystNodes diagnosis level (ok, warn, busy, bad) -> sidebar dot, status light and badge.
  const MYST_DOT = { ok: 'on', warn: 'warn', busy: 'warn', bad: 'bad' };
  const MYST_LIGHT = { ok: 'on', warn: 'busy', busy: 'busy', bad: '' };
  const MYST_BADGE = { ok: 'on', warn: 'warn', busy: 'warn', bad: 'off' };
  function mystCard(m) {
    return h('div', { class: `service${mystRunning(m) ? m.level === 'ok' ? ' service-on' : ' service-warn' : ''}` },
      h('div', { class: 'service-head' }, h('span', { class: `light ${MYST_LIGHT[m.level]}` }), h('h3', {}, 'MystNodes node'), h('span', { class: `badge ${MYST_BADGE[m.level]}` }, m.title)),
      h('p', {}, m.level === 'ok' ? `myst ${m.version} · ${m.services} service${m.services === 1 ? '' : 's'} running.` : m.text),
      h('div', { class: 'row' }, pageLink('/mystnodes/node', m.fix ? 'Open and fix →' : 'Open node page →', `btn ${m.fix ? 'amber' : 'quiet'}`)));
  }

  // Older running panels omit the node facts until restarted. Their diagnosis still identifies
  // these active states; "starting" alone may mean just the launcher, so it is not counted.
  function mystRunning(m) {
    return Boolean(m && (m.running || m.responding || (m.running == null && ['online', 'no-launcher', 'no-services', 'hung-node', 'duplicate'].includes(m.state))));
  }

  // The node console shows myst's own log plus the panel's steps. Debug lines (97% of the log) start hidden.
  function mystView(view) {
    let pos = -1, since = 0, status = null, missingShown = false, stopped = false;
    const con = makeConsole();
    con.box.classList.add('hide-noise');
    con.add('[panel] Node log. Debug and VPN-traffic lines are hidden, which can leave this quiet for a while: untick Hide debug lines to see everything.', 'panel');
    const hideDebug = h('input', { type: 'checkbox', checked: true, onchange: () => { con.box.classList.toggle('hide-noise', hideDebug.checked); con.box.scrollTop = con.box.scrollHeight; } });
    const cards = { node: statCard('Node'), launcher: statCard('Launcher'), services: statCard('Services'), reach: statCard('Reachability'), version: statCard('Node version') };
    const light = h('span', { class: 'light' }), title = h('h2', {}, 'Checking the node…'), text = h('p', {}, 'Reading the launcher and node status.'), last = h('p', { class: 'hint' });
    const banner = h('div', { class: 'diagnosis', role: 'status' }, light, h('div', {}, title, text, last));
    const btn = (label, cls, onclick, tip) => h('button', { class: `btn ${cls}`, type: 'button', onclick, title: tip }, label);
    const b = {
      start: btn('Start', 'green', () => act('start'), 'Open the launcher, which starts the node'),
      stop: btn('Stop', 'red', stopNode),
      fix: btn('Fix it', 'amber', fix, 'Close the launcher and the node, free ports 4050 and 4449, then start the launcher again'),
      ui: h('a', { class: 'btn quiet', target: '_blank', rel: 'noopener noreferrer' }, 'Node UI ↗'),
      dashboard: h('a', { class: 'btn quiet', target: '_blank', rel: 'noopener noreferrer' }, 'MystNodes dashboard ↗'),
      guide: btn('Fix guide', 'quiet', () => openTarget('mystnodes:guide', 'vscode'), 'What goes wrong with MystNodes and how to fix it (the add-on’s README)'),
      data: btn('Node data folder', 'quiet', () => openTarget('project:mystnodes', 'folder'))
    };
    const actionLabel = h('span', { class: 'action-label' });
    const legend = h('p', { class: 'legend' });
    view.append(
      header('MYSTNODES · NODE', 'MystNodes node', 'Live status of the launcher and the node it runs. Fix it repairs the usual “launcher open, node never starts” problem.'),
      banner,
      h('div', { class: 'stats five' }, Object.values(cards).map(c => c.el)),
      h('div', { class: 'control-deck' },
        h('div', { class: 'control-group' }, h('span', { class: 'control-group-title' }, 'Node'), h('div', { class: 'toolbar' }, b.start, b.stop, b.fix, actionLabel)),
        h('div', { class: 'control-group' }, h('span', { class: 'control-group-title' }, 'Open'), h('div', { class: 'toolbar' }, b.ui, b.dashboard, b.guide, b.data))),
      h('div', { class: 'console-wrap' }, con.box, h('div', { class: 'command-bar' }, h('span', { class: 'hint' }, 'Node log and panel steps'), h('span', { class: 'spacer' }), h('label', { class: 'check' }, hideDebug, 'Hide debug lines'), ...con.controls())),
      legend);

    async function act(action) {
      try { toast((await post('/api/mystnodes', { action })).message); }
      catch (error) { con.add(`[panel] ${error.message}`, 'error'); toast(error.message, 'error'); }
      poll.now();
    }
    async function stopNode() {
      if (await confirmBox('Stop MystNodes?', ['This closes the launcher and stops the node. It earns nothing until you start it again or Windows next signs you in.'], 'Stop node', 'red')) act('stop');
    }
    async function fix() {
      if (status?.diagnosis.state === 'online' && !(await confirmBox('Restart a working node?', ['The node is online right now. Fix it closes the launcher and the node, then starts them again, so it is offline for about a minute.'], 'Fix it anyway'))) return;
      act('fix');
    }
    function duration(ms) { const m = Math.floor(ms / 60000); return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`; }

    function render(s) {
      status = s;
      const d = s.diagnosis, n = s.node, busy = Boolean(s.job);
      const running = s.services.filter(x => x.status === 'Running');
      banner.className = `diagnosis ${d.level}`; light.className = `light ${MYST_LIGHT[d.level]}`;
      title.textContent = d.title; text.textContent = d.text;
      setDot('mystnodes', MYST_DOT[d.level]);
      last.textContent = s.last && !busy ? `${s.last.label} ${s.last.ok ? 'finished' : 'failed'} ${ago(s.last.at)}: ${s.last.message}` : '';
      if (n.answering) cards.node.set('ONLINE', 'green', n.uptimeMs != null ? `up ${duration(n.uptimeMs)}` : 'answering');
      else if (n.running) cards.node.set('NOT ANSWERING', d.level === 'busy' ? 'yellow' : 'red', `myst.exe PID ${n.pids.join(', ')}`);
      else cards.node.set('STOPPED', 'red', 'myst.exe is not running');
      if (s.app.installed === false) cards.launcher.set('NOT INSTALLED', 'red', 'Install MystNodes Launcher');
      else cards.launcher.set(s.launcher.running ? 'OPEN' : 'CLOSED', s.launcher.running ? 'green' : n.answering ? 'yellow' : 'red', s.app.version ? `v${s.app.version}` : '');
      if (running.length) cards.services.set(String(running.length), 'green', running.map(x => x.type).join(', '));
      else cards.services.set('0', n.answering ? 'red' : 'dim', n.answering ? 'none running' : 'node is off');
      if (!s.monitoring) cards.reach.set('—', 'dim', 'checked once the node is up', 'Mysterium’s own check that VPN users can reach your node, read every minute.');
      else cards.reach.set(s.monitoring === 'success' ? 'REACHABLE' : s.monitoring.toUpperCase(), s.monitoring === 'success' ? 'green' : 'yellow', s.monitoring === 'success' ? 'Mysterium check passed' : 'users may not reach the node', 'Mysterium’s own check that VPN users can reach your node, read every minute.');
      cards.version.set(n.version ? `myst ${n.version}` : '—', n.version ? 'cyan' : 'dim', s.binary ? 'auto-updated by the launcher' : 'node program missing');
      b.start.disabled = busy || (s.launcher.running && n.answering);
      b.stop.disabled = busy || (!s.launcher.running && !n.running);
      b.fix.disabled = busy;
      b.fix.className = `btn ${d.fix ? 'amber' : 'quiet'}`;
      b.ui.href = s.links.ui; b.ui.classList.toggle('disabled', !n.answering);
      b.dashboard.href = s.links.dashboard;
      actionLabel.textContent = busy ? `${s.job.label}…` : '';
      legend.textContent = `Log: ${s.paths.log}  ·  Node program: ${s.paths.bin}  ·  Red = errors, yellow = warnings and stops, green = node starts, blue = panel steps. VPN-traffic lines count as debug.`;
    }

    const poll = poller(async () => {
      let r;
      try { r = await api(`/api/mystnodes/poll?pos=${pos}&since=${since}`); }
      catch (error) { if (!stopped) { banner.className = 'diagnosis bad'; title.textContent = 'Status unavailable'; text.textContent = error.message; } return; }
      if (stopped) return;
      if (r.log.missing) { if (!missingShown) { con.add('No node log yet. It appears when the node starts.', 'panel'); missingShown = true; } pos = 0; }
      else {
        if (r.log.reset) con.add('==================== new node log (rotated or restarted) ====================', 'panel');
        con.addMany(r.log.lines); pos = r.log.pos;
      }
      for (const e of r.events) con.add(e.text, e.kind);
      since = r.seq;
      render(r.status);
      return r.log.more ? 50 : r.status.job ? 1500 : 3000;
    }, 3000);
    return () => { stopped = true; poll.stop(); };
  }

  const extras = section => view => window.mystExtrasView(view, { section });
  window.PanelAddons.register('mystnodes', {
    pages: { node: mystView, history: extras('history'), earnings: extras('earnings') },
    dot: o => o.mystnodes ? MYST_DOT[o.mystnodes.level] : '',
    activity(o) {
      const m = o.mystnodes;
      return m ? [{ id: 'mystnodes', name: 'MystNodes node', description: m.text, active: mystRunning(m), changing: m.level === 'busy', tone: m.level === 'ok' ? 'on' : 'warn', label: m.title, path: '/mystnodes/node', version: m.version, services: m.services }] : [];
    },
    cards: o => o.mystnodes ? [{ active: mystRunning(o.mystnodes), el: mystCard(o.mystnodes) }] : [],
    status: o => o.mystnodes ? { text: `Node: ${o.mystnodes.title}`, cls: o.mystnodes.level === 'ok' ? 'c-green' : '' } : null,
    summary(o) {
      const m = o.mystnodes;
      return [['Node', m ? m.title : 'Unavailable', m?.level === 'ok' ? `myst ${m.version}` : m?.fix ? 'Open Node and press Fix it' : 'Open Node for details'], ['Services running', m ? String(m.services) : '—', 'Offered to the Mysterium network']];
    }
  });
})();
