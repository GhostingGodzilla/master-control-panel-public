'use strict';
// Small per-PC appearance settings, kept apart from the heavier PC monitors so the shell can read
// the theme before anything else loads. Stored in .mcp-data/panel-settings.json, which follows the
// Windows account that runs the panel. The page is rendered with the saved theme so there is no
// flash of the wrong theme; the browser also remembers it in localStorage for instant switching.
const fs = require('node:fs/promises');
const path = require('node:path');

const THEMES = Object.freeze(['dark', 'light']);
const DEFAULT = 'dark';

class PanelSettings {
  constructor({ dataDir } = {}) {
    this.file = path.join(dataDir, 'panel-settings.json');
    this.state = { theme: DEFAULT };
    this.ready = this.#read();
    this.saving = Promise.resolve();
  }
  async #read() {
    try {
      const saved = JSON.parse(await fs.readFile(this.file, 'utf8'));
      if (THEMES.includes(saved?.theme)) this.state.theme = saved.theme;
    } catch { }
  }
  async reload() { await this.#read(); return this.view(); }
  async theme() { await this.ready; return this.state.theme; }
  async view() { await this.ready; return { theme: this.state.theme, themes: THEMES.slice(), default: DEFAULT }; }
  async setTheme(theme) {
    await this.ready;
    if (!THEMES.includes(theme)) throw Object.assign(new Error('Choose the dark or light theme.'), { status: 400 });
    this.state.theme = theme;
    const snapshot = JSON.stringify({ theme });
    this.saving = this.saving.catch(() => { }).then(async () => {
      await fs.mkdir(path.dirname(this.file), { recursive: true });
      await fs.writeFile(`${this.file}.tmp`, snapshot);
      await fs.rename(`${this.file}.tmp`, this.file);
    });
    await this.saving;
    return this.view();
  }
}

module.exports = { PanelSettings, THEMES };