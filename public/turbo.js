'use strict';
// Turbo: the switch in the sidebar on every page, and the Turbo page (/turbo) that shows exactly what
// it changes. The server decides everything; this page only sends on, off and the settings form.
(() => {
  function h(tag, props, ...children) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(props || {})) {
      if (value == null || value === false) continue;
      if (key === 'class') node.className = value;
      else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
      else if (value === true) node.setAttribute(key, '');
      else node.setAttribute(key, value);
    }
    for (const child of children.flat(Infinity)) if (child != null && child !== false) node.append(child instanceof Node ? child : String(child));
    return node;
  }
  async function request(route, body) {
    const r = await fetch(route, body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const d = await r.json().catch(() => ({})); if (!r.ok) throw new Error(d.error || `Request failed (${r.status}).`); return d;
  }
  function toast(message, kind = 'info') {
    const box = document.getElementById('toasts');
    if (!box || !message) return;
    const el = h('div', { class: `toast ${kind}` }, message);
    box.append(el); setTimeout(() => el.remove(), kind === 'error' ? 8000 : 5000);
  }
  const plural = (n, word) => `${n} ${word}${n === 1 ? '' : /s$/.test(word) ? 'es' : 's'}`;
  const gb = bytes => `${(bytes / 1e9).toFixed(1)} GB`;
  const bytes = value => value >= 1024 ** 3 ? `${(value / 1024 ** 3).toFixed(1)} GB` : `${Math.round(value / 1024 ** 2)} MB`;
  const time = t => new Date(t).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const clock = t => new Date(t).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit' });
  const apps = list => list.map(a => `${a.name}${a.count > 1 ? ` ×${a.count}` : ''}`).join(', ');

  let state = null, busy = false, previewStale = true;
  const listeners = new Set();
  function bolt() { return h('span', { class: 'turbo-bolt', 'aria-hidden': 'true' }, '⚡'); }
  function short(s) {
    if (busy) return s?.on ? 'Turning off…' : 'Turning on…';
    if (!s?.on) return 'Off';
    const game = s.games.find(g => !g.blocked) || s.games[0];
    return game ? `On · ${game.name}` : 'On · waiting for a game';
  }

  // ---------- sidebar switch ----------
  const dockState = h('span', { class: 'turbo-state' }, 'Off');
  const hasMyst = Boolean(window.PanelNavigation?.has('/mystnodes'));   // only with that add-on
  const dockButton = h('button', { type: 'button', class: 'turbo-button', 'aria-pressed': 'false', onclick: () => toggle() },
    bolt(), h('span', { class: 'turbo-text' }, h('span', { class: 'turbo-name' }, 'Turbo'), dockState));
  const dock = h('div', { class: 'turbo-dock' }, dockButton, h('a', { class: 'turbo-more', href: '/turbo', 'data-link': true }, 'What Turbo does'));
  function paint() {
    const on = Boolean(state?.on);
    dockButton.classList.toggle('on', on);
    dockButton.setAttribute('aria-pressed', String(on));
    dockButton.disabled = busy;
    dockState.textContent = short(state);
    dockButton.title = on ? 'Turbo is on. Click to turn it off and put everything back.' : 'Turn on Turbo for gaming.';
    for (const draw of listeners) draw();
  }
  async function refresh() { try { state = await request('/api/turbo'); } catch { } paint(); }
  async function toggle() {
    if (busy) return;
    const turningOn = !state?.on;
    busy = true; paint();
    try { const r = await request('/api/turbo', { action: turningOn ? 'on' : 'off' }); state = r.state; toast(r.message); }
    catch (e) { toast(e.message, 'error'); }
    finally { busy = false; if (!turningOn) previewStale = true; paint(); }
  }
  const sidebar = document.querySelector('.sidebar');
  if (sidebar) sidebar.insertBefore(dock, sidebar.querySelector('.sidebar-foot'));
  refresh();
  setInterval(refresh, 10000);

  // ---------- Turbo page ----------
  window.turboView = function (view) {
    let stopped = false, preview = null, loading = false;
    const heroButton = h('button', { type: 'button', class: 'turbo-switch', 'aria-pressed': 'false', onclick: () => toggle() }, bolt(), h('span', {}, 'Turn Turbo on'));
    const heroTitle = h('h2', {}, 'Turbo'), heroText = h('p', {}, 'Loading…'), heroNote = h('p', { class: 'hint' });
    const hero = h('section', { class: 'turbo-hero' }, heroButton, h('div', { class: 'turbo-hero-text', role: 'status' }, heroTitle, heroText, heroNote));
    const live = h('div'), settings = h('section', { class: 'turbo-card' }), never = h('p', { class: 'hint turbo-never' });
    const profilesCard = h('section', { class: 'turbo-card' }), historyCard = h('section', { class: 'turbo-card' });
    const launchCard = h('section', { class: 'turbo-card' });
    view.append(
      h('div', { class: 'page-head' }, h('div', {}, h('p', { class: 'eyebrow' }, 'GAMING'), h('h1', {}, 'Turbo'),
        h('p', { class: 'sub' }, 'Gives your game the most CPU time and pushes background apps out of the way. Turning it off puts everything back the way it was.'))),
      hero, launchCard, live, settings, profilesCard, historyCard, never);

    // ---------- Launch a game with Turbo: installed Steam games, most recently played first ----------
    (async () => {
      const status = h('p', { class: 'hint', role: 'status' });
      const showAll = h('button', { class: 'btn small quiet', type: 'button' }, 'Show all games');
      const list = h('div', { class: 'pcx-launch' });
      let games = [], all = false;
      function drawLaunch() {
        const shown = all ? games : games.slice(0, 6);
        list.replaceChildren(...shown.map(g => h('div', { class: 'pcx-launch-row' },
          h('span', {}, h('strong', {}, g.name), h('span', { class: 'hint' }, g.lastPlayed ? ` · played ${new Date(g.lastPlayed).toLocaleDateString([], { month: 'short', day: 'numeric', year: new Date(g.lastPlayed).getFullYear() === new Date().getFullYear() ? undefined : 'numeric' })}` : ' · not played yet')),
          h('button', { class: 'btn small', type: 'button', 'aria-label': `Play ${g.name} with Turbo`, onclick: async event => {
            const b = event.currentTarget; b.disabled = true; status.textContent = `Starting ${g.name}…`;
            try { const r = await request('/api/turbo', { action: 'launch', appid: g.appid }); state = r.state; status.textContent = r.message; toast(r.message); g.lastPlayed = Date.now(); games.sort((a, c) => (c.lastPlayed || 0) - (a.lastPlayed || 0)); paint(); drawLaunch(); }
            catch (e) { status.textContent = e.message; toast(e.message, 'error'); }
            finally { b.disabled = false; }
          } }, 'Play with Turbo'))));
        showAll.hidden = games.length <= 6;
        showAll.textContent = all ? 'Show fewer' : `Show all ${games.length} games`;
      }
      showAll.addEventListener('click', () => { all = !all; drawLaunch(); });
      launchCard.replaceChildren(h('h2', {}, 'Launch a game'), h('p', { class: 'hint' }, 'Turns Turbo on and starts the game through Steam. Games from other launchers: start them as usual, and Turbo’s “Turn on by itself” setting catches them.'), list, showAll, status);
      try { games = (await request('/api/turbo/games')).games || []; if (stopped) return; drawLaunch(); if (!games.length) list.replaceChildren(h('p', { class: 'hint' }, 'No installed Steam games were found.')); }
      catch (e) { status.textContent = e.message; }
    })();

    function statusText(s) {
      if (!s.on) return 'Turn it on before or after you start a game. Once on, it checks every 10 seconds.';
      const game = s.games.find(g => !g.blocked), blocked = s.games.find(g => g.blocked);
      const slowed = s.slowedCount ? `${plural(s.slowedCount, 'background process')} slowed down.` : 'No background apps from the list are running.';
      if (game) return `${game.name} has ${game.priority} priority. ${slowed}`;
      if (blocked) return `${blocked.name} is running, but its anti-cheat blocks priority changes from other programs. That is normal and safe. ${slowed} So it still gets more CPU.`;
      return `Waiting for a game: start one and it gets ${s.settings.gamePriority === 'above' ? 'Above normal' : 'High'} priority within 10 seconds. ${slowed}`;
    }
    function note(s) {
      if (s.on) return s.autoOff ? `Turns itself off ${s.autoOff}.` : 'Stays on until you turn it off.';
      const l = s.last;
      return l ? `Last time: ${time(l.since)} to ${time(l.until)}${l.games.length ? ` · ${l.games.join(', ')}` : ''} · ${l.reason}` : '';
    }
    function stat(title, value, color, detail) {
      return h('div', { class: 'stat' }, h('span', { class: 'stat-title' }, title), h('span', { class: `stat-value c-${color}` }, value), h('span', { class: 'stat-detail' }, detail));
    }
    function row(label, ...value) { return h('li', {}, h('strong', {}, label), h('span', {}, ...value)); }

    function onView(s) {
      const game = s.games.find(g => !g.blocked), blocked = s.games.find(g => g.blocked);
      const p = s.power, voice = s.voice.filter(v => v.priority);
      const stats = h('div', { class: 'stats five' },
        stat('Game', game ? game.priority.toUpperCase() : blocked ? 'PROTECTED' : 'WAITING', game ? 'green' : blocked ? 'yellow' : 'dim', game?.name || blocked?.name || 'no game running yet'),
        stat('Slowed down', String(s.slowedCount), s.slowedCount ? 'green' : 'dim', 'background processes'),
        stat('GPU memory', s.ai?.unloaded ? gb(s.ai.freed) : 'FREE', 'green', s.ai?.unloaded ? `freed from ${plural(s.ai.unloaded, 'AI model')}` : 'no AI models loaded'),
        stat('Power plan', p?.changed ? 'SWITCHED' : p?.name ? 'FAST' : '—', p?.name ? 'green' : 'dim', p?.changed ? `${p.name} (was ${p.before.name})` : p?.name || (s.settings.powerPlan ? p?.note || '' : 'off in settings')),
        stat('Voice chat', !s.settings.voice ? 'OFF' : voice.length ? 'PROTECTED' : '—', voice.length ? 'green' : 'dim',
          !s.settings.voice ? 'left alone (settings)' : voice.length ? `${voice.map(v => v.name).join(', ')}: Above normal` : 'Discord is not running'));
      const items = [];
      if (voice.length) items.push(row('Voice chat', `Above normal: ${apps(voice)}. Never slowed, one step below your game.`));
      items.push(...s.slowed.map(g => row(g.name, `${g.priority}: ${apps(g.apps)}`)));
      if (s.myst?.paused) items.push(row('MystNodes node', 'Paused. It starts again when Turbo turns off.'));
      items.push(row('Game Mode', s.gameMode?.turnedOn ? 'Turned on by Turbo, and back off afterwards.' : 'On (Windows Game Mode).'));
      items.push(row('Panel', 'Its daily maintenance scan waits until Turbo is off.'));
      return [stats, usageCard, h('section', { class: 'turbo-card' }, h('h2', {}, 'Slowed down right now'), h('ul', { class: 'turbo-list' }, items))];
    }
    function offView(s) {
      if (!preview) return [usageCard, h('section', { class: 'turbo-card' }, h('h2', {}, 'When you turn it on'), h('p', { class: 'hint' }, 'Checking this PC…'))];
      if (preview.error) return [usageCard, h('section', { class: 'turbo-card' }, h('h2', {}, 'When you turn it on'), h('p', {}, preview.error))];
      const g = s.settings.groups, items = [];
      const prio = s.settings.gamePriority === 'above' ? 'Above normal' : 'High';
      items.push(row('Your game', `${plural(preview.games.count, 'game')} found in your game libraries get ${prio} priority while they run`,
        preview.games.running.length ? `. Running now: ${preview.games.running.join(', ')}.` : '.', h('span', { class: 'hint turbo-games' }, preview.games.names.join(', '))));
      if (s.settings.voice) items.push(row('Voice chat', preview.voice.length ? `Above normal: ${apps(preview.voice)}. Never slowed, one step below your game, so voice and screen share stay smooth.` : 'Discord, TeamSpeak or Mumble get Above normal when they run, one step below your game.'));
      else if (preview.voice.length) items.push(h('li', { class: 'off' }, h('strong', {}, 'Voice chat'), h('span', {}, `Left alone (off in settings): ${apps(preview.voice)}`)));
      const enabled = preview.slow.filter(x => g[x.id]), disabled = preview.slow.filter(x => !g[x.id]);
      for (const x of enabled) items.push(row(x.name, `${x.priority}: ${apps(x.apps)}`));
      if (!enabled.length) items.push(row('Background apps', 'None of the listed apps are running right now.'));
      for (const x of disabled) items.push(h('li', { class: 'off' }, h('strong', {}, x.name), h('span', {}, `Left alone (off in settings): ${apps(x.apps)}`)));
      if (g.ai) items.push(row('GPU memory', preview.models.length ? `Unload ${preview.models.map(m => m.name).join(', ')} (${gb(preview.models.reduce((n, m) => n + m.vram, 0))})` : 'No Ollama models are loaded right now.'));
      if (s.settings.powerPlan && preview.power) items.push(row('Power plan', preview.power.fast ? `Already ${preview.power.name}: no change.` : preview.power.target ? `Switch from ${preview.power.name} to ${preview.power.target}, and back afterwards.` : `Stays on ${preview.power.name}: no faster plan on this PC.`));
      items.push(row('Game Mode', preview.gameMode === false ? 'Turn on Windows Game Mode, and back off afterwards.' : 'Windows Game Mode is already on.'));
      if (hasMyst && s.settings.pauseMyst) items.push(row('MystNodes node', 'Paused completely: no earnings until Turbo turns off.'));
      items.push(row('Panel', 'Its daily maintenance scan waits until Turbo is off.'));
      return [usageCard, h('section', { class: 'turbo-card' }, h('h2', {}, 'When you turn it on'), h('ul', { class: 'turbo-list' }, items))];
    }

    // ---------- Right now: CPU, RAM and the programs using the most ----------
    // Read only while this page is open and visible, so nothing extra runs while you play.
    const usageCard = h('section', { class: 'turbo-card turbo-usage' });
    let usage = null, usageError = null, usageLoading = false;
    const KINDS = { game: 'Your game', voice: 'Voice chat', slowed: 'Slowed' };
    const tag = t => !t ? 'Not touched' : t.kind === 'pending' ? 'Waiting for next check' : t.kind === 'left' ? 'Left alone (settings)' : t.kind === 'protected' ? 'Your game · anti-cheat protected' : t.kind === 'skipped' ? 'Could not be changed' : `${KINDS[t.kind]} · ${t.priority}`;
    function meter(label, percent, value) {
      const fill = h('span');
      fill.style.width = `${Math.min(100, Math.max(0, percent || 0))}%`;
      return h('div', { class: 'turbo-meter' }, h('div', { class: 'turbo-meter-head' }, h('strong', {}, label), h('span', {}, value)),
        h('div', { class: `turbo-meter-bar${percent >= 90 ? ' bad' : percent >= 75 ? ' warn' : ''}`, 'aria-hidden': 'true' }, fill));
    }
    function drawUsage() {
      if (stopped) return;
      const u = usage, head = h('h2', {}, 'Right now');
      if (!u) { usageCard.replaceChildren(head, h('p', { class: usageError ? 'turbo-warn' : 'hint' }, usageError || 'Reading CPU and memory…')); return; }
      const ram = u.memory.total ? Math.round(100 * u.memory.used / u.memory.total) : null;
      const parts = [head, h('div', { class: 'turbo-meters' },
        meter('CPU', u.cpu, u.cpu === null ? '—' : `${u.cpu}% busy`),
        meter('RAM', ram, `${bytes(u.memory.used)} of ${bytes(u.memory.total)}${ram === null ? '' : ` (${ram}%)`}`))];
      const closable = u.programs.find(p => p.turbo?.kind === 'slowed');
      if (ram >= 80) parts.push(h('p', { class: 'turbo-warn' }, `RAM is ${ram}% full. Turbo frees CPU time, not memory${closable ? `: closing ${closable.name} would free about ${bytes(closable.memory)}` : ': close apps you are not using'}.`));
      if (u.programs.length) parts.push(h('div', { class: 'pc-table-wrap' }, h('table', { class: 'pc-table turbo-usage-table' },
        h('caption', { class: 'sr-only' }, 'Programs using the most CPU and memory'),
        h('thead', {}, h('tr', {}, ['Program', 'CPU', 'RAM', u.on ? 'Turbo' : 'With Turbo on'].map(title => h('th', { scope: 'col' }, title)))),
        h('tbody', {}, u.programs.map(p => h('tr', {}, h('td', {}, p.name, p.count > 1 ? h('span', { class: 'hint' }, ` ×${p.count}`) : null),
          h('td', {}, `${p.cpu.toFixed(1)}%`), h('td', {}, bytes(p.memory)), h('td', { class: `turbo-tag ${p.turbo?.kind || 'none'}` }, tag(p.turbo))))))));
      for (const error of [u.error, usageError]) if (error) parts.push(h('p', { class: 'turbo-warn' }, error));
      parts.push(h('p', { class: 'hint' }, `Updated ${clock(u.at)}, every 10 seconds while this page is open. CPU is the share of the whole PC. Turbo moves CPU time to your game; slowed apps keep their memory. `,
        h('a', { href: '/pc/system', 'data-link': true }, 'Resources & startup'), ' has the full lists.'));
      usageCard.replaceChildren(...parts);
    }
    async function loadUsage() {
      if (stopped || usageLoading || document.hidden) return;
      usageLoading = true;
      try { usage = await request('/api/turbo/usage'); usageError = null; } catch (e) { usageError = e.message; }
      finally { usageLoading = false; drawUsage(); }
    }
    const usageTimer = setInterval(loadUsage, 10000);
    document.addEventListener('visibilitychange', loadUsage);
    drawUsage(); loadUsage();
    function drawSettings(s) {
      const boxes = new Map();
      const option = (box, title, detail) => h('label', { class: 'turbo-option' }, box, h('span', {}, h('strong', {}, title), h('span', { class: 'hint' }, ` ${detail}`)));
      const groups = s.groups.map(gr => { const box = h('input', { type: 'checkbox', checked: s.settings.groups[gr.id] }); boxes.set(gr.id, box); return option(box, gr.name, `${gr.priority}. ${gr.what}`); });
      const voice = h('input', { type: 'checkbox', checked: s.settings.voice });
      const pauseMyst = h('input', { type: 'checkbox', checked: s.settings.pauseMyst });
      const powerPlan = h('input', { type: 'checkbox', checked: s.settings.powerPlan });
      const autoOff = h('input', { type: 'checkbox', checked: s.settings.autoOff });
      const autoOn = h('input', { type: 'checkbox', checked: s.settings.autoOn });
      const priority = h('select', { 'aria-label': 'Game priority' },
        h('option', { value: 'high', selected: s.settings.gamePriority === 'high' }, 'High (recommended)'),
        h('option', { value: 'above', selected: s.settings.gamePriority === 'above' }, 'Above normal'));
      const saved = h('span', { class: 'hint', role: 'status' });
      const save = h('button', { type: 'button', class: 'btn primary', onclick: async () => {
        save.disabled = true;
        try {
          const r = await request('/api/turbo', { action: 'settings', settings: { gamePriority: priority.value, groups: Object.fromEntries([...boxes].map(([id, box]) => [id, box.checked])), voice: voice.checked, pauseMyst: pauseMyst.checked, powerPlan: powerPlan.checked, autoOff: autoOff.checked, autoOn: autoOn.checked } });
          state = r.state; saved.textContent = r.message; previewStale = true; paint();
        } catch (e) { saved.textContent = e.message; }
        finally { save.disabled = false; }
      } }, 'Save settings');
      settings.replaceChildren(h('h2', {}, 'Settings'),
        h('label', { class: 'turbo-option' }, h('span', {}, h('strong', {}, 'Game priority'), h('span', { class: 'hint' }, ' If Discord voice or OBS recording still stutters, choose Above normal: your game and Discord then share the CPU equally.')), priority),
        h('p', { class: 'turbo-subhead' }, 'Slow these down'), ...groups,
        h('p', { class: 'turbo-subhead' }, 'Also'),
        option(voice, 'Keep voice chat smooth', 'Discord, TeamSpeak and Mumble are never slowed. While Turbo is on they get Above normal: one step below your game, above everything else.'),
        hasMyst ? option(pauseMyst, 'Pause the MystNodes node completely', 'Frees your upload bandwidth for lower ping. It earns nothing while paused and starts again when Turbo turns off.') : null,
        option(powerPlan, 'Use the fastest power plan', 'Only when you are not on High or Ultimate Performance already. Switched back afterwards.'),
        option(autoOn, 'Turn Turbo on by itself', 'When a game from your libraries starts (checked every 15 seconds while Turbo is off). If you turn Turbo off during a game, it waits until that game closes.'),
        option(autoOff, 'Turn Turbo off by itself', '15 minutes after your game closes, or after 2 hours if no game starts.'),
        h('div', { class: 'turbo-save' }, save, saved));
    }
    // ---------- Per-game profiles: priority and MystNodes pause for one game ----------
    function drawProfiles(s) {
      const profiles = structuredClone(s.settings.profiles || {});
      const status = h('span', { class: 'hint', role: 'status' });
      const rows = h('div', { class: 'turbo-profiles' });
      const add = h('select', { 'aria-label': 'Game to add a profile for' }, h('option', { value: '' }, s.knownGames.length ? 'Choose a game…' : 'Open this page with Turbo off to list your games'), s.knownGames.filter(n => !profiles[n]).map(n => h('option', { value: n }, n)));
      async function save() {
        try { const r = await request('/api/turbo', { action: 'settings', settings: { profiles } }); state = r.state; status.textContent = 'Profiles saved.'; drawProfiles(state); }
        catch (e) { status.textContent = e.message; }
      }
      function row(name) {
        const p = profiles[name];
        const prio = h('select', { 'aria-label': `${name} priority`, onchange: () => { p.gamePriority = prio.value; save(); } },
          h('option', { value: 'high', selected: p.gamePriority !== 'above' }, 'High'), h('option', { value: 'above', selected: p.gamePriority === 'above' }, 'Above normal'));
        const myst = h('select', { 'aria-label': `${name} MystNodes`, onchange: () => { if (myst.value === '') delete p.pauseMyst; else p.pauseMyst = myst.value === 'pause'; save(); } },
          h('option', { value: '', selected: p.pauseMyst === undefined }, 'Main setting'), h('option', { value: 'pause', selected: p.pauseMyst === true }, 'Pause it'), h('option', { value: 'keep', selected: p.pauseMyst === false }, 'Keep it running'));
        return h('div', { class: 'turbo-profile' }, h('strong', {}, name), h('label', {}, 'Priority ', prio), hasMyst ? h('label', {}, 'MystNodes ', myst) : null,
          h('button', { class: 'btn small quiet', type: 'button', onclick: () => { delete profiles[name]; save(); } }, 'Remove'));
      }
      rows.replaceChildren(...(Object.keys(profiles).length ? Object.keys(profiles).sort().map(row) : [h('p', { class: 'hint' }, 'No game has its own profile. Every game uses the settings above.')]));
      profilesCard.replaceChildren(h('h2', {}, 'Per-game profiles'),
        h('p', { class: 'hint' }, 'A profile overrides the main settings while that game runs: for example Above normal for a game you stream.'),
        rows, h('div', { class: 'row' }, add, h('button', { class: 'btn quiet', type: 'button', onclick: () => { if (!add.value) return; profiles[add.value] = { gamePriority: s.settings.gamePriority }; save(); } }, 'Add profile'), status));
    }
    function drawHistory(s) {
      const fmt = t => new Date(t).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
      const minutes = l => Math.max(1, Math.round((l.until - l.since) / 60000));
      historyCard.replaceChildren(h('h2', {}, 'Recent sessions'),
        s.history.length ? h('div', { class: 'pc-table-wrap' }, h('table', { class: 'pc-table' },
          h('thead', {}, h('tr', {}, ['Started', 'Length', 'Games', 'Changed', 'Ended'].map(t => h('th', { scope: 'col' }, t)))),
          h('tbody', {}, s.history.map(l => h('tr', {}, h('td', {}, fmt(l.since), l.auto ? h('span', { class: 'chip' }, 'by itself') : null),
            h('td', {}, minutes(l) >= 60 ? `${Math.floor(minutes(l) / 60)} h ${minutes(l) % 60} min` : `${minutes(l)} min`),
            h('td', {}, l.games.length ? l.games.join(', ') : h('span', { class: 'hint' }, 'none')),
            h('td', {}, [plural(l.restored, 'process') + ' restored', l.freed ? `${gb(l.freed)} GPU memory freed` : null, l.mystPaused ? 'MystNodes paused' : null, l.power ? `power plan ${l.power}` : null].filter(Boolean).join(' · ')),
            h('td', { class: 'hint' }, l.reason)))))) : h('p', { class: 'hint' }, 'No sessions yet. Each time Turbo turns off, the session is listed here.'),
        s.history.length ? h('button', { class: 'btn small quiet', type: 'button', onclick: async () => { if (!confirm('Clear the Turbo session history?')) return; try { state = (await request('/api/turbo', { action: 'clear-history' })).state; draw(); } catch (e) { toast(e.message, 'error'); } } }, 'Clear history') : null);
    }
    async function loadPreview() {
      if (loading) return;
      loading = true; previewStale = false;
      try { preview = { ...(await request('/api/turbo/preview')), at: Date.now() }; } catch (e) { preview = { error: e.message, at: Date.now() }; }
      finally { loading = false; draw(); }
    }
    let settingsDrawn = false;
    function draw() {
      if (stopped || !state) return;
      const s = state;
      hero.className = `turbo-hero${s.on ? ' on' : ''}`;
      heroButton.className = `turbo-switch${s.on ? ' on' : ''}`;
      heroButton.setAttribute('aria-pressed', String(s.on));
      heroButton.disabled = busy;
      heroButton.lastChild.textContent = busy ? (s.on ? 'Turning off…' : 'Turning on…') : s.on ? 'Turn Turbo off' : 'Turn Turbo on';
      heroTitle.textContent = s.on ? `Turbo is on${s.since ? ` since ${time(s.since)}` : ''}` : 'Turbo is off';
      heroText.textContent = statusText(s);
      heroNote.textContent = note(s);
      if (!s.on && (previewStale || !preview || Date.now() - preview.at > 30000)) loadPreview();
      if (usage && usage.on !== s.on && !busy) loadUsage();   // Turbo was switched: show its new effect
      live.replaceChildren(...(s.on ? onView(s) : offView(s)));
      if (!settingsDrawn) { drawSettings(s); settingsDrawn = true; }
      const games = s.knownGames.join('|');
      if (profilesCard.dataset.games !== games) { profilesCard.dataset.games = games; drawProfiles(s); }
      const sessions = String(s.history[0]?.until || 0) + s.history.length;
      if (historyCard.dataset.sessions !== sessions) { historyCard.dataset.sessions = sessions; drawHistory(s); }
      if (s.on && s.auto) heroNote.textContent = `Turned on by itself when ${s.auto} started. ${note(s)}`;
      never.textContent = `Never touched: ${s.never.join(', ')}. Discord and other voice chat are never slowed${s.settings.voice ? '; they get Above normal while Turbo is on' : ''}. Turbo only changes priority, the same setting Task Manager changes, and never reads or changes a game's memory.`;
    }
    listeners.add(draw);
    const timer = setInterval(refresh, 4000);
    refresh();
    return () => { stopped = true; listeners.delete(draw); clearInterval(timer); clearInterval(usageTimer); document.removeEventListener('visibilitychange', loadUsage); };
  };
})();
