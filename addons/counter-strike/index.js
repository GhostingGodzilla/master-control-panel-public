'use strict';
const { CounterStrikeTools } = require('./lib/counter-strike');

exports.create = ({ options, dataDir, settings }) => {
  const tools = options.counterStrike || new CounterStrikeTools({ dataDir });
  const siteUrl = /^https?:\/\/\S+$/.test(settings.siteUrl) ? settings.siteUrl : null;
  return {
    get: { '/api/counter-strike': async () => ({ ...await tools.view(), siteUrl }) },
    post: { '/api/counter-strike/action': ({ body }) => tools.act(body) }
  };
};
