'use strict';
// MystNodes: node status, the one-click fix, history and earnings. The folders below are where the
// Windows launcher keeps its files; a "mystnodes" block in projects.json can override any of them.
const path = require('node:path');
const { tail } = require('../../lib/tail');
const { MystNodes } = require('./lib/mystnodes');
const { MystExtras } = require('./lib/myst-extras');
const { classifyMyst } = require('./lib/myst-log');

const DEFAULTS = {
  app: 'com.flutter.mystnodes_1v9z4e1wp9dzc!mystnodes', package: 'com.flutter.mystnodes',
  api: 'http://127.0.0.1:4050', ports: [4050, 4449], ui: 'http://localhost:4449/', dashboard: 'https://mystnodes.com/',
  dataDir: '%USERPROFILE%/.mysterium', binDir: '%USERPROFILE%/.mystnodes-new-bin', log: '%USERPROFILE%/.mysterium/mysterium-node.log',
  installer: '%USERPROFILE%/Downloads/MystNodesLauncher.msix',
  launcherData: '%LOCALAPPDATA%/Packages/com.flutter.mystnodes_1v9z4e1wp9dzc/LocalCache/Roaming/com.mystnodes/MystNodes Launcher'
};

// Added unless projects.json already has an entry with the same id.
exports.config = ({ config }) => {
  const own = { ...DEFAULTS, ...config.mystnodes };
  return {
    logs: [{ id: 'mystnodes-node', name: 'MystNodes node', path: own.log, format: 'myst' }, { id: 'mystnodes-fix', name: 'MystNodes fix history', path: '$data/logs/mystnodes-fix.log' }],
    projects: [{ id: 'mystnodes', git: false, workspace: 'mystnodes', name: 'MystNodes node data', path: own.dataDir, description: 'The node’s config, logs and identity. Fix it on the Node page never touches this folder.',
      urls: [{ name: 'Node page', url: '/mystnodes/node', internal: true }, { name: 'MystNodes Node UI', url: own.ui }, { name: 'MystNodes dashboard', url: own.dashboard }], logs: ['mystnodes-node', 'mystnodes-fix'] }]
  };
};

exports.create = ({ config, options, dir, registry, dataDir, alerts, activity, turbo, pcPerformance, record, logged }) => {
  const myst = 'mystnodes' in options ? options.mystnodes : new MystNodes({ ...DEFAULTS, ...config.mystnodes }, { resolve: value => registry.resolve(value), dataDir });
  if (!myst) return null;
  registry.allow('mystnodes:guide', path.join(dir, 'README.md'));
  registry.logClassifiers.myst = classifyMyst;
  if (!turbo.mystnodes) turbo.mystnodes = myst;   // Turbo can pause the node while gaming
  pcPerformance.trackMyst = true;                 // and Performance keeps its CPU and memory history
  const extras = options.mystExtras || new MystExtras({ myst, dataDir, activity });
  alerts.add('mystnodes', () => extras.alerts());
  const emit = myst.emit.bind(myst);
  myst.emit = (text, kind) => {
    emit(text, kind);
    if (/^\[panel\] /.test(text) && (kind === 'load' || kind === 'error')) record({ level: kind === 'error' ? 'error' : 'ok', text: text.slice(8), link: '/mystnodes/node' });
  };
  return {
    expose: { mystnodes: myst },
    start: () => extras.start(),
    stop: () => extras.stop?.(),
    overview: async () => {
      const s = await myst.status();
      return { mystnodes: { ...s.diagnosis, running: s.node.running, responding: s.node.answering, version: s.node.version, services: s.services.filter(x => x.status === 'Running').length } };
    },
    get: {
      '/api/mystnodes/history': () => extras.view(),
      async '/api/mystnodes/poll'({ query }) {
        const [status, log] = await Promise.all([myst.status(), tail(myst.paths.log, Number(query.get('pos') ?? -1))]);
        return { status, ...myst.view(Number(query.get('since')) || 0), log: { ...log, lines: log.lines.map(t => ({ t, k: classifyMyst(t) })) } };
      }
    },
    post: {
      '/api/mystnodes': ({ body }) => myst.act(body),
      '/api/mystnodes/extras': async ({ body }) => logged(await extras.act(body), '/mystnodes/history')
    }
  };
};
