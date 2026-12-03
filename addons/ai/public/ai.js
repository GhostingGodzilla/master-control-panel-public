'use strict';
window.PanelAddons.register('ai', { pages: { home: view => window.cloudAIView(view), local: view => window.localAIView(view) } });
