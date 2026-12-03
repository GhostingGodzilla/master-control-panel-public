'use strict';
// AI Video Manager. Its two folders are set in Settings → Add-ons (or the "video" block in
// projects.json, which may also name ffmpeg, ffprobe and python when they are not found automatically).
const { VideoManager } = require('./lib/video-manager');

exports.create = ({ config, options, settings, dir, registry, dataDir, turbo, activity, alerts, notify, open, port }) => {
  const folders = Object.fromEntries(Object.entries({ ...config.video, ...settings })
    .filter(([key, value]) => ['watchFolder', 'outputFolder', 'ffmpeg', 'ffprobe', 'python'].includes(key) && typeof value === 'string' && value).map(([key, value]) => [key, registry.resolve(value)]));
  const video = options.video || new VideoManager({ dataDir, root: dir, config: folders, turbo, activity, notify: (title, text) => notify(title, text), open, port });
  alerts.add('video', () => video.alerts());
  return {
    expose: { video },
    start: () => video.start(),
    stop: () => video.stop?.(),
    busy: () => video.busy ? `The Video Manager is running: ${video.busyLabel()}. Pause the video queue (Video Manager → Dashboard) or wait for it to finish; uploads resume where they stopped.` : null,
    limits: { '/api/video/action': { bytes: 1024 * 1024 } },
    get: {
      '/api/video': () => video.view(),
      '/api/video/media': ({ query }) => video.mediaView(query.get('id')),
      '/api/video/transcript': ({ query }) => video.transcript(query.get('id')),
      '/api/video/log': ({ query }) => video.logTail(query.get('id'), Number(query.get('pos') ?? -1)),
      '/api/video/stream': async ({ req, res, url }) => { await video.stream(req, res, url); },
      async '/api/video/youtube/callback'({ query, res }) {
        // Same rules as any sign-in callback: the state is checked before anything is saved, and neither
        // the code nor Google's answer is echoed into HTML, logs or the redirect.
        const connected = await video.callback(Object.fromEntries(query)).catch(() => false);
        res.writeHead(303, { Location: connected ? '/video/uploader?youtube=connected' : '/video/uploader?youtube=failed' });
        res.end();
      }
    },
    post: { '/api/video/action': ({ body }) => video.act(body) }
  };
};
