'use strict';
(() => {
  const el = (tag, text = '', props = {}) => Object.assign(document.createElement(tag), props, { textContent: text });
  const link = (text, href) => el('a', text, { href, target: '_blank', rel: 'noopener noreferrer' });
  const button = (text, fn, kind = 'quiet') => {
    const b = el('button', text, { type: 'button', className: `btn ${kind}` });
    b.onclick = fn;
    return b;
  };
  const field = (name, input, hint) => {
    const label = el('label', '', { className: 'anime-field' });
    label.append(el('span', name), input);
    if (hint) label.append(el('small', hint, { className: 'hint' }));
    return label;
  };
  const time = value => value ? new Date(value).toLocaleString() : 'Not yet';
  async function request(url, body) {
    const r = await fetch(url, body === undefined ? {} : {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
    });
    const data = await r.json();
    if (!r.ok) throw Error(data.error || 'The anime tracker could not complete that request.');
    return data;
  }

  window.animeView = function (view) {
    let stopped = false, data = null, busy = false, timer, seasonSignature = '', recentSignature = '', profileSignature = '';
    const editorDrafts = new Map();
    const heading = el('div', '', { className: 'page-head' });
    const headingText = el('div');
    headingText.append(el('p', 'YOUR ANIME, KEPT UP TO DATE', { className: 'eyebrow' }), el('h1', 'Anime'),
      el('p', 'Bring the episodes you finish on Crunchyroll to your MyAnimeList.', { className: 'sub' }));
    const destinations = el('div', '', { className: 'row' });
    const myList = link('My anime list ↗', 'https://myanimelist.net/');
    destinations.append(myList, link('Crunchyroll history ↗', 'https://www.crunchyroll.com/history'));
    heading.append(headingText, destinations);
    const status = el('p', 'Loading your anime tracker…', { className: 'pc-message' });
    status.setAttribute('role', 'status');
    const error = el('p', '', { className: 'anime-notice', hidden: true });
    error.setAttribute('role', 'status');
    const overview = el('section', '', { className: 'pc-card anime-overview' });
    const verdict = el('strong', 'Set up tracking', { className: 'anime-verdict' });
    const description = el('p', 'Connect both accounts to track watching and completed anime.', { className: 'hint' });
    const counts = el('div', '', { className: 'anime-counts' });
    overview.append(verdict, description, counts);
    const flow = el('p', 'Crunchyroll watch history → matched anime → your MyAnimeList', { className: 'anime-flow' });
    const accounts = el('div', '', { className: 'anime-accounts' });
    const card = name => {
      const section = el('section', '', { className: 'pc-card' });
      section.append(el('h2', name));
      return section;
    };
    const crCard = card('1. Connect Crunchyroll');
    const crStatus = el('p', 'Not connected', { className: 'anime-account-status' });
    const crDetails = el('details', '', { className: 'anime-setup' });
    crDetails.append(el('summary', 'Connect your watch history'));
    const crSteps = el('ol');
    const crLogin = el('li'); crLogin.append(link('Sign in to Crunchyroll', 'https://www.crunchyroll.com/'), ' in this PC’s browser using the account you watch with on your other devices.');
    crSteps.append(crLogin, el('li', 'Press F12. Open Application (Chrome/Edge) or Storage (Firefox), then Cookies → https://www.crunchyroll.com.'),
      el('li', 'Find etp_rt and copy its Value into the private field below.'));
    const cookieForm = el('form', '', { className: 'anime-form' });
    const cookie = el('input', '', { type: 'password', maxLength: 8192, required: true, autocomplete: 'off', spellcheck: false });
    const connectCR = el('button', 'Connect Crunchyroll', { type: 'submit', className: 'btn primary' });
    cookieForm.append(field('Crunchyroll session (etp_rt)', cookie, 'Enter it here on your PC. Do not send this value in chat.'), connectCR);
    cookieForm.onsubmit = async e => {
      e.preventDefault();
      const value = cookie.value.trim(); cookie.value = '';
      if (await act({ action: 'crunchyroll-connect', cookie: value })) crDetails.open = false;
    };
    crDetails.append(crSteps, cookieForm, el('p', 'The connector reads the watch history saved to your account, including episodes watched through TV and mobile apps. A session can expire; reconnect here if needed.', { className: 'hint' }));
    const disconnectCR = button('Disconnect Crunchyroll', () => act({ action: 'crunchyroll-disconnect' }));
    const profileArea = el('div', '', { className: 'anime-profile', hidden: true });
    crCard.append(crStatus, el('p', 'This is an unofficial Crunchyroll history connection. Session expiry or API changes can interrupt tracking; see account access and reliability below.', { className: 'hint' }), profileArea, crDetails, disconnectCR);

    const malCard = card('2. Connect MyAnimeList');
    const malStatus = el('p', 'Not connected', { className: 'anime-account-status' });
    const malAccount = el('p', 'Any MyAnimeList account can be connected.', { className: 'hint' });
    malCard.append(malStatus, malAccount);
    const malDetails = el('details', '', { className: 'anime-setup' });
    malDetails.append(el('summary', 'Authorize MyAnimeList'));
    const malSteps = el('ol'), createApp = el('li');
    createApp.append(link('Open MyAnimeList’s API settings', 'https://myanimelist.net/apiconfig'), ' and choose Create ID. This is a free personal integration.');
    malSteps.append(createApp, el('li', 'Name it Master Control Panel. Choose App Type “other” and Purpose of Use “hobbyist”. Use the redirect URL below.'),
      el('li', 'Paste the Client ID here, then authorize access while signed in to your account.'));
    const redirect = el('input', '', { type: 'text', readOnly: true, value: `${location.origin}/api/anime/callback` });
    const authForm = el('form', '', { className: 'anime-form' });
    const clientId = el('input', '', { type: 'text', maxLength: 200, required: true, autocomplete: 'off', spellcheck: false });
    const authorize = el('button', 'Authorize MyAnimeList', { type: 'submit', className: 'btn primary' });
    authForm.append(field('App Redirect URL', redirect, 'Copy this exact address into the MAL application settings.'), field('MyAnimeList Client ID', clientId), authorize);
    authForm.onsubmit = async e => {
      e.preventDefault();
      const result = await act({ action: 'mal-authorize', clientId: clientId.value.trim() });
      if (result?.url && !stopped) location.assign(result.url);
    };
    malDetails.append(malSteps, authForm);
    const disconnectMAL = button('Disconnect MyAnimeList', () => act({ action: 'mal-disconnect' }));
    malCard.append(malDetails, disconnectMAL);
    accounts.append(crCard, malCard);

    const controls = card('3. Keep your list updated');
    const controlsRow = el('div', '', { className: 'anime-controls' });
    const enabled = el('input', '', { type: 'checkbox' });
    const enabledLabel = el('label', '', { className: 'check' }); enabledLabel.append(enabled, 'Automatically track watching and completed anime');
    const autoMatch = el('input', '', { type: 'checkbox', checked: true });
    const autoMatchLabel = el('label', '', { className: 'check' }); autoMatchLabel.append(autoMatch, 'Find matching anime automatically');
    const interval = el('select');
    for (const value of [15, 30, 60, 180]) interval.append(el('option', value < 60 ? `Every ${value} minutes` : `Every ${value / 60} hour${value > 60 ? 's' : ''}`, { value: String(value) }));
    interval.setAttribute('aria-label', 'Anime sync frequency');
    const refresh = button('Read watch history', () => act({ action: 'refresh-history' }));
    const findMatches = button('Find anime matches', () => act({ action: 'match-history' }));
    const preview = button('Preview list updates', async () => {
      const result = await act({ action: 'preview' });
      if (result) drawPreview(result);
    });
    const sync = button('Sync anime now', () => act({ action: 'sync-now' }), 'primary');
    const saveSettings = () => act({ action: 'settings', enabled: enabled.checked, autoMatch: autoMatch.checked, intervalMinutes: Number(interval.value) });
    enabled.onchange = interval.onchange = autoMatch.onchange = saveSettings;
    controlsRow.append(enabledLabel, autoMatchLabel, interval, refresh, findMatches, preview, sync);
    const schedule = el('p', '', { className: 'hint' });
    const explanation = el('p', 'While this PC and the panel run, checks find new anime and update finished episode counts. Shows stay Watching until their full MAL episode count is reached, then become Completed. Uncertain matches wait for review. Ratings, notes and dates stay as they are; progress only moves forward.', { className: 'hint' });
    const previewPanel = el('details', '', { className: 'anime-preview', hidden: true });
    previewPanel.append(el('summary', 'Planned MyAnimeList updates'));
    const previewList = el('ul', '', { className: 'anime-recent' }); previewPanel.append(previewList);
    controls.append(controlsRow, schedule, explanation, previewPanel);
    const library = card('Your Crunchyroll seasons');
    library.append(el('p', 'Automatic matching uses season and episode information to find the correct MyAnimeList entry. Clear matches sync automatically, including new shows. Review any season that needs attention below. Only finished episodes count.', { className: 'hint' }));
    const seasons = el('div', '', { className: 'anime-seasons' }); library.append(seasons);
    const recent = card('Recent sync activity');
    const recentList = el('ul', '', { className: 'anime-recent' }); recent.append(recentList);
    const about = el('details', '', { className: 'details-panel anime-about' });
    const aboutText = el('p');
    aboutText.append('Crunchyroll does not provide this connector as an official integration. It reads its private history API using the session you supply. API changes or expired sessions can interrupt tracking, and automated access may conflict with Crunchyroll’s terms. ',
      link('Connector background', 'https://github.com/ruflas/CrunchyExporter'), '. MyAnimeList updates use its official API. Account credentials are stored separately from panel backups using Windows user encryption.');
    about.append(el('summary', 'About account access and reliability'), aboutText);
    view.append(heading, status, error, overview, flow, accounts, controls, library, recent, about);

    function setStatus(message) { if (!stopped) status.textContent = message; }
    function updateControls() {
      const locked = busy || Boolean(data?.busy), profileReady = data?.crunchyroll?.profileConfirmed;
      const connected = data?.crunchyroll?.connected && profileReady && data?.mal?.connected;
      const matched = data?.seasons?.some(s => s.mapping);
      connectCR.disabled = authorize.disabled = disconnectCR.disabled = disconnectMAL.disabled = locked || !data;
      disconnectCR.hidden = !data?.crunchyroll?.connected;
      disconnectMAL.hidden = !data?.mal?.connected;
      refresh.disabled = locked || !data?.crunchyroll?.connected || !profileReady;
      sync.disabled = preview.disabled = locked || !connected || (!matched && !autoMatch.checked);
      findMatches.disabled = locked || !connected;
      enabled.disabled = locked || !connected || (!matched && !autoMatch.checked);
      autoMatch.disabled = locked || !data;
      interval.disabled = locked || !data;
      for (const b of seasons.querySelectorAll('button')) b.disabled = locked || !data?.mal?.connected;
      for (const b of profileArea.querySelectorAll('button,select')) b.disabled = locked;
    }
    async function act(body) {
      if (busy || stopped) return null;
      busy = true; updateControls();
      setStatus(['refresh-history', 'sync-now', 'match-history', 'preview'].includes(body.action) ? 'Checking watch history and anime matches. A large history can take a few minutes…' : 'Saving…');
      try {
        const result = await request('/api/anime/action', body);
        if (!stopped) { await load(); setStatus(result.message || 'Saved.'); }
        return result;
      } catch (e) { setStatus(e.message); return null; }
      finally { busy = false; if (!stopped) updateControls(); }
    }
    function drawPreview(result) {
      const plans = result.plans || result.updates || [];
      previewPanel.hidden = false; previewPanel.open = true;
      previewList.replaceChildren(...(plans.length ? plans.map(plan => {
        const li = el('li');
        const id = plan.malId || plan.id;
        const title = plan.title || `Anime ${id}`;
        const progress = plan.progress ?? plan.newProgress ?? plan.numWatchedEpisodes ?? '?';
        const actionText = plan.action === 'review' ? 'Needs review' : plan.action === 'unchanged' ? 'Already up to date' : 'Will update';
        li.append(id ? link(title, `https://myanimelist.net/anime/${id}`) : el('span', title),
          ` · ${actionText} · ${plan.status || plan.newStatus || 'watching'} · episode ${progress}`);
        if (plan.reason) li.append(el('small', plan.reason, { className: 'hint' }));
        return li;
      }) : [el('li', result.message || 'No list changes are needed right now.', { className: 'hint' })]));
      for (const warning of result.warnings || []) previewList.append(el('li', typeof warning === 'string' ? warning : warning.message, { className: 'hint' }));
    }
    function seasonRow(season) {
      const row = el('article', '', { className: 'anime-season' });
      const info = el('div'); info.append(el('h3', season.title),
        el('p', season.seasonTitle || `Crunchyroll season ${season.seasonNumber}`, { className: 'hint' }));
      const episodeNumbers = season.episodes || [];
      const watched = el('p', `${episodeNumbers.length} finished episode${episodeNumbers.length === 1 ? '' : 's'} · latest ${time(season.lastWatchedAt)}`, { className: 'hint' });
      const details = el('details'); details.append(el('summary', 'Finished episode numbers'), el('p', episodeNumbers.join(', ') || 'No finished numbered episodes yet.', { className: 'anime-episode-numbers' }));
      info.append(watched, details);
      if (season.mapping) {
        const target = el('p', '', { className: 'anime-match' });
        target.append(season.mapping.source && season.mapping.source !== 'manual' ? 'Matched automatically: ' : 'Your saved match: ');
        const segments = season.mapping.segments?.length ? season.mapping.segments : [season.mapping];
        for (let i = 0; i < segments.length; i++) {
          if (i) target.append(' + ');
          target.append(link(segments[i].title, `https://myanimelist.net/anime/${segments[i].malId}`));
        }
        info.append(target);
        for (const part of segments) {
          const targetStart = part.targetStartEpisode || 1;
          const sourceRange = part.endEpisode ? `${part.startEpisode}–${part.endEpisode}` : `${part.startEpisode} onward`;
          const targetRange = part.endEpisode ? `${targetStart}–${targetStart + part.endEpisode - part.startEpisode}` : `${targetStart} onward`;
          info.append(el('p', `Crunchyroll episodes ${sourceRange} → MAL episodes ${targetRange}`, { className: 'hint' }));
        }
      } else info.append(el('p', data?.autoMatch !== false ? 'Waiting for an automatic anime match' : 'Waiting for a MyAnimeList match', { className: 'anime-pending' }));
      if (season.matchingReason) info.append(el('p', season.matchingReason, { className: season.matchingStatus === 'conflict' ? 'anime-notice' : 'hint' }));
      const editor = el('details', '', { className: 'anime-match-editor', open: editorDrafts.get(season.key)?.open === true }); editor.append(el('summary', season.mapping ? 'Change match' : 'Choose MyAnimeList entry'));
      const form = el('form', '', { className: 'anime-search' });
      const query = el('input', '', { type: 'search', value: editorDrafts.get(season.key)?.query || season.title.slice(0, 64), minLength: 2, maxLength: 64, required: true });
      query.setAttribute('aria-label', `Search MyAnimeList for ${season.title}`);
      query.oninput = () => editorDrafts.set(season.key, { ...editorDrafts.get(season.key), query: query.value });
      const find = el('button', 'Search MAL', { type: 'submit', className: 'btn quiet' }); form.append(query, find);
      const results = el('div', '', { className: 'anime-search-results' }); results.setAttribute('aria-live', 'polite');
      const start = el('input', '', { type: 'number', min: '1', max: '100000', step: '1', value: editorDrafts.get(season.key)?.startEpisode ?? String(season.mapping?.startEpisode || 1), required: true });
      start.oninput = () => editorDrafts.set(season.key, { ...editorDrafts.get(season.key), startEpisode: start.value });
      editor.append(form, field('Crunchyroll episode that equals MAL episode 1', start, 'Usually 1. For a season numbered 13–24 on Crunchyroll but 1–12 on MAL, use 13.'), results);
      form.onsubmit = async e => {
        e.preventDefault(); if (busy || stopped) return;
        find.disabled = true; results.textContent = 'Searching MyAnimeList…';
        try {
          const response = await request('/api/anime/search?q=' + encodeURIComponent(query.value.trim()));
          if (stopped || !row.isConnected) return;
          results.replaceChildren();
          for (const match of response.results || []) {
            const result = el('div', '', { className: 'anime-result' });
            const label = el('div'); label.append(link(match.title, `https://myanimelist.net/anime/${match.id}`),
              el('small', `${match.mediaType || 'Anime'} · ${match.numEpisodes || 'Unknown'} episodes`, { className: 'hint' }));
            const choose = button('Use this entry', () => {
              if (!start.checkValidity()) { start.reportValidity(); return; }
              act({ action: 'mapping-save', key: season.key, malId: match.id, startEpisode: Number(start.value) });
            });
            result.append(label, choose); results.append(result);
          }
          if (!response.results?.length) results.textContent = 'No matches. Try another title or the Japanese name.';
        } catch (e) { if (!stopped) results.textContent = e.message; }
        finally { if (!stopped) { find.disabled = false; updateControls(); } }
      };
      if (season.mapping) editor.append(button(data?.autoMatch !== false ? 'Reset match' : 'Remove match', () => act({ action: 'mapping-remove', key: season.key })));
      editor.ontoggle = () => {
        if (!row.isConnected) return;
        editorDrafts.set(season.key, { ...editorDrafts.get(season.key), open: editor.open });
        if (editor.open && !data?.mal?.connected) results.textContent = 'Connect MyAnimeList before searching.';
      };
      row.append(info, editor); return row;
    }
    async function load(poll = true) {
      clearTimeout(timer);
      try {
        const next = await request('/api/anime');
        if (stopped) return;
        const first = !data; data = next;
        const ready = data.crunchyroll.connected && data.crunchyroll.profileConfirmed && data.mal.connected;
        const mapped = data.matching?.matched ?? data.seasons.filter(s => s.mapping).length;
        const awaiting = data.seasons.filter(s => !s.mapping).length;
        const needsReview = (data.matching?.pending || 0) + (data.matching?.conflicts || 0);
        verdict.textContent = data.busy ? 'Checking watch progress…' : data.enabled ? 'Automatic sync is on' : ready ? 'Accounts connected' : 'Set up tracking';
        description.textContent = data.enabled ? data.autoMatch !== false ? 'Watching and completed anime update automatically while the panel runs. Clear new matches are added on each check.' : 'Watching and completed entries with saved matches update automatically while the panel runs.' : ready ? 'Your accounts are ready. Enable automatic tracking to find new shows and keep watching and completed entries updated.' : 'Connect Crunchyroll and MyAnimeList to get started.';
        counts.replaceChildren(...[`${data.seasons.length} seasons`, `${mapped} matched`, `${awaiting} awaiting matches`, `${needsReview} need review`, `Last synced: ${time(data.lastSyncAt)}`].map(text => el('span', text)));
        if (data.profile) {
          flow.textContent = `Crunchyroll watch history → matched anime → ${data.profile} on MyAnimeList`;
          malAccount.textContent = `Destination account: ${data.profile}`;
          myList.href = `https://myanimelist.net/animelist/${encodeURIComponent(data.profile)}`;
        }
        crStatus.textContent = data.crunchyroll.needsReconnect ? 'Reconnect required' : data.crunchyroll.connected ? data.crunchyroll.profileConfirmed ? `Connected · ${data.crunchyroll.profileName || 'Selected profile'}` : 'Connected · choose your viewing profile below' : 'Not connected';
        profileArea.hidden = !data.crunchyroll.connected;
        const profilesJSON = JSON.stringify([data.crunchyroll.profiles, data.crunchyroll.profileId, data.crunchyroll.profileConfirmed]);
        if (profilesJSON !== profileSignature) {
          profileSignature = profilesJSON;
          const select = el('select');
          select.setAttribute('aria-label', 'Crunchyroll viewing profile');
          for (const p of data.crunchyroll.profiles || []) select.append(el('option', p.name, { value: p.id, selected: p.id === data.crunchyroll.profileId }));
          const confirm = button('Use this profile', () => act({ action: 'profile-select', profileId: select.value }));
          profileArea.replaceChildren(el('p', 'Choose the profile you watch with on your TV or phone. Changing profiles turns off sync and clears this tracker’s saved matches.', { className: 'hint' }), select, confirm);
        }
        crDetails.querySelector('summary').textContent = data.crunchyroll.connected ? 'Reconnect your watch history' : 'Connect your watch history';
        malStatus.textContent = data.mal.connected ? `Connected as ${data.mal.username}` : 'Not connected';
        enabled.checked = data.enabled; autoMatch.checked = data.autoMatch !== false; interval.value = String(data.intervalMinutes);
        schedule.textContent = `Last history check: ${time(data.lastCheckAt)}.${data.enabled && data.nextCheckAt ? ` Next check: ${time(data.nextCheckAt)}.` : ' Automatic sync is off.'}`;
        error.hidden = !data.lastError; error.textContent = data.lastError || '';
        const signature = JSON.stringify(data.seasons);
        if (signature !== seasonSignature || first) {
          seasonSignature = signature;
          seasons.replaceChildren(...(data.seasons.length ? data.seasons.map(seasonRow) : [el('p', 'No history has been read yet. Connect Crunchyroll, then choose “Read watch history”.', { className: 'hint' })]));
        }
        const recentJSON = JSON.stringify(data.recent);
        if (recentJSON !== recentSignature || first) {
          recentSignature = recentJSON;
          recentList.replaceChildren(...(data.recent?.length ? data.recent.slice(0, 20).map(item => el('li', `${time(item.at)} · ${item.message}`)) : [el('li', 'Your history checks and list updates will appear here.', { className: 'hint' })]));
        }
        if (first) {
          const outcome = new URLSearchParams(location.search).get('mal');
          setStatus(outcome === 'connected' && data.mal.connected ? 'MyAnimeList connected. You can now match your shows.' : outcome === 'failed' ? 'MyAnimeList was not connected. Check the message below, then start authorization again.' : ready ? 'Your anime tracker is ready.' : 'Ready to set up your anime tracking.');
        }
        updateControls();
      } catch (e) { setStatus(e.message); }
      finally { if (poll && !stopped) timer = setTimeout(load, 15000); }
    }
    load();
    return () => { stopped = true; clearTimeout(timer); cookie.value = ''; };
  };
})();
window.PanelAddons.register('anime', { pages: { home: view => window.animeView(view) } });
