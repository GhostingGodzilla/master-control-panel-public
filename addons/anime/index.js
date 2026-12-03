'use strict';
const { AnimeSync } = require('./lib/anime-sync');

exports.create = ({ options, settings, dataDir, activity }) => {
  const anime = options.anime || new AnimeSync({ dataDir, activity, malUser: settings.malUser });
  return {
    expose: { anime },
    start: () => anime.start(),
    stop: () => anime.stop?.(),
    busy: () => anime.busy ? 'An anime history check or list update is running. Wait for it to finish before stopping the panel.' : null,
    get: {
      '/api/anime': () => anime.view(),
      '/api/anime/search': ({ query }) => anime.search(query.get('q')),
      async '/api/anime/callback'({ query, origin, res }) {
        // OAuth state is checked by the connector before an account is connected. Never reflect
        // the authorization code or provider response into HTML, logs, or the redirect URL.
        let connected = false;
        try { await anime.callback(Object.fromEntries(query), `${origin}/api/anime/callback`); connected = true; }
        catch { /* The connector keeps a safe, actionable error in its status view. */ }
        res.writeHead(303, { Location: connected ? '/anime?mal=connected' : '/anime?mal=failed' });
        res.end();
      }
    },
    post: { '/api/anime/action': ({ body, origin }) => anime.act(body, { redirectUri: `${origin}/api/anime/callback` }) }
  };
};
